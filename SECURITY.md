# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, not in a public issue. Use GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Describe what you found, how to reproduce it, and which version of the hub or connector you ran (the hub shows its version on the Account page and at `/api/health`).

We acknowledge a report, keep you informed while we work on it, and credit you in the fix notes if you wish. Please give us a reasonable time to ship a fix before you disclose the problem publicly.

## Supported release

Security fixes target the supported public release. Include the hub and connector versions when reporting an issue.

## What is in scope

The hub (`server/`), the console it serves, the bridge (`bridge/`) and the connector (`deploy/client/`). A hub you run is yours to secure: [Getting started](docs/getting-started.md) and [authorization](docs/authorization.md) describe the keys, `KEY_PEPPER`, backups and the network settings that matter.
