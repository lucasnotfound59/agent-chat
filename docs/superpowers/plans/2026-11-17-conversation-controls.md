# Conversation Controls Implementation Plan

> Execute independent tasks in this session with subagents and review the combined result before completion.

**Goal:** Make daily conversation controls accessible and preserve unfinished messages reliably.

**Architecture:** Reuse the hub settings endpoint. Add a focused settings dialog and a draft-state hook; useChat owns HTTP operations and exposes recoverable errors. Enforce retry limits in the scheduler before starting an invocation.

**Tech Stack:** TypeScript, React, Fastify, Vitest, Playwright. No added dependencies.

## Global constraints

- Match the existing Chinese UI and light/dark CSS variables.
- Use fake adapters, temporary data and the test guard; do not invoke live agents.
- Store drafts only in memory. Capture the destination id for asynchronous sends.
- Settings patches omit paused. Counts are nonnegative safe integers; durations become nonnegative integer milliseconds up to 2,147,483,647 (Node timer limit).

## Task 1: Conversation settings

- [x] Create `packages/web/src/components/ConversationSettingsDialog.tsx` and its tests and stylesheet.
- [x] Interface: `{ conversation: Conversation; onSave(patch: Partial<Settings>): Promise<void>; onClose(): void }`.
- [x] Add optional `onSettings(): void` to ChatHeader, with a settings button only for a selected conversation. Tests cover visibility and callback.
- [x] Prepopulate existing values. Cap/timeout appear for every kind; debounce/rounds only for groups. Submit only editable numeric keys. Preserve inputs and show failure text when saving fails. Prevent duplicate submission, support Escape, contain focus and return focus on close.
- [x] Run `npx vitest run packages/web/src/components/ConversationSettingsDialog.test.tsx packages/web/src/components/ChatHeader.test.tsx`.

## Task 2: Reliable drafts

- [x] Create `packages/web/src/useDrafts.ts` and tests; convert Composer into a controlled component.
- [x] Interface: `useDrafts(sendMessage: (id: string, body: string) => Promise<void>)` returns `get(id)`, `change(id, text)`, `send(id)`; draft has `text`, `sending`, `error`.
- [x] Composer consumes `value`, `sending`, `error`, `onChange(text)` and `onSend(body)` alongside existing mention candidates/placeholder.
- [x] Reproduce lost text on conversation switch and edits during sending before fixing. Track draft revisions and in-flight sends independently by conversation. Trim the submitted body, keep failures, and clear only a successful unchanged revision.
- [x] Run `npx vitest run packages/web/src/useDrafts.test.ts packages/web/src/components/Composer.test.tsx`.

## Task 3: Enforce retry limits

- [x] Add scheduler regression tests showing retry at cap and unavailable adapter are refused without a new invocation.
- [x] Use the existing cap and availability checks in retry refusal and preserve API refusal behavior.
- [x] Run `npx vitest run packages/hub/test/scheduler-limits.test.ts packages/hub/test/scheduler.test.ts packages/hub/test/server.test.ts`.

## Task 4: Integrate and verify

- [x] Add `api.updateSettings(id, patch)` and `useChat.updateSettings(id, patch)` returning Promise<void> after state dispatch; rethrow errors for dialog display.
- [x] Change `useChat.send` to `(id: string, body: string) => Promise<void>`; App composes useDrafts with explicit ids and opens settings from ChatHeader.
- [x] Add operation errors/loading status in useChat and retry actions in App; preserve unauthorized state. Throw loadOlder errors after shared handling so its existing retry control appears.
- [x] Cover settings and draft flows in `packages/web/e2e/chat.spec.ts`; add App tests for request error recovery.
- [x] Update README with the implemented scope and draft lifetime.
- [x] Complete the socket-dependent portion of `npm test`, run `npm run e2e`, and visually inspect the saved dialog screenshots. Typecheck, build, and code review are complete.


## Verification status (2026-11-17)

Implementation, independent reviews, and acceptance checks are complete. Review corrections preserve the original stop/pause intent on retry, reject stale mutation snapshots after newer WebSocket conversation events, and improve the new dialog's secondary text contrast.

- `npm test`: all 484 tests passed across 37 files, including all 17 previously blocked socket-dependent tests.
- `npm run typecheck`: passed, including after the final test-fixture change.
- `npm run build`: passed; the production web bundle is rebuilt.
- `npm run e2e`: all 12 browser scenarios passed against the isolated fake-agent hub.
- Browser test review strengthened the stop-retry check to wait for its successful HTTP response, and the zero-cap check to query a read-only invocation count from the test fixture. The two affected scenarios passed again after these changes.
- Visually inspected the settings dialog screenshots in light mode, dark mode, and a 390px-wide viewport: readable text, visible controls, and no clipping in the dialog.
- `git diff --check`: passed.
- Earlier automatic permission-review timeouts were resolved after the user authorized continuing. No verification blocker remains.
- No real agents were invoked, no global agent configuration was edited, and no commit or deployment was made.

The test-only invocation-count route is defined in `packages/hub/scripts/e2e-hub.ts`, inherits the hub's authentication, and returns 404 for an unknown conversation. It is absent from the production hub.
