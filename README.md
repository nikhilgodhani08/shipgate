# ShipGate

**An approval-gated workflow and dashboard for AI coding agents.** Every task goes through *scope, approve, develop, review, QA* with a human click between the stages, and the rules are enforced by a hook, not by hoping the model behaves.

![ShipGate board](docs/img/board.png)

> **Try it without installing anything:** the [live demo](https://nikhilgodhani08.github.io/shipgate/) runs the real dashboard page against simulated data (no AI, no server).

## Why

Coding agents are fast, and that is the problem: they start editing before anyone agreed on the plan, review their own work kindly, never finish reviewing, and spend tokens on loops. ShipGate puts a thin process around [Claude Code](https://docs.claude.com/en/docs/claude-code) that fixes those four things:

| Problem | What ShipGate does |
|---|---|
| The agent edits code before the plan is agreed | A `PreToolUse` hook blocks every project edit until a scope doc has `Status: APPROVED`. Approving is one click on the dashboard. |
| The reviewer finds three new issues after every fix (endless loop) | Reviews run in **rounds that converge**: round 1 is complete, round 2 only verifies the fixes, round 3+ reports Critical issues only. A findings ledger tracks every item. |
| Reviews and QA burn the token budget | Per-stage cost and turn caps, scope-doc compaction into an archive, digests for big docs, browser-call and screenshot budgets, a cheaper model per stage. |
| A secret or a destructive command slips through | The hook blocks `.env` files, keys and keystores by path and asks before `git push` or anything on a project's never-run list. |

It is **stack-agnostic**: a project is just a folder plus a preset (`nextjs`, `express-api`, `node`, `python`, `android`, `generic`) that says which commands the agents may run and whether QA happens in a browser or by hand.

## Before you start

You need four things on your computer:

| Need | Why |
|---|---|
| [Node.js 18 or newer](https://nodejs.org) | ShipGate runs on Node and has nothing else to install |
| [Git](https://git-scm.com) | Used for diffs, branches and per-ticket workspaces. Your projects should be git repositories |
| The [Claude Code CLI](https://docs.claude.com/en/docs/claude-code), logged in | It runs the agents with your own plan or API key. Not needed for the demo |
| Internet on the first QA run | The QA browser (Playwright) downloads itself the first time |

For browser QA you also need your app running locally and a test login in `docs/qa-test-data.md` (created for you on first start). Without Claude Code you can still try everything with `shipgate demo`.

## Quick start

1. **Start it.** Double-click `start.bat` (Windows) or run `./start.sh` (macOS / Linux). Or `node bin/shipgate.js`. The first start prepares everything by itself (workspace in `~/ShipGate`, the safety hook, the Claude commands) and opens the dashboard in your browser.
2. **Choose your project folder.** A welcome window asks for it. Click *Choose project folder…*, pick the folder, done. ShipGate detects the type (Next.js, Express, Android, Python...) and fills in the safe commands for it.
3. **Describe your first task.** The *New task* box opens right after. Type what you want changed. The Analyst writes a plan, you click Approve, and the stages follow one click at a time.

That is the whole setup. Add more projects any time with *New task, then + Add project*.

Want to look around first? `node bin/shipgate.js demo` opens a sample workspace with a fake agent: no Claude account, no cost.

Other commands, for people who prefer a terminal: `shipgate init`, `start`, `doctor`, `pause`, `resume` (see below).

## How it works

```text
  New task ──► SCOPE (read-only) ──► you APPROVE ──► DEVELOP ──► REVIEW ──► [SEO] ──► QA ──► you mark DONE
               writes the scope doc   hook unlocks     minimal     rounds     opt-in    browser or
               docs/task-scope/...    code edits       change      converge   preset    manual checklist
```

- Each stage is a headless `claude -p` run started by the dashboard with a **tool allow-list**, cost cap, turn cap and time limit. The agent cannot ask questions or approve prompts, so anything outside the allow-list fails closed.
- The **scope doc** (plain markdown, outside your projects) is the single source of truth. The dashboard derives each ticket's phase from it: status line, review verdict, QA counts, rounds.
- Multi-project tickets name their projects on an `Affected projects:` line; the developer run may only edit those.
- Optional per-ticket **git worktrees** keep parallel tickets from colliding, with linked `node_modules` and copied env files.
- **QA** for projects with `qa: "browser"` drives a real browser through Playwright MCP in small batches with hard call budgets. Projects with `qa: "manual"` get a checklist and a *Mark DONE* button instead.

See [docs/architecture.md](docs/architecture.md) for the components and [docs/guardrails.md](docs/guardrails.md) for exactly what is and is not enforced.

![A ticket after a review round](docs/img/ticket.png)

## Configuration

`shipgate.config.json` in the workspace root (see [examples/](examples/shipgate.config.example.json)):

```json
{
  "name": "My Workflow",
  "secretFiles": ["*.pem"],
  "projects": [
    { "name": "web", "preset": "nextjs", "seo": true },
    { "name": "api", "preset": "express-api", "neverRun": ["npm run migrate"] },
    { "name": "mobile", "preset": "android", "qa": "manual" }
  ]
}
```

| Project field | Meaning |
|---|---|
| `preset` | Starting values: `nextjs`, `express-api`, `node`, `python`, `android`, `generic`. Anything you set wins. |
| `checks` | `{ lint, format, build, test }` commands. Agents may run exactly these (per stage), nothing else. |
| `qa` | `browser` (agent tests in a real browser), `manual` (checklist for you), `none`. |
| `seo` | Turns on the optional SEO review stage for tickets touching this project. |
| `avoidBuild` | Reason text; the build command then asks for confirmation instead of running unattended. |
| `neverRun`, `secretFiles` | Commands that always ask, files that are never read. |
| `agentRules` | Extra rules appended to the agents' instructions for this project. |
| `link`, `copyFiles` | For worktrees: folders to link (default `node_modules`) and files to copy (default `.env*`). |

Runtime settings (models per stage, caps, auto-advance, parallel runs) live in the dashboard's *Settings* and are stored in `.shipgate/config.json` inside the workspace.

## CLI

```text
shipgate init [folder]     set up a workspace
shipgate start [folder]    open the dashboard   (--port N)
shipgate doctor [folder]   diagnose the setup
shipgate pause|resume      switch the approval gate off / on (secret protection stays on)
shipgate demo [folder]     sample workspace with a fake agent
```

## Tests

```bash
npm test      # hook rules, config/presets, installer, and a full scope-to-done pipeline against the fake agent
```

The end-to-end test starts the real dashboard server and drives it through scope, approval, develop, two review rounds, SEO and QA using `demo/fake-claude.js`. The CI workflow is set up for Linux and Windows.

## Honest limits

ShipGate is a guardrail around a cooperative agent, not a sandbox. The hook inspects tool calls, so a determined agent or a shell trick can get around it, and it does not replace code review by a human or running the agents in a container. The dashboard binds to `127.0.0.1` only and refuses POSTs without its custom header. The Claude Code flags used are those of the CLI version it was developed against; run `shipgate doctor` after upgrading.

## License

MIT, see [LICENSE](LICENSE).
