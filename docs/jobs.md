# How a job gets done

Open **New → New on-demand task**. Select **Use an existing agent** to send a named team member an **Ask**. To have a coordinator assign the work, send the Ask from the team board. Select **Start a temporary worker** for an on-demand job in its own workspace. Pick the PC and agent type, and choose a solo agent or a temporary team. Ask for review in the brief when the result needs it. [Use the connector](connector-guide.md)

| Step | Who decides and what happens |
| --- | --- |
| Send | The operator gives the brief. The hub saves the exact words and sends an Ask to the team's coordinator, or to the member the operator names. For an on-demand job, the hub sends the work to the chosen PC. |
| Pick up | For an Ask, a connected member can pick up the notice. Automatic pickup requires an available paired PC, valid agent access and enabled delivery. The hub records the state. The connector and agent do the work on the PC. |
| Decide how to work | An existing team's coordinator can answer directly or delegate and arrange review as the work requires. An on-demand team works in one temporary workspace on the chosen PC. Its coordinator decides who does what. A solo agent makes the same decisions for its own work. |
| Use tools | The PC controls allowed folders, commands and SSH aliases. With **Let jobs decide within PC permissions** enabled for an approved on-demand destination, the coordinator or solo agent can use standing permissions as needs arise. If an essential action needs additional access, the agent can request the exact access and keep its work for resumption. The person authorized to grant it decides. |
| Finish | The existing team links its work and final reply to the Ask. The operator reads the result in that thread. An on-demand job makes its answer or files available under **Active jobs**. The operator keeps what they want and selects **Accept and clean up**. The connector removes the temporary workspace and confirms cleanup to the hub. |

## What each kind of job can do

- **Ask an existing team.** It can answer, coordinate tasks, or produce reviewed work using the clients, tools and permissions of the members' PCs. Different members can work on different PCs.
- **On-demand text answer.** One agent answers from the brief. If it needs tools or clarification, the operator can continue the job with more information or switch to Files where the PC supports it.
- **On-demand files and tools.** A solo agent or temporary team creates files in the job workspace. Supported clients can use an approved source folder to read files or prepare a patch. Applying a patch to the original project requires the operator's confirmation. A supported SSH job runs commands through an approved alias from the chosen PC. Cleanup removes local scratch files. Changes the job made on the remote server remain there.

The operator can abandon an on-demand job to stop further delivery. A command already running locally or over SSH may continue. When Codex or Claude Code is interrupted during eligible local work, the connector can resume the same job and keep saved outputs. A client usage limit or an offline PC can interrupt progress. The console should show the reason and the action available. Acceptance and cleanup happen after the agent submits the result.

## Why earlier jobs stalled

Several handoffs depended on the operator noticing a problem and pressing Retry. For example, an Ask sent before the coordinator's key was paired went into the inbox, but the eventual pairing never queued its first wake. Other paths looked for a decision before the agent had enough information to say which folder or tool it needed. A fixed timer could also stop useful work that was still progressing. These are different failures. Pairing should trigger delivery, agents should make routine decisions within existing permissions, and work that genuinely needs new access should retain its progress and show an actionable request.
