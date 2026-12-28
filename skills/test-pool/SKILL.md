---
name: test-pool
description: 'After code changes, add regression tests to .testpool/catalog.json. Manage pooled tests and "Test pool:" failures.'
---

# Test pool

Each repository keeps a pool of regression tests in `.testpool/catalog.json`. After every agent reply the pool runner runs: Phasma Harness starts it once your reply is done, elsewhere a Stop hook does. It:

1. Finds the files changed since the last check.
2. Keeps the tests whose `paths` match those files.
3. Asks Jev, a cheap classifier, which of them the changes reach. It gives Jev each test's `covers`, `origin` and run history. A test that failed last check reruns without asking only when the change touches its `paths`.
4. Runs the chosen tests, cheapest first and, within a cost, the likeliest-needed first, until the time budget is used up.
5. Sends any failures back to you as a `Test pool:` report.

The runner has no memory of its own. The pool only knows what you write into the catalog, so your job is to grow it: one small test for each problem solved.

Runner: `node "{{SKILL_DIR}}/scripts/testpool.cjs" <command>`, run from inside the repository.

## When to add a test

Add one after a completed fix, or after a completed task that changed behavior. It doesn't need to be a whole task: one fixed bug is enough.

Don't add one when:

- The change is docs, comments, formatting or renaming only.
- The work is exploratory, or the user said no tests.
- An existing pool test already covers the case. Extend that test instead of duplicating it.

If the repository has no pool, create one with `init`. Skip this for vendored or third-party code, and when the user doesn't want a pool there.

## How

1. **Write the smallest deterministic check** that fails without your fix and passes with it:
   - Prefer the project's own test framework or an existing validation script, with arguments that target the case.
   - Otherwise put a script in `.testpool/tests/`.
   - Exit codes: 0 means pass, non-zero means fail, and 77 means skipped because a precondition is missing (for example an editor already owns a port, or the build output is absent). Print a one-line reason before a failure or a skip.
   - Assert on the exact symptom you fixed, for example "models == alive units on every status line", not "the app did not crash".
2. **Keep it safe to run unattended:**
   - Never kill or modify programs the user has open.
   - Restore every file the test edits.
   - Use temporary directories.
   - Bound every wait.
3. **Prove it:**
   - Run it with your fix: it must pass.
   - Where feasible, also show it fails without the fix, for example by stashing or reverting the fix line temporarily. Then restore the fix.
4. **Register it** in `.testpool/catalog.json` (format below), then run `validate` and `run <id>`.
5. **Say so in your reply**, for example: "Added pool test `ath-native-match`."

## Catalog format

```json
{
  "version": 1,
  "settings": { "budgetSec": 900, "jev": "auto", "maxBlocks": 2 },
  "setups": {
    "engine-build": { "command": "cmake --build build --config Release", "commandWindows": ".testpool\\tests\\build.cmd", "timeoutSec": 1800 }
  },
  "tests": [
    {
      "id": "removed-units-despawn",
      "name": "Removed units leave the scene",
      "covers": "The match deletes a unit's model once combat removes the unit; checks models == alive units in the match log.",
      "paths": ["src/game/**", "src/scripting/**"],
      "command": "python3 .testpool/tests/match_despawn.py",
      "commandWindows": "py -3 .testpool\\tests\\match_despawn.py",
      "cost": "expensive",
      "timeoutSec": 240,
      "needs": ["engine-build"],
      "requires": ["build/Release/Game.exe"],
      "origin": { "problem": "Dead units stayed on screen", "fix": "The match deletes models missing from the live list", "date": "2026-09-25" }
    }
  ]
}
```

| Field | What to put there |
|---|---|
| `id` | Lowercase kebab-case, unique. |
| `covers` | The behavior the test protects, in plain words. Jev decides from this text, so name the subsystem and the symptom. |
| `paths` | Globs relative to the repository root, for the code whose changes could break this behavior. This means the code under test, not only the test file. `**` crosses folders; `*` does not. An empty list lets Jev judge every change, which costs a question per reply, so use it rarely. |
| `command` | A shell command run from `cwd` (default: repository root). `commandWindows` overrides it on Windows. |
| Placeholders | `${root}`, `${home}` and `${env:NAME}` work in `command`, `cwd`, `requires` and `env`. |
| `cost` | `cheap` is under 10 s. `medium` is under 2 min. `expensive` is longer, or launches apps or the GPU. Expensive tests run only when Jev's run probability reaches `settings.expensiveConfidence` (default 0.9); below that they are listed as suggestions. |
| `needs` | Setup ids, such as a build, that run once per check before the tests that need them. A failed setup is reported as the failure. |
| `requires` | Paths that must exist. If one is missing, the test is skipped rather than failed. |
| `uses` | Things this test cannot freely share, such as `["game"]`. See "Running tests side by side". |
| `exclusive` | `true` runs the test with nothing beside it, for speed measurements. |
| `always` | `true` runs the test after every change. Use it only for cheap sanity checks. |
| `enabled` | `false` parks a test. |
| `origin` | The problem you solved, the fix, the date, and optionally the commit. |

The test environment has these variables:

- `TESTPOOL_ROOT`
- `TESTPOOL_RUN_DIR` (a scratch and log folder)
- `TESTPOOL_CHANGED_FILE` (the changed paths, one per line)
- `TESTPOOL_TEST_ID`

## Running tests side by side

Tests run one at a time unless the catalog asks for more:

```json
"settings": { "parallel": 4, "limits": { "game": 2, "build": 1 } }
```

- `settings.parallel` is how many tests may run at once (default 1).
- `settings.limits` is how many of them may use one resource at once. A resource named in `uses` but not here allows 1.
- Before raising `parallel`, give tests that share an app, a port, the GPU or an output file the same `uses` name. All tests of a check share `TESTPOOL_RUN_DIR`, so put the test id in the names of files written there.
- A setup runs as part of the first test that needs it and holds that test's `uses`.
- An `exclusive` test waits for the tests ahead of it, and later tests wait for it.

## Commands

| Command | Purpose |
|---|---|
| `init` | Create `.testpool/catalog.json` and `.testpool/.gitignore` (which ignores `runs/`). |
| `validate` / `list` | Check the catalog / show the tests. |
| `run <id>...` | Run the named tests and their setups now. |
| `check --dry-run` | Show what the next check would run and why (includes Jev's answers when a key is set). |
| `check [--since <ref>] [--all] [--no-jev]` | Pick and run tests now. |
| `baseline` | Mark the current changes as checked without running anything. |
| `set-key` | Save the Jev key in Windows Credential Manager (hidden prompt; run it yourself in a terminal). |
| `key-status` | Show where the Jev key comes from and run a live check against Jev. |

Results are written to `.testpool/runs/`: `last.json`, `history.jsonl`, and one log per test.

## When a `Test pool:` failure report arrives

- **Your change caused it:** fix the code and finish your reply. The runner reruns the failing test once your fix touches its `paths`.
- **It is unrelated or pre-existing:** say that plainly in your reply. Don't change the code under test to hide it.
- **Never** weaken, disable or delete a failing test to make it pass. If the test itself is wrong, fix the test and explain why.
- Automatic retries stop after `maxBlocks` for the same failures. Report what is still failing.
- `settings.autoRun: false` turns off the runs after each reply for that repository; `run <ids>` still works by hand.

## Setup (once per machine)

In Phasma Harness there is nothing to set up: Harness runs the pool itself. Do not install the hooks from a Harness bot.

- `node "{{SKILL_DIR}}/scripts/install.cjs"` installs this skill for Claude Code (`~/.claude/skills`), Codex and Cursor (`~/.agents/skills`). It also adds the Stop hook to:
  - `~/.claude/settings.json`
  - `~/.codex/hooks.json`
  - `~/.cursor/hooks.json`
- The hook does nothing in repositories without `.testpool/catalog.json`.
- Jev needs a key. The runner checks, in order: `JEV_API_KEY`, `JEV_API_KEY_FILE` (a file that holds the key), then on Windows the Credential Manager entry saved by `set-key`. Prefer `set-key`: it keeps the key out of the environment of every agent and tool process. Without a key, only path-matched cheap and medium tests run; expensive ones are listed as suggestions. `TESTPOOL_NO_JEV=1` turns Jev off for one process tree.
