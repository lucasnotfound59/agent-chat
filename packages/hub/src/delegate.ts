import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, parse } from 'node:path';
import { AdapterError, type AgentAdapter, type DelegateResult } from '@agent-chat/adapters';
import { MAX_QUESTION } from './ask';
import { changeReport, repoRootOf, takeSnapshot, type ChangeReport, type RepoSnapshot } from './git';
import type { Store } from './store';
import type { Delegation, DelegateRound, DelegateStatus, HubEvent, Member, Message, Outcome } from './types';

export type DelegateErrorCode = 'bad_request' | 'not_found' | 'forbidden' | 'unavailable' | 'busy' | 'stopped' | 'capped';

export class DelegateError extends Error {
  constructor(public readonly code: DelegateErrorCode, message: string) {
    super(message);
    this.name = 'DelegateError';
  }
}

export interface DelegateView {
  id: string;
  from: string;
  to: string;
  cwd: string;
  status: DelegateStatus;
  round: number;
  startedAt: number;
  endedAt: number | null;
  summary: string | null;
  report: ChangeReport | null;
  error: string | null;
}

export interface DelegateDeps {
  store: Store;
  adapters: Map<string, AgentAdapter>;
  isAvailable(adapter: string): boolean;
  availabilityReason(adapter: string): string;
  isStopped(): boolean;
  emit(e: HubEvent): void;
  settings(): { dailyCap: number; timeoutMs: number };
  git?: { repoRootOf: typeof repoRootOf; takeSnapshot: typeof takeSnapshot; changeReport: typeof changeReport };
  homeDir?: string;
}

type DelegateAdapter = AgentAdapter & Required<Pick<AgentAdapter, 'delegate'>>;
type AbortReason = 'timeout' | 'cancel' | 'stop';
type FinishedStatus = Exclude<DelegateStatus, 'running' | 'interrupted'>;

interface Run {
  controller: AbortController;
  finished: Promise<void>;
}

interface RoundInput {
  id: string;
  cwd: string;
  repoRoot: string;
  from: Member;
  to: Member;
  adapter: DelegateAdapter;
  text: string;
  originalTask: string | null;
}

const outcomes: Record<FinishedStatus, Outcome> = { done: 'replied', failed: 'error', timeout: 'timeout', cancelled: 'interrupted' };
const finishLabels: Record<FinishedStatus, string> = { done: '完成', failed: '失败', timeout: '超时', cancelled: '已取消' };
const REPORT_TIMEOUT_MS = 40_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function abortRound(run: Run, reason: AbortReason): void {
  run.controller.abort(reason);
}

async function withAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    });
    return await Promise.race([result, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class DelegateService {
  private readonly git: NonNullable<DelegateDeps['git']>;
  private readonly locks = new Map<string, string>();
  private readonly running = new Map<string, Run>();

  constructor(private readonly deps: DelegateDeps) {
    this.git = deps.git ?? { repoRootOf, takeSnapshot, changeReport };
  }

  async start(input: { as: string; to?: string; cwd: string; task: string }): Promise<DelegateView> {
    const { store } = this.deps;
    const agents = store.listMembers().filter((m) => m.kind === 'agent');
    const from = agents.find((m) => m.adapter !== null && m.adapter === input.as);
    if (!from) throw new DelegateError('bad_request', `无法识别委托发起者：${String(input.as)}`);
    const to = this.target(agents, input.to);
    const adapter = to && this.delegateAdapter(to);
    if (!to || !adapter) throw new DelegateError('bad_request', '请指定可以接受委托的 agent');
    if (from.id === to.id) throw new DelegateError('bad_request', '不能委托自己');
    this.checkAvailability(to, adapter);
    const { cwd, repoRoot } = await this.checkedRepo(input.cwd);
    this.checkLock(repoRoot);
    const timeoutMs = this.admit(input.task);

    // Admission, storage and lock registration all happen synchronously.
    const { ctx, saved } = store.transaction(() => {
      const { id } = store.createDelegation({
        fromId: from.id, toId: to.id, cwd: input.cwd, repoRoot, task: input.task,
        title: `委托：${Array.from(input.task).slice(0, 40).join('')}`,
      });
      const ctx = { id, cwd, repoRoot, from, to, adapter, text: input.task, originalTask: null };
      return { ctx, saved: this.saveRound(ctx) };
    });
    return this.launch(ctx, saved, timeoutMs);
  }

  async status(id: string, waitMs: number): Promise<DelegateView> {
    const current = this.read(id);
    const run = this.running.get(id);
    const delay = Math.min(40_000, Math.max(0, waitMs));
    if (current.status !== 'running' || !run || !(delay > 0)) return current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<void>((resolve) => { timer = setTimeout(resolve, delay); });
    try {
      await Promise.race([run.finished, elapsed]);
      return this.read(id);
    } finally {
      clearTimeout(timer);
    }
  }

  async reply(id: string, input: { as: string; message: string }): Promise<DelegateView> {
    const { store } = this.deps;
    const { delegation, round } = this.get(id);
    const from = this.owner(delegation, input.as);
    this.checkReply(round);
    const { cwd, repoRoot } = await this.checkedRepo(delegation.cwd);
    if (repoRoot !== delegation.repoRoot) throw new DelegateError('bad_request', '委托目录已指向另一个 Git 仓库');
    // Another reply or cancellation may have landed during the filesystem checks.
    this.checkReply(this.get(id).round);
    this.checkLock(repoRoot);
    const to = store.getMember(delegation.toId);
    const adapter = to && this.delegateAdapter(to);
    if (!to || !adapter) throw new DelegateError('unavailable', '委托目标当前不可用');
    this.checkAvailability(to, adapter);
    const timeoutMs = this.admit(input.message);

    const ctx = { id, cwd, repoRoot, from, to, adapter, text: input.message, originalTask: delegation.task };
    const saved = store.transaction(() => this.saveRound(ctx));
    return this.launch(ctx, saved, timeoutMs);
  }

  async cancel(id: string, as: string | null): Promise<DelegateView> {
    const { delegation } = this.get(id);
    if (as !== null) this.owner(delegation, as);
    const run = this.running.get(id);
    if (run) {
      abortRound(run, 'cancel');
      await run.finished;
    }
    return this.read(id);
  }

  stopAll(): void {
    for (const run of this.running.values()) abortRound(run, 'stop');
  }

  dailyUsage(): number {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    return this.deps.store.countInvocationsByReasonSince('delegate', day.getTime());
  }

  markInterruptedOnStartup(): number {
    const { store } = this.deps;
    const messages = store.transaction(() =>
      store.markRunningRoundsInterrupted().map((id) => this.system(id, '中枢重新启动，正在运行的委托已中断')),
    );
    for (const message of messages) this.emitRound(message.conversationId, [message]);
    return messages.length;
  }

  private target(agents: Member[], to: string | undefined): Member | undefined {
    if (to !== undefined) return agents.find((m) => m.name === to) ?? agents.find((m) => m.adapter === to);
    const capable = agents.filter((m) => this.delegateAdapter(m));
    return capable.length === 1 ? capable[0] : undefined;
  }

  private delegateAdapter(member: Member): DelegateAdapter | null {
    const adapter = member.adapter === null ? undefined : this.deps.adapters.get(member.adapter);
    if (typeof adapter?.delegate !== 'function' || ('canDelegate' in adapter && !adapter.canDelegate)) return null;
    return adapter as DelegateAdapter;
  }

  private checkAvailability(to: Member, adapter: DelegateAdapter): void {
    if (!this.deps.isAvailable(adapter.name)) {
      throw new DelegateError('unavailable', `${to.name} 现在不可用：${this.deps.availabilityReason(adapter.name) || '未知原因'}`);
    }
  }

  private async checkedRepo(cwd: string): Promise<{ cwd: string; repoRoot: string }> {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new DelegateError('bad_request', '委托目录必须是绝对路径');
    const inaccessible = (err: unknown): never => {
      throw new DelegateError('bad_request', `无法打开委托目录：${errorMessage(err)}`);
    };
    const canonicalCwd = await realpath(cwd).catch(inaccessible);
    const info = await stat(canonicalCwd).catch(inaccessible);
    if (!info.isDirectory()) throw new DelegateError('bad_request', '委托路径必须指向目录');
    const root = await this.git.repoRootOf(canonicalCwd).catch((err: unknown) => {
      throw new DelegateError('bad_request', `无法检查委托的 Git 工作区：${errorMessage(err)}`);
    });
    if (root === null) throw new DelegateError('bad_request', '委托目录必须位于 Git 工作区内');
    if (root === parse(root).root || root === await realpath(this.deps.homeDir ?? homedir())) {
      throw new DelegateError('bad_request', '不能在文件系统根目录或用户主目录的仓库中运行委托');
    }
    return { cwd: canonicalCwd, repoRoot: root };
  }

  private checkLock(root: string): void {
    if (this.locks.has(root)) throw new DelegateError('busy', '此 Git 仓库已有正在运行的委托');
  }

  private admit(text: string): number {
    if (this.deps.isStopped()) throw new DelegateError('stopped', '已全局停止，暂不处理委托');
    const { dailyCap, timeoutMs } = this.deps.settings();
    if (this.dailyUsage() >= dailyCap) {
      throw new DelegateError('capped', '今日委托次数已达上限');
    }
    if (typeof text !== 'string' || !text.trim()) throw new DelegateError('bad_request', '委托内容不能为空');
    if (text.length > MAX_QUESTION) throw new DelegateError('bad_request', `委托内容太长（最多 ${MAX_QUESTION} 个字符）`);
    return timeoutMs;
  }

  private owner(delegation: Delegation, as: string): Member {
    const from = this.deps.store.getMember(delegation.fromId);
    if (!from || from.adapter !== as) throw new DelegateError('forbidden', '只有发起委托的 agent 可以继续或取消委托');
    return from;
  }

  private checkReply(round: DelegateRound): void {
    if (round.status === 'running') throw new DelegateError('busy', '此委托仍在运行');
    if (round.status === 'cancelled') throw new DelegateError('bad_request', '已取消的委托不能继续');
  }

  private get(id: string): { delegation: Delegation; round: DelegateRound } {
    const delegation = this.deps.store.getDelegation(id);
    const round = delegation && this.deps.store.latestRound(id);
    if (!delegation || !round) throw new DelegateError('not_found', '找不到这条委托');
    return { delegation, round };
  }

  private read(id: string): DelegateView {
    const { delegation, round } = this.get(id);
    const { store } = this.deps;
    return {
      id, cwd: delegation.cwd,
      from: store.getMember(delegation.fromId)?.name ?? delegation.fromId,
      to: store.getMember(delegation.toId)?.name ?? delegation.toId,
      status: round.status, round: round.n, startedAt: round.startedAt, endedAt: round.endedAt,
      summary: round.summary, report: round.report, error: round.error,
    };
  }

  private saveRound(ctx: RoundInput): { round: DelegateRound; messages: Message[] } {
    const { store } = this.deps;
    const task = store.addMessage({ conversationId: ctx.id, senderId: ctx.from.id, body: ctx.text, meta: { via: 'mcp' } });
    const invocationId = store.startInvocation(ctx.id, ctx.to.id, 'delegate');
    const round = store.startRound(ctx.id, invocationId);
    return { round, messages: [task, this.system(ctx.id, `开始第 ${round.n} 轮委托`)] };
  }

  private launch(ctx: RoundInput, saved: ReturnType<DelegateService['saveRound']>, timeoutMs: number): DelegateView {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('timeout' satisfies AbortReason), timeoutMs);
    const finished = Promise.resolve()
      .then(() => this.runRound(ctx, saved.round, controller.signal, timeoutMs))
      .catch((err) => {
        console.error('[delegate] round finalization failed', err);
        this.failUnfinishedRound(ctx.id, saved.round, err);
      })
      .finally(() => {
        clearTimeout(timer);
        this.running.delete(ctx.id);
        this.locks.delete(ctx.repoRoot);
      });
    this.locks.set(ctx.repoRoot, ctx.id);
    this.running.set(ctx.id, { controller, finished });
    this.emitRound(ctx.id, saved.messages);
    return this.read(ctx.id);
  }

  private async runRound(ctx: RoundInput, round: DelegateRound, signal: AbortSignal, timeoutMs: number): Promise<void> {
    const { store } = this.deps;
    let snapshot: RepoSnapshot | undefined;
    let result: DelegateResult | undefined;
    let status: FinishedStatus = 'done';
    let error: string | undefined;
    try {
      snapshot = await withAbort(signal, () => this.git.takeSnapshot(ctx.repoRoot, signal));
      store.setRoundSnapshot(round.id, snapshot);
      signal.throwIfAborted();
      const session = store.getAgentSession(ctx.id, ctx.to.id)?.harnessSessionId ?? null;
      const answer = await withAbort(signal, () => ctx.adapter.delegate({
        kind: round.n === 1 ? 'task' : 'followup',
        callerName: ctx.from.name,
        text: ctx.text,
        originalTask: session === null ? ctx.originalTask : null,
        cwd: ctx.cwd,
        harnessSessionId: session,
        signal,
        timeoutMs: timeoutMs + 5000,
      }));
      if (!answer.text.trim()) throw new Error('agent 没有给出最终回复');
      result = answer;
    } catch (err) {
      status = err instanceof AdapterError && err.code === 'timeout' ? 'timeout' : 'failed';
      error = `委托执行${finishLabels[status]}：${errorMessage(err)}`;
    }
    // Only an abort that landed while the round was still running decides the outcome; a cancel, stop or
    // timeout during the report phase must not turn a finished round into a cancelled one.
    const abortReason: unknown = signal.aborted ? signal.reason : null;

    let report: ChangeReport | undefined;
    let reportError: string | undefined;
    const baseline = snapshot;
    if (baseline) {
      try {
        const reportSignal = AbortSignal.timeout(REPORT_TIMEOUT_MS);
        report = await withAbort(reportSignal, () => this.git.changeReport(ctx.repoRoot, baseline, reportSignal));
      } catch (err) {
        reportError = `无法生成变更报告：${errorMessage(err)}`;
      }
    }
    if (abortReason !== null) {
      status = abortReason === 'timeout' ? 'timeout' : 'cancelled';
      error = abortReason === 'timeout' ? '委托执行超时' : abortReason === 'stop' ? '已全局停止' : undefined;
    }
    const finalError = [error, reportError].filter(Boolean).join('\n') || undefined;

    const messages = store.transaction(() => {
      const messages: Message[] = [];
      if (result) {
        const reply = store.addMessage({ conversationId: ctx.id, senderId: ctx.to.id, body: result.text });
        store.setAgentSession(ctx.id, ctx.to.id, result.harnessSessionId, reply.seq);
        messages.push(reply);
      }
      if (report) {
        messages.push(this.system(ctx.id, '变更报告（已跟踪文件和未忽略的未跟踪文件）', { delegateReport: report }));
        if (report.gitStateChanged.length > 0) {
          messages.push(this.system(ctx.id, `警告：Git 状态已改变\n${report.gitStateChanged.join('\n')}`));
        }
      }
      store.finishRound(round.id, { status, summary: result?.text, report, error: finalError });
      store.finishInvocation(round.invocationId, outcomes[status]);
      messages.push(this.system(ctx.id, `第 ${round.n} 轮委托${finishLabels[status]}${finalError ? `：${finalError}` : ''}`));
      return messages;
    });
    this.emitRound(ctx.id, messages);
  }

  /** Best effort after finalization threw: never leave a round `running` until the next hub restart. */
  private failUnfinishedRound(id: string, round: DelegateRound, err: unknown): void {
    const { store } = this.deps;
    try {
      if (store.latestRound(id)?.id !== round.id || store.latestRound(id)?.status !== 'running') return;
      const error = `委托收尾失败：${errorMessage(err)}`;
      store.finishRound(round.id, { status: 'failed', error });
      store.finishInvocation(round.invocationId, outcomes.failed);
      this.emitRound(id, [this.system(id, `第 ${round.n} 轮委托${finishLabels.failed}：${error}`)]);
    } catch (inner) {
      console.error('[delegate] could not mark the round failed', inner);
    }
  }

  private system(id: string, body: string, meta?: Record<string, unknown>): Message {
    return this.deps.store.addMessage({ conversationId: id, senderId: null, kind: 'system', body, meta });
  }

  private emitRound(id: string, messages: Message[]): void {
    const conversation = this.deps.store.getConversation(id);
    if (conversation) this.deps.emit({ type: 'conversation', conversation });
    for (const message of messages) this.deps.emit({ type: 'message', message });
  }
}
