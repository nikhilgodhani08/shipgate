---
description: Stage 1 - analyze a task and write the scope doc (NO code changes)
argument-hint: <task description>
---
Run STAGE 1 of the 3-stage workflow ({{ROOT}}/docs/workflow.md) for this task:

$ARGUMENTS

Rules for this run:

0. Before writing a new scope doc, look in `{{ROOT}}/docs/task-scope/<project>/` for an existing doc for the same task with `Status: REJECTED`. If one exists, REVISE that same doc instead of creating another: read every "Rejection Feedback" section, address each point, add a short "Changes since rejection" section, keep the old feedback, and set `Status: AWAITING APPROVAL` again.
1. Read-only investigation only. Do NOT edit, create (except the scope doc), or delete any project file.
2. Never read `.env`, `.env.*`, `*.pem`, `*.key` or other secrets (see Security Policy in {{ROOT}}/CLAUDE.md).
3. Work out which project the task belongs to from the current folder (one of: {{PROJECTS}}). If the current folder is `{{ROOT}}` itself, or the task could touch several projects, ask me which one(s) before continuing.
4. Follow Stage 1 steps 1-5: understand the problem, investigate the repo, find the root cause, compare approaches, write the scope doc. Include the SEO impact check and the cross-project impact check.
5. Write the scope doc to `{{ROOT}}/docs/task-scope/<project>/<kebab-task-name>.md` (outside the projects) with all 13 sections from the workflow. Set `Status: AWAITING APPROVAL`. Never create a `docs` folder inside any project.
5b. Write the QA test plan (section 11) so a tester can run EVERY case in a real browser: the QA agent has a browser (Playwright) and the owner's dummy test data (`{{ROOT}}/docs/qa-test-data.md`: URLs, test phone, test OTP, test login). Every case needs an ID, concrete steps (real local URLs, exact clicks and inputs, using the placeholders <TEST_PHONE>, <TEST_OTP>, <TEST_LOGIN> for dummy values, never invented data), the exact expected result, a priority (High / Medium / Low), and a type: BROWSER (UI, forms, login / OTP, mobile layout, keyboard / focus, visual, console errors), API (curl GET or the request the UI makes) or STATIC (HTML source checks, lint). There is no "MANUAL" type: write the case so the browser agent can do it. Cover the happy path, empty / invalid / boundary input, error states, double submit, reload after the action, desktop and mobile (390 px), and a regression case for each neighbouring feature the change could affect. Always include SEO cases for rendered HTML (title, description, canonical, robots, headings, schema, alt text, status codes). List which dummy values the plan needs, so the owner can fill them in.
5e. If a project is tested by hand (see `{{ROOT}}/CLAUDE.md`: "tested by hand" or a mobile / native app): there is NO browser QA for it. Write section 11 as a MANUAL CHECKLIST for me: each case has an ID, the device / environment to use, exact steps, and the expected result; no placeholders for a browser. Also state the minimum released version affected, the API fields or deep links the client depends on, and that already released clients must keep working (backward compatible changes only).
5a. If I name a feature folder (or the task is one stage of a multi-stage feature that already has a folder under `{{ROOT}}/docs/task-scope/<project>/`), put the doc inside that sub-folder, one doc per stage, each with its own Status line. One level of sub-folder only. Never change the Status of other docs in the folder.
5d. If the task involves several projects: put the scope doc under the PRIMARY project's folder (the first one named, or the one that owns the data/API), and in the doc cover each project separately: files to change, the contract between them (API fields, URLs, slugs), the order the changes must be made in, validation per project, and the cross-project SEO/regression risks. Keep every project's tests in the one QA test plan, tagged with the project.
5c. In the Task Summary section add exactly one line: `Affected projects: <comma-separated project folders>` (for example `Affected projects: {{PROJECTS}}`). The dashboard's automatic Developer run is restricted to the projects listed there.
6. Use only validation commands listed in {{ROOT}}/CLAUDE.md. Do not invent commands.
7. End with the "STAGE 1 STATUS: READY FOR APPROVAL" block, then STOP and wait. Do not start implementing.
