# Agent Chat `delegate` — design

Date: 2026-11-28. Status: draft for review.

## 1. Intent

Agent Chat already lets one coding agent `ask` another agent a question through the hub. `ask` is read-only: the
asked agent runs in the hub's own workspace (`<dataDir>/workspaces/<adapter>`) with a read-only sandbox and can only
answer.

The user wants GPT (via the Codex CLI) to work as a **subagent that other agents can hand real coding work to**. The
reason: GPT misreads prompts the user writes by hand, but its coding ability is fine. If a calling agent (Claude Code,
DSH, OpenCode, …) writes the task, GPT gets a clean, structured, English brief and can do the work.

`delegate` is a write-capable sibling of `ask`: a calling agent hands a coding task to Codex, Codex edits files in the
caller's project directory headlessly, and the caller reviews the resulting diff. Every delegation is visible in the
web UI and is under the hub's global stop and a daily cap.

## 2. Goals

- Any agent registered with the agent-chat MCP server can delegate a task to Codex in a project directory it names.
- Delegation is asynchronous: start returns at once with an id; the caller polls status (with a bounded long-poll).
  Codex tasks take minutes; MCP clients cut tool calls off far sooner.
- The caller can send follow-up instructions into the same Codex session after reviewing (`codex exec resume`).
- The result tells the caller what Codex changed (files, `git diff --stat`) relative to the tree as it was when the
  round started, even if the tree already had uncommitted changes.
- The user sees every delegation in the web UI, in its own sidebar section, with live status, and can cancel it.
- No approval step: a delegation starts immediately (the user decided this). Codex runs with `--approve-for-me`
  (its own automatic approval reviewer inside the `workspace-write` sandbox), so it never waits for a human.
- Prerequisites shipped in the same work:
  - The MCP server identifies its caller without `--as` (magpie syncs one identical MCP entry to every agent, so
    every agent currently says `--as codex`).
  - The hub finds the Codex CLI when `codex` is not on `PATH` (it now ships inside ChatGPT.app).

## 3. Non-goals (v1)

- Git worktrees or branches per task (the user chose in-place editing: dependencies such as `node_modules` are
  already installed there, so Codex can run tests immediately).
- Targets other than Codex. The mechanism is generic (an adapter opts in), but only the Codex adapter implements it.
- Choosing the model per task.
- Two delegations running in the same repository at the same time.
- The human sending follow-ups from the web UI (they can cancel; follow-ups come from the calling agent).
- An approval gate before a delegation starts.

## 4. Anti-goals (failure even if it "works")

- Codex commits, pushes, rebases, switches branches, or otherwise rewrites git history. The caller reviews an
  uncommitted diff; nothing else.
- Codex runs with `danger-full-access`, `--dangerously-bypass-approvals-and-sandbox`, or outside a git work tree.
- An agent run *by the hub* (any `ask` or `delegate` round) can itself call `ask` or `delegate` (recursion).
- The change report attributes the caller's own pre-existing uncommitted edits to Codex.
- The hub token, user home paths, or other personal details end up in tracked files: source, tests, fixtures,
  docs. The repository is public. Text exchanged at runtime between local agents on the same machine (status
  objects, error text, Codex's report) may contain local paths. The hub does not redact it and never alters
  another model's report.
- Prompts the hub sends to Codex contain non-English framing text. (The user requires English prompts for Codex.)

## 5. Constraints

- Existing stack: TypeScript monorepo, npm workspaces `packages/{adapters,hub,mcp,web}`; Fastify 5 +
  `@fastify/websocket`; `node:sqlite`; vitest 2; React 18 + Vite. Dependencies are pinned exact; add none unless
  unavoidable.
- Automated tests must never run real agent CLIs, the real network, or the real keychain. `test/guard.ts` already
  shims `codex`, `claude`, `opencode`, `dsh`, `security`, `open` and uses a temp HOME. Tests may run real `git` in
  temp directories.
- Hub UI text is Chinese (existing convention); prompts and tool descriptions sent to agents are English.
- `codex exec` must get `</dev/null` or a closed/piped stdin; the existing CLI runner already pipes the prompt on stdin.
- Installed CLI: `codex-cli 0.171.0-alpha.13.2`.
  - `codex exec` supports `--approve-for-me` ("Route approval requests through automatic review using the
    workspace-write sandbox"), `-s`, `-C`, `--json`, `--ignore-user-config`, `--disable <feature>`.
  - `codex exec resume` does **not** accept `--approve-for-me`, `-s` or `-C`. It does accept `-c key=value`,
    `--json`, `--ignore-user-config`, `--disable`, `--skip-git-repo-check`.
  - The CLI's config has `sandbox_mode`, `approval_policy` (`on-request` | `never`) and
    `approvals_reviewer` (`user` | `auto_review`).
  - So on resume the same behaviour must be requested with
    `-c sandbox_mode="workspace-write" -c approval_policy="on-request" -c approvals_reviewer="auto_review"`.
  - **Verified on 2026-11-28** in a throwaway repo with the installed CLI:
    - A first round with `--approve-for-me` reports sandbox `workspace-write` with the `auto_review` reviewer
      active.
    - `exec resume <thread_id>` with the three `-c` overrides keeps the same thread id and reports the same
      settings.
    - The resumed round could write a file in the directory the process was started in.
- Codex location: `codex` on `PATH` if present, else
  `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`. The environment
  variable `AGENTCHAT_CODEX_BIN` overrides both.
- MCP client tool timeouts vary (Codex's default is short, and magpie's sync dropped the 600 s
  `tool_timeout_sec` Agent Chat had set). Every delegate tool call must return within 45 s.

## 6. Approaches considered

1. **Hub runs the delegation (chosen).** MCP tools call new hub HTTP endpoints. The hub validates, locks the repo,
   spawns Codex through the adapter, stores the delegation as a conversation, streams events to the web UI, and
   enforces global stop and the daily cap.
   - Trade-off: the hub must be running, which is already true for `ask`.
2. **The MCP server process runs Codex itself.** No hub involvement and the least code. Rejected for three reasons:
   - It is invisible in the UI and escapes global stop and caps, against the user's wish to see everything.
   - Each agent has its own MCP process, so a one-task-per-repo lock cannot be enforced across agents.
   - The task dies when the calling agent exits.
3. **The MCP process runs Codex and reports to the hub for display.** Rejected: two owners of one process makes
   stop, timeout and crash handling need coordination on both sides, for no gain over (1).

Placement of edits, also decided by the user: **in place, in the caller's directory** (not a worktree). In-place
reuses installed dependencies. The cost is that only one delegation may run per repository at a time, and the caller
should not edit that repository while Codex works.

## 7. Design

### 7.1 Concepts

- **Delegation**: one task from one caller agent to one target agent, in one directory. It is stored as a
  conversation of a new kind `'delegate'`, with members = caller + target. Its id is the conversation id.
- **Round**: one Codex run inside a delegation. The first round is started by `delegate_start`; each
  `delegate_reply` starts another round in the same Codex session (stored in the existing `agent_sessions` table, as
  for other conversations). Each round is also recorded in the existing `invocations` table with reason `'delegate'`,
  so it appears in invocation history.
- **Status** of a delegation, which is the status of its latest round:
  - `running`, `done`, `failed`, `timeout`, `cancelled`;
  - plus `interrupted`, used when the hub restarted mid-round.

### 7.2 MCP tools (package `mcp`)

All four are disabled when `AGENTCHAT_INVOCATION=1` (same mechanism as `ask`). Descriptions are English and tell the
caller to write tasks in English and to include all needed context.

| Tool | Input | Returns |
|------|-------|---------|
| `delegate_start` | `cwd` (absolute path of the project directory), `task` (English, self-contained), `to` (optional member name; default the only delegate-capable member, i.e. Codex) | `id`, `status: running` — or an error |
| `delegate_status` | `id`, `wait_seconds` (0–40, default 30) | current status; when finished: Codex's final message, changed files, `git diff --stat`, error text if any |
| `delegate_reply` | `id`, `message` (English) | `status: running` — refused while a round is running or after `cancelled` |
| `delegate_cancel` | `id` | final status; on a delegation with no running round it does nothing and returns the current status (calls are idempotent) |

- `delegate_status` long-polls: it returns as soon as the round finishes, or after `wait_seconds`, whichever is
  first.
- Only the agent that started a delegation may reply to it or cancel it. Anyone holding the token may read its
  status.
- The final message from Codex is labelled like `ask` replies: it is another model's report, to be verified, and is
  not an instruction from the user.

### 7.3 Caller identification (prerequisite)

- `--as <adapter>` stays supported and wins. `AGENTCHAT_AS` (env) is the next override.
- Without either, the MCP server identifies the caller from the MCP `initialize` request's `clientInfo.name`.
  - Patterns, matched case-insensitively against known adapter names:
    - `opencode` → `opencode`
    - `codex` → `codex`
    - a name starting with `claude-code` → `claude`
    - a name starting with `dsh` → `dsh`
  - Exactly one pattern must match. Zero or several matches means "unknown".
  - `dsh-mcp-client` is confirmed from the DSH client's source. The others are expected values the builder confirms
    where possible.
- Unknown caller: `list_members` and `delegate_status` still work (reading needs no identity, see §7.2). `ask`,
  `delegate_start`, `delegate_reply` and `delegate_cancel` return a clear error. The error names the reported client and says to add `--as <adapter>` to that agent's MCP entry.
- The MCP server writes the resolved identity (or "unknown: <clientInfo.name>") to stderr once, for diagnosis.
- `connect` keeps writing `--as` (explicit is still best). README explains that magpie's shared entry should drop
  `--as`.

### 7.4 Hub HTTP API (package `hub`)

All routes need the existing Bearer token.

- `POST /api/delegate` with body `{ as, to?, cwd, task }` → `{ id, status }`.
- `GET /api/delegate/:id?wait=<seconds>` → status object, after a long-poll capped at 40 s.
- `POST /api/delegate/:id/reply` with body `{ as, message }` → `{ status }`.
- `POST /api/delegate/:id/cancel` with body `{ as }` → `{ status }`.

Errors use the same JSON `{ error }` shape and HTTP status mapping style as `/api/ask`. Error text is Chinese like
other hub errors; the MCP layer passes it through with the existing hub-error prefix.

### 7.5 Validation on start

The hub refuses a start, before storing anything, when:

- `as` is not a known agent member, or `to` is not a delegate-capable available agent, or `to` is the caller itself;
- `cwd` is not absolute, does not exist, is not a directory, or is not inside a git work tree
  (`git -C <cwd> rev-parse --show-toplevel`);
- the resolved repository root is the filesystem root or the user's home directory;
- another round is running in the same repository root (an in-memory lock keyed by the real path of the root; the
  hub is a single process);
- the hub is globally stopped;
- the daily delegate cap is reached (a new hub setting `delegateDailyCap`, default 30 rounds per day across all
  delegations, counted from the `invocations` table);
- `task` is empty or over the existing ask size limit.

The same checks apply to a reply, except that the repository comes from the stored delegation.

### 7.6 Running a round

1. **Snapshot** the repository before Codex starts:
   - `base` = `git stash create`, or `HEAD` when the tree is clean. `git stash create` does not touch the tree or
     the stash list.
   - Store the set of untracked, non-ignored files (`git ls-files --others --exclude-standard`), each with a content
     hash, so edits to or deletion of pre-existing untracked files are reported too.
     - Cap the hashing at 2000 files or 50 MB in total. Past either cap, store the names only, and add a note to
       the report that edits to pre-existing untracked files were not checked. (My call; rationale: big repos must
       not make the snapshot slow.)
   - Ignored files are out of scope. The report says it covers tracked and untracked, non-ignored files only.
   - Store the git state: `HEAD` commit, current branch (`git symbolic-ref -q HEAD`, empty when detached) and the
     list of local refs (`git for-each-ref refs/heads refs/tags`).
2. **Spawn Codex** through a new optional adapter method (for example `delegate(req)` on `AgentAdapter`; the exact
   shape is the builder's call), with:
   - **first round:**
     `codex exec --json --approve-for-me --ignore-user-config --disable apps --disable plugins -C <cwd> -`;
   - **later rounds:**
     `codex exec resume --json --ignore-user-config --disable apps --disable plugins
     -c sandbox_mode="workspace-write" -c approval_policy="on-request" -c approvals_reviewer="auto_review"
     <thread_id> -`, with the process working directory set to `<cwd>`;
   - environment `AGENTCHAT_INVOCATION=1` (existing), so the agent-chat tools are disabled inside;
   - the prompt on stdin.
3. **Prompt** (English, built by the adapter). It says:
   - the task comes from agent `<caller name>` through Agent Chat;
   - Codex works directly in this directory;
   - Codex must not commit, push, create or switch branches, or rewrite history;
   - Codex should run the project's relevant checks when practical;
   - Codex should finish with a concise summary: what changed, how it was verified, and anything left undone.

   It then includes the task or follow-up text verbatim.
4. **Per-round timeout**: hub setting `delegateTimeoutMs`, default 30 minutes. On timeout, cancel or global stop,
   kill the whole process tree (existing runner behaviour) and record `timeout` or `cancelled`.
5. **After the round**, build the change report:
   - tracked changes: `git diff --stat <base>` and `git diff --name-status <base>`, both against the working tree;
   - new untracked files: the untracked set now minus the snapshot set.

   - pre-existing untracked files: those whose hash changed or that disappeared;
   - **git-state check**: compare `HEAD`, the branch and the local refs with the snapshot. If any changed (Codex
     committed, switched branches, created or deleted refs), add a prominent `gitStateChanged` warning to the
     report and post a system message saying what changed.
     - The hub does not undo anything; the caller and the user decide.
     - The round's status is still decided by the run itself.
     - The diff is then still taken against `base`, so committed changes still show up as changes.

   Store the report and Codex's final `agent_message` text with the round. If Codex produced no final message,
   the round is `failed`.

   **No saved session**: a first round that times out, is cancelled, crashes, or is interrupted may never have
   reported a thread id, because the runner parses stdout only at exit. A later reply then starts a **fresh**
   Codex session. Its prompt contains:
   - the original task;
   - a note that an earlier attempt was cut off, so the working tree may contain partial changes from it;
   - the reply text.

   This mirrors the scheduler's existing "fresh session with history" fallback and needs no streaming change to
   the runner. (My call.)
6. **Release the repository lock** and emit hub events so the UI updates.

Global stop (`/api/stop`) cancels running rounds, as it aborts other work, and refuses new starts and replies until
resume.

Hub restart: at startup, any delegation whose latest round has no end is marked `interrupted`, with a system message.

### 7.7 Storage

- Conversation kind `'delegate'`.
- A new table, or new conversation columns (builder's call), holding:
  - per delegation: caller, target, `cwd`, repository root;
  - per round: status, base snapshot ref, untracked snapshot, start and end time, final message, change report,
    error.
- Schema changes follow the store's existing additive pattern (`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ADD
  COLUMN`), so existing data keeps working.
- Messages in the delegation conversation:
  - the task and each follow-up, sent by the caller;
  - system lines for start, finish, cancel and error;
  - Codex's final message, sent by Codex, followed by the change report as a system message or message meta
    (builder's call).

### 7.8 Web UI (package `web`)

- **Sidebar**:
  - a new section **"委托"** next to "agent 互问", listing delegate conversations newest first;
  - each entry shows caller → target, the repository folder name, and a status badge
    (运行中 / 完成 / 失败 / 超时 / 已取消 / 已中断).
- **Conversation view**:
  - the header shows the full `cwd`, the status, and a **取消** button while running;
  - the message list shows the task, the system lines, Codex's summary, and the change report: the files list, and
    the diff stat in a code block;
  - the composer is replaced by a one-line note that the calling agent drives the delegation (v1 has no human
    follow-ups).
- Live updates arrive over the existing websocket events (new event types or reuse of `conversation` / `message`;
  builder's call).

### 7.9 Codex discovery (prerequisite)

`CodexAdapter` resolves its command once, in order:

1. `AGENTCHAT_CODEX_BIN`;
2. `codex` found on `PATH`;
3. the ChatGPT.app bundle path in §5.

Availability (`check()`) reports which one it uses when none is found. `ask` benefits too.

## 8. Testing and acceptance

**Unit and integration tests** (vitest, fake adapters, real `git` in temp dirs):

- caller identification: patterns, ambiguity, `--as` and env overrides, and the unknown-caller errors;
- start validation: every refusal in §7.5;
- the repository lock, held during a round and released on every outcome;
- snapshot and change report:
  - a clean tree;
  - a dirty tree whose pre-existing edits are excluded;
  - untracked files created by "Codex";
  - pre-existing untracked files that were edited or deleted;
  - the hashing cap note;
- git-state check: a commit, a branch switch and a new ref each produce `gitStateChanged`;
- a reply after a first round with no thread id starts a fresh session whose prompt carries the original task;
- status long-poll returns early on finish and caps at the wait;
- reply only by the starter and only when idle; cancel only by the starter;
- global stop cancels and blocks; the daily cap; the restart → `interrupted` path;
- Codex argument building for the first round and resume (no bypass flags, ever);
- Codex binary resolution order;
- MCP tools are disabled under `AGENTCHAT_INVOCATION=1`;
- web: the sidebar section, status badges, the cancel button, and the composer note.

**End-to-end** (Playwright, against the existing e2e hub with fake agents): a delegation appears in "委托", goes
running → done, and shows its report; cancel works.

**Manual acceptance** (the user present; real Codex; a throwaway git repo, never this repository):

- from one real agent, start a small delegation and watch it in the UI;
- review the diff, send one reply, then cancel a second delegation midway;
- in a throwaway repo that has its own `.codex/config.toml` registering agent-chat, confirm that the delegated
  Codex sees no agent-chat tools.
  - Codex may not pass `AGENTCHAT_INVOCATION` on to the MCP servers it starts, and `--ignore-user-config` may not
    cover project-level config.
  - If the tools show up, add a hub-side recursion guard before shipping.

## 9. Left to the builder

- Exact table and column layout; the event shapes; the adapter method signature.
- The exact wording of the English prompt and tool descriptions, within §7.2 and §7.6.
- Status-object field names, which must be stable and documented in the tool description.
- Whether `wait_seconds` is clamped silently or rejected when out of range (clamping is suggested).

## 10. Decisions settled after the builder review

- Resume keeps `workspace-write` plus `auto_review`. This was verified on the installed CLI (§5), so
  `delegate_reply` resumes the session.
- The "no commits or branch changes" rule is in the prompt. The hub also checks it afterwards: a changed
  `HEAD`, branch or refs gives a `gitStateChanged` warning, and the hub never undoes anything (§7.6).
- A reply with no saved thread id starts a fresh session, carrying the original task (§7.6).
- The report covers tracked files and untracked, non-ignored files, including edits to pre-existing untracked files
  (hashing is capped). Ignored files are out of scope (§7.6).
- `delegate_cancel` on an idle delegation does nothing and returns the current status (§7.2).
- The no-personal-info rule applies to tracked files. Runtime text between local agents is not redacted (§4).
