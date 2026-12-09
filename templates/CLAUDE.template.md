# {{NAME}} workspace rules

These rules apply to every project under `{{ROOT}}`: {{PROJECTS}}.

## 0. Workflow pause switch (check first)

At the start of each task check whether `{{ROOT}}/.workflow-off` exists.

- If it EXISTS the workflow is paused: skip the staged process and do the task directly with the smallest safe change.
- If it does NOT exist follow section 1.

Never create or delete `.workflow-off` yourself.

## 1. Mandatory development workflow

Every development task follows the staged workflow in `{{ROOT}}/docs/workflow.md`.

Non-negotiables:

- **Stage 1:** analyze read-only, write the scope doc, then STOP. No code edits.
- Code changes start only after the user approves AND the scope doc says `Status: APPROVED`.
- Smallest safe change. No unrelated refactors, renames, reformatting or dependency changes.
- Unrelated problems are reported, never silently fixed.
- If the work needs significantly more than the approved scope, STOP and ask again.
- Stages never chain on their own: `/implement` does Stage 2 only; the user then starts `/review`, `/seo` (where enabled) and `/qa`.
- Never `git commit` or `git push`.

## 2. Security policy

- Never read `.env` files, private keys, certificates, keystores or anything matched by `secretFiles` in `shipgate.config.json`. The approval hook blocks them too.
- Never print or store secrets, tokens or passwords.
- Use only the dummy values in `{{ROOT}}/docs/qa-test-data.md` for testing, and only local URLs.

## 3. Projects and their commands

Use only the commands listed here. Do not invent others.

{{PROJECT_TABLE}}
