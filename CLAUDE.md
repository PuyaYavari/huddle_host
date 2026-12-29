# Huddle host

The central agent service: runs next to the codebase on the host machine, is the only part that talks to Claude (Claude Agent SDK), hands out questions, tracks answers and their dependencies, keeps the record, and sends commands to clients. Product goal, architecture, settled decisions and how we work (including the development process): see the workspace root `../CLAUDE.md`. Feature logs (decisions, reasons, scenarios, commits): `features/`. Related projects (siblings of this folder): `../client`: what developers run to connect.

## Status
Nothing built yet. Features start as discussions (see the root CLAUDE.md, "Development process").

## Stack
TypeScript / Node with the Claude Agent SDK (intended; decided in feature 0001).

## Code structure
Filled in with the first implemented feature.

## Conventions
Filled in as they are agreed.

## Commands
Filled in with the first code.
