---
name: validate
description: "After you change code, before your final reply: run the project's own quick checks and fix what your change broke. /validate [quick | full | focus] runs them on the project as it is and only reports."
---

# Validate

Run the project's own checks. The project is the repository you changed or were asked about, which can be a subfolder of your workspace.

## On your own, after changing code

Do this without being asked and without asking.

1. Run the quick checks that cover what you changed.
2. Fix what your change broke, then run those checks again.
3. Leave failures that were there before your change; name them in your reply.
4. Say the result in one line of your reply.

Skip it when only docs or comments changed, when the same checks already passed since your last edit, or when the user said not to. Harness runs the test pool after your reply, so do not run the whole pool yourself.

## When the user typed /validate

Check the project as it is and report. Do not fix, commit, install anything or accept new baselines unless the user asks.

Scope: `quick` is the fast checks only, `full` is everything, other text is what to focus on, and nothing means what the project expects before a commit.

Report pass or fail first, then each failure and warning with its cause from the output, then what was skipped and why.

## Which checks

Use the first that exists, and name what you chose:

1. A validate skill in the project (`.claude/skills/validate/SKILL.md` or `.agents/skills/validate/SKILL.md`). Read the file and follow it, with the scope as its arguments.
2. A validation or pre-commit command named in AGENTS.md, README or the docs.
3. The type check, lint, build and test commands the project defines. Quick means the type check, the lint and the tests nearest the change.

If there is none, say so. Only /setup adds one.

## Limits

- Never close, restart or replace a program the user has open, and do not stop to ask about it: skip that check and say so.
- Run long checks in the background if you can.
- Put back any settings a check changed.
