import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CODEX_APP_BIN, codexDelegateArgs, resolveCodexCommand } from '../src/codex';
import { codexArgs, parseCodex, CodexAdapter, liveProcessCount } from '../src/index';
import type { DelegateRequest, InvokeRequest } from '../src/index';

const req: InvokeRequest = {
  conversationId: 'c',
  agentName: 'Codex',
  conversationTitle: 't',
  isGroup: false,
  harnessSessionId: null,
  newMessages: [],
  workdir: '/data/workspaces/codex',
  signal: new AbortController().signal,
  timeoutMs: 1000,
};

const OK = [
  '{"type":"thread.started","thread_id":"01a1c958-fbff-7b70-84bd-9647eb7f1ae4"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"thinking out loud"}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"pong"}}',
  '{"type":"turn.completed","usage":{"input_tokens":24088,"output_tokens":5}}',
].join('\n');

describe('codexArgs', () => {
  it('starts a read-only session in the workdir', () => {
    expect(codexArgs(req)).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins',
      '-s', 'read-only', '-C', '/data/workspaces/codex', '-',
    ]);
  });
  it('resumes with the sandbox set through config', () => {
    expect(codexArgs({ ...req, harnessSessionId: 'abc' })).toEqual([
      'exec', 'resume', '--json', '--skip-git-repo-check', '--ignore-user-config', '--disable', 'apps',
      '--disable', 'plugins', '-c', 'sandbox_mode="read-only"', 'abc', '-',
    ]);
  });
});

describe('parseCodex', () => {
  it('takes the thread id and the last agent message', () => {
    expect(parseCodex(OK, null)).toEqual({ text: 'pong', sessionId: '01a1c958-fbff-7b70-84bd-9647eb7f1ae4' });
  });
  it('falls back to the known session id when none is emitted', () => {
    const noThread = OK.split('\n').slice(1).join('\n');
    expect(parseCodex(noThread, 'known').sessionId).toBe('known');
  });
  it('throws when there is no agent message', () => {
    expect(() => parseCodex('{"type":"thread.started","thread_id":"x"}\n', null)).toThrow(/no agent message/);
  });
  it('throws when there is no session id at all', () => {
    expect(() => parseCodex('{"type":"item.completed","item":{"type":"agent_message","text":"x"}}', null)).toThrow(
      /no session id/,
    );
  });
});

describe('CodexAdapter', () => {
  it('has stable identity', () => {
    const a = new CodexAdapter();
    expect(a.name).toBe('codex');
    expect(a.displayName).toBe('Codex');
  });

  it('picks up a default command that only becomes available after startup', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'agentchat-codex-late-')));
    try {
      const stub = join(dir, 'codex');
      await writeFile(stub, '#!/bin/sh\necho codex-cli 0.0.0\n', { mode: 0o755 });
      // Not installed when the adapter is built, installed by the time the hub checks again.
      const resolveDefault = vi.fn().mockReturnValueOnce('codex-not-installed-yet').mockReturnValue(stub);
      const adapter = new CodexAdapter(undefined, resolveDefault);
      await expect(adapter.check()).resolves.toEqual({ ok: true });
      expect(resolveDefault).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('never re-resolves an explicitly given command', async () => {
    const resolveDefault = vi.fn(() => '/should/not/be/used');
    const result = await new CodexAdapter('codex-explicit-missing', resolveDefault).check();
    expect(result.ok).toBe(false);
    expect(resolveDefault).not.toHaveBeenCalled();
  });

  it('explains where to find Codex when the command is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentchat-codex-'));
    try {
      const result = await new CodexAdapter(join(dir, 'codex')).check();
      expect(result).toMatchObject({ ok: false });
      if (!result.ok) {
        expect(result.reason).toContain('PATH');
        expect(result.reason).toContain(CODEX_APP_BIN);
        expect(result.reason).toContain('AGENTCHAT_CODEX_BIN');
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe('resolveCodexCommand', () => {
  const binDir = join(tmpdir(), 'agentchat-bin');

  it('honors an explicit override even when it is not executable', () => {
    const override = join(binDir, 'custom-codex');
    expect(resolveCodexCommand({ env: { AGENTCHAT_CODEX_BIN: override }, isExecutable: () => false })).toBe(override);
  });

  it('prefers a command on PATH to the app bundle', () => {
    const executable = [join(binDir, 'codex'), CODEX_APP_BIN];
    expect(resolveCodexCommand({ env: { PATH: `:${binDir}:` }, isExecutable: (path) => executable.includes(path) })).toBe('codex');
  });

  it('falls back to the app bundle if the command is absent from PATH', () => {
    expect(resolveCodexCommand({ env: { PATH: binDir }, isExecutable: (path) => path === CODEX_APP_BIN })).toBe(CODEX_APP_BIN);
  });

  it('defaults to the command name if neither can be found', () => {
    expect(resolveCodexCommand({ env: {}, isExecutable: () => false })).toBe('codex');
  });
});

describe('codexDelegateArgs', () => {
  const cwd = join(tmpdir(), 'delegate-repo');

  it('starts with automatic review and the requested working directory', () => {
    const args = codexDelegateArgs({ cwd, harnessSessionId: null });
    expect(args).toEqual([
      'exec', '--json', '--approve-for-me', '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins',
      '-c', 'sandbox_mode="workspace-write"', '-C', cwd, '-',
    ]);
    expect(args).not.toContainEqual(expect.stringMatching(/dangerously|danger-full-access|yolo/));
  });

  it('resumes with equivalent sandbox and review settings through config', () => {
    const args = codexDelegateArgs({ cwd, harnessSessionId: 'T1' });
    expect(args).toEqual([
      'exec', 'resume', '--json', '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins',
      '-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"',
      '-c', 'approvals_reviewer="auto_review"', 'T1', '-',
    ]);
    expect(args).not.toContainEqual(expect.stringMatching(/dangerously|danger-full-access|yolo/));
  });
});

describe('CodexAdapter.delegate', () => {
  function request(cwd: string, signal = new AbortController().signal): DelegateRequest {
    return { kind: 'task', callerName: 'Caller', text: 'Update the tests.', originalTask: null, cwd, harnessSessionId: null, signal, timeoutMs: 4000 };
  }

  async function outputStub(path: string, output: string, code = 0) {
    await writeFile(path, [
      '#!/bin/sh', "cat <<'JSONL'", output, 'JSONL', 'printf "stub diagnostic\\n" >&2', `exit ${code}`, '',
    ].join('\n'), { mode: 0o755 });
  }

  it.each([null, 'T1'])('runs the CLI stub with session %s', async (harnessSessionId) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'agentchat-delegate-stub-')));
    try {
      const cwd = join(dir, 'repo');
      await mkdir(cwd);
      const stub = join(dir, 'stub');
      await writeFile(stub, [
        '#!/bin/sh',
        'set -e',
        'dir="${0%/*}"',
        'pwd -P > "$dir/cwd"',
        'printf "%s\n" "$AGENTCHAT_INVOCATION" > "$dir/invocation"',
        'printf "%s\n" "$@" > "$dir/args"',
        'cat > "$dir/prompt"',
        "cat <<'JSONL'",
        OK,
        'JSONL',
        '',
      ].join('\n'), { mode: 0o755 });
      const req: DelegateRequest = {
        kind: harnessSessionId === null ? 'task' : 'followup',
        callerName: 'Caller',
        text: 'Update the tests.',
        originalTask: null,
        cwd,
        harnessSessionId,
        signal: new AbortController().signal,
        timeoutMs: 4000,
      };
      await expect(new CodexAdapter(stub).delegate(req)).resolves.toEqual({
        text: 'pong', harnessSessionId: '01a1c958-fbff-7b70-84bd-9647eb7f1ae4',
      });
      expect(await readFile(join(dir, 'cwd'), 'utf8')).toBe(cwd + '\n');
      expect(await readFile(join(dir, 'invocation'), 'utf8')).toBe('1\n');
      expect((await readFile(join(dir, 'args'), 'utf8')).trimEnd().split('\n')).toEqual(codexDelegateArgs(req));
      expect(await readFile(join(dir, 'prompt'), 'utf8')).toContain(req.text);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('treats a failed process with an intermediate agent message as a crash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentchat-delegate-crash-'));
    try {
      const stub = join(dir, 'stub');
      await outputStub(stub, OK.split('\n').slice(0, 3).join('\n'), 1);
      await expect(new CodexAdapter(stub).delegate(request(dir))).rejects.toMatchObject({
        code: 'crashed', message: expect.stringContaining('stub diagnostic'),
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('pins a discovered command before starting it in the delegated directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentchat-delegate-path-'));
    try {
      const first = join(dir, 'first');
      const second = join(dir, 'second');
      await mkdir(first);
      await mkdir(second);
      const name = 'agentchat-cli-stub';
      await outputStub(join(first, name), OK);
      await outputStub(join(second, name), OK.replace('"pong"', '"different CLI"'));
      const path = process.env.PATH;
      vi.stubEnv('PATH', [first, path].join(delimiter));
      const adapter = new CodexAdapter(name);
      vi.stubEnv('PATH', [second, path].join(delimiter));
      expect((await adapter.delegate(request(dir))).text).toBe('pong');
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true });
    }
  });

  it('does not let a cancelled write-capable stub continue writing during shutdown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentchat-delegate-abort-'));
    const ctl = new AbortController();
    const originalCount = liveProcessCount();
    try {
      const stub = join(dir, 'stub');
      await writeFile(stub, [
        '#!/bin/sh',
        "trap 'printf late > late.txt; exit 0' TERM",
        'printf ready > ready.txt',
        'while :; do sleep 1; done',
        '',
      ].join('\n'), { mode: 0o755 });
      const running = new CodexAdapter(stub).delegate(request(dir, ctl.signal));
      const outcome = expect(running).rejects.toMatchObject({ code: 'aborted' });
      try {
        await vi.waitFor(async () => expect(await readFile(join(dir, 'ready.txt'), 'utf8')).toBe('ready'));
      } finally {
        ctl.abort();
        await outcome;
      }
      await vi.waitFor(() => expect(liveProcessCount()).toBe(originalCount));
      await expect(readFile(join(dir, 'late.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
