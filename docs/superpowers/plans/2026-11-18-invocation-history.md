# Invocation History Implementation Plan

**Goal:** Explain agent activity and recover from eligible failures directly in the app.

**Architecture:** Read a bounded history snapshot from the existing hub store. A dialog polls only while open. The scheduler owns authoritative retry admission and invalidates superseded failures through persistent invocation order.

**Tech stack:** Existing TypeScript, SQLite, Fastify, React, Vitest and Playwright. No new dependencies or data migration; lookup indexes can be added.

## Task 1: Backend history and safe admission

- [x] Add pure row mapping, `listRecentInvocations(conversationId, limit = 50)` and `latestMemberInvocation(conversationId, memberId)` store queries ordered by rowid. Exclude triage only in newest-member selection. Add suitable indexes and bounded-order/isolation tests.
- [x] Extend `RetryRefusal` with `not_failed`, `superseded`, `pending`; allow only terminal timeout/error and newest non-triage call for its conversation/member. Refuse pending normal inputs before starting a retry.
- [x] Let history ask eligibility without creating scheduler state or posting messages; preserve normal POST cap notices.
- [x] Add authenticated `GET /api/conversations/:id/invocations` returning `{items: (Invocation & {retryReason})[], dailyUsed, dailyCap}`; cap items at50, unknown id404. Preserve retry POST response shape.
- [x] Cover duplicate/fast-completed retry, failed retry of a retry, restored state after restart, pending debounce, pure reads, cap and availability, and query bounds with focused hub tests.

## Task 2: History dialog and HTTP integration

- [x] Mirror `Invocation`, `RetryRefusal`, `InvocationHistoryResponse`, `RetryResult` in web types; add API calls and captured-id useChat wrappers.
- [x] Add `InvocationHistoryDialog` with props `{conversation, members, onLoad(signal: AbortSignal): Promise<InvocationHistoryResponse>, onRetry(id): Promise<RetryResult>, onClose}`. Load immediately and every2s after a request settles, do not overlap polls, discard late responses, abort reads on close, retain old data on refresh failure.
- [x] Show recent50 label, daily usage, member/reason/time/duration/outcome and eligible failure retry buttons. Translate all refusal reasons; explain current-context retries and triage outcomes. Guard repeat clicks synchronously and refresh after either accepted or refused retry.
- [x] Integrate a selected-conversation header button and dialog in App. Keyboard dismissal/focus handling and accessible light/dark/narrow styling follow the settings dialog.
- [x] Test loading/errors/refresh, closing/aborting, retry/refusal/duplicates, scopes, and selected-conversation integration.

## Task 3: Browser acceptance, documentation, and review

- [x] Extend only the fake-agent fixture with deterministic one-time failure and add browser coverage for failure -> history -> retry -> successful result/usage, plus blocked retries.
- [x] Update README with scope, retry semantics and eligibility; review implementation and fix actionable findings.
- [x] Run full `npm test`, `npm run typecheck`, `npm run e2e` and `git diff --check`; inspect light/dark/narrow screenshots.
- [x] Record validation and final git state. Keep the new increment separate from commit778b1e6.


## Verification (2026-11-18)

- Full unit/integration suite: 543 tests passed across 38 files.
- `npm run typecheck`: passed.
- `npm run e2e`: 13 browser scenarios passed against the isolated fake-agent hub; this also rebuilt the production bundle.
- New browser scenario observes a real fake-adapter failure, cap refusal, automatic history refresh after raising the cap, accepted retry, final success, superseded-source refusal and exact invocation count.
- Visually inspected history screenshots in light/dark themes and at 390px width. Text, controls and record details are visible without dialog clipping.
- Independent implementation and browser-test reviews found no actionable issues. Component tests cover abort/poll cleanup, stale snapshots and unknown retry outcomes; backend tests cover durable supersession and pure reads.
- `git diff --check`: passed.

The previous controls/drafts work is commit 778b1e6. This increment is kept in a separate commit on the same web-ui branch. No live agents, global configuration changes or deployment were used for acceptance.
