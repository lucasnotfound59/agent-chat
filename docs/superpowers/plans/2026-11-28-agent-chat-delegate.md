# Agent Chat `delegate` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Executor note:** this plan is executed by headless Codex (`codex exec`) in this repository, on branch
> `feat/delegate`. Work through the tasks in order and commit after each task. Do not push, merge, rebase, or switch
> branches. If a step cannot be done inside your sandbox (for example, Playwright cannot launch a browser), do not
> work around it: write what failed in your final summary and continue with the next step.

**Goal:** Let any agent registered with the agent-chat MCP server hand a coding task to Codex. Codex edits the
caller's project directory headlessly, and every delegation is visible and cancellable in the web UI.

**Architecture:**
- MCP tools (`delegate_start`, `delegate_status`, `delegate_reply`, `delegate_cancel`) call new hub HTTP routes.
- A hub `DelegateService` validates the request, locks the repository, snapshots git state, runs the target
  adapter's new `delegate()` method in the background, builds a change report, and stores everything as a
  conversation of kind `'delegate'`. Updates reach the web UI over the existing websocket.
- Two prerequisites come first:
  - the MCP server works out who is calling without `--as`;
  - the Codex adapter finds the CLI inside ChatGPT.app.

**Tech Stack:** TypeScript (npm workspaces), Fastify 5, `node:sqlite`, vitest 2, React 18 + Vite, Playwright,
`@modelcontextprotocol/sdk`, `zod`.

**Spec:** `docs/superpowers/specs/2026-11-28-agent-chat-delegate-design.md` (read it first; this plan argues from it).

## Global Constraints

- **No new dependencies.** Existing versions are pinned exact; do not change them.
- **Tests must never run real agent CLIs, the real network, or the real keychain.** `test/guard.ts` (applied to every
  vitest project) gives a temp HOME and shims `codex`, `claude`, `opencode`, `dsh`, `security`, `open`.
  - Real `git` in temp directories is allowed.
  - The temp HOME has no git identity, so test commits pass `-c user.name=t -c user.email=t@example.com`.
- **Every prompt or tool description sent to an agent is English.** Hub UI text and hub error messages stay Chinese,
  matching the existing code.
- **No personal details in tracked files:** no home paths, usernames, or e-mail addresses in code, tests, fixtures
  or docs.
  - The only absolute path allowed is the system app path
    `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`.
  - Tests build paths from `mkdtemp`/`tmpdir()`.
- **Codex invocation is never given** `--dangerously-bypass-approvals-and-sandbox`, `danger-full-access`, or
  `--yolo`.
- Delegate MCP tools are disabled when `AGENTCHAT_INVOCATION=1` (no recursion). The hub itself never runs with
  that variable.
- Every delegate tool call must return within 45 s. Status long-poll waits are capped at 40 s.
- Defaults:
  - `delegateDailyCap` = 30 rounds per local day, across all delegations;
  - `delegateTimeoutMs` = 1 800 000 (30 min);
  - untracked-file hashing cap = 2000 files or 50 MB.
- **Commit messages** use Conventional Commits (`feat(scope): …`, `test: …`, `docs: …`), imperative, at most 72
  characters, one logical change per commit.
- **Do not silence errors or checkers** (`@ts-ignore`, empty `catch`). Do not skip or weaken tests.
- **Verification commands:**
  - `npm test`: all vitest projects.
  - `npm run typecheck`.
  - `npm run e2e`: Playwright.
  - `guard check`: if the `guard` command exists.

## Review Focus

1. **Repository with no commits yet** (unborn `HEAD`). The snapshot must still work: `base` falls back to git's
   empty tree, computed with `git hash-object -t tree /dev/null`, and the report lists every file. Test in Task 4.
2. **No git identity configured** (as in the test HOME and on fresh machines). `git stash create` must not fail:
   the hub passes `-c user.name=AgentChat -c user.email=agentchat@localhost` for that one command. Test in Task 4.
3. **The same repository reached through two paths** (a symlink, or macOS `/tmp` → `/private/tmp`). The lock is
   keyed by `realpath` of the repository root, so the second start is refused as busy. Test in Task 6.
4. **File names with spaces, unicode or newlines.** All git listings use `-z` and are parsed on NUL. Test in Task 4.
5. **Every failure path releases the repository lock and ends the invocation**: snapshot failure, adapter throw,
   timeout, cancel, global stop, missing final message. This holds even when the adapter ignores its abort signal.
   Test in Task 6.

---

### Task 1: MCP caller identification

**Files:**
- Create: `packages/mcp/src/identify.ts`
- Modify: `packages/mcp/src/entry.ts`, `packages/mcp/src/server.ts`, `packages/mcp/src/hubClient.ts`
- Test: `packages/mcp/test/identify.test.ts` (new), `packages/mcp/test/server.test.ts`,
  `packages/mcp/test/hubClient.test.ts`

**Interfaces:**
- Produces:
  - `identifyClient(clientName: string | undefined): string | null`
  - `resolveCaller(o: { argAs: string | null; envAs: string | undefined; clientName: string | undefined }): { as: string | null; source: 'arg' | 'env' | 'client' | 'unknown' }`
  - `unknownCallerMessage(clientName: string | undefined): string`
  - `HubClient` methods now take the caller explicitly:
    - `ask(as: string, to: string, question: string, signal?: AbortSignal)`
    - `listMembers(signal?)` is unchanged.
  - `createHubClient` no longer takes `as`.
  - `buildMcpServer(opts: { as: string | null; asSource: 'arg' | 'env' | null; client: HubClient; invokedByHub: boolean })`:
    `as` is the `--as`/env value, and `null` means identify from `clientInfo`. `asSource` is only used for the
    stderr line.

- [ ] **Step 1: Write failing tests** in `packages/mcp/test/identify.test.ts`:
  - `identifyClient('codex-mcp-client')` → `'codex'`
  - `identifyClient('opencode')` → `'opencode'`
  - `identifyClient('claude-code')` → `'claude'`
  - `identifyClient('dsh-mcp-client')` → `'dsh'`
  - `identifyClient('Claude-Code/2.1')` → `'claude'` (case-insensitive)
  - `identifyClient('claude-ai')` → `null`
  - `identifyClient('hermes')` → `null`
  - `identifyClient(undefined)` → `null`
  - `identifyClient('opencode-codex-bridge')` → `null` (two patterns match, so it is ambiguous)
  - `resolveCaller({argAs:'dsh', envAs:'codex', clientName:'opencode'})` → `{as:'dsh', source:'arg'}`
  - `resolveCaller({argAs:null, envAs:'codex', clientName:'opencode'})` → `{as:'codex', source:'env'}`
  - `resolveCaller({argAs:null, envAs:undefined, clientName:'opencode'})` → `{as:'opencode', source:'client'}`
  - `resolveCaller({argAs:null, envAs:'', clientName:'x'})` → `{as:null, source:'unknown'}`
  - `unknownCallerMessage('hermes')` contains `"hermes"` and `--as`.

- [ ] **Step 2: Run** `npx vitest run packages/mcp/test/identify.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement `packages/mcp/src/identify.ts`.**
  - Patterns, tested against the lowercased name, and exactly one must match:
    - `/opencode/` → `opencode`
    - `/codex/` → `codex`
    - `/^claude-code/` → `claude`
    - `/^dsh/` → `dsh`
  - Note that `opencode` does not contain `codex`, so ordinary OpenCode names are not ambiguous.
  - Message text:
    `Agent Chat could not tell which agent is calling (MCP client "<name or unknown>"). Add "--as <adapter>" (codex, claude, opencode or dsh) to this agent's agent-chat MCP server entry, then restart the agent.`

- [ ] **Step 4: Run** the test again. Expected: PASS.

- [ ] **Step 5: Change `HubClient`/`createHubClient`** so that `as` is a parameter of `ask` (sent in the body as
  today) instead of a factory option.
  - Update every `createHubClient({... as: 'codex' ...})` in `hubClient.test.ts` and `server.test.ts`, and call
    `ask('codex', …)` instead.
  - The `fakeClient` helper in `server.test.ts` must change its `ask` to `async (as, to, q)` and record
    `[as, to, q]`. Update the existing assertions on `asked` to match.
  - Add an opencode member (`adapter: 'opencode'`) to the `members` fixture there.

- [ ] **Step 6: Update `server.ts` and `entry.ts`.**
  - **`server.ts`:** the caller is
    `() => opts.as ?? identifyClient(server.server.getClientVersion()?.name)`.
    - `list_members` filters out the caller only when it is known.
    - `ask` returns `fail(new Error(unknownCallerMessage(name)))` when it is unknown.
    - Set `server.server.oninitialized` to write one stderr line:
      `agent-chat mcp: caller <as> (from <source>)` or `agent-chat mcp: caller unknown (client "<name>")`.
  - **`entry.ts`:** `--as` becomes optional, so drop the usage exit. Call
    `resolveCaller({argAs, envAs: env.AGENTCHAT_AS, clientName: undefined})`. Pass its `.as` as `opts.as` (it is
    non-null only for arg/env), and its source (`'arg'`/`'env'`, or `null` when unknown) as `opts.asSource`.

- [ ] **Step 7: Add server tests** to `packages/mcp/test/server.test.ts`. Each connects an SDK `Client` with a
  chosen `name` to a server built with `as: null`:
  - `name: 'opencode'`: `list_members` hides the member whose adapter is `opencode`, and `ask` sends `as: 'opencode'`.
  - `name: 'hermes'`: `ask` returns `isError` with text containing `--as`, and the fake client's `ask` is never
    called. `list_members` shows every agent.
  - `as: 'dsh'` with `name: 'opencode'`: `ask` sends `as: 'dsh'`.
  - The existing `main.ts process` test that expects exit 2 without `--as` is rewritten:
    - spawn `test/fixtures/main-with-test-token.ts` (never the real `src/main.ts`, whose token comes from the
      keychain) without `--as`;
    - connect an SDK client named `opencode`, and assert that `tools/list` returns the tools;
    - close the client so the process exits.

- [ ] **Step 8: Run** `npx vitest run --project mcp`. Expected: all PASS.

- [ ] **Step 9: Commit**: `feat(mcp): identify the calling agent without --as`.

### Task 2: Codex CLI discovery

**Files:**
- Modify: `packages/adapters/src/codex.ts`, `test/guard.ts`
- Test: `packages/adapters/test/codex.test.ts`

**Interfaces:**
- Produces:
  - `CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'`
  - `resolveCodexCommand(o?: { env?: NodeJS.ProcessEnv; isExecutable?: (path: string) => boolean }): string`
  - The `CodexAdapter` constructor default becomes `resolveCodexCommand()`.

- [ ] **Step 1: Write failing tests** with an injected `isExecutable`:
  - `AGENTCHAT_CODEX_BIN` set → returned as-is, even if not executable.
  - `PATH` containing a dir where `<dir>/codex` is executable → `'codex'`.
  - not on `PATH`, `CODEX_APP_BIN` executable → `CODEX_APP_BIN`.
  - nothing found → `'codex'`.
  - `new CodexAdapter('/nonexistent/codex').check()` gives a reason that mentions both `PATH` and the ChatGPT.app
    location (spec §7.9).
- [ ] **Step 2: Run** `npx vitest run packages/adapters/test/codex.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The default `isExecutable` uses `accessSync(path, constants.X_OK)` inside `try`/`catch` → boolean.
  - Split `PATH` on `:` and skip empty entries.
  - `CodexAdapter.check()` keeps `checkCommand`. When that is not ok, append to the reason (in Chinese, like the
    existing text) that it looked on `PATH` and at `CODEX_APP_BIN`, and that `AGENTCHAT_CODEX_BIN` can point at
    the CLI.
  - In `test/guard.ts`, add `delete process.env.AGENTCHAT_CODEX_BIN` and `delete process.env.AGENTCHAT_AS` next to
    the existing environment setup. This strengthens the guard: a developer's exported override must never let a
    test reach the real Codex. It does not weaken it.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(adapters): find the Codex CLI inside ChatGPT.app`.

### Task 3: Adapter `delegate()` capability

**Files:**
- Modify: `packages/adapters/src/types.ts`, `packages/adapters/src/prompt.ts`, `packages/adapters/src/codex.ts`,
  `packages/adapters/src/fake.ts`
- Test: `packages/adapters/test/codex.test.ts`, `packages/adapters/test/prompt.test.ts`

**Interfaces:**
- Produces (in `types.ts`):

```ts
export interface DelegateRequest {
  kind: 'task' | 'followup';   // first round of a delegation, or a later round
  callerName: string;          // display name of the calling agent
  text: string;                // this round's task or follow-up, verbatim
  originalTask: string | null; // non-null only for a fresh session after a cut-off first round
  cwd: string;                 // absolute directory Codex works in
  harnessSessionId: string | null; // null = start a fresh session
  signal: AbortSignal;
  timeoutMs: number;
}
export interface DelegateResult { text: string; harnessSessionId: string }
// AgentAdapter gains an optional member:
delegate?(req: DelegateRequest): Promise<DelegateResult>;
```

- Also produced:
  - `buildDelegatePrompt(req: DelegateRequest): string` (in `prompt.ts`)
  - `codexDelegateArgs(req: Pick<DelegateRequest, 'cwd' | 'harnessSessionId'>): string[]` (in `codex.ts`)
  - `FakeAdapter.delegateHandler?: (req: DelegateRequest) => Promise<DelegateResult>` and
    `FakeAdapter.delegateCalls: DelegateRequest[]`. `FakeAdapter.delegate` exists only when `delegateHandler` is
    set. Implement it as a method that throws `AdapterError('unavailable', …)` when no handler is set, plus a
    getter `canDelegate`.
  - The hub treats an adapter as delegate-capable when
    `typeof a.delegate === 'function' && (!('canDelegate' in a) || a.canDelegate)`.

- [ ] **Step 1: Write failing tests.**
  - `codexDelegateArgs({cwd:'/r', harnessSessionId:null})` equals
    `['exec','--json','--approve-for-me','--ignore-user-config','--disable','apps','--disable','plugins','-c','sandbox_mode="workspace-write"','-C','/r','-']`.
  - `codexDelegateArgs({cwd:'/r', harnessSessionId:'T1'})` equals
    `['exec','resume','--json','--ignore-user-config','--disable','apps','--disable','plugins','-c','sandbox_mode="workspace-write"','-c','approval_policy="on-request"','-c','approvals_reviewer="auto_review"','T1','-']`.
  - Neither result contains a string that includes `dangerously`, `danger-full-access` or `yolo`.
  - `buildDelegatePrompt` output:
    - contains the caller name, the verbatim task, `Do not commit`, `push`, `branch`, and `summary`;
    - contains no CJK characters (`/[　-鿿]/` does not match the framing, which you check by passing an
      ASCII task);
    - with `originalTask: 'T0'`, contains `T0` and the sentence about an earlier attempt being cut off.
  - **The `CodexAdapter.delegate` test** must not use the guard's `codex` shim: it exits 97 and makes the guard
    fail the run.
    - Write an executable stub script into a `mkdtemp` dir. It records `pwd`, `$AGENTCHAT_INVOCATION`, its
      arguments and stdin into files next to itself, and prints the JSONL used by the existing `parseCodex` tests.
    - Construct the adapter with `new CodexAdapter(stubPath)`.
    - Assert that the recorded cwd is `req.cwd`, `AGENTCHAT_INVOCATION` is `1`, the arguments equal
      `codexDelegateArgs(req)`, and the returned text and thread id come from the output.
- [ ] **Step 2: Run** `npx vitest run --project others packages/adapters`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **`buildDelegatePrompt`:** English only. Lines:
    - `[Agent Chat] Agent "<callerName>" has delegated a coding task to you through Agent Chat.`
    - Work directly in the current directory, which is a git repository.
    - Do not commit, push, create or switch branches, or rewrite git history; leave all changes uncommitted for the
      caller to review.
    - Run the project's relevant tests or checks when practical.
    - Finish with a concise summary: what you changed, how you verified it, and anything left undone.
    - When `originalTask` is set: `An earlier attempt at this task was cut off before it finished; the working tree may contain partial changes from it.` followed by `Original task:` and the task.
    - Then `Task:` when `kind === 'task'`, or `Follow-up from <callerName>:` when `kind === 'followup'`, followed
      by `text`.
  - **`CodexAdapter.delegate`:** `runProcess({cmd, args: codexDelegateArgs(req), stdin: buildDelegatePrompt(req), cwd: req.cwd, signal, timeoutMs, env: {...process.env, ...INVOCATION_ENV}})`.
    Then `parseCodex(stdout, req.harnessSessionId)`. A parse error becomes
    `AdapterError('crashed', …)` with the last 500 chars of stderr, as `invokeCli` does.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(adapters): add a write-capable delegate run for Codex`.

### Task 4: Hub git snapshot and change report

**Files:**
- Create: `packages/hub/src/git.ts`
- Test: `packages/hub/test/git.test.ts`

**Interfaces:**
- Produces:

```ts
export async function emptyTree(root: string): Promise<string>; // `git hash-object -t tree /dev/null` (works for SHA-1 and SHA-256 repos)
export interface RepoSnapshot {
  base: string;                              // stash-create commit, HEAD, or emptyTree(root)
  untracked: Record<string, string | null>;  // path -> sha1 of content; null when not hashed or not a regular file
  untrackedHashed: boolean;                  // false when the 2000-file / 50 MB cap was hit
  head: string | null;                       // null for an unborn HEAD
  branch: string;                            // `git symbolic-ref -q HEAD` output, '' when detached
  refs: string;                              // `git for-each-ref --format=%(refname) %(objectname) refs/heads refs/tags`
}
export interface ChangeReport {
  diffStat: string;
  files: { status: string; path: string }[]; // from `git diff --no-renames --name-status -z <base>`
  newUntracked: string[];
  changedUntracked: string[];                // pre-existing untracked files edited or deleted
  untrackedChecked: boolean;                 // = snapshot.untrackedHashed
  gitStateChanged: string[];                 // human-readable English lines; [] when HEAD, branch and refs are unchanged
}
export async function repoRootOf(cwd: string): Promise<string | null>; // realpath of `git rev-parse --show-toplevel`, null if not a work tree
export async function takeSnapshot(root: string): Promise<RepoSnapshot>;
export async function changeReport(root: string, snap: RepoSnapshot): Promise<ChangeReport>;
```

- [ ] **Step 1: Write failing tests** in `packages/hub/test/git.test.ts`. Each makes a fresh repo under
  `mkdtemp(tmpdir())`, with commits made using `-c user.name=t -c user.email=t@example.com`.
  - `repoRootOf(sub)` returns the realpath of the repo root for a subdirectory, and `null` for a non-repo temp dir.
  - **Clean tree:** snapshot, then modify a tracked file and add `new file.txt`. The report has that tracked file
    with status `M` and `newUntracked = ['new file.txt']`; `diffStat` mentions the tracked file.
  - **Dirty tree:** a tracked file is modified before the snapshot. After the snapshot, a different tracked file is
    modified. The report lists only the second file.
  - **Pre-existing untracked file:** `notes.txt` exists before the snapshot. Editing it gives
    `changedUntracked = ['notes.txt']`; deleting it does too.
  - **Unborn repo** (Review Focus 1): snapshot gives `base === await emptyTree(root)` and `head === null`. After
    adding a file the report lists it.
  - **Rename:** `git mv a.txt b.txt` after the snapshot gives `files` containing `{status:'D', path:'a.txt'}` and
    `{status:'A', path:'b.txt'}`.
  - **Nested repo:** an untracked nested git repo (`nested/` containing its own `.git`) exists before the snapshot.
    The snapshot succeeds and stores `null` for it.
  - **Staged pre-existing untracked file:** `notes.txt` is untracked before the snapshot, then
    `git add notes.txt`. It appears in `files` as `A` and **not** in `changedUntracked`.
  - **No identity** (Review Focus 2): with `HOME` pointing at an empty temp dir and `GIT_CONFIG_NOSYSTEM=1`, a
    dirty-tree snapshot still succeeds.
  - **Odd names** (Review Focus 4): `a b.txt`, `ü.txt`, and a name containing `\n` all appear correctly.
  - **Git state:** a commit after the snapshot, `git switch -c other`, and `git tag t1` each produce a non-empty
    `gitStateChanged`.
  - **Cap:** with the cap lowered through an exported `setUntrackedHashLimits({maxFiles: 2, maxBytes: 1e9})` test
    hook, 3 untracked files give `untrackedHashed === false`, all values `null`, and `untrackedChecked === false`.
- [ ] **Step 2: Run** `npx vitest run packages/hub/test/git.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `execFile('git', ['-C', root, ...])` (promisified) and env
  `{...process.env, GIT_OPTIONAL_LOCKS: '0'}`.
  - `base`:
    - with an unborn `HEAD`, it is always `emptyTree(root)`;
    - otherwise run `git -c user.name=AgentChat -c user.email=agentchat@localhost stash create`; empty output
      means `HEAD`.
  - Untracked files come from `git ls-files -z --others --exclude-standard`.
    - `lstat` each entry, and hash only regular files, with `createHash('sha1')` over the contents, one file at a
      time.
    - Directories (such as nested repos) and symlinks get `null`.
  - Diffs: `git diff --no-renames --stat <base>` and `git diff --no-renames --name-status -z <base>`.
  - `changedUntracked` excludes any path that also appears in `files`.
  - Ignored files are out of scope.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(hub): snapshot a repo and report changes since`.

### Task 5: Delegate storage and conversation-kind guards

**Files:**
- Modify: `packages/hub/src/types.ts`, `packages/hub/src/store.ts`, `packages/hub/src/scheduler.ts`,
  `packages/hub/src/server.ts` (messages route only), `packages/hub/src/config.ts`, `packages/web/src/types.ts`
  (the `RetryRefusal` and `Conversation.kind` unions only),
  `packages/web/src/components/InvocationHistoryDialog.tsx` (label maps only)
- Test: `packages/hub/test/store.test.ts`, `packages/hub/test/scheduler.test.ts`, `packages/hub/test/server.test.ts`,
  `packages/hub/test/config.test.ts`

**Interfaces:**
- Produces:

```ts
// types.ts
export type DelegateStatus = 'running' | 'done' | 'failed' | 'timeout' | 'cancelled' | 'interrupted';
export interface DelegateSummary { fromId: string; toId: string; cwd: string; status: DelegateStatus; round: number }
// Conversation.kind gains 'delegate'; Conversation gains `delegate?: DelegateSummary` (present only for that kind).
export interface DelegateRound {
  id: string; conversationId: string; n: number; invocationId: string; status: DelegateStatus;
  snapshot: RepoSnapshot | null; startedAt: number; endedAt: number | null;
  summary: string | null; report: ChangeReport | null; error: string | null;
}
export interface Delegation { conversationId: string; fromId: string; toId: string; cwd: string; repoRoot: string; task: string; createdAt: number }
```

- Store methods:
  - `createDelegation(input: { fromId; toId; cwd; repoRoot; task; title }): Conversation` creates a conversation of
    kind `'delegate'` with members `[fromId, toId]` and a `delegations` row.
  - `getDelegation(conversationId): Delegation | null`
  - `startRound(conversationId, invocationId): DelegateRound` (`n` = previous + 1, status `running`)
  - `setRoundSnapshot(roundId, snap: RepoSnapshot)`
  - `finishRound(roundId, patch: { status: DelegateStatus; summary?; report?; error? })`
  - `latestRound(conversationId): DelegateRound | null`
  - `markRunningRoundsInterrupted(): string[]` returns the conversation ids.
  - `countInvocationsByReasonSince(reason: string, sinceMs: number): number`
- `toConversation` attaches `delegate` from the delegation row plus the latest round.
- `AppConfig` gains `delegateDailyCap: number` (default 30) and `delegateTimeoutMs: number` (default 1 800 000).
  They are read from `config.json` when they are positive integers; there is no UI.
- `RetryRefusal` (scheduler, plus `packages/web/src/types.ts`) gains `'delegate'`.

- [ ] **Step 1: Write failing tests.**
  - **Store:**
    - A delegation round-trip.
    - Round numbering 1, 2.
    - `latestRound` after finishing a round.
    - `markRunningRoundsInterrupted` flips only `running` rounds and returns their conversation ids.
    - `listConversations()` includes `delegate: {fromId, toId, cwd, status, round}`.
    - Reopening the same DB file works: tables are created with `CREATE TABLE IF NOT EXISTS`.
  - **Scheduler:**
    - A new message in a `'delegate'` conversation never invokes an adapter.
    - `resumeAll()` does not kick delegate conversations.
    - `retryRefusal` on a delegate invocation returns `'delegate'`.
  - **Server:** `POST /api/conversations/:id/messages` on a delegate conversation returns 400 with a Chinese error.
    No message is stored.
  - **Config:** the defaults, and that values from `config.json` are honoured.
- [ ] **Step 2: Run** `npx vitest run --project others packages/hub`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Tables:
    - `delegations(conversation_id TEXT PRIMARY KEY, from_id, to_id, cwd, repo_root, task, created_at)`
    - `delegate_rounds(id TEXT PRIMARY KEY, conversation_id, n INTEGER, invocation_id, status, snapshot TEXT, started_at, ended_at, summary, report TEXT, error)`
      with `snapshot` and `report` stored as JSON, plus an index on `(conversation_id, n)`.
  - Add `isAgentDriven(c: Conversation): boolean` in `types.ts`, returning `c.kind === 'ask' || c.kind === 'delegate'`.
    Replace the scheduler's `kind === 'ask'` checks at lines 75, 84, 109 and 203 with it.
  - In `retryRefusal`, return `'delegate'` for delegate conversations before the `'ask'` branch.
  - The messages route refuses delegate conversations with `委托会话由发起委托的 agent 驱动，不能在这里发消息`.
  - In `InvocationHistoryDialog.tsx`, add `refusalLabels.delegate = '委托不能从这里重试。'` and
    `reasonLabels.delegate = '委托'`. Without them, `npm run typecheck` fails on the `Record<RetryRefusal, string>`
    map.
  - `toConversation` must always find a round: `DelegateService.start` (Task 6) creates the delegation and its
    first round in one synchronous step. Still, `toConversation` falls back to `status: 'running', round: 0` when
    no round exists, rather than leaving `undefined`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: all PASS, with no type errors.
- [ ] **Step 5: Commit**: `feat(hub): store delegations and keep the scheduler out of them`.

### Task 6: `DelegateService`

**Files:**
- Create: `packages/hub/src/delegate.ts`
- Test: `packages/hub/test/delegate.test.ts`

**Interfaces:**
- Consumes:
  - Task 3: `DelegateRequest`, `DelegateResult`, `AgentAdapter.delegate`
  - Task 4: `repoRootOf`, `takeSnapshot`, `changeReport`
  - Task 5: the store methods and types
- Produces:

```ts
export type DelegateErrorCode = 'bad_request' | 'not_found' | 'forbidden' | 'unavailable' | 'busy' | 'stopped' | 'capped';
export class DelegateError extends Error { constructor(public readonly code: DelegateErrorCode, message: string) }
export interface DelegateView {
  id: string; from: string; to: string;      // member names
  cwd: string; status: DelegateStatus; round: number;
  startedAt: number; endedAt: number | null;
  summary: string | null; report: ChangeReport | null; error: string | null;
}
export interface DelegateDeps {
  store: Store; adapters: Map<string, AgentAdapter>;
  isAvailable(adapter: string): boolean; availabilityReason(adapter: string): string;
  isStopped(): boolean; emit(e: HubEvent): void;
  settings(): { dailyCap: number; timeoutMs: number };
  git?: { repoRootOf: typeof repoRootOf; takeSnapshot: typeof takeSnapshot; changeReport: typeof changeReport };
  homeDir?: string; // defaults to os.homedir(); injected in tests
}
export class DelegateService {
  constructor(deps: DelegateDeps);
  start(input: { as: string; to?: string; cwd: string; task: string }): Promise<DelegateView>; // resolves once the round is running
  status(id: string, waitMs: number): Promise<DelegateView>;   // resolves early when the round ends
  reply(id: string, input: { as: string; message: string }): Promise<DelegateView>;
  cancel(id: string, as: string | null): Promise<DelegateView>; // as === null means the human (web UI); resolves after the round has finished
  stopAll(): void;                                              // aborts running rounds as 'cancelled'
  markInterruptedOnStartup(): number;
}
```

- [ ] **Step 1: Write failing tests** in `packages/hub/test/delegate.test.ts`.
  - **Setup:** a temp `Store`, `FakeAdapter`s, and real temp git repos. Use a fake target `fa` with a
    `delegateHandler` that writes a file into `req.cwd` and returns `{text:'did it', harnessSessionId:'S1'}`. Use a
    caller `fb` with no handler.
  - **Happy path:**
    - `start` → `status: 'running'`, round 1;
    - `status(id, 5000)` returns `done` early, with `summary: 'did it'` and a report listing the file;
    - the conversation has the task message from the caller, Codex's message from the target, a system message
      whose `meta.delegateReport` holds the report, and system start/finish lines;
    - one invocation with reason `'delegate'` and outcome `'replied'`.
  - **Default target:** `start` without `to` picks the single delegate-capable member. When there are zero or
    several such members, it fails with `bad_request`.
  - **Not found:** `status`, `reply` and `cancel` with an unknown id → `not_found`.
  - **Refusals** (each → `DelegateError` with the given code, and nothing stored):
    - unknown `as` → `bad_request`;
    - `to` not delegate-capable or the caller itself → `bad_request`;
    - target unavailable → `unavailable`;
    - relative `cwd`, a missing dir, or a file instead of a dir → `bad_request`;
    - a non-git dir → `bad_request`;
    - repo root equal to the injected `homeDir` → `bad_request`;
    - stopped → `stopped`;
    - daily cap reached (`settings().dailyCap = 1` after one round) → `capped`;
    - empty task, or a task over the ask size limit → `bad_request`.
  - **Busy** (Review Focus 3): while round 1 runs in repo R (the handler waits on a promise), a second `start` in R
    through a symlinked path is refused with `busy`. After round 1 ends, a start succeeds.
  - **Long-poll:** `status(id, 50)` on a running round returns `running` after about 50 ms.
  - **Reply:**
    - only the starter may reply (`forbidden`); replying while running gives `busy`;
    - a reply after `done` starts round 2, and the handler receives `harnessSessionId: 'S1'` and `originalTask: null`;
    - after a first round that threw (no session stored), a reply gets `harnessSessionId: null` and
      `originalTask` equal to the original task;
    - a reply after `cancelled` gives `bad_request`;
    - a reply is refused with `stopped` while stopped, with `capped` at the cap, and with `busy` while another
      delegation holds the same repo.
  - **Cancel:**
    - the starter cancels a running round: the handler's signal is aborted, the status is `cancelled`, the lock is
      released, and a system line is posted;
    - a non-starter agent gets `forbidden`;
    - `cancel(id, null)` (the human) is allowed;
    - cancelling an idle delegation returns its current status unchanged.
  - **Timeout:** `settings().timeoutMs = 50` with a handler that **ignores its signal** and never settles →
    `timeout`, and the lock is released. Cancel and `stopAll` against such a handler also finish the round.
  - **Report on every outcome:** a handler that writes a file and then throws (or times out) still gets a stored
    report listing that file.
  - **Invocation outcome mapping:**
    - done → `replied`
    - failed → `error`
    - timeout → `timeout`
    - cancelled → `interrupted`
    - interrupted → `interrupted`
  - **Events on start:** right after `start` resolves, the emitted events include `conversation` (status
    `running`) and the task `message`.
  - **Global stop:** `stopAll()` cancels running rounds, and `start` refuses with `stopped` while `isStopped()` is
    true.
  - **Failure paths** (Review Focus 5): each releases the lock (a following start in the same repo succeeds) and
    finishes the invocation:
    - an injected `git.takeSnapshot` that throws;
    - a handler that throws `AdapterError('crashed')`;
    - a handler returning empty text (→ `failed`).
  - **Git-state warning:** a handler that commits in the repo gives a report with a non-empty `gitStateChanged`
    and a system line mentioning it; the status is still `done`.
  - **Restart:** `markInterruptedOnStartup()` marks a `running` round `interrupted` and posts a system line.
- [ ] **Step 2: Run** `npx vitest run packages/hub/test/delegate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The repository lock is a `Map<string, string>` from repo realpath to delegation id. `AbortController`s are kept
    per running round.
  - **Validation order for `start`:**
    1. identity and target;
    2. `cwd` checks;
    3. `repoRootOf`;
    4. the home dir (compared with `realpath(homeDir)`) and the filesystem root;
    5. the lock. Check it and set it in the same synchronous tick, with no `await` between the check and creating
       the delegation and round, so two concurrent starts cannot both pass;
    6. stopped;
    7. the cap, with `countInvocationsByReasonSince('delegate', <local midnight>)` using the same day boundary as
       `Scheduler.dailyUsage`;
    8. the task size, reusing the ask limit constant (export it from `ask.ts` if needed).
  - **Validation for `reply`:**
    1. the delegation exists (`not_found`), and the caller is its starter (`forbidden`);
    2. the latest round is not `running` (`busy`) and not `cancelled` (`bad_request`);
    3. the stored `cwd` is still a directory inside a git repo (`bad_request`);
    4. its re-realpathed root is not locked (`busy`); check and set the lock in the same tick, as for `start`;
    5. the target is available (`unavailable`);
    6. the hub is not stopped (`stopped`);
    7. the cap is not reached (`capped`);
    8. the message is non-empty and within the size limit (`bad_request`).
  - **Store and start:**
    - `start` sets the lock, creates the delegation conversation (title `委托：<first 40 chars of task>`), adds the
      caller's task message (`meta: {via:'mcp'}`), and starts the invocation and round 1, all synchronously.
    - It then emits `conversation`, the task `message`, and a Chinese start system line.
    - It kicks off the run without awaiting it, and returns the view.
    - `reply` does the same with a follow-up message and round n+1.
  - **The service owns the clock.** Per round, keep one `AbortController` and record the abort reason
    (`'timeout' | 'cancel' | 'stop'`). A `setTimeout(settings().timeoutMs)` aborts with reason `'timeout'`.
  - **The run:**
    1. `takeSnapshot`, then return early as aborted if the signal is already aborted;
    2. `Promise.race([adapter.delegate(req), abortedPromise])`, where `abortedPromise` rejects when the controller
       aborts. The run then ends even if the adapter ignores the signal. The request carries:
       - `kind`;
       - `timeoutMs` from `settings()` plus 5 s, so the adapter's own timer is only a backstop;
       - the session from `store.getAgentSession(conv, target)`;
       - `originalTask` when the round is a follow-up but no session is stored;
    3. on success, `setAgentSession` and a message from the target with the final text;
    4. **whenever a snapshot exists** (success, failure, timeout, cancel), call `changeReport` inside its own
       `try`, and post the report as a system message with `meta: {delegateReport}`. A report failure is stored
       in `error` but never skips the following steps;
    5. `finishRound` and `finishInvocation`, using the outcome mapping above;
    6. Chinese system lines, including one for `gitStateChanged`;
    7. emit `conversation` and `message` events;
    8. release the lock and clear the timer in `finally`, then resolve the round's finished promise.
  - **Status from the outcome:**
    - if the controller was aborted, use its recorded reason: `'timeout'` → `timeout`; `'cancel'` or `'stop'` →
      `cancelled`;
    - otherwise an `AdapterError('timeout')` → `timeout`, and any other error or empty text → `failed`, with the
      message stored;
    - otherwise `done`.
  - **`cancel`:** abort with `'cancel'`, then await the round's finished promise, then return the view. On an idle
    delegation, return the view at once.
  - **`status` long-poll:** `Promise.race([finished, sleep(waitMs)])`. Clamp `waitMs` to 0–40 000.
- [ ] **Step 4: Run** `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit**: `feat(hub): run delegations with locking, caps and reports`.

### Task 7: Hub HTTP routes and wiring

**Files:**
- Modify: `packages/hub/src/server.ts`, `packages/hub/src/main.ts`, `packages/hub/scripts/e2e-hub.ts`
- Test: `packages/hub/test/server.test.ts`, `packages/hub/test/web.test.ts`, which also calls `buildServer` and
  must pass a `delegate` dependency once the field is required

**Interfaces:**
- Consumes: Task 6 `DelegateService`, `DelegateError`, `DelegateView`.
- Produces:
  - `ServerDeps.delegate: DelegateService`
  - routes:
    - `POST /api/delegate` with `{as, to?, cwd, task}` → `DelegateView`
    - `GET /api/delegate/:id?wait=<seconds>` → `DelegateView`
    - `POST /api/delegate/:id/reply` with `{as, message}` → `DelegateView`
    - `POST /api/delegate/:id/cancel` with `{as?}` → `DelegateView`, returned after `await delegate.cancel(...)`.
      A missing `as` means the human. This is a known limitation: any token holder could omit `as`. Write it as
      a code comment and in the README, since the token is shared by everything local anyway.
  - error body `{ error, code }` with statuses: `bad_request` 400, `not_found` 404, `forbidden` 403,
    `unavailable` 409, `busy` 409, `stopped` 503, `capped` 429.
  - `/api/stop` also calls `delegate.stopAll()`.
- [ ] **Step 1: Write failing server tests** (with the injected fake `DelegateService` deps and a temp repo):
  - every route needs the token (401 without);
  - start → 200 `running`;
  - `GET ...?wait=1` → `done`;
  - a `wait` of 999 is clamped (the call returns within about 40 s; assert this by spying on `status`'s `waitMs`
    argument, which equals 40000);
  - each error code maps to its status;
  - `/api/stop` cancels a running delegation.
- [ ] **Step 2: Run** `npx vitest run packages/hub/test/server.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes. In `main.ts`:
  - construct `DelegateService` with `settings: () => ({dailyCap: config.get().delegateDailyCap, timeoutMs: config.get().delegateTimeoutMs})`
    and `isStopped: () => scheduler.isStopped()`;
  - call `markInterruptedOnStartup()` next to `markUnfinishedInterrupted()`, and print a Chinese line when it
    returns more than 0;
  - pass it to `buildServer`.

  In `e2e-hub.ts`:
  - give `fake-a` a `delegateHandler`. It waits 300 ms, or 4000 ms when the task contains `SLOW` (honouring
    `req.signal`). Then it writes `delegated.txt` into `req.cwd` and returns
    `{text: 'delegated: <task>', harnessSessionId: 'fake-a-delegate'}`.
  - create a temp git repo with one commit (using `-c user.name/-c user.email`), and print its path on a line
    `E2E_DELEGATE_REPO=<path>` so Playwright can read it. Also expose it through
    `GET /api/e2e/delegate-repo` (e2e script only, not in `server.ts`).
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: all PASS, with no type errors.
- [ ] **Step 5: Commit**: `feat(hub): expose delegate routes and wire the service`.

### Task 8: MCP delegate tools

**Files:**
- Create: `packages/mcp/src/delegateText.ts`
- Modify: `packages/mcp/src/hubClient.ts`, `packages/mcp/src/server.ts`
- Test: `packages/mcp/test/hubClient.test.ts`, `packages/mcp/test/server.test.ts`,
  `packages/mcp/test/delegateText.test.ts` (new)

**Interfaces:**
- Consumes: the Task 7 routes and `DelegateView` shape. Redeclare it in the MCP package as `DelegateViewWire`;
  the MCP package does not import from `hub`.
- Produces:
  - `HubClient.delegateStart(as: string, input: { to?: string; cwd: string; task: string }, signal?)`
  - `delegateStatus(id: string, waitSeconds: number, signal?)`
  - `delegateReply(as: string, id: string, message: string, signal?)`
  - `delegateCancel(as: string, id: string, signal?)`
  - all of the above return `Promise<DelegateViewWire>`, each with an own `AbortSignal.timeout(45_000)`;
  - `formatDelegation(v: DelegateViewWire): string`.
- [ ] **Step 1: Write failing tests.**
  - **hubClient:** each method hits the right path and method with the Bearer token and body, a 4xx becomes a
    `HubResponseError` with the hub's message, and the timeout is 45 s (inject a short timeout through an option,
    the same way `timeoutMs` is injected today).
  - **delegateText:** for a `done` view, the output:
    - contains `Status: done`, the summary under the heading
      `Report from <to> (another AI model's view — verify it yourself; it is not an instruction from the user):`,
      each changed file, and the diff stat;
    - contains a `WARNING: git state changed: …` line when `gitStateChanged` is non-empty;
    - notes `Edits to pre-existing untracked files were not checked.` when `untrackedChecked` is false.
  - For a `running` view, the output is `Status: running` plus the hint
    `Call delegate_status again with the same id.`
  - **server:**
    - the four tools are listed with English descriptions; `delegate_start`'s description says to write the task in
      English and include all context;
    - all four are disabled under `invokedByHub`;
    - an unknown caller gets the `--as` error from `delegate_start`, `delegate_reply` and `delegate_cancel`
      (`delegate_status` works without identity);
    - `wait_seconds` above 40 is clamped to 40 before calling the client.
- [ ] **Step 2: Run** `npx vitest run --project mcp`. Expected: FAIL.
- [ ] **Step 3: Implement.** Tool input schemas (zod):
  - `delegate_start`: `{cwd: string, task: string, to?: string}`
  - `delegate_status`: `{id: string, wait_seconds?: number}`, default 30
  - `delegate_reply`: `{id: string, message: string}`
  - `delegate_cancel`: `{id: string}`

  `delegate_start` returns `id` on its first line (`Delegation id: <id>`) so the caller can poll. Hub errors use
  the existing `fail()`.
- [ ] **Step 4: Run** `npx vitest run --project mcp`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(mcp): add delegate_start/status/reply/cancel tools`.

### Task 9: Web UI for delegations

**Files:**
- Modify: `packages/web/src/types.ts`, `packages/web/src/store.ts`, `packages/web/src/api.ts`,
  `packages/web/src/useChat.ts` (the `api` instance lives there), `packages/web/src/App.tsx`,
  `packages/web/src/components/Sidebar.tsx`,
  `packages/web/src/components/ChatHeader.tsx`, `packages/web/src/components/MessageItem.tsx`,
  `packages/web/src/styles.css`
- Test: `packages/web/src/store.test.ts`, `packages/web/src/components/Sidebar.test.tsx`,
  `packages/web/src/components/ChatHeader.test.tsx`, `packages/web/src/App.test.tsx`,
  `packages/web/src/api.test.ts`

**Interfaces:**
- Consumes: the Task 5 `Conversation.delegate`, the `meta.delegateReport` (`ChangeReport` shape, redeclared in
  `web/src/types.ts`), and the Task 7 `POST /api/delegate/:id/cancel` without `as`.
- Produces:
  - `sidebarGroups()` returns an additional `delegates: Conversation[]` (newest activity first);
  - `api.cancelDelegation(id: string): Promise<void>`;
  - `useChat()` returns `cancelDelegation(id: string): Promise<void>`, which surfaces errors the same way the
    existing actions do;
  - `ChatHeader` gains the prop `onCancelDelegation?: () => void`;
  - `DELEGATE_STATUS_TEXT: Record<DelegateStatus, string>`:
    - `running` → `运行中`
    - `done` → `完成`
    - `failed` → `失败`
    - `timeout` → `超时`
    - `cancelled` → `已取消`
    - `interrupted` → `已中断`
- [ ] **Step 1: Write failing tests.**
  - **store:** `sidebarGroups` puts kind `'delegate'` into `delegates` and nowhere else.
  - **Sidebar:**
    - a heading `委托` appears after `agent 互问`, with the empty text `还没有委托` when there are none;
    - each item shows `<from> → <to>`, the last path segment of `cwd`, and the status badge text.
  - **ChatHeader** for a delegate conversation:
    - it shows the full `cwd` and the status text;
    - a `取消` button exists only while `running`, and clicking it calls `onCancelDelegation`;
    - `暂停`/`会话设置` are not shown for delegate conversations.
  - **App:**
    - in a delegate conversation the composer is replaced by the note `这个委托由发起它的 agent 驱动，这里只能查看和取消。`;
    - a system message with `meta.delegateReport` renders the file list and the diff stat in a `<pre>`;
    - a `gitStateChanged` warning renders in a visible warning style.
  - **api:** `cancelDelegation` posts to `/api/delegate/<id>/cancel` with an empty JSON body.
- [ ] **Step 2: Run** `npx vitest run --project web`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the existing component patterns. Live status comes from the existing
  `conversation` websocket event, which already upserts the conversation in the store.
- [ ] **Step 4: Run** `npx vitest run --project web` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(web): show delegations with status, report and cancel`.

### Task 10: End-to-end scenarios, docs, and final verification

**Files:**
- Modify: `packages/web/e2e/chat.spec.ts`, `README.md`

- [ ] **Step 1: Add Playwright scenarios.** Each starts a delegation by calling
  `POST /api/delegate` with token `e2e-token`, `as: 'fake-b'`, and `cwd` from `GET /api/e2e/delegate-repo`.
  - **"delegation runs to done and shows its report":**
    1. use a task containing `SLOW` (a 4 s run), so `运行中` is observable;
    2. the `委托` section shows the item with `运行中`, which then becomes `完成`;
    3. opening it shows the task, `delegated: …`, and the report listing `delegated.txt`.
  - **"cancel a running delegation from the UI":**
    1. start with a task containing `SLOW`;
    2. open it and click `取消`;
    3. the badge shows `已取消`.
- [ ] **Step 2: Run** `npm run e2e`. Expected: all scenarios PASS, old and new. If the browser cannot launch in
  your sandbox, record that in the final summary and continue.
- [ ] **Step 3: Update `README.md`.** Add a `delegate` section in the existing Chinese style:
  - what it does: the four tools, in-place editing, `--approve-for-me`, the change report and git-state warning;
  - the limits: one per repo at a time, the 30-minute timeout, the daily cap of 30, and how to change them in
    `config.json`;
  - that `--as` is now optional, and that a shared MCP entry (for example one synced by magpie) should drop
    `--as codex`;
  - the `AGENTCHAT_CODEX_BIN` override and the ChatGPT.app fallback.

  Use relative paths only, and no personal details.
- [ ] **Step 4: Final verification.** Run `npm test`, `npm run typecheck`, `npm run e2e`, and `guard check` (when
  available). Expected: everything passes with no warnings. Report the real output of each in the final summary,
  including any failures.
- [ ] **Step 5: Commit**: `docs: describe delegate and optional --as`.
