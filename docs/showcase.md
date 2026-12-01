# Early Echo demo

Explore a fictional investigation in a sample project. Review a task submission, follow evidence in the vault and answer a team question to see what changes.

## Demo mode

To see Conclave as a new installation, run `npm run dev:hub -- --fresh-demo` from `server/` after installing the server dependencies. Open <http://127.0.0.1:8104/> and sign in using the credentials file printed in the terminal. The demo starts with no projects, teams or sample notes, and opens **Setup tour**. Choose **Review tools** to turn each tool on or off. Each card explains what the tool does and what you can still do without it. With Blueprint on, the guide helps you pick or create a project and set up its team. With Blueprint off, you can set up a standalone team and use its task board. Use **Back** to review earlier choices or **Setup tour** to return later. **Settings → Modules** shows all installed modules. Pairing an AI app requires a separate [HTTPS setup](first-run.md).

The fresh demo keeps its work under `.dev-fresh/`. To reuse it, run the same command again. **Load demo story** replaces its data with Early Echo after confirmation.

Follow [Getting started](getting-started.md#try-the-early-echo-demo). Open **Explore the case**, then choose **Replay through Act 3** to reach the first clues or replay through Act 5 to see the handoff. Use **Stop** to pause the replay and explore the console.

Use a dedicated demo hub and vault. Replay replaces its data and files. The [local setup](getting-started.md#demo-hub) explains how to enable it.

Without a running hub, start at the [case board](../eval/vault/Case%20Command/Case%20board.md).
