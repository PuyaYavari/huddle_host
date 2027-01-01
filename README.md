# Huddle host

The agent service of one Huddle project. It runs next to the project's codebase and is the only part of Huddle that talks to Claude (through the Claude Agent SDK). It runs:
- **the lead**, which discusses features with the team through questions and writes the docs;
- **the builder**, which implements agreed features;
- **the desk**, which batches and routes questions and hands on what isn't answered;
- commands on developers' machines, recommended changes, approvals, planning, and the record (SQLite).

It also holds **the protocol** (`protocol/`, `@huddle/protocol`): the message schemas shared with the hub and the client.

Normally a [hub](https://github.com/PuyaYavari/huddle_hub) starts one host per project. You don't run it by hand.

Part of **Huddle**: one Claude agent, several developers. Setup, user guide and architecture are in the [root repository](https://github.com/PuyaYavari/Huddle_Root).

## Build and test
Node.js 24 or newer, git.
```sh
npm install
npm run build     # protocol and server
npm test          # build + Vitest; no Claude calls
```
Code structure and conventions: [CLAUDE.md](CLAUDE.md). Decisions and their reasons: [features/](features/README.md).

## Contributing
See [CONTRIBUTING.md](https://github.com/PuyaYavari/Huddle_Root/blob/master/CONTRIBUTING.md) in the root repository. Security problems: [SECURITY.md](SECURITY.md).

## Licence
[MIT](LICENSE)
