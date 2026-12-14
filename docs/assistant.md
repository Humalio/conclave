# The Assistant

The Assistant is one agent the operator talks to in the console, and which can do for them what the console does: explain and revise directives, create a project and a team, and prepare the prompt for a new PC. The hub decides what the agent may do, route by route; the agent's own words never decide it.

It is a built-in module (`assistant`), **off by default**. With it off there is no Assistant role, no Assistant tool, its routes answer `module_disabled`, and the route tags below are ignored. Requirement: [SPEC-ASSIST](workflow-reference.md#the-assistant). Decision: ADR-020 in the Blueprint.

This page covers the hub. The console screens (the chat panel, the role control, cards and Undo) are in [the console's Assistant](design-guidelines.md#the-assistant) and use the [operator routes](#operator-routes).

If the console loses confirmation after sending a message, the next send checks the original receipt. When the hub already accepted the message, the conversation shows that original. Later edits and changes to **Allow changes** stay in the composer for a separate send.

## The role

The Assistant is a **role** the operator gives to one existing agent, not a new agent or key.

- At most one agent holds it. Giving it to another agent ends it on the first at once.
- Giving and renewing it need the operator's password, and a code when two-factor is on.
- It lasts 30 days and can be renewed. It also ends when the operator revokes it, when the operator's password or two-factor changes, when that account stops being an active administrator, or when the agent is archived. The hub checks this on every call, so the next call after any of these is refused.
- Ending or moving the role voids its requests, withdraws its open cards and cancels the directive changes it still holds back. The agent is otherwise unchanged.
- The role adds nothing to the agent's team tools: `task_create`, `bp_write`, `message_send` and the rest run with the agent's own key and its team's rules.
- The role's power is on the holder's PC. The operator's view names that PC and warns when the agent has another owner.

### Standby

A switch of a team's way of working can leave the holder [on standby](team-dynamics.md#standby). The role stays in force, because it is the operator's and not the team's:

- The Assistant's wake (the role given, a request sent) still reaches the holder. It is a delivery order of its own, which no other item folds into, so no team work passes with it. It is handed out only while the agent holds the role.
- The `assistant_` tools and `directives_explain` answer, also when a call names the standby team or one of its tasks. Its team tools stay refused, as for any member on standby.
- Requests keep their rules: a change still needs an open request with Allow changes.
- The console's panel says the holder is "on standby in its team; answering as Assistant only", so the operator knows. It says so once the holder is on standby in every team it is in and its time to write a handout has ended.

## Requests

A change needs a **request**: a message the operator sends in the console's Assistant chat.

- Only a signed-in administrator's console session creates one, and only the administrator who gave the role. No agent route or tool creates, edits or forwards a request.
- The sender chooses **Allow changes** for each message. It is off for a question.
- The hub sends the holder a notice with the text, marked as the operator's own words, and wakes its PC as for an operator message.
- A request can arrive just as the holder's turn ends, too late for that turn to read it. So when the PC asks the hub what is left after a turn (the [wake check](connector.md#delivery-orders)), a request the holder has not received wakes it once more, also when its team is stopped or it is [on standby](#standby). This happens once for each request while the hub runs. A request the holder has received makes no extra turn.
- A request can be used for **30 minutes** from the time the holder receives it, and it must be received within 30 minutes of being sent. It allows at most **20 changes**. It also stops working when the operator signs out of the session that sent it.
- A change with no request, another agent's request, an expired one or a used-up one is refused, and **no card is made**. So text written by an agent cannot change the hub, or even ask the operator to.
- A change citing a question is refused: "This request was a question; ask again with changes allowed."

A change asked for in the holder's terminal or phone chat is therefore refused, with a pointer to the console.

### Conversations

The operator's messages belong to one **conversation** at a time (ADR-028). It is kept on the hub under the administrator's account, so it follows them to another browser or device.

- Each request carries the conversation's id, and the holder's notice and `assistant_requests` name it. The first message of a conversation tells the holder to start fresh.
- **Clear** ends the open conversation and starts the next, for every device. The old one is hidden from the popup and the list, and its requests read under earlier chats. Nothing is deleted: requests, replies and changes stay, because Undo and the [audit](#audit) refer to them. Requests to teams and agents are never touched. The holder is told the next request starts fresh. What an agent keeps in its own memory is beyond the hub, so the console promises a new conversation, not that the Assistant forgets.
- A message naming a conversation that was cleared, perhaps on another device, is refused: "This conversation was cleared, perhaps on another device. Reload to continue in the new one."
- Following the operator across devices loosens nothing. A request still works only while the session that sent it is signed in, and Undo and confirming a card still run with the operator's own session.
- **In the console** the Assistant is the first choice of the Requests popup's To picker, offered only while an agent holds the role (otherwise one line says so, with **Give the role**). The Assistant icon and **Ctrl/Cmd + /** open Requests with it chosen; the shortcut never fires inside a text box and is listed under Shortcuts. Two mode chips sit beside the box: **Global** (the whole hub) and **This page**, which puts the team, project or agent on screen in front of the message as one line ("Context: this page, Acme (team …)."). The console shows that line as the mode, so each message and each answer names the mode it used, on every device. The Assistant's menu holds one item, **Clear conversation**, behind the confirm "Clear this conversation? This starts a new conversation. The old one is hidden, not deleted. Requests to teams and agents stay." Only the administrator who gave the role sends.
- **Earlier chats** are the administrator's own requests outside the open conversation: the list shows them, read only (no Undo or cards), while its Who filter is Assistant. Another administrator's requests are neither listed nor counted.
- In the Requests list the conversation is one row: **Waiting** until its last message has a reply, **Needs you** while a card of it waits, **Done** when answered with nothing pending. **Working** is not used for the Assistant. Every Assistant route is an administrator's, so a member never sees these rows, and `/api/asks` never carries them.

## Route tags

Every admin route carries one Assistant tag, in core (`server/src/admin/assistantTags.ts`, or the module's `contributes.assistantTags`). A route with no tag is `never`, and a test fails for any route without one.

| Tag | What the Assistant gets |
|---|---|
| `read` | It reads the route. |
| `read_request` | A bulk or content read (files, exports, handouts): it reads it only while it has a request of the operator's. |
| `undo` | It changes it with a request that allows changes; the operator can undo. |
| `confirm` | The call becomes a card; nothing happens until the operator confirms it. |
| `never` | Refused. The operator does it in the console. |

**`undo`** covers only changes the hub can restore:

| Change | Undo |
|---|---|
| Create, edit, retire a directive; add or remove an exemption | Cancels it while held; later restores the stored version. |
| Create, edit or retire a Library item; assign it or exempt someone ([agent-library.md](agent-library.md)) | Retires a new item, restores an edited one's earlier text, fields and brief mode (inline or reference), restores a retired one, and removes an assignment or exemption. |
| Create a project | Closes it. Nothing is deleted. |
| Edit a project: name, kind, status, parent, single team, outside systems, status meanings, keywords | Restores the earlier values. |
| Create a team | Stops it. |
| Edit a team: name, keywords, lease, review rounds, stall time, close on approval, feedback nudge, wake everyone | Restores the earlier values. |
| Pause or resume a team | Does the opposite. |
| Add a PC (only through `assistant_onboarding`) | Voids the code, if the PC has not paired. |

Other fields of those two edit routes (a team's goal, limits, recruiting, checkpoints and who reviews; a project's review policy, task intake and member access) are refused: they are the operator's to change in the console. A new team takes its name, goal, members (agent and role), project, keywords and timings; messaging grants, limits, checkpoints and a member's chosen key are refused the same way. The holder cannot be one of its members: the role's rights and team rights are never mixed.

**Team dynamics** ([team-dynamics.md](team-dynamics.md)): it reads a project's ways of working and a team's, and previews a switch or an edit; a preview writes nothing. Saving, editing or deleting a way of working, setting a project's default and switching a team stay with the operator (`never`).

**`confirm`** covers what stays with the operator: deleting data (a project, a share, a feedback report, a vault file, an idea), approving (an onboarding request, a recruit, a PC pairing or folder, a connector version, a skill, an access request), adopting an agent's directive suggestion, and settings that widen access (a lockdown, connector auto-approval, owner enforcement, project walls, a person's grants).

**`never`** covers everything else, including keys (issue, rotate, hand over, rules, binding, end logins), resets and restores, sign-in and people's passwords, modules, anything that asks for the operator's password again (database clean-up, removing a PC), anything that returns a key or code, optional-module credential records, including their lists, and the Assistant's own operator routes.

## What the holder's tools do

The seven tools are listed only for the current holder. They need no grant; an explicit deny rule on its key still refuses them.

| Tool | What it does |
|---|---|
| `assistant_requests` | The role's end date, the operator's open requests (this marks them received), open cards, recent changes. |
| `assistant_routes` | The routes it may use, with their tag. |
| `assistant_read` | Reads a `read` route. |
| `assistant_change` | Calls an `undo` route, or makes a card for a `confirm` route. Needs `request_id`. |
| `assistant_reply` | Posts its answer in the chat panel. |
| `assistant_onboarding` | Adds a PC. The prompt goes to the operator's panel, never into the answer. |
| `directives_explain` | The directives of an agent, a team or a project: scope, precedence, reach, exemptions, and rules with the same title or text at two scopes. Facts only; any explanation is the agent's own reading. |

A tool calls the route inside the hub, as the administrator who gave the role, so sign-in scope, input checks and the route's own rules apply as for the console. The pass the hub uses for that call is random, held in memory and usable once, for that one route.

**Reading.** An answer is at most 20,000 characters; `offset` reads on. It is labelled as data (L2): much of it was written by agents. A field that carries a key, password, code or ready prompt is removed whole, whatever it holds; key and code shapes are blanked in other text; and a file that is not text is not shown. Every read is counted per route and hour, and each finished hour is written to the audit as `assistant.reads`. **Bulk and content reads** need a request of the operator's, with or without changes allowed, and each is audited on its own: the audit export, vault file contents, shares, exports, attachments, checkouts with their handouts (a team's open checkout too), skill files (a skill version or suggestion as well as a single file), conversation exports and the log of agents' tool calls (it repeats the text they sent, files and handouts included). A route that answers with the same file or handout text as one of these needs the request too.

Plain reads do include what people and agents write in the hub's own records (messages, tasks, Blueprint items and design pages, directives, ideas and feedback), one capped page at a time. The list of checkouts shows their state, never a handout.

## Switching the module off

Switching `assistant` off cancels every directive change still held and voids every open request, so nothing asked before applies or can be used when it is switched on again. The role stays until it ends by itself, and an open card stays until it expires: it still needs the operator's confirmation.

## The directive hold

A directive reaches agents as a rule they follow at once, so the hub **holds** an Assistant's directive change for 10 minutes. During the hold nothing an agent reads changes and no agent is told. The panel shows the text before and after and who it reaches. The operator can **Apply now** or **Undo**; an undone change never reaches an agent. After 10 minutes the hub applies it, and the usual notices go out. A change that can no longer be applied (the directive changed meanwhile) is marked failed with the reason.

## Cards

A `confirm` call makes a card instead of acting. It is listed in the chat panel and in Needs you.

- The card shows what the operator asked for, the route, and what will be sent.
- The card and each change carry `things`: what they act on, as `{kind, id, name, on}`, from the hub's tables; entries without `on` only name ids among a change's values. A card records its names when it is made, so one about something since deleted still names it.
- Only a signed-in console session confirms or declines it. The Assistant cannot.
- It works once, for 24 hours, and is refused if what it changes has changed since it was made.
- At most 10 cards wait at a time.
- Confirming runs the route with the operator's own session, so its answer (for example a new prompt) goes to the operator's screen only.

## Undo

The panel offers **Undo** for 7 days. It restores the stored earlier state **only if nothing changed since**; otherwise it is refused and names who changed it. A project or team is closed or stopped, never deleted.

An Assistant may make 30 `undo` changes an hour. More are refused and raise an alert.

## Audit

A change the Assistant makes is recorded with the agent as actor and, in its details, `on_behalf_of: operator`, the request id, the first 200 characters of the operator's message, and the card id when the operator confirmed one. `GET /api/audit?actor=assistant` (the console's **Assistant** filter) lists these.

## A new PC

"Create a project and give me the prompt" is: `assistant_change` for the project and the team, then `assistant_onboarding` with the PC's name. The hub renders the prompt and its one-time code and keeps both in memory for the panel until the code expires; they are not stored, and neither is part of the tool's answer. Approving the paired PC stays the operator's, as in [onboarding](onboarding.md). After a hub restart a prompt not yet read is gone: **New prompt** on the PC makes another.

## Operator routes

All are administrator console routes, tagged `never`.

| Route | What it does |
|---|---|
| `GET /api/assistant` | The role and its holder's PC, warnings and whether it is on standby (`standby`), held changes, open cards. |
| `PUT /api/assistant/role` | Gives or moves the role (`agent_id`, `password`, `totp`). |
| `POST /api/assistant/role/renew` | Another 30 days (`password`, `totp`). |
| `DELETE /api/assistant/role` | Revokes it. |
| `GET /api/assistant/requests` | The chat: requests with their replies, changes and cards. Pass both `before` and `before_id` from the last result to read the next page, including messages sent at the same time. `scope=current` gives the open conversation only, `scope=earlier` the administrator's own requests outside it. |
| `POST /api/assistant/requests` | Sends a message (`text`, `allow_changes`, optional `conversation_id` and `submission_key`). With `recover_existing: true`, an edited retry returns the saved message so the console can keep the edits as an unsent draft. |
| `GET /api/assistant/conversation` | The open [conversation](#conversations) as one list row: its state, last message and how many earlier requests there are. |
| `POST /api/assistant/conversation/clear` | Clears the conversation identified by `conversation_id`. Repeating a clear returns the current conversation and `already_cleared: true`. Refresh before confirming a clear from an older console. |
| `GET /api/assistant/requests/:id/prompt` | The PC prompts made for that request. |
| `POST /api/assistant/changes/:id/undo` | Undo. |
| `POST /api/assistant/changes/:id/apply-now` | Applies a held directive change. |
| `GET /api/assistant/cards` | Cards, open first. |
| `POST /api/assistant/cards/:id/confirm` | Confirms and runs it. |
| `POST /api/assistant/cards/:id/decline` | Declines it. |

The panel shows the holder's replies as markdown without raw HTML, and links in full.

## What is not covered

- Routes added later are `never` until someone tags them.
- Merging directives is done as one new directive and the retirements of the old ones.
- A change with no stored version to restore, and not on the confirm list, is `never`.
- Connectors wake the holder with the words for an operator message; the notice says it came from the Assistant chat.
