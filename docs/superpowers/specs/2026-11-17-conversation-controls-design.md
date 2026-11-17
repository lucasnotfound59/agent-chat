# Conversation controls and reliable drafting

Date: 2026-11-17
Status: implemented and verified

## Scope and direction

Continue the existing web UI roadmap with a bounded usability and reliability increment. The user authorized advancing the project and choosing improvements. Reuse the current checkout, API and visual language. No real agent calls or global client configuration changes are needed.

Three possible next increments were considered: attachments (requires file previews and upload lifecycle work), global provider settings (broader operational configuration), and conversation controls plus draft reliability. Choose the third: the settings endpoint already exists and the daily cap must hold even for retries.

## Behavior

- A conversation settings button opens a dialog for daily invocation cap and reply timeout. Group conversations also expose debounce and maximum rounds. Keep existing pause controls separate. Send only numeric settings; do not overwrite a concurrent pause change.
- Show seconds for durations, convert exactly to whole milliseconds, reject empty, negative, non-finite or unsafe values. Durations cannot exceed 2,147,483,647 milliseconds, the Node timer limit; counts are safe whole numbers. Explain that a cap of zero prevents new calls and triage counts toward the cap. Only group-specific fields appear for groups.
- Keep drafts independently for each conversation in memory until the page closes. Switching conversations preserves text, sending status and failure feedback. Successful sends clear only the unchanged submitted draft; edits made during a pending request survive. A response for one conversation never alters another draft. Capture the conversation id at send time.
- Surface failures of loading messages, pausing/resuming, stopping/resuming all agents and refreshing availability. Keep network and expired-token handling. Offer retry for failed message loading.
- Control retries repeat the original requested state even if the server accepted the first request and its HTTP response failed. Delayed settings/pause HTTP snapshots must not overwrite newer conversation events.
- Retry of an invocation respects availability and daily caps just as a new invocation does. Rejected retries create no invocation and consume no quota.

## Structure

Use a dedicated conversation settings dialog and a separate draft-state hook. Keep HTTP methods in api.ts and lifecycle orchestration in useChat.ts. The App wires controls to state; existing message rendering and token handling remain in place. No new dependencies.

## Verification

Regression tests cover draft switching, edits during send, failure retention, duplicate send prevention, settings conversion/validation, request failure feedback and backend retry limits. Browser tests cover editing settings, saving/reopening them, draft switching and a failed request followed by retry. Run the full unit suite, typecheck and fake-agent Playwright suite. Inspect the settings dialog visually in light and dark modes.
