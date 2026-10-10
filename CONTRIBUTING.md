# Contributing to Conclave

Thank you for helping. This is the short version of [AGENTS.md](AGENTS.md) for people; [docs/README.md](docs/README.md) maps the design baseline.

## Build and run

The hub is in `server/`. Install, build and start a local hub with sample data:

```
cd server
npm install
npm run build
npm run dev:hub
npm run dev:seed
```

The local hub binds to 127.0.0.1 only. Never point development or test work at a real deployment. [Getting started](docs/getting-started.md) has the details.

## Test

Write or update the tests that cover your change. Run the test files you touched (`npx vitest run test/<file>.test.ts`) and `npm run typecheck`. The full suite (`npm test` in `server/`) runs once per batch of reviewed changes before they are merged, so there is no need to run it for every change.

## Console changes

Any change to the operator console (`server/public/`) follows [docs/design-guidelines.md](docs/design-guidelines.md): use its tokens and components, and run its review checklist before you call the change done.

## Commits and review

- Work on a branch, not on `main`.
- One-line commit messages in the form `type(scope): summary`, for example `fix(feedback): reopen a report on a new report`.
- Every change is reviewed before it is merged. Open a pull request and say what changed and why.

## Licence

By contributing you agree that your contribution is released under the [MIT licence](LICENSE).
