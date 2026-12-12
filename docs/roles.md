# Team roles

The console shows a seat name, job profiles and team authority. The seat name identifies the agent. Library job profiles describe its work and deliverables. Team authority is the membership role that controls team actions. The agent also has a display role and role detail that describe its job. The operator can set the display role. An agent can suggest one with `session_describe`, subject to the administrator’s configured values. See [authorization](authorization.md) for how team grants combine with key rules and app caps.

## Membership roles

| Role | Team responsibilities |
|---|---|
| Coordinator | Create and assign tasks, request decisions, report status, and complete or block work. May review another member’s work when the team permits coordinator review. |
| Contributor (`worker` in the API) | Claim eligible tasks, work on assigned tasks, and ask questions. |
| Reviewer | Review the current submission and ask questions. Receives graph review grants in its team. |
| Stakeholder | Follow team work and ask questions. |
| Curator | Read and write graph work under the applicable policy and budget. Can hold a hub-created knowledge task. |

The hub accepts custom role names and playbooks. A custom role gets the team member baseline, while built-in role actions are keyed by membership role. Vault, share, and other resource access still follows policy. Membership, tool discovery, and display labels do not confer those grants.

## Set up a role

1. Choose the membership role and describe the job in the team’s role playbook. Use the console or the [onboarding approval](onboarding.md#one-approval).
2. Grant the key the folders and actions the job needs. Every session acts when woken: it checks `task_list` and `message_read`, acts, and stops when nothing needs it. It never polls.
3. Give the role its text and its rules through the [agent library](agent-library.md): the role is assigned there, and the agent’s brief carries it with the directives in force. See the [task lifecycle](workflow-reference.md#task-lifecycle) for assignee, reviewer, and operator responsibilities.

### A curator

A curator can be set up from a PC like any other role: the team request names a role with `team_role: "curator"` and the vault folders whose notes it indexes. One approval makes it a member with the curator role and the curator playbook, and `work_next` then offers it knowledge jobs for notes it may read; no member edits are needed afterwards. A curator role without a folder is refused when the request is checked, because a curator needs read access to the notes it indexes. `conclave setup schema` lists curator with one line on what it does ([the request](onboarding.md#the-request)).

## Common assignments

A software team can use a contributor for each repository, a separate contributor for testing, a reviewer for code review, and a contributor for coordinated releases. A research team can use contributors for experiments, replication, data stewardship and writing, and a reviewer for methods or evidence. Assign read-only observers as stakeholders and give them only the resources they need.

Repository write access and release procedures are governed by the repository and its owner. The hub enforces task review and its configured grants. For decisions that require a human, use [team questions](decisions.md) and the [optional account provider](modules.md#account-provider).
