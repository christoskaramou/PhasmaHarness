---
name: setup
description: "Get a project ready for its bots: add its quick checks to the test pool so Harness runs them after every reply, and find broken or missing rules, MCP servers, hooks and skills. Harness starts it once per project; /setup [focus] runs it again."
---

# Setup

Work through this without stopping to ask. Do what is listed under "Do now", and only suggest the rest. If you have read-only access, suggest everything.

Third-party clones and vendored code: change nothing, say so in one line and stop.

## 1. Look

- How the project is built and checked: manifests, CI files, AGENTS.md, README, docs, `.testpool/catalog.json`.
- What its bots load: the rule files, and the MCP servers, hooks, skills and permissions in the project and in your own provider's settings. Check that every file and command they name exists.
- Never print keys or tokens. Name the setting only.

## 2. Do now

Read the `test-pool` skill first; it has the format and the runner.

1. If the repository has no pool, create one with `init`.
2. Add the project's quick checks that the pool does not cover yet: type check, lint, format check, fast build. Set `paths` to the code each one checks, so it runs only when that code changes.
3. Run each new test once. Keep it only if it passes, takes under 2 minutes, changes no files, and needs no login, network or window. Otherwise leave it out and report why.
4. Run `validate` on the catalog.

Leave existing tests and settings as they are. If `autoRun` is `false`, the user turned the automatic runs off: keep it off and mention it.

## 3. Suggest

Everything else changes files the user owns, so do not apply it: rule files, MCP servers, hooks, skills, subagents, permissions, dependencies, commits.

Give at most 5, most useful first: broken things, then missing ones. For each, say what is wrong or missing in this project and the exact change for the provider you run on. Skip generic advice.

Suggest only what Harness bots load:

| Provider | Loaded from |
|---|---|
| All | AGENTS.md, and the connectors in Harness Settings > Connectors |
| Claude | project `.claude/` (settings, hooks, skills, agents), `.mcp.json`, the user's MCP servers. Not the user's own hooks or skills |
| Codex | the user's MCP servers. Not hooks, plugins or the user's own skills |
| Cursor | project and user `.cursor/` (rules, skills, hooks, MCP) |
| Antigravity | the user's `~/.gemini/GEMINI.md` rules |

## 4. Report

Keep it short: the checks Harness now runs by itself, anything failing today with its cause, then the suggestions. If nothing needed changing, say that in one line.
