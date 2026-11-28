import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterError, FakeAdapter, type DelegateResult } from '@agent-chat/adapters';
import { MAX_QUESTION } from '../src/ask';
import { DelegateService, type DelegateDeps } from '../src/delegate';
import * as gitOps from '../src/git';
import { Store } from '../src/store';
import type { HubEvent, Member } from '../src/types';

const RESULT: DelegateResult = { text: 'did it', harnessSessionId: 'S1' };
const TASK = 'Add a file.\nKeep the original wording. ';

let dir: string;
let root: string;
let store: Store;
let deps: DelegateDeps;
let service: DelegateService;
let fa: FakeAdapter;
let fb: FakeAdapter;
let from: Member;
let to: Member;
let events: HubEvent[];
let settings: { dailyCap: number; timeoutMs: number };
let unavailable: Set<string>;
let stopped: boolean;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
}

async function makeRepo(name: string): Promise<string> {
  const path = join(dir, name);
  await mkdir(path);
  git(path, 'init', '-q');
  git(path, 'commit', '--allow-empty', '-qm', 'initial commit');
  return path;
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'agentchat-delegate-')));
  root = await makeRepo('repo');
  store = new Store(':memory:');
  fa = new FakeAdapter('fake-a', 'A');
  fb = new FakeAdapter('fake-b', 'B');
  to = store.createMember({ kind: 'agent', name: 'A', adapter: fa.name });
  from = store.createMember({ kind: 'agent', name: 'B', adapter: fb.name });
  fa.delegateHandler = async (req) => {
    await writeFile(join(req.cwd, 'delegated.txt'), req.text);
    return RESULT;
  };
  events = [];
  settings = { dailyCap: 30, timeoutMs: 10_000 };
  unavailable = new Set();
  stopped = false;
  deps = {
    store, adapters: new Map([[fa.name, fa], [fb.name, fb]]),
    isAvailable: (name) => !unavailable.has(name), availabilityReason: () => '未登录',
    isStopped: () => stopped, emit: (event) => events.push(event), settings: () => settings,
  };
  service = new DelegateService(deps);
});

afterEach(async () => {
  service?.stopAll();
  if (store) {
    await Promise.all(store.listConversations().filter((c) => c.kind === 'delegate').map((c) => service.status(c.id, 5000)));
  }
  if (dir) await rm(dir, { recursive: true });
});

function start(input: Partial<Parameters<DelegateService['start']>[0]> = {}) {
  return service.start({ as: fb.name, cwd: root, task: TASK, ...input });
}

function finish(id: string) {
  return service.status(id, 5000);
}

async function expectRefusal(operation: Promise<unknown>, code: string) {
  const count = store.listConversations().length;
  const invocations = store.countInvocationsByReasonSince('delegate', 0);
  await expect(operation).rejects.toMatchObject({ name: 'DelegateError', code });
  expect(store.listConversations()).toHaveLength(count);
  expect(store.countInvocationsByReasonSince('delegate', 0)).toBe(invocations);
}

async function waitForAdapter() {
  await vi.waitFor(() => expect(fa.delegateCalls).not.toEqual([]), { timeout: 3000 });
}

function holdAdapter() {
  let release!: () => void;
  const pending = new Promise<DelegateResult>((resolve) => { release = () => resolve(RESULT); });
  fa.delegateHandler = () => pending;
  return release;
}

function expectInvocation(id: string, outcome: string) {
  expect(store.listInvocations(id).at(-1)).toMatchObject({ outcome, reason: 'delegate', endedAt: expect.any(Number) });
}

describe('start and status', () => {
  it('starts immediately and stores events, a final message, a report and invocation outcome', async () => {
    const started = await start({ to: 'A' });
    expect(started).toMatchObject({ status: 'running', round: 1, from: 'B', to: 'A', cwd: root, endedAt: null });
    expect(events[0]).toMatchObject({ type: 'conversation', conversation: { id: started.id, delegate: { status: 'running', round: 1 } } });
    expect(events[1]).toMatchObject({ type: 'message', message: { senderId: from.id, body: TASK, meta: { via: 'mcp' } } });
    const before = Date.now();
    const done = await finish(started.id);
    expect(Date.now() - before).toBeLessThan(5000);
    expect(done).toMatchObject({ status: 'done', summary: RESULT.text, report: { newUntracked: ['delegated.txt'] } });
    expect(store.getConversation(done.id)).toMatchObject({ title: '委托：' + TASK.slice(0, 40), delegate: { status: 'done' } });
    expect(store.listMessages(done.id)).toEqual([
      expect.objectContaining({ senderId: from.id, body: TASK, meta: { via: 'mcp' } }),
      expect.objectContaining({ kind: 'system', body: expect.stringContaining('开始') }),
      expect.objectContaining({ senderId: to.id, body: RESULT.text }),
      expect.objectContaining({ kind: 'system', meta: { delegateReport: done.report } }),
      expect.objectContaining({ kind: 'system', body: expect.stringContaining('完成') }),
    ]);
    expect(store.listInvocations(done.id)).toHaveLength(1);
    expectInvocation(done.id, 'replied');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'conversation', conversation: expect.objectContaining({ delegate: expect.objectContaining({ status: 'done' }) }),
    }));
  });

  it('defaults to the only delegate-capable member', async () => {
    const started = await start();
    expect(started.to).toBe(to.name);
    await finish(started.id);
  });

  it('requires an explicit target when there are zero or several capable members', async () => {
    const handler = fa.delegateHandler;
    fa.delegateHandler = undefined;
    await expectRefusal(start(), 'bad_request');
    fa.delegateHandler = handler;
    const fc = new FakeAdapter('fake-c', 'C');
    fc.delegateHandler = handler;
    deps.adapters.set(fc.name, fc);
    store.createMember({ kind: 'agent', name: 'C', adapter: fc.name });
    await expectRefusal(start(), 'bad_request');
  });

  it('refuses unknown callers, non-capable targets, the caller as target, and unavailable targets', async () => {
    await expectRefusal(start({ as: 'unknown' }), 'bad_request');
    await expectRefusal(start({ as: fa.name, to: fb.name }), 'bad_request');
    fb.delegateHandler = async () => RESULT;
    await expectRefusal(start({ to: fb.name }), 'bad_request');
    unavailable.add(fa.name);
    await expectRefusal(start({ to: fa.name }), 'unavailable');
  });

  it('refuses relative paths, missing paths, files, and non-git directories', async () => {
    const file = join(root, 'a.txt');
    await writeFile(file, 'a');
    for (const cwd of ['relative', join(dir, 'missing'), file, dir]) {
      await expectRefusal(start({ cwd }), 'bad_request');
    }
  });

  it('refuses the real path of the home directory and the filesystem root', async () => {
    const alias = join(dir, 'home');
    await symlink(root, alias);
    service = new DelegateService({ ...deps, homeDir: alias });
    await expectRefusal(start(), 'bad_request');
    service = new DelegateService({ ...deps, git: { ...gitOps, repoRootOf: async () => parse(root).root } });
    await expectRefusal(start(), 'bad_request');
  });

  it('refuses blank and oversized tasks', async () => {
    await expectRefusal(start({ task: ' \n ' }), 'bad_request');
    await expectRefusal(start({ task: 'x'.repeat(MAX_QUESTION + 1) }), 'bad_request');
  });

  it('counts all delegate rounds toward the daily cap', async () => {
    const { id } = await start();
    await finish(id);
    settings.dailyCap = 1;
    await expectRefusal(start({ cwd: await makeRepo('second') }), 'capped');
  });

  it('serializes starts through symlinks and releases the realpath lock', async () => {
    const release = holdAdapter();
    const alias = join(dir, 'alias');
    await symlink(root, alias);
    const attempts = await Promise.allSettled([start(), start({ cwd: alias })]);
    const accepted = attempts.filter((r) => r.status === 'fulfilled');
    const rejected = attempts.filter((r) => r.status === 'rejected');
    expect(accepted).toHaveLength(1);
    expect(rejected).toMatchObject([{ reason: { code: 'busy' } }]);
    release();
    expect((await finish(accepted[0].value.id)).status).toBe('done');
    const second = await start({ cwd: alias });
    expect((await finish(second.id)).status).toBe('done');
  });

  it('runs in the validated working directory even if the caller’s symlink is retargeted', async () => {
    const alias = join(dir, 'alias');
    const other = await makeRepo('other');
    await symlink(root, alias);
    service = new DelegateService({
      ...deps, git: {
        ...gitOps,
        takeSnapshot: async (repoRoot) => {
          const snapshot = await gitOps.takeSnapshot(repoRoot);
          await unlink(alias);
          await symlink(other, alias);
          return snapshot;
        },
      },
    });
    const { id } = await start({ cwd: alias });
    expect(await finish(id)).toMatchObject({ status: 'done', cwd: alias, report: { newUntracked: ['delegated.txt'] } });
    expect(await readFile(join(root, 'delegated.txt'), 'utf8')).toBe(TASK);
    await expect(readFile(join(other, 'delegated.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns running when a short poll expires', async () => {
    const release = holdAdapter();
    const { id } = await start();
    await waitForAdapter();
    const before = Date.now();
    expect((await service.status(id, 50)).status).toBe('running');
    expect(Date.now() - before).toBeGreaterThanOrEqual(40);
    release();
    await finish(id);
  });

  it('returns not_found for unknown delegation ids', async () => {
    await expectRefusal(service.status('missing', 0), 'not_found');
    await expectRefusal(service.reply('missing', { as: fb.name, message: 'Follow up' }), 'not_found');
    await expectRefusal(service.cancel('missing', fb.name), 'not_found');
  });
});

describe('reply', () => {
  const reply = (id: string, message = 'Follow up') => service.reply(id, { as: fb.name, message });

  it('admits only the starter after the round ends and resumes their session', async () => {
    const release = holdAdapter();
    const { id } = await start();
    await expectRefusal(service.reply(id, { as: fa.name, message: 'Follow up' }), 'forbidden');
    await expectRefusal(reply(id), 'busy');
    release();
    await finish(id);
    const message = 'Improve it.\n ';
    expect(await reply(id, message)).toMatchObject({ id, round: 2, status: 'running' });
    await finish(id);
    expect(fa.delegateCalls[1]).toMatchObject({ kind: 'followup', text: message, harnessSessionId: 'S1', originalTask: null });
    expect(store.listMessages(id)).toContainEqual(expect.objectContaining({ senderId: from.id, body: message }));
  });

  it('starts a fresh session with the original task after a round with no session', async () => {
    fa.delegateHandler = vi.fn().mockRejectedValueOnce(new AdapterError('crashed', 'failed')).mockResolvedValue(RESULT);
    const { id } = await start();
    expect((await finish(id)).status).toBe('failed');
    await reply(id);
    expect((await finish(id)).status).toBe('done');
    expect(fa.delegateCalls[1]).toMatchObject({ kind: 'followup', harnessSessionId: null, originalTask: TASK });
  });

  it('refuses replies while stopped, capped or locked by another delegation', async () => {
    const { id } = await start();
    await finish(id);
    stopped = true;
    await expectRefusal(reply(id), 'stopped');
    stopped = false;
    settings.dailyCap = 1;
    await expectRefusal(reply(id), 'capped');
    settings.dailyCap = 30;
    const release = holdAdapter();
    const other = await start();
    await expectRefusal(reply(id), 'busy');
    release();
    await finish(other.id);
  });

  it('validates the directory, target availability, and message again on reply', async () => {
    const { id } = await start();
    await finish(id);
    unavailable.add(fa.name);
    await expectRefusal(reply(id), 'unavailable');
    unavailable.clear();
    await expectRefusal(reply(id, '  '), 'bad_request');
    await expectRefusal(reply(id, 'x'.repeat(MAX_QUESTION + 1)), 'bad_request');
    await rm(root, { recursive: true });
    await expectRefusal(reply(id), 'bad_request');
  });

  it('refuses replies after cancellation', async () => {
    holdAdapter();
    const { id } = await start();
    await waitForAdapter();
    await service.cancel(id, null);
    await expectRefusal(reply(id), 'bad_request');
  });

  it('does not resume a session in a different repository after a symlink is retargeted', async () => {
    const alias = join(dir, 'alias');
    await symlink(root, alias);
    const { id } = await start({ cwd: alias });
    await finish(id);
    await unlink(alias);
    await symlink(await makeRepo('other'), alias);
    await expectRefusal(reply(id), 'bad_request');
  });
});

describe('round termination', () => {
  it('can finalize cancellation even when the snapshot is still pending', async () => {
    const snapshot = await gitOps.takeSnapshot(root);
    let release!: () => void;
    const pending = new Promise<gitOps.RepoSnapshot>((resolve) => { release = () => resolve(snapshot); });
    const takeSnapshot = vi.fn(() => pending);
    service = new DelegateService({ ...deps, git: { ...gitOps, takeSnapshot } });
    const { id } = await start();
    try {
      await vi.waitFor(() => expect(takeSnapshot).toHaveBeenCalledOnce());
      const cancelled = await Promise.race([
        service.cancel(id, null),
        new Promise((resolve) => setTimeout(() => resolve('still running'), 250)),
      ]);
      expect(cancelled).toMatchObject({ status: 'cancelled' });
      expectInvocation(id, 'interrupted');
      expect(fa.delegateCalls).toEqual([]);
    } finally {
      release();
    }
  });

  it('allows cancellation by the starter or the human, including a handler that ignores abort', async () => {
    holdAdapter();
    const { id } = await start();
    await waitForAdapter();
    await expectRefusal(service.cancel(id, fa.name), 'forbidden');
    const cancelled = await service.cancel(id, fb.name);
    expect(cancelled.status).toBe('cancelled');
    expect(fa.delegateCalls[0].signal.aborted).toBe(true);
    expect(store.listMessages(id).at(-1)?.body).toContain('已取消');
    expectInvocation(id, 'interrupted');
    expect(await service.cancel(id, fb.name)).toEqual(cancelled);
    const other = await start();
    expect((await service.cancel(other.id, null)).status).toBe('cancelled');
  });

  it('stopAll aborts unresponsive adapters and checks the stop flag on start', async () => {
    holdAdapter();
    const { id } = await start();
    await waitForAdapter();
    stopped = true;
    service.stopAll();
    expect((await finish(id)).status).toBe('cancelled');
    expect(fa.delegateCalls[0].signal.aborted).toBe(true);
    expectInvocation(id, 'interrupted');
    await expectRefusal(start(), 'stopped');
    stopped = false;
    const other = await start();
    await service.cancel(other.id, null);
  });

  it('times out a handler that ignores abort and reports its writes before releasing the lock', async () => {
    const snapshot = await gitOps.takeSnapshot(root);
    service = new DelegateService({ ...deps, git: { ...gitOps, takeSnapshot: async () => snapshot } });
    settings.timeoutMs = 50;
    fa.delegateHandler = async (req) => {
      await writeFile(join(req.cwd, 'partial.txt'), 'work');
      return new Promise(() => {});
    };
    const { id } = await start();
    const done = await finish(id);
    expect(done).toMatchObject({ status: 'timeout', report: { newUntracked: ['partial.txt'] } });
    expect(fa.delegateCalls[0].timeoutMs).toBe(5050);
    expect(fa.delegateCalls[0].signal.aborted).toBe(true);
    expectInvocation(id, 'timeout');
    fa.delegateHandler = async () => RESULT;
    settings.timeoutMs = 10_000;
    expect((await finish((await start()).id)).status).toBe('done');
  });

  it.each(['snapshot error', 'adapter error', 'empty message'])('ends the invocation and releases the lock on %s', async (failure) => {
    if (failure === 'snapshot error') {
      service = new DelegateService({
        ...deps, git: { ...gitOps, takeSnapshot: vi.fn(gitOps.takeSnapshot).mockRejectedValueOnce(new Error('snapshot broken')) },
      });
    }
    if (failure === 'adapter error') {
      fa.delegateHandler = async (req) => {
        await writeFile(join(req.cwd, 'partial.txt'), 'work');
        throw new AdapterError('crashed', 'adapter broken');
      };
    }
    if (failure === 'empty message') fa.delegateHandler = async () => ({ ...RESULT, text: ' ' });
    const { id } = await start();
    const done = await finish(id);
    expect(done.status).toBe('failed');
    expect(done.error).toBeTruthy();
    if (failure === 'adapter error') expect(done.report?.newUntracked).toEqual(['partial.txt']);
    if (failure === 'snapshot error') expect(fa.delegateCalls).toEqual([]);
    expectInvocation(id, 'error');
    fa.delegateHandler = async () => RESULT;
    expect((await finish((await start()).id)).status).toBe('done');
  });

  it('records a report error without skipping finalization', async () => {
    service = new DelegateService({
      ...deps, git: { ...gitOps, changeReport: vi.fn(gitOps.changeReport).mockRejectedValueOnce(new Error('report broken')) },
    });
    const { id } = await start();
    const done = await finish(id);
    expect(done).toMatchObject({ status: 'done', report: null, error: expect.stringContaining('report broken') });
    expectInvocation(id, 'replied');
    expect((await finish((await start()).id)).status).toBe('done');
  });

  it('reports git-state changes without changing a successful outcome', async () => {
    fa.delegateHandler = async (req) => {
      git(req.cwd, 'commit', '--allow-empty', '-qm', 'delegated commit');
      return RESULT;
    };
    const { id } = await start();
    const done = await finish(id);
    expect(done.status).toBe('done');
    expect(done.report?.gitStateChanged.length).toBeGreaterThan(0);
    expect(store.listMessages(id)).toContainEqual(expect.objectContaining({ kind: 'system', body: expect.stringMatching(/Git.*改变/) }));
  });

  it('marks a persisted running round and its invocation interrupted on startup', async () => {
    const conv = store.createDelegation({ fromId: from.id, toId: to.id, cwd: root, repoRoot: root, task: TASK, title: '委托' });
    store.startRound(conv.id, store.startInvocation(conv.id, to.id, 'delegate'));
    expect(service.markInterruptedOnStartup()).toBe(1);
    expect((await service.status(conv.id, 0)).status).toBe('interrupted');
    expect(store.listMessages(conv.id).at(-1)?.body).toContain('中断');
    expectInvocation(conv.id, 'interrupted');
    expect(service.markInterruptedOnStartup()).toBe(0);
  });
});

describe('finalization edge cases', () => {
  it('keeps a finished round done when cancel lands during the report phase', async () => {
    let reachedReport!: () => void;
    const inReport = new Promise<void>((resolve) => (reachedReport = resolve));
    let releaseReport!: () => void;
    const reportGate = new Promise<void>((resolve) => (releaseReport = resolve));
    service = new DelegateService({
      ...deps,
      git: {
        ...gitOps,
        changeReport: async (...args: Parameters<typeof gitOps.changeReport>) => {
          reachedReport();
          await reportGate;
          return gitOps.changeReport(...args);
        },
      },
    });
    const { id } = await start();
    await inReport;
    const cancelled = service.cancel(id, fb.name);
    releaseReport();
    await cancelled;
    const done = await finish(id);
    expect(done).toMatchObject({ status: 'done', summary: 'did it', error: null });
    expectInvocation(id, 'replied');
    fa.delegateHandler = async () => RESULT;
    expect((await service.reply(id, { as: fb.name, message: 'One more thing.' })).status).toBe('running');
  });

  it('marks the round failed and releases the repo when finalization throws', async () => {
    const finishRound = store.finishRound.bind(store);
    vi.spyOn(store, 'finishRound')
      .mockImplementationOnce(() => {
        throw new Error('database broken');
      })
      .mockImplementation(finishRound);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { id } = await start();
      const done = await finish(id);
      expect(done.status).toBe('failed');
      expect(done.error).toContain('database broken');
      expectInvocation(id, 'error');
      expect((await finish((await start()).id)).status).toBe('done');
    } finally {
      errors.mockRestore();
    }
  });
});
