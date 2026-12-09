# The ShipGate workflow

Every development task goes through the same gated stages. The dashboard and the slash commands enforce the order; this file is what the agents read.

```text
STAGE 1  Scope (/scope)        read-only analysis, writes the scope doc
            |
         YOU APPROVE           nothing is edited before this click
            |
STAGE 2  Develop (/implement)  smallest safe change, validate, Status: IN REVIEW
            |
STAGE 3  Review (/review)      independent, evidence-based, read-only
STAGE 3B SEO check (/seo)      optional preset, only for projects with "seo": true
            |
STAGE 4  QA (/qa)              real-browser tests, or a manual checklist for you
            |
         YOU MARK DONE
```

Stages never chain on their own. After each stage the run stops and waits for your click (unless you turned on auto-advance).

## Global rules

1. **Smallest safe change.** Prefer one file over five when both are correct. No unrelated refactors, renames, reformatting, dependency upgrades or "while I am here" fixes. Report unrelated problems separately.
2. **The scope controls the code.** Stage 2 edits only files listed in the approved scope and only in projects named on its `Affected projects:` line. If more is needed, stop and update the scope first.
3. **Every changed file has a reason.** For each file: why it must change, what changes, why that is the minimum.
4. **No approval, no code changes.** During Stage 1 the only file anyone may write is the scope doc.
5. **Preserve existing behaviour** (APIs, URLs, UI, errors, auth, analytics) unless the task says otherwise.
6. **Secrets stay unread.** Agents never read `.env` files, keys or the files listed under `secretFiles` in `shipgate.config.json`.
7. **Never commit or push.** Git history is yours.

## The scope doc

Stored outside the projects at `docs/task-scope/<project>/<task-name>.md` (one optional folder level for multi-stage features). It starts with a `Status:` line, which the dashboard reads and writes:

`AWAITING APPROVAL` -> `APPROVED` -> `IN REVIEW` -> `DONE` (also `REJECTED`, `ON HOLD`)

Sections:

1. Task summary (include the line `Affected projects: a, b`)
2. Problem and root cause
3. Options considered and the chosen approach
4. Files to change (path, why, what, why minimal)
5. Files deliberately not touched
6. Behaviour that must not change
7. Cross-project impact and change order
8. Risks and edge cases
9. Rollback plan
10. Validation plan (the project's check commands)
11. QA test plan: one row per case with ID, steps, expected result, priority; browser cases for projects with `qa: "browser"`, a manual checklist for projects with `qa: "manual"`
12. Open questions (`## Needs Decision` if an agent is blocked)
13. Stage reports appended later: implementation, review rounds, SEO, QA

Stage 1 ends with a `STAGE 1 STATUS: READY FOR APPROVAL` block.

## Stage 2: develop

Implement exactly the approved scope, run the project's check commands (lint, format, build, test as configured), write a Stage 2 report into the scope doc, set `Status: IN REVIEW`. A run that starts on an `IN REVIEW` doc is a rework run: fix only what the latest review or QA report lists.

## Stage 3: review (converges by design)

The reviewer is a separate read-only agent that must trace each requirement to `file:line`, search callers, try to break the change and justify every quality gate with evidence.

Reviews must end, so they run in rounds:

- **Round 1:** complete. Report every real problem at once and open a findings ledger.
- **Round 2:** verify the previous findings are fixed and look only at code changed since. New findings only if Critical.
- **Round 3 and later:** Critical findings only (data loss, security hole, crash, broken main flow).

Severity: *Critical* breaks the main flow, loses data or opens a security hole; *Major* breaks an edge case users will hit; *Minor* is style or polish and never blocks.

Verdicts: `APPROVED FOR QA`, `APPROVED WITH COMMENTS`, `CHANGES REQUIRED`, `BLOCKED`.

## Stage 3B: SEO check (optional preset)

Only for projects with `"seo": true`. Evidence-based check of canonicals, robots, sitemap, redirects, structured data and rendering, with `curl` against local URLs. Verdicts: `SEO PASSED`, `SEO PASSED WITH WARNINGS`, `SEO FAILED`.

## Stage 4: QA

- `qa: "browser"`: the QA agent runs every case of section 11 in a real browser (Playwright) in small batches, using only the dummy values in `docs/qa-test-data.md` and only local URLs. Every case ends PASS, FAIL or NOT RUN with a reason. The report ends with the counts line `PASS: n | FAIL: n | NOT RUN: n | MANUAL: 0` and `QA VERDICT: QA PASSED | QA FAILED | QA INCOMPLETE | QA BLOCKED`.
- `qa: "manual"`: no agent run. You test with the checklist in the scope doc and click Mark DONE.
- `qa: "none"`: no QA stage.

## Pausing

Create an empty file `.workflow-off` in the workspace root (or run `shipgate pause`) to switch the gate off for a quick manual fix; delete it (`shipgate resume`) to turn it back on. Agents never create or delete this file.
