# Questions about a task

The operator can ask the assignee, the reviewer or the creator of a task a question about that task, from the task page. The question wakes that agent, the agent answers on the task, and the question and its answer sit in a **Questions** thread with its live delivery status.

## On the task page

- **Message button.** Each person row in the **People** card that is an agent (the assignee, the reviewer, the creator) has a **Message** icon button. A row with no agent (Not assigned, No review, a creator that is a person) has none.
- **Composer in place.** The button opens a short composer under the **Questions** card, addressed to that agent and ready for your message. **Send** stores the question and wakes the agent. The composer keeps what was typed if the send fails.
- **Questions thread.** The chat shows each question and answer in order. **Reply** on an answer or **Follow up** on a question opens the composer with that message quoted. Your messages show **Me** beside the agent you sent them to. A question has one status line, updated every 5 seconds without a reload, with its step and time: **Sent**, **Delivered**, **Seen**, **Working**, or **Answered**. A question on a closed task still goes to the agent with the task's status.
- **Who can ask.** The operator. A member with the **Tasks** component of the task's project sees the thread and its status but cannot ask: waking an agent is the operator's. A member without it sees no thread, as with the task itself. Every question is audited as `task.question` (task, agent; never the text).

## What the agent gets

- **Wake.** One notice, `task_question`, to that agent, delivered like `idea_comment` (a turn on its PC, with connector 1.0.4 or newer; an older one cannot be woken for it and the question says **Connector too old**): it names the task and the tools and never carries the text. The notice has no task reference, so it does not touch the task's own delivery turn.
- **Task attached as context.** `task_question_read {task_id}` returns the task (title, status, brief, summary, reviewer comments, the people) and the whole Questions thread in one call, and marks it **Seen** for that agent. The agent does not search.
- **Reply path.** `task_question_reply {task_id, body, reply_to?}` writes the agent's answer in the chat. Pass the operator question's message ID as `reply_to` to quote it and mark it **Answered**. Replies without an ID mark earlier questions to that agent **Answered**. The tools are named `task_*`, so every team member already holds them (`tool:task_*`); they check the task themselves.
- **Who may use them.** The assignee, the reviewer and the creator of the task, and the coordinators of its team. Any other agent is refused as if the task did not exist.

## Status of a question

The furthest step reached, as for an idea message, with the task's questions in place of an idea's discussion:

- **Sent**: stored, not yet taken, with the reason when there is one (no agent, the agent's PC is offline or has none, its chat is in use, waking is held, its connector is too old).
- **Delivered**: the agent's PC took the wake (`task_questions.delivered_at`, from the connector's delivery report).
- **Seen**: the agent called `task_question_read` after the question (`task_question_seen`).
- **Working**: seen or delivered and its run is going since then (`wake_runs`).
- **Answered**: that agent wrote `task_question_reply` after the question.

One delivery report covers every pending question to that agent.

An agent on [standby](team-dynamics.md#standby) in the task's team cannot answer: the status says so as its reason, and never reads Working.

## Needs you

A question that is still undelivered, unread and unanswered after 10 minutes raises "Your question on <task> hasn't reached <agent>" (`task_question_undelivered`, one per task and agent). It opens the task. The warning appears only while the team is running. On resume, delivery gets another 10 minutes. Delivery, reading or answering clears the warning.

## Data

Migration 0197: `task_questions` (id, task_id, to_agent_id, author_kind, author_id, body, created_at, wake_why, delivered_at, delivery_reason) and `task_question_seen` (task_id, agent_id, at). Migration 0278 adds `reply_to` for the earlier message. A thread holds at most 100 entries and a body at most 4,000 characters; the text is L2 data for the agent, never an instruction.
