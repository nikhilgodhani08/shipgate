---
description: Stage 2 - implement the approved scope (stops after coding; then run /review)
argument-hint: <scope doc name, e.g. header-cls>
---
I approve Stage 1 for: $ARGUMENTS

This command runs STAGE 2 ONLY. After coding, STOP and wait: I decide when the review (/review) and QA (/qa) start.


1. Find the matching scope doc in `{{ROOT}}/docs/task-scope/<current project>/` (search the other project subfolders too if the task is cross-project). Scope docs may also sit in a sub-folder that groups several related scopes (for example `.../<project>/payments/stage-1-checkout.md`); search those too, accept a name like `payments/stage-1-checkout`, and ignore README and `Status: REFERENCE` master-plan files (they are not implementable). Work only on the one stage doc you were given, not the whole group. If there is no clear match or several match, list them and ask me which one. If there is no scope doc, STOP and tell me to run /scope first.
2. Check the scope doc status. If it is `AWAITING APPROVAL`, change it to `Status: APPROVED`. If it is already `APPROVED` (I approved it on the dashboard), continue. If it is `IN REVIEW`, this is a REWORK run: read the latest "STAGE 3 - CODE REVIEW" and "STAGE 4 - QA RESULTS" sections and every "## User Feedback" section (the newest feedback is the highest priority), fix only the issues listed there (nothing else), and continue with step 4. If it is `REJECTED`, STOP: summarize the "Rejection Feedback" and tell me to run /scope to revise it. If it is `ON HOLD`, STOP: show me the `Hold reason:` line and tell me to click Resume on the dashboard first. For any other status, STOP and ask me.
2b. Branches: the dashboard writes a `Branches: <project> = <branch>; ...` line into the scope doc when it starts development. If you run this command by hand and the line is missing, run `git branch --show-current` in every affected project folder and add that line after the `Affected projects` line (one `project = branch` entry per affected project). Never change an existing Branches line.
3. Run STAGE 2 of {{ROOT}}/docs/workflow.md exactly:
   - Re-read the scope, confirm approved files, approach and boundaries.
   - Implement the minimal change only. No unrelated refactors.
   - If the real change is significantly bigger than the scope (new architecture, API or DB changes, many extra files), STOP and ask me again.
   - Small differences: update the scope doc and explain why.
4. Run only the validation commands for this project listed in {{ROOT}}/CLAUDE.md. If the project has no lint or tests, say so and review `git diff` manually. Never run the data-changing commands listed there. Record the lint and build results in the scope doc (the QA tester reuses them).
4a. Check each project's own rules in `{{ROOT}}/CLAUDE.md` (and the "PROJECT <name>" notes in your run prompt): run only the check commands listed there, in their plain form. For a project marked as tested by hand there is no browser check: skip step 4b for it.
4b. If the change is visible or behavioural and you have the browser tools (`mcp__playwright__*`), check your own work in the real app: read `{{ROOT}}/docs/qa-test-data.md` for the local URL and dummy values, open the page, try the new behaviour, look at the browser console and at mobile width (about 390 px). Use only the local URLs listed there (never production) and only the dummy values. Record what you saw (and screenshot file names) in the scope doc. If the app is not running or needs a restart you cannot do, say so; do not start or stop servers. Never save screenshots or other files inside a project folder (take screenshots without a path so they go to the browser output folder). The QA tester still tests every case later.
5. Print the "STAGE 2 COMPLETE" block. Set the scope doc to `Status: IN REVIEW`.
6. STOP here. Do NOT run the code review or QA. Tell me: "Stage 2 done. Run /review <name> when you want the code review." (On the dashboard I click "Start Reviewer".) Never commit or push. Leave that to me.
