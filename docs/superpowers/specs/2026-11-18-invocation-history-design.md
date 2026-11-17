# Invocation history and safe failure recovery

Date: 2026-11-18
Status: implemented and verified

## Direction

The user requested committing the verified work and continuing with useful improvements. The previous increment is committed as 778b1e6. Of the remaining roadmap items (attachments, provider settings, and invocation history/retry), choose invocation history/retry to make the existing limits and failures understandable and actionable.

## Scope

- Add a per-conversation “调用记录” dialog. Show the most recent 50 invocations, newest launch first, with member, reason, start time, duration, outcome, and today's used/cap counts. Say explicitly that the list is limited to the latest 50; it is not a lifetime archive.
- Refresh on opening, manually, and every two seconds while open. Keep the last successful data during refresh failures and show recovery controls. Stop polling on close. Avoid overlapping polls and discard stale/unmounted responses. Polling also covers silent outcomes and triage, which have no message event.
- Show retry controls for timeout/error rows, with localized explanations for server refusals. Triage and ask calls are visible but not retryable. Triage “replied” means a speaker was selected, not that a chat reply was produced.
- Explain that retry invokes the agent with the current conversation context. Close/Escape remains available while requests are pending. Use existing dialog styles, keyboard focus containment/restoration, readable light/dark colors and narrow layout.
- No new dependencies, provider calls, production configuration changes, data migration, or stored-record format changes. Lookup indexes can be added. Attachments, global settings, pagination and retry controls inside message bubbles remain outside this increment.

## Retry rules

The backend enforces eligibility on every POST. Only ended timeout/error rows may retry. Existing stop, pause, running, availability, ask/triage, and daily-cap rules remain.

Only the newest non-triage invocation for the same conversation/member can retry. Inserting a retry immediately supersedes its source; duplicate requests and retries after lost responses cannot start another call from that source. A failed new retry may itself be retried. Stable insertion order (SQLite rowid) resolves same-millisecond calls and persists across restart.

Refuse retries while newer normal messages await the round scheduler, preventing a retry and the normal round from answering the same queued input. Pure history reads must neither initialize scheduler state nor emit cap notices; POST admission may still emit the existing deduplicated notice.

## API and structure

`GET /api/conversations/:id/invocations` is authenticated and returns `{ items, dailyUsed, dailyCap }`, with at most 50 items. Each item contains existing Invocation fields plus `retryReason: RetryRefusal | null`. Unknown conversations return 404. Counts include all calls today, including triage, using the scheduler's local-day convention.

`POST /api/invocations/:id/retry` keeps `{ started: true } | { started: false, reason }`. Add `not_failed`, `superseded`, and `pending` reasons. Store gains bounded recent and newest-member queries, without loading the complete invocation ledger.

A focused dialog owns read/poll/retry lifecycle. App and useChat provide captured-id HTTP callbacks, retaining common expired-token and connectivity handling. The main chat store does not retain invocation histories after the dialog closes.

## Acceptance

Test backend retry safety, pure/authenticated/bounded history reads, same-time ordering and restart persistence. Test dialog empty/loading/error/live-refresh states, retries/refusals, duplicate-click prevention, stale responses, close cleanup and keyboard behavior. Fake-agent browser tests exercise an actual failure then successful retry and show usage/history updates. Run full unit tests, typecheck/build, browser suite and visual inspection before completion.
