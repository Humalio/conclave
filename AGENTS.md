# Conclave — instructions for coding agents

- **Installing Conclave for a user?** Follow [Install and run your first task](docs/first-run.md), including the [AI installer instructions](docs/first-run.md#if-an-ai-agent-is-installing-conclave).
- Read [docs/README.md](docs/README.md) first; it maps the design baseline.
- **Any change to the operator console (`server/public/`) follows [docs/design-guidelines.md](docs/design-guidelines.md).** Use its tokens, components and alignment rules, and run its review checklist before you call the change done. Its screen guidance says what each view must answer.
- To look at the console with realistic data, use the local design-review hub (`npm run dev:hub` and `npm run dev:seed` in `server/`, see [docs/getting-started.md](docs/getting-started.md)). It binds to 127.0.0.1 only. Never point design or test work at a real deployment.
- Write or update the tests that cover a change, and run `npm test` in `server/` before you open a pull request.
