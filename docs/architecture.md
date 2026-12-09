# Architecture

ShipGate has no runtime dependencies: Node's standard library only.

```text
 bin/shipgate.js          CLI (init, start, doctor, pause, resume, demo)
 lib/setup.js             installer: config detection, templates, hook registration in ~/.claude/settings.json

 dashboard/
   server.js              HTTP + SSE server, scope-doc parsing (derive), approve / reject / hold / done, ticket trash + archive
   runner.js              starts and supervises `claude -p` runs: allow-lists, caps, queue, doc compaction, digests, usage
   kit-config.js          shipgate.config.json loader, presets, check-command allow-rules, template rendering
   workspaces.js          per-ticket git worktrees
   git.js                 read-mostly git API for the Changes tab
   cmdpolicy.js           classifies commands QA wants to run (harmless / ask / never)
   ask-mcp.js             tiny MCP server: lets a running QA agent ask you for an OTP or a login on the dashboard
   diagnose.js            `shipgate doctor`
   public/index.html      the whole UI (single file)

 claude/                  templates installed into ~/.claude: slash commands, subagents, hooks
 presets/                 per-stack defaults
 templates/               workflow.md, CLAUDE.md, qa-test-data.md written by `init`
 demo/fake-claude.js      stream-json compatible fake agent (demo + tests)
 site/                    GitHub Pages demo: in-browser simulator + captured data
```

## Data flow

1. The UI POSTs an action (`/api/new`, `/api/approve`, `/api/run`...). Requests must be JSON with the `X-WF-UI` header and a local origin.
2. `runner.enqueue` validates the ticket status for the stage, then queues a run. At most `maxParallel` runs go at once, one stage per ticket, one developer per project.
3. `runner.start` builds the arguments: tool allow-list from `READ_TOOLS` plus the project's check commands (`kit.checkTools`), a rules file appended to the system prompt, `--max-budget-usd` / `--max-turns`, an optional Playwright MCP config, and env vars (`SG_RUN_STAGE`, `SG_RUN_PROJECTS`, budgets) that the hook reads.
4. The agent runs with the project (or its worktree) as the working directory and writes its report into the scope doc.
5. `server.js` rescans the docs every 1.5 s, re-derives each ticket's phase from the markdown, and pushes the state over SSE. Hooks (`dashboard-event.js`) post tool activity for the live feed.

## Why the scope doc is the database

Markdown files under `docs/task-scope/<project>/` are readable, diffable, editable by hand and survive the dashboard being closed. A manual Claude Code session can read and write the same docs, so the dashboard and the terminal never disagree about where a ticket stands.
