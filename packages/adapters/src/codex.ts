import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { checkCommand, completeCli, INVOCATION_ENV, invokeCli, jsonLines } from './cli';
import { buildDelegatePrompt, buildPrompt } from './prompt';
import { runProcess } from './runProcess';
import { AdapterError } from './types';
import type { AgentAdapter, ArgsRequest, Availability, CompleteRequest, DelegateRequest, DelegateResult, InvokeRequest, InvokeResult } from './types';

// Together these three flags stop Codex loading the user's MCP servers, apps and plugins.
const NO_USER_MCP = ['--ignore-user-config', '--disable', 'apps', '--disable', 'plugins'];

export const CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

function canExecute(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function commandOnPath(name: string, env: NodeJS.ProcessEnv, isExecutable = canExecute): string | undefined {
  const dirs = (env.PATH ?? '').split(':').filter(Boolean);
  return dirs.map((dir) => join(dir, name)).find(isExecutable);
}

/** An absolute path for `cmd` when it can be found, so a later cwd change cannot change which binary runs. */
function pinCommand(cmd: string): string {
  const executable = cmd.includes(sep) ? cmd : commandOnPath(cmd, process.env);
  return executable ? resolve(executable) : cmd;
}

export function resolveCodexCommand({ env = process.env, isExecutable = canExecute }: {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (path: string) => boolean;
} = {}): string {
  if (env.AGENTCHAT_CODEX_BIN !== undefined) return env.AGENTCHAT_CODEX_BIN;
  if (commandOnPath('codex', env, isExecutable)) return 'codex';
  return isExecutable(CODEX_APP_BIN) ? CODEX_APP_BIN : 'codex';
}

export function codexArgs(req: ArgsRequest): string[] {
  if (req.harnessSessionId) {
    return [
      'exec', 'resume', '--json', '--skip-git-repo-check', ...NO_USER_MCP, '-c', 'sandbox_mode="read-only"',
      req.harnessSessionId, '-',
    ];
  }
  return ['exec', '--json', '--skip-git-repo-check', ...NO_USER_MCP, '-s', 'read-only', '-C', req.workdir, '-'];
}

export function codexDelegateArgs(req: Pick<DelegateRequest, 'cwd' | 'harnessSessionId'>): string[] {
  if (req.harnessSessionId === null) {
    // --approve-for-me already selects workspace-write; the -c pins it against a project-level config too.
    return ['exec', '--json', '--approve-for-me', ...NO_USER_MCP, '-c', 'sandbox_mode="workspace-write"', '-C', req.cwd, '-'];
  }
  return [
    'exec', 'resume', '--json', ...NO_USER_MCP,
    '-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"',
    '-c', 'approvals_reviewer="auto_review"', req.harnessSessionId, '-',
  ];
}

export function parseCodex(stdout: string, fallbackSessionId: string | null): { text: string; sessionId: string } {
  let sessionId = fallbackSessionId;
  let text = '';
  for (const e of jsonLines(stdout)) {
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') sessionId = e.thread_id;
    if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
      text = e.item.text;
    }
  }
  if (!text) throw new Error('no agent message in codex output');
  if (!sessionId) throw new Error('no session id in codex output');
  return { text, sessionId };
}

export class CodexAdapter implements AgentAdapter {
  readonly name = 'codex';
  readonly displayName = 'Codex';
  readonly defaultBio = 'OpenAI 的编程 agent，擅长读代码、定位问题和给出具体实现方案。';

  private cmd: string;
  private readonly explicit: boolean;

  /** With no `cmd`, the default command is resolved now and again later while it is still not found. */
  constructor(cmd?: string, private readonly resolveDefault: () => string = () => resolveCodexCommand()) {
    this.explicit = cmd !== undefined;
    this.cmd = pinCommand(cmd ?? resolveDefault());
  }

  /** Codex installed after the hub started is picked up, so check() and delegate() agree on the command. */
  private command(): string {
    if (!this.explicit && !isAbsolute(this.cmd)) this.cmd = pinCommand(this.resolveDefault());
    return this.cmd;
  }

  async check(): Promise<Availability> {
    const result = await checkCommand(this.command(), 'Codex');
    if (result.ok) return result;
    return {
      ok: false,
      reason: `${result.reason}。已检查 PATH 和 ChatGPT.app 内的 ${CODEX_APP_BIN}；可用 AGENTCHAT_CODEX_BIN 指定命令。`,
    };
  }

  invoke(req: InvokeRequest): Promise<InvokeResult> {
    return invokeCli({ cmd: this.command(), args: codexArgs(req), stdin: buildPrompt(req) }, req, parseCodex);
  }

  complete(req: CompleteRequest): Promise<string> {
    const args = codexArgs({ workdir: req.workdir, harnessSessionId: null });
    return completeCli({ cmd: this.command(), args, stdin: req.prompt }, req, parseCodex);
  }

  async delegate(req: DelegateRequest): Promise<DelegateResult> {
    const cmd = this.command();
    if (!isAbsolute(cmd)) throw new AdapterError('unavailable', `未找到 Codex 的命令 ${cmd}`);
    const result = await runProcess({
      cmd,
      args: codexDelegateArgs(req),
      stdin: buildDelegatePrompt(req),
      cwd: req.cwd,
      signal: req.signal,
      timeoutMs: req.timeoutMs,
      env: { ...process.env, ...INVOCATION_ENV },
      killImmediately: true,
    });
    try {
      if (result.code !== 0) throw new Error('Codex did not exit successfully');
      const { text, sessionId } = parseCodex(result.stdout, req.harnessSessionId);
      return { text, harnessSessionId: sessionId };
    } catch (err) {
      throw new AdapterError('crashed', `${(err as Error).message}; exit ${result.code}; ${result.stderr.slice(-500).trim()}`);
    }
  }
}
