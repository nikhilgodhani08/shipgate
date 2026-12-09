# Guardrails: what is enforced and what is not

## Enforced by the hook (`claude/hooks/require-approval.js`)

| Rule | Behaviour |
|---|---|
| No approved scope | Edits to files inside configured projects are blocked (exit 2) until some scope doc has `Status: APPROVED` or `IN REVIEW`. `.workflow-off` opens this lock. |
| Secrets | `.env*` (except `.env.example`), `*.pem`, `*.key`, and the `secretFiles` of the config are blocked for Read, Edit and Grep inside the workspace, even with an approved scope. A dashboard switch can turn this off for a session. |
| Automated runs | `scope`, `review`, `seo` and `qa` runs can never edit project code. A `develop` run can only edit projects named in the ticket's `Affected projects:` line. |
| Dangerous commands | `git push` and every entry of a project's `neverRun` list ask for confirmation. `avoidBuild` projects ask before their build command. |
| Browser tools | A filename argument is refused (it could save into a project); full-page screenshots and over-budget calls are refused. |
| Scope docs inside projects | Blocked: scope docs live in `docs/task-scope/` outside the projects. |

Any internal hook error allows the call, so a bug never bricks unrelated work.

## Enforced by the runner

Tool allow-list per stage (the project's configured check commands, read-only git, `curl` for local URLs, and `node -e` for QA), `--max-turns`, `--max-budget-usd`, a wall-clock limit, no scheduling or background tools, and a read-only rule for every stage except develop.

## Not enforced

- The lock is workspace-wide: one approved ticket unlocks edits in every project for manual sessions. Automated develop runs are restricted per project (see above).
- The hook sees tool calls, not their effects: a script an agent writes and then runs can do anything the allow-list lets it run. Keep `neverRun` honest and consider running the agents in a container.
- Review and QA verdicts are produced by models. Treat them as a second pair of eyes, not a proof.
