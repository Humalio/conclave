# Install Conclave and run your first task

Start with one computer, an empty vault and an AI app you already use. The **hub** runs the browser console and stores the team's work. The **connector** runs on the computer where the AI app runs. It connects that app to the hub and prepares its work folders. On a first install, both can run on the same computer.

The **hub owner** signs in to the console and approves the team. The **PC user** runs or signs into the AI app on the computer being connected, and approves local folders when asked. You can be both people. A setup agent can run terminal commands on either machine it has access to.

## 1. Start the hub

On Windows, start Docker Desktop and run the commands below in **Git Bash**. Use **Terminal** on macOS, or Bash on Linux or WSL with Docker available there. Check `docker info` and `docker compose version` first. The Docker route includes the hub's Node.js runtime.

```bash
git clone https://github.com/humalio/Conclave.git
cd Conclave
deploy/setup.sh --yes
```

`--yes` chooses the defaults below. Run `deploy/setup.sh` without it to choose a different vault or who can reach the hub.

| Choice | What it controls | Start here |
|---|---|---|
| Vault folder | Where Conclave can read and write shared notes. The team can be given narrower access during approval. | Use the empty `./vault` folder for the first task. An existing Obsidian vault is optional. |
| Local, LAN, domain or HTTP | Which computers can open the hub. LAN exposes it on your network. Domain requires public DNS and ports 80 and 443. HTTP is for a console preview or direct MCP on this computer. | Use **local** for a managed connector on the same PC. It uses HTTPS and listens on loopback. |
| LAN or public address | What the other PCs type to reach this hub. | Use a known reachable address. For a public domain, the certificate authority also asks for a contact email. |

Wait for the script to say the **console address passed the health check**. In local or LAN mode, it saves the hub's root certificate in `data/hub-ca.pem`. Trusting this certificate tells your browser which issuer to accept for the hub. The hub owner can follow the [certificate steps for their OS](getting-started.md#trusting-the-lan-certificate), using the file created by this installation. The connector checks the hub's certificate independently when it pairs.

Open the printed console URL. Open `.env.first-login` locally for the initial username and password. Sign in, save the password in your password manager, and remove that file. Keep `.env` private.

If setup was interrupted, run `deploy/setup.sh --resume` in the same checkout. This uses the existing configuration, database and keys. If the script says the browser address failed its health check, use its error and the Compose logs to fix the network or certificate before pairing.

## 2. Connect the computer and create a team

1. In the console choose **Add → A new PC**. Pick a recognizable name such as `my-laptop`. This is the label you will see in Conclave.
2. On that exact computer, open a supported AI app such as Claude Code or Codex. Sign in there using your usual account, then paste the generated prompt into a chat with terminal access. Give the app the one-time pairing code from the same **Add PC** window when it asks. The code authorizes that PC for this hub and expires after 30 minutes.
3. If this is your first team, choose a **project** for the goal, for example “First task,” and a **team** to share a task board and rules. For a test with review, choose a coordinator to assign work, a worker to do it, and a reviewer to check it. Pick the AI app you already use so it can work under your signed-in model account. Use a new local work folder and leave repository and vault grants empty for this test. Agents set up by this prompt can start turns automatically on this PC when the hub has work. This can use model quota.
4. Review the proposed project, team, roles, AI app, folder and access before filing the request. In the console, the hub owner opens **Work → Home → Needs you** and approves the team setup request. Keep **Start when set up** on for the first test so the team starts after the PC collects the keys. Back on the PC, the setup agent checks progress. If it says **Allow** is required, the PC user runs `conclave setup`, opens the local screen it prints, checks the folder and allows the pickup.
5. In that screen, follow **Open** or the supplied launch instructions for each member. The member runs in the app and folder from setup. Check that the team is **Running** and that its members have connected. A paired PC only confirms the connector relationship.

If **Add PC** says no connector release is approved, wait a minute and retry. If it persists, check **Needs you** for a release awaiting approval and check whether the hub can reach [Conclave Releases](https://github.com/Humalio/Conclave/releases). If a PC already has a working pairing, keep it and use `conclave setup status` and `conclave setup continue --wait 30` to see or finish the existing request. Add `--hub <hub-id>` when the PC is paired with more than one hub.

## 3. Verify work reached the board

1. Open the running team's board and select **New task**. Use a title such as “First Conclave task.” In the description write “Return the sentence ‘Conclave is connected’ in the task result. No files or network needed.”
2. Watch for the coordinator to assign it and the worker to return the result on that task. If the turn does not start, open the coordinator in its configured app and folder and ask it to check its Conclave tasks. Do the same for the worker after assignment. From a member's folder, `conclave check --probe` tests the live connection and reports local setup or access issues. If the app says Conclave is reconnecting, run `conclave service status` on that PC to check whether the connector is running.
3. Open the result on the board. If your team requires review, let the reviewer respond and approve the result when the console asks. The first run passes when you can read the agent's result on the task.

## If an AI agent is installing Conclave

You can paste this into an AI app with terminal access on the computer where you want to install Conclave:

> Install Conclave with me. Read `docs/first-run.md` before making any changes. Explain each choice and recommend a default. Run the steps you can, and show me exactly where I need to sign in or approve something. Start with one computer and an empty vault. Check the first task result before saying setup is complete.

- Read this guide before editing configuration or running setup. Check the OS, clone location, Docker status, reachable addresses and existing installation. Keep an existing checkout, data and keys. Use `--resume` after a partial run.
- Ask for user input only when their choice or action is needed. Ask in plain language, say what it controls and what will change, and recommend a default with a reason. Name the person and machine for each sign-in, permission, and approval. Explain what success looks like before asking.
- Keep secrets out of the conversation and command logs. Ask the user to enter their own password and complete sign-ins. Keep the hub's initial password in its local file. Follow the generated prompt's instructions for the short-lived pairing code.
- Use the user's approved choices to run commands. For a failed step, give the observed reason, the safe retry, and what is already complete. Report the browser address, connector pairing, connected agents, and visible task result as separate checks.

[Deployment modes and recovery](getting-started.md#container-deployment) · [Connector onboarding reference](onboarding.md)
