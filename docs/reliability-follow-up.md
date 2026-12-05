# Reliability implementation verification

## Interruptions and retries in Requests

Chrome reproduced a duplicate from closing and reopening the phone-sized Requests popup while a successful Send response was delayed. The original request already existed, but its text remained ready to send. The repaired composer clears the accepted text only if the visible draft still matches the receipt. Switching teams while waiting preserves the other team's draft and list. A focused console test also checks that a successful Assistant send preserves the next message typed while it was waiting.

Dismiss now returns the same result on retry, so Undo knows whether to reopen a request. A Dismiss from a stale view is rejected after the request is reopened. Migration 0249 preserves the original dismissal result for older records with a retained audit entry. The API tests cover a lost Dismiss response and an Undo delayed past a second dismissal, including timestamps in the same millisecond.

Closing an Ask settles its old inline instructions. A reopened Ask carries its attempt explicitly so an agent's first login can see it and link work even if Close and Reopen happen in the same millisecond. The hub removes newly tagged stale requests from connector polls without dropping active requests that share the order. The connector's request format did not change. Orders already handed out can still start a turn.

Two follow-up passes found no new reproducible failures. The focused Windows pass had 158 passing checks and included separate Chrome probes for reopening the composer and switching teams mid-send. The full Ubuntu WSL run on `f4abd42` passed 4,622 tests, skipped 82, and completed all four scripted release journeys with the existing budget. Both older and current connector wake payloads are covered by the server checks.

## Real Codex connector trial

The [local trial runner](../server/scripts/real-codex-trial.mts) creates a disposable loopback hub, a connector and dedicated agent folders. It uses the Codex account already signed in on the PC. It does not import provider credentials or modify the user's Codex configuration. Run it from `server/` with Node 26 and installed dependencies, passing the executable and a scratch parent directory. For example, in PowerShell:

```powershell
node --import tsx scripts/real-codex-trial.mts (Get-Command codex).Source C:/Workspace/Temp
```

On Windows, the connector launched the real Codex CLI coordinator and worker. The worker submitted `FINDING.md` through MCP after a separate run showed that the local Codex sandbox blocked native shell commands. A real, already-connected Codex app-server reviewer received the fallback `chat_in_use` and made no tool call until the test operator sent a prompt. It then read the current attachment and approved it. The CLI coordinator woke again, closed the task, and sent the final reply. Both the task and request reached Done. This tests a disposable app-server chat. The user's existing Desktop conversation was outside the trial.

An earlier real CLI launch emitted `thread.started` and exited before `turn.started`. The next connector wake attempted to reuse that ID and Codex returned “no rollout found”. The guard now discards a newly announced thread if there is no evidence that the first turn started or reached a resumable usage pause. Retaining every announced ID would save context when the conversation was already written, but repeats the observed failed resume when nothing was written. Operator Stop and task sessions that reached a turn retain their previous behavior. The task and inbox regressions failed before the change and passed after it. The focused Node 22 connector and open-chat run passed 101 tests.

For automatic waking of an open Codex chat, Conclave still needs a supported way to start a turn in an opted-in idle session. The current fallback leaves the work for the next prompt. The CLI launch path works independently. A later test should verify native Codex worker file access using the intended policy. This trial used inline MCP attachments and a local unsigned connector.

The local `reliability/compound-fixes` branch applies the tested proposal to the reliability stack at `0a61982`. It includes three additive migrations for operator submission receipts, required task artifacts, and task creation receipts. The connector candidate is 1.0.19.

| Area | Behavior under test | Evidence |
| --- | --- | --- |
| Request intake and lifecycle | The same submission intent returns one receipt across repeated sends, including after a lost response and mobile reload. An unsent draft survives in the same browser tab. Choosing new identical words after acceptance creates a separate request. Reopen restores visibility. Stale Close, Reopen, Undo and final replies cannot replace the current attempt. | [Request regression tests](../server/test/requests.test.ts) and local Chrome against a loopback hub. |
| Task creation and review | A task creation key creates and links one task even if two sessions retry together. Submit and review request IDs survive concurrent calls. Retrying a withdrawn submission cannot roll back corrected files. A declared deliverable needs its current required paths and independent review. | [Submission replay](../server/test/no-repeat-work.test.ts), [current-version review](../server/test/task-resubmit.test.ts), [request linkage](../server/test/requests.test.ts). |
| Completion and operator decisions | Open questions, blocked or overdue tasks, cancellation and corrected decisions remain visible. A refusal to decide leaves dependent work blocked. Old choices are rejected after a combined option and context update. A finished linked task wakes the recipient when an answer remains outstanding. | [Request regression tests](../server/test/requests.test.ts) and [scripted build](../server/test/release-build.test.ts). |
| Wake and recovery | The hub excludes expired orders and separates distinct task scopes. Approval holds and first wakes can be retried. Reconciliation checks unread requests and task pickup. Pausing one team leaves other teams with the same coordinator eligible. A replacement connector handles scoped runs whose file grant was lost, and stale task attempts and Stop orders are checked before acting. | [Hub wake tests](../server/test/wake.test.ts), [recovery journey](../server/test/wake-recovery.test.ts) and [connector wake tests](../deploy/client/connector-wake.test.mjs). |
| Work access and usage | The connector tests a small write inside a managed folder after checking authorization. Windows reparse checks for broker file calls use a bounded asynchronous subprocess. Rate limits are scoped by provider and profile. A malformed or unattributable usage row leaves valid rows available, including measurements attributed to a former PC. | [Managed file tools](../deploy/client/connector-workfiles.test.mjs), [connector usage](../deploy/client/usage.test.mjs) and [hub usage](../server/test/connector-usage-batch.test.ts). |
| Diagnostic privacy | Calls exports default to metadata, with an explicit audited content export. The access log records routes and outcomes without raw query values or path identifiers. | [Calls export](../server/test/audit-export.test.ts) and [emitted access logs](../server/test/access-log-privacy.test.ts). |

The [local folder upload suite](../server/test/share-local-folder.test.ts) exposed a Windows connector-only case. A PC can report its platform before any bridge metadata exists. The hub now uses that platform to validate the path and preserves the existing agent-folder boundary.

The [request suite](../server/test/requests.test.ts) pauses a file upload while the operator closes and reopens its request. Task creation rechecks the request attempt before linking, so the delayed create leaves no orphan or stale task. It also checks a delayed Close from an earlier view after the current attempt reopened.

The same suite answers a blocking decision after an agent sent a premature final reply. The earlier reply stays in the timeline and cannot complete the request. Completion requires an answer or report that follows the operator's decision.

The [pause and resume suite](../server/test/paused-wakes.test.ts) checks that a task-only resume queues the task's wake once. Its resume summary stays in the inbox. Distinct task scopes and independently actionable inbox work can still require separate orders.

The [wake suite](../server/test/wake.test.ts) delivers a newer run while reports from a previous one are in flight. Late reports for the previous run leave the current run intact. A stopped run stays stopped, a queued item preserves an existing rate-limit deadline, and a heartbeat with an older activity timestamp leaves the pause in place. The hub stores up to 64 displaced run IDs per agent. Reports from connectors without run IDs still use the task and session fallback.

The [request suite](../server/test/requests.test.ts) also records an answer and its blocking decision in the same millisecond, including confirmation of a relayed choice. A fresh reply after the decision is required. If a valid replacement task has already passed review, cancelling obsolete work preserves that reviewed result and requires a fresh answer.

The failures in this pass cluster around event order. A false Done can hide unfinished work from the operator. A stale wake can misreport who is running or when work can resume. These synthetic journeys measure the effects of those failures. Production frequency and diagnostic exposure remain unmeasured.

## What the scripted build verifies

The fixture runs the real hub and connector with scripted workers. It sends one operator prompt and needs no answers. It verifies both review approval modes and a coordinator exit immediately after task completion. A reviewer retrieves the current submitted artifact into a separate directory and verifies it there. A freshly authenticated operator downloads the same bytes. In the reviewed runs, the ordinary modes used two coordinator turns each. The simulated exit used a third recovery turn. Model usage is synthetic.

## Combined recovery checks

- The [seeded request test](../server/test/requests.test.ts) combines a lost confirmation, a second operator session, pause and resume, and replays of current and obsolete submissions. It checks one receipt, one request delivery after resume, two review rounds, the operator decision before Done, and the exact downloaded bytes. Replay a particular order from `server/` using `npx vitest run test/requests.test.ts -t 'seed 1271'`. The other fixed seeds are 17 and 31279.
- The [scripted build](../server/test/release-build.test.ts) drops the first response containing a review order, restarts the local broker and wake controller from their existing connector folder, then gets the same order through a fresh poll. The test advances the stored handoff age to exercise normal redelivery without waiting two minutes. It also forces the coordinator to exit after closing the task, verifies one final reply and compares the operator's download with the reviewer's copy.
- The [diagnostic check](../server/test/access-log-privacy.test.ts) follows one synthetic marker from Requests through an actual MCP call. It verifies the marker is present in authorized detail and in the explicit content export. The access log, default Calls export and Audit export omit it. Signed-out requests cannot fetch the content export. Both admin export modes create audit entries.

Chrome reran all six local probes successfully, including losing the acceptance response, reloading at phone width, retrying, and resuming the team. On `5e798db`, all four scripted builds passed on each platform in isolation. The new recovery case used three coordinator turns, one worker turn, one reviewer turn and 3,500 synthetic tokens. It took 7.169 seconds on Windows and 3.910 seconds on Ubuntu WSL. Its direct-agent control used 125 synthetic tokens and took 0.609 and 0.425 seconds respectively.

The first full Ubuntu recheck on `953a672` produced 4,596 passes and 92 skips. One suite timed out in setup and teardown while additional test jobs shared the host. Its ten tests passed in isolation. Scripted builds run alongside the broad sweep also reached the time cap, including the ordinary cases. The isolated reruns kept the same cap.

A full run of `5e798db` without competing test jobs passed all four scripted builds and 4,599 tests. One other suite reached Vitest's default ten-second setup limit and 93 tests were skipped. The runner now gives setup and teardown the same 20-second allowance as test bodies. This gives test hubs more time to start or close under contention, at the cost of making a genuinely stalled fixture take up to 10 seconds longer to report. The release fixture keeps its 30-second budget.

A clean Ubuntu WSL export of `1c20e8b` built with Node 26 and passed the full core run with 4,610 passes, 82 skips and no failures. Both suites that timed out earlier passed all 21 checks in a separate run. All four scripted builds passed during the full run, including review redelivery and coordinator recovery in 4.382 seconds.

## Local test results

- Chrome passed all six browser probes. These covered draft recovery, a lost successful response, paused retry and Resume on a phone-sized viewport, and accepting a retry before the agent had created any task.
- The public and private module overlay passed all 1,761 tests. The private contract snapshots include the updated tool schemas and the connector routes.
- Focused server and connector runs passed. The full parallel Windows runs had failures and timeouts. Six affected server suites passed on serial rerun with 86 passed and one skipped. The three packaging and setup files that were rerun with less parallel load passed all 28 checks at Node 22.
- The final scripted builds passed in 10.851–13.674 seconds. The ordinary builds recorded 3,000 synthetic tokens and the recovery build recorded 3,500. The direct-agent fixture used 125 synthetic tokens for each comparison. These measurements describe the scripted tests.

- The controlled Windows Node 26 core Vitest run at `8224d32` passed 4,600 tests and skipped 78 with two workers. On follow-up `300f881`, Windows passed 145 targeted state and migration checks and 23 access and diagnostic privacy checks. The matching public and private module overlay passed 79 targeted checks.

- The full Windows Node 22 connector and deployment helper suite passed 1,283 tests and skipped nine on `300f881`.

- A clean source export built on Ubuntu WSL with Linux Node 26. All three scripted release journeys passed with a long connector path after the fixture forwarded `XDG_RUNTIME_DIR` to the MCP subprocess. The hub and connector kept the existing private socket policy. The journeys took 3.780–4.211 seconds from request to recovery and verification in that run.

- The full Ubuntu core run at `300f881` passed 4,605 tests, skipped 82, and had one failure. The module-loader rejection fixture assumed it was under a shared temporary directory. After giving the synthetic module folder an explicit group-writable mode on POSIX, the module-loader suite passed 34 tests and skipped one on each OS. The full Ubuntu suite ran before that fixture correction.

## Design choices

- **Durable receipts over timing-based deduplication.** Identical words can express two intentional requests. Independent submission keys preserve that option and let a retry recover the existing receipt. Clients must retain their key until they learn the outcome.
- **Explicit deliverables over classifying free text.** The coordinator declares required paths on file-producing tasks. This protects the accepted version and leaves answer-only tasks usable. Release runs still need to demonstrate that actual models consistently make the declaration from uncoached briefs.
- **Metadata first for diagnostics.** A routine export contains less business text. An authorized operator can explicitly export detailed arguments for investigation, with the choice recorded in the audit. Existing detailed exports or previously collected logs are governed by their deployment's retention policy.
- **Stop and recover a scoped run after connector restart.** Its temporary file grant can be re-established only for a currently valid task attempt. Ending and recovering the run has a cost, and its existing work and session remain available.

## Release evidence still required

Run the signed candidate on clean Windows and Linux test hosts with an actual supported provider and the oldest supported connector Node. Include Add PC, mixed-version upgrade, real command execution under approved scope, a separate machine for reviewer retrieval, and an uncoached operator. Record measured run time, provider usage and actual billing data. Capture a comparable single-agent run under the same brief and independent verification. Verify production log forwarding, retention and access separately. Connector changes require a connector release.

In the rehearsal, give the operator one brief and observe where they have to intervene. Repeat with a lost send confirmation, a connector restart before review, or an exit after task completion. Record the request receipt, the number of tasks and review rounds, the time and reason shown for each wait, and the downloaded artifact checksum. Use a fresh synthetic marker to check forwarding and retention in the intended environment.
