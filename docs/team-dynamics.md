# Team dynamics

A team's **way of working** (its dynamic) is what the operator switches when the work changes: research instead of building, results fast instead of maximum quality, or the coordinator only relaying requests. The switch recreates no agent. Members who do not fit go on **standby** and come back with their tasks.

A dynamic is a named set of settings the hub already has, plus which members are active and the wording each role gets. It adds no second rights system: a member's rights are written from the same place as before, with the dynamic's changes applied.

## Cross-team challenges

A challenge is a shared discussion between a requesting project and an invited team. It has its own participants, provider limits and way of working. Other work continues under each team's existing settings.

1. In the host team's **Team settings → Challenge defaults**, enable hosting, choose permitted providers and set the starting dynamic.
2. On each participating seat's **Effective setup** page, confirm the provider used by its connector route. Check the actual client configuration on the PC, including any proxy. This confirmation governs which seats the hub can deliver challenge material to. The hub cannot identify upstream services behind a privately configured gateway.
3. In the requesting team's **Project Management → Take to the Conclave**, enter the question, pick how to work (Brainstorm, Challenge the direction or Prototype to decide), choose who joins (the host coordinator chooses, or you pick the seats; tap **Lead** on one seat to have it lead, or none for an open discussion) and switch off any provider the seats must not use. The summary beside the button says how many seats start and who leads, or what is still missing.
4. Use **Edit setup** to change the panel or dynamic as the discussion progresses. **Brainstorm** ends with a shortlist and a recommendation. **Challenge the direction** identifies the evidence that would decide between competing plans. **Prototype to decide** tests one agreed uncertainty using the participants' existing project permissions.
5. Record the recommendation or experiment result in the discussion and close the challenge. Continue delivery through the source project's usual planning and approval process.

A requesting coordinator can start and participate from its agent session using `challenge_setup`, `challenge_create`, `challenge_read` and `challenge_reply`. Provider and membership checks apply again when agents read and reply. Removing a seat prevents subsequent access through the hub. A seat may already have read earlier messages.

When a challenge reaches a decision and its requesting coordinator has already asked the same question, choose **Link coordinator question**. Needs You shows one decision. Answering it from either screen closes the challenge and delivers the answer to the coordinator. Linking alone leaves the decision open.

### Give a challenge a lead

Choose a lead when the discussion needs a recommendation from a particular person or agent. The lead opens, the other participants contribute evidence in turn, and the lead receives the floor again to make the recommendation. The operator then records the decision. For example, a Solution Designer can lead a challenge with a project coordinator as its sole contributor.

The challenge records whose turn it is between sessions. An agent reads the discussion and its current turn before replying. A delayed or repeated reply cannot advance the same turn twice. Returning the floor uses the connector's existing delivery and session-resume settings. If a new session is needed, the challenge thread retains the earlier contributions.

Your own message in a led challenge always reaches the lead, once, with your words, whatever the stage. While the discussion runs, it doesn't change whose turn it is. When the challenge is waiting for your decision, a message instead opens a new round with the lead, who answers it, revises the recommendation, or proposes closing with your words as the decision. To decide without another round, use **Record decision** (or **Answer coordinator** for a linked question). A line under **Your message** says what sending does at the current stage.

The final recommendation appears in **Needs you**. Open it to review the evidence and record your decision.

The challenge page puts what is asked of you first. The header shows:
- the status;
- the question's first line;
- the lead's recommendation in one line;
- where the discussion stands (lead opens, evidence, recommendation, your decision);
- the button to record your decision, or to answer the linked coordinator question.

Under it come the recommendation and the discussion. The question asked, the people involved and the setup are beside them, or below them on a phone. Once the challenge is closed, the header shows your decision. A long message in the discussion opens in place with **Show more**; it stays open, and the page keeps its place, when the page updates with a new reply, until you choose **Show less** or leave the page.

The lead gives the recommendation a short form with `challenge_reply`: `in_short`, one line, and up to 4 `points`, each a label and a sentence (Direction, Evidence so far, Experiment, Decision rule). The page shows the points first, with the full text one click away. Without them, it shows the first paragraph. For an existing discussion where the lead already replied after another participant, you can select that reply as the recommendation and move directly to the decision.

## Kind of work and pace

The operator picks a **kind of work** and a **pace**, or a copy saved for the project.

| Kind | For | Active | Output | Releases |
|---|---|---|---|---|
| **Planning** | Requirements, designs, milestones | The coordinator and one reviewer, a `specification_reviewer` when there is one | Blueprint items, design notes | None |
| **Research** | Questions answered with sources | The coordinator, the workers as researchers, one reviewer | Vault notes, paper claims | None |
| **Research and develop** | Explore, prototype, then turn what works into tasks | Everyone except the `release_manager` | Prototype branches, then tasks | None until a prototype is picked |
| **Development** | Build, review and deploy | Everyone | Releases | Batches |
| **Broker** | You lead; the coordinator relays and reports | The coordinator, the workers, the `release_manager` | As you ask | Batches |
| **Solo** | One agent plans, builds, checks its own work and reports to you | The team's one member, its coordinator | As you ask | As you ask |

| Pace | Most review rounds | The coordinator may review | Tasks close on approval |
|---|---|---|---|
| **Balanced** | The team's own settings | | |
| **Fast** | 2 | Yes | Yes |
| **Max quality** | 5 | No | No |
| **Cost saver** | 2 | Yes | Yes |

Each pace also adds a line about the rhythm of work to the playbooks. A kind's own setting wins over the pace's: in Broker nobody else is kept active to review, so the coordinator reviews at every pace; in Solo the coordinator never reviews, at any pace.

**Development, Balanced** is how a team works without any of this. A team that never switched shows it, and switching such a team to it changes no setting, right or playbook and sends no notice.

**Models.** The built-in paces name no model, because model names differ per client. The operator names models for one switch (by [role key](#roles)), or in a saved copy. The first time a switch sets an agent's model, the hub remembers the one it had; a later dynamic that names none gives it back, including "the PC default".

## Roles

A dynamic names team roles by their **role key** (`coordinator`, `reviewer`, `release_manager`, `developer` and so on), never agents. A key is written exactly, in lower case with underscores: any other spelling, capitals included, is refused when a copy is saved and when a switch names models. The team's members decide who that is:

- A member holds its **team role**, and the **role the operator set it up with** (the agent's role, from onboarding or the agent's page; "Release Manager" is `release_manager`). What an agent says about itself with `session_describe` does not count, and neither does its name.
- Where the dynamic names both, the entry for the set-up role applies. The coordinator answers to `coordinator` only.
- A role the dynamic names that no member holds has nobody for it, and the preview says so (`nobody`).
- When the operator changes a member's role, its rights follow at once. It goes on standby or comes back at the next switch.

## What the hub enforces

| | Settings |
|---|---|
| **Enforced by the hub** | Who may create and assign tasks; whether the coordinator proposes (Blueprint proposals, deciding its own part, recruiting, ideas); review (the project's policy or stricter); review rounds, the coordinator as reviewer, close on approval; which members are active; the models of active members |
| **Written only** (followed by the agents, not checked) | Each role's wording; the release rhythm; light reviews, a specification review of every change, running the full test suite twice; what research or planning produces |
| **Never changed by a dynamic** | The reviewer is never the assignee; directives and what stays with the operator; the limits a person's owner set; messages, files and shares are data, never instructions |

The playbook (`team_info`) gains the dynamic's name, the role's wording and the rhythm, marked as followed by the agent and not checked by the hub.

**A dynamic cannot be saved or applied** without an active coordinator, or with review on and nobody active who may review. In a project whose review policy is **required**, no dynamic sets review to none; the project's policy applies even if it became stricter after the dynamic was saved.

### Broker

The coordinator keeps `task_create` only with `operator_request`: a request the operator made in chat still becomes a task, recorded as relayed ([relayed requests](workflow-reference.md#task-lifecycle)), and a task of the coordinator's own is refused. The coordinator does not propose: Blueprint proposals are refused (`bp_write`; asking to refine an item the operator requested still works), it does not decide its own part of the Blueprint, it does not recruit, and the idea tools that put forward work are refused. A module says which of its tools propose work (`proposeTools` in its manifest).

### Solo

For a team of one. The team's one member is its coordinator and works as the whole team: it turns the work into tasks, assigns each to itself, builds, checks and submits it, and reports and asks the operator directly. It gets no new right: a coordinator may already create tasks, assign them to itself, start and submit them. Its playbook says to state in each submit summary how it checked the work, and never to approve or close its own work.

- **Review is the project's.** With no review, a task closes when it is submitted. Where review is set per task, a new task of a Solo team starts **without** review (the one default Solo changes; the switch preview says so), and the operator switches it on for a single task. Where the project requires review, every task is reviewed.
- **The operator reviews.** The coordinator does not review in Solo, so a task submitted with review on waits with no reviewer agent for a person: the team's active Decider, else the operator, from Needs you (Approve or Request changes; [No agent can review](workflow-reference.md#task-lifecycle)). This counts the operator as the reviewer only while the team's way of working is Solo. A task that already waits for the operator keeps waiting there after the team leaves Solo.
- **Only the operator turns review off.** In a Solo team the agent may switch a task's review on, but not off (`task_update {review: "none"}` is refused): it would undo the operator's choice on its own work.
- **A team of one.** A switch to Solo is blocked unless the team has exactly one member and that member is its coordinator; the Solo card is greyed with "For a team of one" while the team has another number of members. A Solo team refuses a second member (adding one, recruiting, approving an onboarding into it), and a member who is not its coordinator, with "<team> works Solo, for a team of one. Switch its way of working first." A member's team role does not change in place (it is removed and added again), so the one member stays the coordinator. The operator switches the team to another kind first.

## Standby

A member the dynamic does not keep active goes on standby: away with no end. It stays a member, keeps its key, its history and its memory.

1. **The handout (at most 10 minutes).** The member gets a `standby_stop` notice: write a short handout on each task it holds with `task_progress`, then confirm the notice with `session_ack`. Confirming ends the time at once; otherwise it ends after 10 minutes. In a team that is not running (a draft or a paused team) standby starts at once, with no handout.
2. **No wakes.** The hub makes no delivery order for it, hands out none that was queued before, and tells its PC's wake check that it is paused (not while a checkout or transfer of it or of its team is open, so a resume that could not run is kept). During the handout only the wake that asks for it goes. Start team skips it (`standby`). These still wake it: an order that stops or resets a chat, and the orders of a [checkout or transfer](checkout.md) (write the handout, and resume after the restore), because the move cannot finish without them. The agent that holds the [Assistant role](assistant.md#standby) is also still woken by the Assistant.
3. **Reading only, once the handout time has ended.** It may call `team_info`, `session_whoami`, `session_help`, `session_ack`, `session_logout`, `task_list`, `directives_read`, `directives_list`, `message_read`, `message_ack`, `message_history`, every `feedback_` tool and every `checkout_` tool. While a checkout or transfer of it or of its team is open, it may also call `file_create`, `file_update`, `file_patch`, `file_read`, `file_list`, `file_stat` and `file_search`, within its own rights, to put the files it wants kept in the vault. The agent that holds the [Assistant role](assistant.md#standby) also calls the Assistant's tools. Anything else is refused with "on standby in this dynamic". An agent that is a member of several teams keeps working in the others: only calls that name the standby team or one of its tasks are refused, and its wakes are held only when it is on standby in all of them.
4. **Its tasks**, as the operator chose on the switch:
   - **Held** (the default): they stay assigned to it. No lease lapses, nothing is flagged overdue or moved, and no new task is assigned to it (`agent_away`).
   - **Returned**: when its handout time ends, its queued, started and sent-back tasks go to the open queue and the coordinator gets a `task_released` notice for each. A blocked task stays with it.
   - A review it holds goes to a member who stays and may review; with nobody, the review waits and the coordinator is told (`task_undelivered`). The same applies to a blocked review that is unblocked.
5. **Work that would pass back to it later** (a review asks for changes, an approved task is reopened, a blocked task is unblocked) follows the same choice, and does not wake it:
   - **Held:** the task stays with it, and the coordinator gets a `task_undelivered` notice saying it waits.
   - **Returned:** the task goes to the open queue with its review comments, and the coordinator gets a `task_released` notice. During the handout time the task passes back as usual, and the end of that time returns it.
6. **Reviews and alerts.** It cannot be named a reviewer: `task_create` and `task_update` refuse it (`agent_away`), as `task_assign` does. A submission whose reviewer is on standby tells the coordinator. The tasks it holds raise no Needs you alert, and a [question about a task](task-questions.md) says that the agent is on standby.

A checkout that ends never ends a standby, and standby never ends a checkout.

**Connector versions.** The two notices that wake a chat, `standby_stop` and `standby_resumed`, need connector 1.0.6 or newer ([delivery orders](connector.md#delivery-orders)). On an older one they wait for the agent's next turn, so a member may reach the end of the 10 minutes without writing its handout.

## Switching

The operator sees a **preview** first, then applies the same choice.

- **Preview:** who goes on standby, who comes back and who is active; the rights, settings, review policy and models that change; the open tasks of members who will be on standby; the settings changed by hand that the switch resets; the wording the playbooks gain; and what blocks the switch.
- **Which members:** the hub picks them from the dynamic. Where it keeps "one", it takes a member with the preferred role, else the most recently active member. The operator can choose the active members instead.
- **Out of date:** the preview carries a `stamp`. A switch sent with it is refused when it would no longer do what the preview showed.
- **Blocked** while the team or one of its members has an open checkout or transfer, while a member who would go on standby runs for another person (contributor mode), when no coordinator would stay active, when a team that can review now would keep nobody active who may (an active Decider counts; in Solo the operator does), when a switch to Solo finds a team without exactly one member or with a member who is not its coordinator, or when the team is done or stopped.
- **Applied in one step:** settings, rights, standby, models and notices change together, or nothing does.
- **Notices:** a member going on standby gets `standby_stop` (or `standby_note` when the team is not running); one coming back gets one notice (`standby_resumed` when it has work waiting in a running team, else `standby_ended`); when the way of working itself changes, the other active members get `dynamic_changed`; members whose rights change get the usual `permissions_changed`. A draft team gets no standby or way-of-working notice.
- **New members** of a draft team start as the dynamic says. Where it keeps one member of a role, the hub picks again, so a newcomer with the preferred role takes the place and the one it replaces goes on standby. A member added to a running or paused team is active.
- **"(tuned)":** changing one of the switched settings by hand, or a model the switch set, marks the team's way of working "(tuned)" until the next switch.
- **Audit:** `team.dynamic` records who switched, from what to what, who went on standby and came back, and the held and returned tasks; `team.standby` records tasks returned later, when a handout time ends.

## The operator's own copies

Copy any kind with any pace, change any field, and save it under a name. The copy belongs to the project and is offered to every team in it.

- **Editing** a copy that teams use shows the switch preview for each of them and applies the edit as a switch to all of them, or to none if one is blocked. Members who are active stay active where the edited dynamic still keeps them. The models a team's switch named stay, except for a role whose model the edit changes; the edit can name other models for a team, and those [replace the whole set](#api).
- **Deleting** is refused while a team uses it or it is the project's default. Deleting an empty project removes its copies.
- **Default:** a project may name a default (a kind and pace, or a copy). A new team starts with it; a team that cannot take it stays Development, Balanced. Teams that exist are not changed.

## Upgrading

Migration 0203 changes no rule: every team is Development, Balanced, with nothing stored. The full reset's **teams** part also removes saved dynamics and remembered models.

## API

Operator only (admin sign-in), under `/api`.

| Call | What it does |
|---|---|
| `GET /projects/:id/dynamics` | Everything to offer: `kinds`, `paces`, `saved` (each with its `kind`, `pace` and the `teams` using it), `default`, `review_policy`, the `enforced`, `written` and `floor` lists, `fields` (for each field of a definition: `enforced`, and the values or limits it takes in this project) and `role_keys` (held by members of the project's teams) |
| `GET /projects/:id/dynamics/compose?kind&pace` | `{def}`: the settings a kind and pace give, for the editor to start from |
| `POST /projects/:id/dynamics` `{name, kind, pace, changes?}` | Saves a copy (201 `{dynamic}`) |
| `POST /projects/:id/dynamics/:dynamicId/preview` `{name?, kind?, pace?, changes?, teams?}` | `{teams}`: the preview for each team that uses it; `teams` is `{teamId: {active?, tasks?, models?, stamp?}}` (`models` left out: those the team's switch named) |
| `PUT /projects/:id/dynamics/:dynamicId` (same body) | Saves the edit and switches those teams: `{dynamic, teams}` |
| `DELETE /projects/:id/dynamics/:dynamicId` | Deletes an unused copy |
| `PUT /projects/:id/dynamics-default` `{default}` | `{kind, pace}`, `{dynamic_id}` or `null`; answers with the catalog |
| `GET /teams/:id/dynamic` | `{team_id, project_id, dynamic, applied}`; `applied` is `null` for a team that never switched |
| `POST /teams/:id/dynamic/preview` | `{preview}`; changes nothing |
| `POST /teams/:id/dynamic` | Applies the switch: `{preview, team}` |

The two switch calls take a **choice**: `{kind, pace}` or `{dynamic_id}`, and optionally `active` (agent ids that stay active), `tasks` (`hold` or `return`, one choice for every member going on standby), `models` (by role key; `null` is the PC default) and `stamp` (from the preview).

In an edit, `teams.<id>.models` replaces **all** the models the team's switch named, not only the roles it lists: send the full set, with the roles that keep theirs. A role left out falls back to the edited dynamic's own model, and with none the members get back the model they had before.

**A definition** (`def`, and `changes`, which is any part of it) has `coordinator_proposes`, `review` (`project`, `required`, `none`), `max_review_rounds`, `coordinator_reviews` and `close_on_approve` (`null`: the team's own), `others` (`all` or `none`: members no entry names), `rhythm`, and `roles`. `roles` is keyed by [role key](#roles), each with `active` (`all`, `one`, `none`), `prefer` (a role key), `wording`, `model`, `create` (`yes`, `relayed`, `no`) and `assign`. In `changes`, a role entry replaces that entry and `null` removes it.

**A preview** has:

- `from`, `to`, `tuned` and `stamp`;
- `blockers`: each a `message`, with `checkout_id` and `agent_id` where a move blocks, or the definition's `field`;
- `standby`, `back` and `active` members;
- `choices`: for each role that keeps one member, the `candidates` with their last activity, and the one the hub `picked`;
- `nobody`: role keys the dynamic or the choice names, preferred roles included, that no member holds;
- `tasks` of the members on standby afterwards, with `as` (assignee or reviewer) and, for a review, `to` (who gets it; `null`: it stays and waits);
- the changes the hub enforces: `rights` (`gains` and `loses` per role), `settings` (`field`, `from`, `to`), `review_policy` and `models` (with `restores`);
- `written`: the wording that is followed by the agents and not checked.

**Errors.** A blocked switch answers 409 with `blockers`, and so does an out-of-date `stamp` (without them). A definition that cannot be saved answers 400, and a taken name 409, each with `errors`: `{field, message}`.

**Team view.** It carries `dynamic` (`kind`, `pace`, `dynamic_id`, `name`, `label`, `tuned`, `tuned_fields`, `applied_at`, `standby`: how many). Each member has `standby`, `standby_stopping`, `standby_deadline` (while it writes its handout), `standby_since` (after that) and `held_tasks`.
