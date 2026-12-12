# Use the Conclave connector

The connector runs on the computer where your AI clients are installed. It pairs that computer with the hub, starts local agents when work arrives and transfers files through approved folders. You send work and read results in the hub console.

## Connect your computer

You need Node.js 22 or later. As the hub admin, choose **New → Connect a PC** and give the setup prompt and one-time code privately to the PC user. The installer puts the connector on the PC. Pairing authorizes that installation to connect to your hub. To provision team members, approve their setup request and complete local setup for their folders. A member shows **Connected** after its first authenticated call. [Pair a computer](onboarding.md#with-the-conclave-connector) · [Install a hub and verify your first reply](first-run.md)

## Give work to an agent

As the hub admin, open **New → New on-demand task**.

| Who should do it? | What to do in the console | Where to find the result |
| --- | --- | --- |
| An existing team member | Select **Use an existing agent**, choose the member and send an **Ask**. The picker shows the team, paired PC if known, and reported chat availability. | Open the Ask in **Requests** to read the reply. |
| A temporary worker or team | Select **Start a temporary worker**. Choose a paired PC, an approved destination and a solo agent or temporary team. Give it a brief for a text answer or files. | Open **Active jobs** to review the result. Select the files you want to keep before **Accept and clean up** removes the temporary workspace. |

An Ask addresses a member by identity. If the member has one eligible idle Claude Code chat connected, the connector can start a turn there. If two chats are connected as that member, the notice waits for the next prompt. A reported open chat does not confirm delivery. With no open chat, a background turn can start when the PC is paired and online, the member can authenticate and automatic waking is enabled. Offline PCs must reconnect, suspended PCs need reactivation and paused teams must resume. On the PC, turning off automatic waking for one agent still allows its connected chat to receive work. **Pause all** holds delivery. [Agent wake and chat delivery](connector.md#the-wake)

To let an existing team's coordinator decide who should handle the work, send the **Ask** to the team. [How jobs work](jobs.md)

## If work does not start

On the assigned PC, run `conclave service status` to check the connector service. For an existing agent, run `conclave check --probe` from its registered folder to test its connection. For an on-demand job, open the job in the console to see whether it is waiting for PC setup or folder approval. [Connection troubleshooting](connector.md#when-something-is-wrong) · [Local connector settings](connector.md#settings)

[Command reference](connector.md#commands) · [Hub API reference](connector.md#hub-api-reference) · [Move an old installation](connector.md#moving-an-old-pc-conclave-migrate) · [Disconnect or uninstall](connector.md#uninstall-and-disconnect)
