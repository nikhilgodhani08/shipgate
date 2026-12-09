'use strict';
/*
 * Runs Claude Code headlessly (claude -p) for the dashboard: new scope, revise, develop, review, qa.
 * Up to config.maxParallel runs at once (one stage per task, one develop per project); the rest wait in a queue. Each run is limited by:
 *   - a tool allow-list (no interactive prompts are possible in a headless run),
 *   - env vars read by the approval hook: SG_RUN_STAGE / SG_RUN_PROJECTS (see require-approval.js),
 *   - a time limit, and an optional turn/budget cap from config.json.
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const kit = require('./kit-config');
const STAGE = { scope: 'scope', revise: 'scope', develop: 'implement', review: 'review', seo: 'seo', qa: 'qa' };
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'TodoWrite', 'Agent', 'Task', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'Bash(dir:*)'];
const TOOLS = {
  scope: [...READ_TOOLS, 'Write', 'Edit'],
  implement: [...READ_TOOLS, 'Write', 'Edit', 'MultiEdit', 'Bash(curl:*)'],
  review: [...READ_TOOLS, 'Write', 'Edit'],
  seo: [...READ_TOOLS, 'Write', 'Edit', 'Bash(curl:*)'],
  qa: [...READ_TOOLS, 'Write', 'Edit', 'Bash(curl:*)', 'Bash(node -e:*)'],
};
// Browser tools allowed for agents (Playwright MCP). Deliberately NOT allowed: browser_run_code_unsafe (runs arbitrary code outside the page) and browser_file_upload.
const PW_TOOLS = ['navigate', 'navigate_back', 'snapshot', 'click', 'hover', 'drag', 'type', 'fill_form', 'select_option', 'press_key', 'wait_for', 'resize', 'take_screenshot', 'console_messages', 'network_requests', 'network_request', 'evaluate', 'handle_dialog', 'tabs', 'close', 'find', 'emulate_media', 'install'].map((n) => 'mcp__playwright__browser_' + n);
const DEFAULT_CONFIG = {
  autoRunAfterApprove: true,
  autoReviseAfterReject: true,
  autoAdvance: false, // false = after each stage STOP and wait for the user's click; true = chain Developer -> Reviewer -> QA
  maxParallel: 2,
  dailyBudgetUsd: null,   // optional: show a "% left today" bar for this dashboard's runs (estimated dollar cost)
  minPlanLeftPct: null,   // optional: refuse to start new runs when your plan's 5-hour limit has less than this % left (e.g. 10)
  claudeCommand: 'claude',
  model: null,                                   // default model for every stage (null = Claude Code's own default)
  models: { scope: null, develop: null, review: null, seo: null, qa: null, ask: 'sonnet' }, // per-stage override (ask = the Discuss chat), e.g. "opus", "sonnet", "haiku" (or a full model name)
  maxTurns: null,         // optional extra cap for every stage (the per-stage caps below win)
  maxBudgetUsd: null,
  // Hard caps per run (Claude stops by itself when one is reached, so a run that goes off track cannot burn 5M tokens). 0 = no cap for that stage.
  maxBudgetUsdFor: { scope: 2, develop: 6, review: 4, seo: 2, qa: 4 },
  maxTurnsFor: { scope: 60, develop: 200, review: 60, seo: 40, qa: 150 },
  compactDocs: true,      // move old review / rework reports out of the scope doc into docs/review-archive (every run re-reads the doc)
  compactDocKb: 30,       // only when the doc is at least this big
  reviewDigest: true,     // Reviewer and SEO checker read a short digest of a big scope doc
  maxMinutes: 90,
  qaMaxBrowserCalls: 220, // hard cap of browser tool calls in one QA run (0 = no cap): stops endless clicking when the environment is broken
  qaMaxScreenshots: 6,    // screenshots per QA run (each one stays in the context of every later turn and costs tokens)
  otherMaxScreenshots: 4, // same for Developer / Reviewer runs
  qaAutoContinueMax: 2,   // total QA runs per click (1 = never auto-continue)
  browserFor: { develop: true, review: true, qa: true }, // which agents get the Playwright browser
  commandPromptFor: { develop: false, review: false, qa: true }, // stages whose important commands (build, start, install ...) show a popup for you; harmless ones just run
  qaHeadless: true,              // QA browser: true = runs invisibly; false = you can watch the browser window
  qaBrowserArgs: [],             // extra flags for the Playwright MCP server, e.g. ["--browser", "msedge"]
  extraAllowedTools: [],
  extraArgs: [],
};
const redact = (s) => String(s)
  .replace(/\b(bearer|basic)\s+\S+/gi, '$1 ***')
  .replace(/((?:authorization|token|password|passwd|secret|api[-_]?key|access[-_]?key)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi, '$1***')
  .replace(/(--?(?:password|passwd|token|secret|api-?key)\s+)\S+/gi, '$1***');

function rulesText(kind, extra, root, projects) {
  const avoid = (projects || []).filter((p) => p.avoidBuild);
  const avoidImpl = avoid.map((p) => `Do NOT run the build command in ${p.name} (${p.avoidBuild}): run the other checks only and note "build skipped (unattended)" in the Stage 2 report.`);
  const avoidQa = avoid.map((p) => `Running the build in ${p.name} is risky (${p.avoidBuild}): only do it if a test case really needs a production build.`);
  const common = [
    'This is an UNATTENDED run started from the workflow dashboard. Nobody can answer questions or approve permission prompts.',
    'Do not ask the user questions. If a decision is needed, write it in the scope doc under "## Needs Decision", stop, and say so in your final message.',
    'This run is explicitly part of the 3-stage workflow, so ignore the "workflow pause switch" (.workflow-off) rule in CLAUDE.md.',
    'Never run data-changing commands (database migrations, truncate/drop, seed or sync scripts that write to a real database, anything the project config lists as never-run) and never git commit or git push.',
    'Never read .env files or other secrets.',
    'Subagents: start them in the FOREGROUND (Agent tool with run_in_background false, or omit it) and wait for each result before continuing. Never run a subagent in the background, never schedule wake-ups or wait loops, never end your turn while a subagent is still running: in this unattended run nothing wakes you up, so the run would sit idle until it times out.',
    'Never save screenshots, snapshots, logs or any other file inside a project folder. Call the browser screenshot tool WITHOUT a filename (it then saves in its own output folder); the file name is returned to you, quote that name in your report.',
    'Your current directory is already the project folder. Run plain commands there (for example `git diff`, `git status`, `npm run build`). Do not use `git -C`, `cd`, or chained commands with `&&`: they need approval that nobody can give in this run.',
    'Keep your final message short: what you did, the scope doc status now, and anything the user must do.',
  ];
  if (extra && extra.length) {
    common.push(`This task spans several projects. Your current directory is only the primary project. The other project(s) are reachable by these exact absolute paths (use them exactly as written, with forward slashes): ${extra.map((e) => `${e.name} = ${e.path}`).join('; ')}.`);
    common.push('To inspect another project use `git -C <that path> diff|status|log|show ...` with nothing between the path and the subcommand (no `--no-pager`, no `-c`). To validate it use the check commands of that project with the folder flag (`npm --prefix <that path> run <script>`, or `./gradlew -p <that path> <task>`), exactly as your allowed tools list them (no `cd`, no `&&`). Do not use any other git or package-manager form on other projects: it needs approval nobody can give in this run.');
  }
  const by = {
    scope: ['STAGE 1 ONLY: do not change any project file. The only file you may write is the scope doc under <ROOT>/docs/task-scope/<project>/ (use the path from the /scope command). Include a line "Affected projects: <comma-separated project folders>" in the Task Summary.'],
    implement: [
      'Run Stage 2 ONLY, as the /implement command says (implement, validate, set Status: IN REVIEW). Do NOT run Stage 3 or Stage 4: the user will start the Reviewer and QA separately from the dashboard.',
      'If the doc is already IN REVIEW, this is a rework run: fix only the issues listed in the latest Stage 3 / Stage 4 report, then set Status: IN REVIEW again.',
      'Edit only files listed in the approved scope, and only inside the projects named in its "Affected projects" line. If more is needed, stop and report it instead.',
      ...avoidImpl,
      'You have a real browser (Playwright tools, mcp__playwright__*). After coding and lint, if the change is visible or behavioural and the local URL in <ROOT>/docs/qa-test-data.md answers, OPEN it and check your own work: the page renders, the new behaviour works, the browser console has no new errors, mobile width (390 px) looks right. Use only the dummy values from that file and only the local URLs listed there, never production. Put what you saw (and screenshot file names) in the Stage 2 report. If the server is not running or the dev server needs a restart you cannot do, say so instead of guessing. Do not start or stop servers. Never save screenshots or any other file inside a project folder: call the screenshot tool without a filename (or with a bare file name) so it goes to the browser output folder.',
    ],
    review: ['Run Stage 3 ONLY (the code-reviewer subagent), as the /review command says. Do not change any project file; you may only write the review report into the scope doc. Do not start QA.',
      'The reviewer also has a real browser (Playwright tools). It may open the local URL from <ROOT>/docs/qa-test-data.md to look at the real result as extra evidence (page, console, mobile width); QA does the exhaustive testing. Local URLs only, dummy values only.'],
    seo: [
      'Run Stage 3B ONLY (the SEO check), exactly as the /seo command says. Do not change any project file; you may only write the SEO report into the scope doc. Do not start QA. No browser: use `curl` against the local URLs from <ROOT>/docs/qa-test-data.md and read the raw HTML. Do not start or stop any server.',
      'Be evidence-based and economical: read the git diff first, open only the changed files and the files that generate meta tags, canonicals, redirects, robots and the sitemap, and do not re-read the whole repository. Every WARN or FAIL needs a file:line or a URL as evidence. The last line of your report section must be `SEO VERDICT: ...` as the /seo command defines it.',
    ],
    qa: [
      'Only run Stage 4 (QA). Do not change any project file; you may only write the QA results into the scope doc.',
      'You may run any normal command you need (lint, curl to local URLs, node scripts, npm run build, npm start). Harmless commands just run. Important ones (build, start, install, npx, running scripts, killing processes, database scripts) automatically show a popup to the owner and WAIT: just run the command and let the popup decide, do not ask in chat. If a command is denied, never retry or work around it: mark the cases that need it NOT RUN (owner declined or not allowed) and continue. Never run npm install, git commit/push or anything that deletes files.',
      ...avoidQa,
      'To test a build, start the app with its start command using the Bash tool with run_in_background, wait until the local URL answers, run the cases, then stop that process (kill it) when you are done. Never leave servers running.',
      'WORK IN BATCHES. Read the QA test plan once, list every case ID, then delegate to the qa-tester subagent in batches of 3 or 4 cases (one subagent call per batch, a fresh context each time, the browser stays open between batches). After EACH batch, immediately write its result rows into the scope doc under "STAGE 4 - QA RESULTS (run N)" so nothing is lost. Do not stop until every case ID has a row. Never summarise the remaining cases as "similar" or "not needed".',
      'If a case needs a value you do not have (an OTP that was just sent, a login, a yes/no), call the MCP tool mcp__wfask__ask_user (ONE call that asks for everything needed; it waits for the owner on the dashboard). Subagents cannot see that tool: the parent asks, then passes the answer to the next batch. Do not ask twice for the same thing; if the answer is SKIPPED or there is no answer, mark those cases NOT RUN (NEEDS DATA) and keep going.',
      'ENVIRONMENT FIRST, STOP-LOSS: before batch 1 do ONE smoke check (open the main local URL, confirm the app answers and shows the NEW behaviour of this ticket, dismiss any city / cookie popup once). If the environment is wrong (server down, stale build still serving old code, wrong port, a popup that blocks every page), do NOT fight it: never repeat the same failing step more than twice, never use browser_evaluate / run_code tricks to force the UI. Mark every affected case NOT RUN (ENVIRONMENT: <one-line reason>), write the QA VERDICT as QA BLOCKED, and tell the owner exactly what to fix (for example: restart the dev server). A FAIL is only valid when the environment is proven correct.',
      'BUDGETS: this run has a hard cap on browser calls and on screenshots (the tool refuses more). Plan for about 12 browser calls per case. Never take full-page screenshots. Each subagent batch must stay under about 45 browser calls: if a batch runs out of budget it returns what it has and marks the rest NOT RUN (BUDGET), it does not keep trying.',
      'Save tokens: use the page snapshot or browser_evaluate to read text, take screenshots only for visual checks or failures (save to the output folder, never paste images back), do not re-read the whole scope doc for every batch, and keep each subagent reply to compact table rows.',
      'The qa-tester must test EVERY case in a real browser with the Playwright tools (mcp__playwright__*), desktop and mobile, using the dummy phone / OTP / login from <ROOT>/docs/qa-test-data.md. No case may be left as MANUAL: it is PASS, FAIL or NOT RUN with a precise reason (for example NEEDS DATA: which value is missing).',
      'Browse only the local URLs listed in qa-test-data.md, never production. Do not do destructive admin actions. Tell the qa-tester to use plain commands from the project folder (no `git -C`, no `cd`).',
      'The report you write into the scope doc must contain the counts line `PASS: n | FAIL: n | NOT RUN: n | MANUAL: 0` and end with `QA VERDICT: QA PASSED | QA FAILED | QA INCOMPLETE | QA BLOCKED`.',
    ],
  };
  return [...common, ...by[STAGE[kind]]].join('\n').replace(/<ROOT>/g, root);
}

function createRunner(opts) {
  const { root, dataDir, port } = opts;
  const wsm = opts.workspaces || null;
  const secOff = opts.securityOff || (() => false);
  const SEC_OFF_RULE = 'SECURITY RULES ARE TEMPORARILY OFF: the owner switched them off in the dashboard. You may read .env files and key files when the task needs it (this overrides the "never read .env" rules in CLAUDE.md and in your instructions; tell subagents the same). Still never print secret values in your final message, the scope doc, logs or screenshots.';
  // folder an agent works in for this ticket + project: the ticket's own workspace (git worktree) if it has one, else the main folder
  const dirOf = (taskId, project) => (wsm ? wsm.dirFor(taskId, project) : `${root}/${(projOf(project) || { path: project }).path}`);
  const keyOf = (taskId, project) => (wsm ? wsm.keyFor(taskId, project) : project);
  const projs = () => (typeof opts.projects === 'function' ? opts.projects() : (opts.projects || []));
  const projOf = (n) => projs().find((p) => p.name === n) || null;
  const knownNames = () => projs().map((p) => p.name);
  const involved = (t) => [...new Set([t.project, ...affectedProjects(t.project, t.name)])];
  // QA runs in a browser only for projects whose qa mode is "browser"; SEO only where seo is on.
  const noBrowserQa = (t) => { const ps = involved(t).map(projOf).filter(Boolean); return ps.length > 0 && ps.every((p) => p.qa !== 'browser'); };
  const noSeo = (t) => !involved(t).map(projOf).some((p) => p && p.seo);
  const projectNotes = (run) => {
    const out = [];
    for (const n of [run.project, ...(run.extraProjects || [])]) {
      const p = projOf(n); if (!p) continue;
      const lines = [];
      if (p.stack) lines.push(`stack: ${p.stack}.`);
      if (p.qa !== 'browser') lines.push('There is NO browser check for this project: skip the browser step for it. The owner tests it by hand.');
      if (p.neverRun.length) lines.push(`Never run: ${p.neverRun.join(', ')}.`);
      if (p.secretFiles.length) lines.push(`Never read: ${p.secretFiles.join(', ')}.`);
      for (const r of p.agentRules) lines.push(r);
      if (lines.length) out.push(`\nPROJECT ${n}: ` + lines.join(' '));
    }
    return out.join('');
  };
  const wsNote = (run) => {
    const lines = [];
    for (const p of [run.project, ...(run.extraProjects || [])]) {
      const w = wsm && run.taskId && wsm.find(run.taskId, p);
      if (w && keyOf(run.taskId, p) !== p) lines.push(`${p}: working folder ${w.path} is a separate git worktree on branch "${w.branch}" (not the main folder).`);
    }
    if (!lines.length) return '';
    return '\nSEPARATE WORKSPACE: ' + lines.join(' ') + ' Its node_modules is a link to the main folder\'s node_modules: never run npm install, never delete or edit anything inside node_modules. Work and run commands only in the folders named in this prompt, never in the main project folder. The branch is already checked out: do not switch branches.';
  };
  const CONFIG_FILE = opts.configFile || path.join(dataDir, '..', 'config.json');
  const LOG_DIR = path.join(dataDir, 'logs');
  const RUNS_FILE = path.join(dataDir, 'runs.json');
  const RULES_DIR = path.join(dataDir, 'rules');
  const USAGE_FILE = path.join(dataDir, 'usage.json');
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(RULES_DIR, { recursive: true });

  /* ---- config ---- */
  let config = { ...DEFAULT_CONFIG };
  try {
    if (fs.existsSync(CONFIG_FILE)) config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')) };
    else fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  } catch (e) { console.log('config.json could not be read, using defaults:', e.message); }
  const saveConfig = () => { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n'); } catch (e) { /* ignore */ } };

  /* ---- locate claude ---- */
  function resolveClaude() {
    const cmd = String(config.claudeCommand || 'claude');
    if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) return fs.existsSync(cmd) ? cmd : null;
    try {
      const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (process.platform !== 'win32') return out[0] || null;
      for (const ext of ['.exe', '.cmd', '.bat']) { const m = out.find((p) => p.toLowerCase().endsWith(ext)); if (m) return m; }
      return null;
    } catch (e) { return null; }
  }
  let claudePath = resolveClaude();

  /* ---- runs ---- */
  let runs = [];
  try { runs = JSON.parse(fs.readFileSync(RUNS_FILE, 'utf8')); } catch (e) { runs = []; }
  for (const r of runs) if (r.state === 'running' || r.state === 'queued') { r.state = 'stopped'; r.error = 'The dashboard was restarted while this run was active.'; r.endedAt = r.endedAt || Date.now(); }
  let queue = [];
  const active = new Map(); // runId -> {run, child, timer, stopRequested, timedOut}
  const activeRuns = () => [...active.values()].map((c) => c.run);
  const slim = (r) => (r ? { waitReason: r.waitReason, coverage: r.coverage, warning: r.warning, attempt: r.attempt, id: r.id, kind: r.kind, taskId: r.taskId, project: r.project, label: r.label, state: r.state, queuedAt: r.queuedAt, startedAt: r.startedAt, endedAt: r.endedAt, exitCode: r.exitCode, resultText: r.resultText, numTurns: r.numTurns, costUsd: r.costUsd, error: r.error, finalStatus: r.finalStatus, tokens: r.tokens, models: r.models, ctxPct: r.ctxPct, liveTokens: r.liveTokens, mainModel: r.mainModel } : null);
  const persist = () => { try { fs.writeFileSync(RUNS_FILE, JSON.stringify(runs.slice(-60).map((r) => ({ ...slim(r), logFile: r.logFile })), null, 2)); } catch (e) { /* ignore */ } };
  const notify = () => { try { opts.onChange && opts.onChange(); } catch (e) { /* ignore */ } };

  /* ---- usage: plan limits (from Claude's rate_limit_event) + tokens per run ---- */
  let lastRate = null;
  try { lastRate = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')).rate || null; } catch (e) { lastRate = null; }
  function noteRate(info) {
    if (!info) return;
    const w = info.unifiedWindows || {};
    const pick = (k) => (w[k] && typeof w[k].utilization === 'number' ? { utilization: w[k].utilization, resetsAt: w[k].resetsAt } : null);
    let five = pick('five_hour'), seven = pick('seven_day');
    if (!five && info.rateLimitType === 'five_hour' && typeof info.utilization === 'number') five = { utilization: info.utilization, resetsAt: info.resetsAt };
    if (!seven && info.rateLimitType === 'seven_day' && typeof info.utilization === 'number') seven = { utilization: info.utilization, resetsAt: info.resetsAt };
    if (!five && !seven) return;
    lastRate = { at: Date.now(), status: info.status, fiveHour: five || (lastRate && lastRate.fiveHour) || null, sevenDay: seven || (lastRate && lastRate.sevenDay) || null, overage: !!info.isUsingOverage };
    try { fs.writeFileSync(USAGE_FILE, JSON.stringify({ rate: lastRate })); } catch (e) { /* ignore */ }
  }
  function usageSummary() {
    const now = Date.now();
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const sum = (since) => { const o = { tokens: 0, output: 0, costUsd: 0, runs: 0 }; for (const r of runs) if (r.tokens && (r.endedAt || 0) >= since) { o.tokens += r.tokens.total; o.output += r.tokens.output; o.costUsd += r.costUsd || 0; o.runs++; } return o; };
    const byTask = {};
    for (const r of runs) if (r.taskId && r.tokens) { const b = byTask[r.taskId] = byTask[r.taskId] || { tokens: 0, costUsd: 0, byKind: {} }; b.tokens += r.tokens.total; b.costUsd += r.costUsd || 0; b.byKind[r.kind] = (b.byKind[r.kind] || 0) + r.tokens.total; }
    const live = activeRuns().reduce((a, r) => a + (r.liveTokens || 0), 0);
    return { rate: lastRate, today: sum(day.getTime()), week: sum(now - 7 * 864e5), live, dailyBudgetUsd: Number(config.dailyBudgetUsd) || null, minPlanLeftPct: Number(config.minPlanLeftPct) || null, byTask };
  }

  function snapshot() {
    const byTask = {};
    for (const r of runs) if (r.taskId) byTask[r.taskId] = slim(r);
    for (const r of [...activeRuns(), ...queue]) if (r.taskId) byTask[r.taskId] = slim(r);
    const running = [...active.values()].map((c) => ({ ...slim(c.run), log: c.run.log.slice(-10) }));
    return {
      config: { autoRunAfterApprove: !!config.autoRunAfterApprove, autoReviseAfterReject: !!config.autoReviseAfterReject, autoAdvance: !!config.autoAdvance, qaHeadless: config.qaHeadless !== false, browserFor: { ...DEFAULT_CONFIG.browserFor, ...(config.browserFor || {}) }, model: config.model || null, models: { scope: null, develop: null, review: null, seo: null, qa: null, ask: null, ...(config.models || {}) } },
      claude: { found: !!claudePath, command: config.claudeCommand },
      current: running[0] || null,
      running,
      queue: queue.map(slim),
      recent: runs.slice(-15).reverse().map(slim),
      asking: [...asking.keys()], chatRev,
      byTask,
      usage: usageSummary(),
    };
  }

  function setConfig(patch) {
    for (const k of ['autoRunAfterApprove', 'autoReviseAfterReject', 'autoAdvance', 'qaHeadless']) if (typeof patch[k] === 'boolean') config[k] = patch[k];
    // Models: applies to the NEXT run that starts (a run already working keeps its model). '' = use the default.
    const okModel = (v) => (v == null || v === '' ? null : /^[A-Za-z0-9._:\-\[\]]{2,80}$/.test(String(v).trim()) ? String(v).trim() : undefined);
    if (patch.browserFor && typeof patch.browserFor === 'object') { config.browserFor = { ...DEFAULT_CONFIG.browserFor, ...(config.browserFor || {}) }; for (const k of ['develop', 'review', 'qa']) if (typeof patch.browserFor[k] === 'boolean') config.browserFor[k] = patch.browserFor[k]; }
    if ('model' in patch) { const m = okModel(patch.model); if (m !== undefined) config.model = m; }
    if (patch.models && typeof patch.models === 'object') {
      config.models = { ...(config.models || {}) };
      for (const k of ['scope', 'develop', 'review', 'seo', 'qa', 'ask']) if (k in patch.models) { const m = okModel(patch.models[k]); if (m !== undefined) config.models[k] = m; }
    }
    saveConfig(); notify();
    return snapshot().config;
  }

  /* ---- build + start ---- */
  const docFile = (project, name) => `${root}/docs/task-scope/${project}/${name}.md`;
  function affectedProjects(project, name) {
    const set = new Set([project]);
    try {
      const m = /^\W*Affected projects?\W*[:|]\s*(.+)$/im.exec(fs.readFileSync(docFile(project, name), 'utf8'));
      if (m) for (const p of knownNames()) if (new RegExp('(^|[^\\w.-])' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\w.-])', 'i').test(m[1])) set.add(p);
    } catch (e) { /* use own project only */ }
    return [...set];
  }

  const extraList = (run) => (run.extraProjects || []).map((n) => ({ name: n, path: dirOf(run.taskId, n) }));
  function extraTools(run) {
    const t = [];
    const both = (c) => { t.push(`Bash(${c})`, `Bash(${c} *)`); };
    for (const e of extraList(run)) {
      for (const g of ['diff', 'status', 'log', 'show']) both(`git -C ${e.path} ${g}`);
      const p = projOf(e.name);
      if (p) t.push(...kit.checkTools(p, STAGE[run.kind], e.path));
    }
    return t;
  }
  function buildArgs(run) {
    const tools = [...TOOLS[STAGE[run.kind]], ...extraTools(run), ...(projOf(run.project) ? kit.checkTools(projOf(run.project), STAGE[run.kind], null) : []), ...(config.extraAllowedTools || [])];
    const rulesFile = path.join(RULES_DIR, `${run.id}.txt`);
    fs.writeFileSync(rulesFile, (secOff() ? rulesText(run.kind, extraList(run), root, projs()).replace('Never read .env files or other secrets.', SEC_OFF_RULE) : rulesText(run.kind, extraList(run), root, projs())) + wsNote(run) + projectNotes(run));
    run.rulesFile = rulesFile;
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--add-dir', `${root}/docs`];
    for (const e of extraList(run)) args.push('--add-dir', e.path);
    if (run.digest) args.push('--add-dir', DIGEST_DIR);
    args.push('--allowedTools', tools.join(','), '--disallowedTools', 'ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor,RemoteTrigger,PushNotification,Workflow,EnterWorktree,ExitWorktree,ShareOnboardingGuide', '--append-system-prompt-file', rulesFile);
    const bf = { ...DEFAULT_CONFIG.browserFor, ...(config.browserFor || {}) };
    const kindKey = { scope: 'scope', revise: 'scope', develop: 'develop', review: 'review', seo: 'seo', qa: 'qa' }[run.kind];
    const mcp = { mcpServers: {} };
    if (bf[kindKey]) {
      tools.push(...PW_TOOLS);
      const shots = path.join(dataDir, 'qa-shots', kindKey, String(run.taskId || run.id).replace(/[^\w.-]+/g, '_'));
      try { fs.mkdirSync(shots, { recursive: true }); } catch (e) { /* ignore */ }
      const win = process.platform === 'win32';
      mcp.mcpServers.playwright = {
        command: win ? 'cmd' : 'npx',
        args: [...(win ? ['/c', 'npx'] : []), '-y', '@playwright/mcp@0.0.83', '--isolated', ...(config.qaHeadless === false ? [] : ['--headless']), '--output-dir', shots, ...(config.qaBrowserArgs || [])],
      };
    }
    // QA can ask the owner for a value in the middle of a test (OTP, login ...): the tool waits for the answer on the dashboard.
    const permOn = !!({ ...DEFAULT_CONFIG.commandPromptFor, ...(config.commandPromptFor || {}) }[kindKey]);
    if (permOn) {
      // the dashboard decides per command (popup for important ones), so drop the blanket allow rules for build and curl
      const pb = projOf(run.project); const buildDrops = pb && pb.checks.build ? kit.checkTools({ checks: { build: pb.checks.build } }, 'implement', null) : [];
      for (const drop of [...buildDrops, 'Bash(curl:*)']) { const i = tools.indexOf(drop); if (i >= 0) tools.splice(i, 1); }
      args.push('--permission-prompt-tool', 'mcp__wfask__approve');
    }
    if ((run.kind === 'qa' && config.qaAskUser !== false) || permOn) {
      if (run.kind === 'qa' && config.qaAskUser !== false) tools.push('mcp__wfask__ask_user');
      mcp.mcpServers.wfask = { command: process.execPath, args: [path.join(__dirname, 'ask-mcp.js')], env: { WF_URL: `http://127.0.0.1:${port}`, WF_TASK: String(run.taskId || ''), WF_RUN: run.id, WF_WAIT_MIN: String(config.askWaitMinutes || 30) } };
    }
    args[args.indexOf('--allowedTools') + 1] = tools.join(',');
    if (Object.keys(mcp.mcpServers).length) {
      const mcpFile = path.join(RULES_DIR, `${run.id}.mcp.json`);
      fs.writeFileSync(mcpFile, JSON.stringify(mcp));
      run.mcpFile = mcpFile;
      args.push('--mcp-config', mcpFile, '--strict-mcp-config'); // only the servers above: a browser tool from your own Claude settings could save screenshots inside the project
    }
    const stageModel = (config.models && config.models[run.kind === 'revise' ? 'scope' : run.kind]) || config.model;
    if (stageModel) args.push('--model', String(stageModel));
    const capKey = run.kind === 'revise' ? 'scope' : run.kind;
    const capUsd = Number({ ...DEFAULT_CONFIG.maxBudgetUsdFor, ...(config.maxBudgetUsdFor || {}) }[capKey]) || Number(config.maxBudgetUsd) || 0;
    const capTurns = Number({ ...DEFAULT_CONFIG.maxTurnsFor, ...(config.maxTurnsFor || {}) }[capKey]) || Number(config.maxTurns) || 0;
    run.capUsd = capUsd || null; run.capTurns = capTurns || null;
    if (capTurns) args.push('--max-turns', String(capTurns));
    if (capUsd) args.push('--max-budget-usd', String(capUsd));
    return [...args, ...(config.extraArgs || [])];
  }

  function spawnClaude(bin, args, o) {
    if (/\.(cmd|bat)$/i.test(bin)) {
      const q = (a) => '"' + String(a).replace(/"/g, '\\"') + '"';
      return spawn(q(bin), args.map(q), { ...o, shell: true });
    }
    if (/\.js$/i.test(bin)) return spawn(process.execPath, [bin, ...args], o); // a node script as the agent (demo mode / tests)
    return spawn(bin, args, o);
  }
  function killTree(child) {
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else process.kill(-child.pid, 'SIGTERM');
    } catch (e) { try { child.kill('SIGTERM'); } catch (e2) { /* ignore */ } }
  }

  function addLog(run, line) {
    run.log.push(`${new Date().toLocaleTimeString([], { hour12: false })}  ${line}`);
    if (run.log.length > 80) run.log.shift();
  }
  function summarizeBlock(b) {
    if (b.type === 'text') return `says: ${String(b.text).replace(/\s+/g, ' ').slice(0, 170)}`;
    if (b.type === 'tool_use') {
      const i = b.input || {};
      const t = i.file_path || i.command || i.pattern || i.description || '';
      return `${b.name} ${redact(String(t).replace(/\s+/g, ' ').slice(0, 110))}`;
    }
    return null;
  }

  const docMtime = (run) => { try { return run.taskId ? fs.statSync(docFile(run.project, run.taskId.slice(run.project.length + 1))).mtimeMs : null; } catch (e) { return null; } };
  /* ---- Keep the scope doc small: every run re-reads it, and old review / rework reports are the bulk (136 KB, five reviews). ---- */
  function compactDoc(run) {
    if (config.compactDocs === false || !run.taskId) return;
    const file = docFile(run.project, run.taskId.slice(run.project.length + 1));
    const text = fs.readFileSync(file, 'utf8');
    if (text.length < (Number(config.compactDocKb) || 30) * 1024) return;
    const RX3 = /^[#*>\s-]*STAGE\s*3\s*[-\u2014\u2013:]*\s*(CODE\s+)?(RE-?\s?)?REVIEW/i, RX2 = /^[#*>\s-]*STAGE\s*2\s*[-\u2014\u2013:]*\s*REWORK/i, RXS = /^## ARCHIVE - earlier reviews/i;
    const lines = text.split('\n');
    let fence = false; const secs = []; let cur = { title: null, lines: [] };
    for (const l of lines) { if (/^\s*```/.test(l)) fence = !fence; if (!fence && /^## /.test(l)) { secs.push(cur); cur = { title: l, lines: [l] }; } else cur.lines.push(l); }
    secs.push(cur);
    const idx = (re) => secs.map((s, i) => (s.title && re.test(s.title) ? i : -1)).filter((i) => i >= 0);
    const rev = idx(RX3), rw = idx(RX2), stub = idx(RXS);
    const drop = new Set([...rev.slice(0, -1), ...rw.slice(0, -1)]);
    if (!drop.size) return;
    const moved = [...drop].sort((a, b) => a - b);
    const bytes = moved.reduce((n, i) => n + secs[i].lines.join('\n').length, 0);
    if (bytes < 4000) return;
    const prevRounds = stub.reduce((n, i) => n + archivedRounds(secs[i].lines.join('\n')), 0);
    const nRev = moved.filter((i) => rev.includes(i)).length, nRw = moved.length - nRev;
    const rel = `docs/review-archive/${run.taskId}.md`, abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.appendFileSync(abs, `\n\n<!-- archived ${new Date().toISOString()} by run ${run.id} (${nRev} review(s), ${nRw} rework note(s)) -->\n` + moved.map((i) => secs[i].lines.join('\n')).join('\n'));
    if (!fs.existsSync(abs) || fs.statSync(abs).size < bytes) throw new Error('archive write failed');
    const stubText = `## ARCHIVE - earlier reviews and reworks (moved out to keep this doc small)\n<!-- rounds-archived: ${prevRounds + nRev} -->\n${prevRounds + nRev} earlier code review report(s) and ${nRw} rework note(s) were moved to ${rel} (nothing was deleted). The latest review and the latest rework stay below. The findings ledger in the latest review is the source of truth; read the archive file only if you need the history.\n`;
    const out = []; let placed = false;
    secs.forEach((s, i) => {
      if (stub.includes(i)) return;
      if (drop.has(i)) { if (!placed) { out.push(stubText); placed = true; } return; }
      out.push(s.lines.join('\n'));
    });
    const next = out.join('\n').replace(/\n{3,}/g, '\n\n');
    if (next.length >= text.length) return;
    const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, next); fs.renameSync(tmp, file);
    addLog(run, `scope doc compacted: ${Math.round(text.length / 1024)} KB -> ${Math.round(next.length / 1024)} KB (older reviews are in ${rel})`);
  }
  /* ---- QA digest: the scope doc grows with every review / rework cycle (here 126 KB of mostly review reports). QA only needs a few parts. ---- */
  const DIGEST_DIR = path.join(dataDir, 'digests');
  function qaDigest(run) {
    try {
      const file = docFile(run.project, run.taskId.slice(run.project.length + 1));
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split('\n');
      const secs = []; let cur = { title: lines[0] || '', start: 0, body: [] };
      lines.forEach((l, i) => { if (/^## /.test(l)) { secs.push(cur); cur = { title: l, start: i, body: [l] }; } else cur.body.push(l); });
      secs.push(cur);
      const pick = (re) => secs.filter((s) => re.test(s.title));
      const last = (re, n) => pick(re).slice(-(n || 1));
      const chosen = run.kind === 'qa'
        ? [secs[0], ...pick(/^## (AMENDMENT|OWNER DECISION)/i), ...pick(/^## (1\.|6\.|8\.|11\.|12\.)/), ...last(/^## STAGE 2 /i, 1), ...last(/^## User Feedback/i, 2), ...last(/^## STAGE 4 /i, 1)]
        : [secs[0], ...pick(/^## (AMENDMENT|OWNER DECISION|NEEDS DECISION)/i), ...pick(/^## (1\.|4\.|6\.|8\.)/), ...last(/^## STAGE 2 /i, 2), ...last(/^## User Feedback/i, 2), ...last(/^## STAGE 3 /i, 1)];
      const seen = new Set(); let out = '', total = 0;
      for (const s of chosen) {
        if (!s || seen.has(s.start)) continue; seen.add(s.start);
        let body = s.body.join('\n'); if (body.length > 7000) body = body.slice(0, 7000) + `\n... (cut, see line ${s.start + 1} of the doc)`;
        if (total + body.length > 30000) break;
        out += `\n${body}\n`; total += body.length;
      }
      fs.mkdirSync(DIGEST_DIR, { recursive: true });
      const f = path.join(DIGEST_DIR, `${run.id}.md`);
      fs.writeFileSync(f, `<!-- ${run.kind.toUpperCase()} DIGEST of ${file}\nThe full scope doc is ${Math.round(text.length / 1024)} KB, mostly old reports you do not need. Work from this digest. Write results into the real doc. -->\n${out}`);
      return { file: f, docKb: Math.round(text.length / 1024), digestKb: Math.round(out.length / 1024), docPath: file, docLines: lines.length };
    } catch (e) { return null; }
  }
  /* ---- Branches line in the scope doc: when the FIRST development starts, note the branch each affected project folder is on ---- */
  const BR_RE = /^[ \t>*|\-]*\**Branches\**[ \t]*[:|][ \t*|]*([^\r\n]*)/im;
  function parseBranches(text) {
    const m = BR_RE.exec(text); const out = {};
    if (m) for (const part of m[1].replace(/\|\s*$/, '').split(/[;,]/)) { const kv = /^\s*([\w-]+)\s*[=:]\s*(.+?)\s*$/.exec(part); if (kv) out[kv[1]] = kv[2]; }
    return out;
  }
  function liveBranch(dir) {
    try { const b = execFileSync(config.gitCommand || 'git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return b === 'HEAD' ? '(detached HEAD)' : b || null; }
    catch (e) { return null; }
  }
  function recordBranches(run) {
    if (!run.taskId) return;
    const name = run.taskId.slice(run.project.length + 1);
    const file = docFile(run.project, name);
    const text = fs.readFileSync(file, 'utf8');
    const have = parseBranches(text);
    const projects = affectedProjects(run.project, name);
    if (run.kind !== 'develop') { // review / QA: only warn when the folder is on another branch than the scope says
      const bad = projects.filter((p) => have[p] && liveBranch(dirOf(run.taskId, p)) && liveBranch(dirOf(run.taskId, p)) !== have[p]).map((p) => `${p} is on "${liveBranch(dirOf(run.taskId, p))}" but the scope says "${have[p]}"`);
      if (bad.length) { run.warning = 'Branch mismatch: ' + bad.join('; ') + '.'; addLog(run, run.warning); }
      return;
    }
    const merged = { ...have }; let added = 0;
    for (const p of projects) if (!merged[p]) { const b = liveBranch(dirOf(run.taskId, p)); if (b) { merged[p] = b; added++; } }
    if (!added) return;
    const value = [...projects, ...Object.keys(merged).filter((p) => !projects.includes(p))].filter((p) => merged[p]).map((p) => `${p} = ${merged[p]}`).join('; ');
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    let out;
    if (BR_RE.test(text)) out = text.replace(BR_RE, (all) => all.slice(0, all.length - BR_RE.exec(text)[1].length) + value);
    else {
      const am = /^([^\r\n]*Affected projects?[^\r\n]*)$/im.exec(text);
      const table = am ? /^\s*\|/.test(am[1]) : false;
      const line = table ? `| Branches | ${value} |` : `Branches: ${value}`;
      if (am) out = text.slice(0, am.index + am[0].length) + nl + line + text.slice(am.index + am[0].length);
      else { const first = text.indexOf('\n'); out = first < 0 ? text + nl + line : text.slice(0, first + 1) + nl + line + nl + text.slice(first + 1); }
    }
    const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, out); fs.renameSync(tmp, file);
    addLog(run, 'noted the branch in the scope doc: ' + value);
  }
  function start(run) {
    const bin = claudePath = resolveClaude();
    run.state = 'running'; run.startedAt = Date.now();
    if (['develop', 'review', 'seo', 'qa'].includes(run.kind)) { try { recordBranches(run); } catch (e) { /* never block a run on this */ } }
    if (['develop', 'review', 'seo', 'qa'].includes(run.kind)) { try { compactDoc(run); } catch (e) { addLog(run, 'doc compaction skipped: ' + e.message); } }
    run.docBefore = docMtime(run);
    const cwd = dirOf(run.taskId, run.project);
    const fail = (msg) => { run.state = 'failed'; run.error = msg; run.endedAt = Date.now(); runs.push(run); persist(); notify(); setImmediate(pump); };
    if (!bin) return fail(`Claude CLI not found ("${config.claudeCommand}"). Set "claudeCommand" in .shipgate/config.json.`);
    if (!fs.existsSync(cwd)) return fail(`Project folder not found: ${cwd}`);
    run.logFile = path.join(LOG_DIR, `${run.id}.log`);
    const env = {
      ...process.env, SG_WORKSPACE_ROOT: root, SG_DASHBOARD_PORT: String(port),
      SG_RUN_STAGE: STAGE[run.kind], SG_RUN_TASK: run.taskId || '', SG_RUN_PROJECTS: run.allowedProjects.join(','),
      SG_RUN_ID: run.id, SG_BUDGET_FILE: path.join(dataDir, 'budget', run.id + '.json'),
      SG_MAX_SHOTS: String(run.kind === 'qa' ? (config.qaMaxScreenshots == null ? 6 : config.qaMaxScreenshots) : (config.otherMaxScreenshots == null ? 4 : config.otherMaxScreenshots)),
      SG_MAX_CALLS: String(run.kind === 'qa' ? (config.qaMaxBrowserCalls == null ? 220 : config.qaMaxBrowserCalls) : 0),
    };
    try { fs.mkdirSync(path.join(dataDir, 'budget'), { recursive: true }); } catch (e) { /* ignore */ }
    if (['qa', 'review', 'seo'].includes(run.kind) && run.taskId && !run.digest && (run.kind === 'qa' ? config.qaDigest !== false : config.reviewDigest !== false)) {
      const d = qaDigest(run);
      if (d && d.docKb >= 20) {
        run.digest = d.file;
        const has = run.kind === 'qa' ? 'the task summary, amendments / owner decisions, expected files, the QA test plan, the latest Stage 2 report, user feedback and any earlier QA results' : 'the task summary, owner decisions, proposed solution, expected files, scope boundaries, the latest Stage 2 reports, user feedback and the latest review (with its findings ledger)';
        run.prompt += `\n\n${run.kind.toUpperCase()} DIGEST (read THIS, not the whole scope doc): ${d.file}\nIt holds ${has}, in ${d.digestKb} KB. The full scope doc (${d.docPath}, ${d.docKb} KB, ${d.docLines} lines) is mostly old reports: do NOT Read it whole and do not hand it to subagents. Give subagents the digest path${run.kind === 'qa' ? ' and their case IDs' : ''}. To write your report, Read only the last 60 lines of the scope doc (Read with offset ${Math.max(0, d.docLines - 60)} and limit 80), then Edit/append your section.`;
        addLog(run, `${run.kind} digest: ${d.digestKb} KB instead of ${d.docKb} KB`);
      }
    }
    let child;
    try {
      child = spawnClaude(bin, buildArgs(run), { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return fail(`Could not start Claude: ${e.message}`); }
    const ctx = { run, child, stopRequested: false, timedOut: false, timer: null };
    active.set(run.id, ctx);
    addLog(run, `started (${run.kind}) in ${run.project}`);
    ctx.timer = setTimeout(() => { ctx.timedOut = true; killTree(child); }, Math.max(0.01, Number(config.maxMinutes) || 90) * 60000);
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(run.prompt);

    let buf = '', errTail = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { fs.appendFileSync(run.logFile, line + '\n'); } catch (e) { /* ignore */ }
        let j; try { j = JSON.parse(line); } catch (e) { continue; }
        if (j.type === 'rate_limit_event') { noteRate(j.rate_limit_info); notify(); }
        else if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
          const u = j.message.usage;
          if (u && j.message.id) {
            run.msgUse = run.msgUse || {}; run.msgUse[j.message.id] = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            run.liveTokens = Object.values(run.msgUse).reduce((a, b) => a + b, 0);
            if (!j.parent_tool_use_id) { // main conversation: how full is its context window?
              run.mainModel = j.message.model || run.mainModel;
              run.ctxPeak = Math.max(run.ctxPeak || 0, (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0));
            }
          }
          for (const b of j.message.content) { const s = summarizeBlock(b); if (s) addLog(run, s); }
          notify();
        } else if (j.type === 'result') {
          run.resultText = String(j.result == null ? '' : j.result).slice(0, 1500);
          run.numTurns = j.num_turns; run.costUsd = j.total_cost_usd; run.isError = !!j.is_error;
          run.resultSubtype = j.subtype;
          try {
            const mu = j.modelUsage || {}; const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; const models = {};
            for (const [m, x] of Object.entries(mu)) {
              t.input += x.inputTokens || 0; t.output += x.outputTokens || 0; t.cacheRead += x.cacheReadInputTokens || 0; t.cacheWrite += x.cacheCreationInputTokens || 0;
              models[m] = { tokens: (x.inputTokens || 0) + (x.outputTokens || 0) + (x.cacheReadInputTokens || 0) + (x.cacheCreationInputTokens || 0), costUsd: x.costUSD, ctx: x.contextWindow };
            }
            if (!Object.keys(mu).length && j.usage) { t.input = j.usage.input_tokens || 0; t.output = j.usage.output_tokens || 0; t.cacheRead = j.usage.cache_read_input_tokens || 0; t.cacheWrite = j.usage.cache_creation_input_tokens || 0; }
            t.total = t.input + t.output + t.cacheRead + t.cacheWrite;
            run.tokens = t; run.models = models;
            const win = run.mainModel && models[run.mainModel] && models[run.mainModel].ctx;
            if (win && run.ctxPeak) run.ctxPct = Math.min(100, Math.round(run.ctxPeak / win * 1000) / 10);
          } catch (e) { /* usage is informational only */ }
        }
      }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-1500); try { fs.appendFileSync(run.logFile, 'STDERR ' + d); } catch (e) { /* ignore */ } });
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(ctx.timer);
      const c = ctx; active.delete(run.id);
      run.exitCode = code; run.endedAt = Date.now(); delete run.msgUse; try { if (run.rulesFile) fs.unlinkSync(run.rulesFile); if (run.mcpFile) fs.unlinkSync(run.mcpFile); } catch (e) { /* ignore */ }
      try { opts.rescan && opts.rescan(); } catch (e) { /* ignore */ }
      const t = (opts.getTasks() || []).find((x) => x.id === run.taskId);
      run.finalStatus = t ? t.status : null;
      if (c.stopRequested) { run.state = 'stopped'; addLog(run, 'stopped by you'); }
      else if (c.timedOut) { run.state = 'timeout'; run.error = `Stopped after ${config.maxMinutes} minutes.`; addLog(run, run.error); }
      else if (code === 0 && !run.isError && ['develop', 'review', 'seo', 'qa'].includes(run.kind) && run.docBefore && docMtime(run) === run.docBefore) {
        run.state = 'failed';
        run.error = `The ${run.kind} run finished but did not write anything into the scope doc, so there is no ${run.kind === 'qa' ? 'QA report' : run.kind === 'seo' ? 'SEO report' : run.kind === 'review' ? 'review report' : 'status update'}. This usually means the model was too small for the job: set a stronger one for "${run.kind}" in config.json (models), then run it again.`;
        addLog(run, 'failed: scope doc not updated');
      }
      else if (code === 0 && !run.isError) { run.state = 'done'; addLog(run, 'finished'); }
      else if (/max_budget|max_turns/.test(String(run.resultSubtype || ''))) {
        run.state = 'failed';
        run.error = /max_budget/.test(run.resultSubtype) ? `Stopped by the cost cap ($${run.capUsd} for a ${run.kind} run). What it wrote so far is in the scope doc. Run it again to continue, or raise "maxBudgetUsdFor.${run.kind === 'revise' ? 'scope' : run.kind}" in config.json.` : `Stopped by the turn cap (${run.capTurns} turns for a ${run.kind} run). What it wrote so far is in the scope doc. Run it again to continue, or raise "maxTurnsFor.${run.kind === 'revise' ? 'scope' : run.kind}" in config.json.`;
        addLog(run, 'stopped by a run cap');
      }
      else { run.state = 'failed'; run.error = run.error || (run.resultText || errTail || `Claude exited with code ${code}`).slice(0, 600); addLog(run, `failed: ${run.error.slice(0, 120)}`); }
      runs.push(run); persist(); notify();
      try { if (run.kind === 'qa' && run.state === 'done') qaCoverageCheck(run, t); } catch (e) { /* ignore */ }
      try { advance(run, t); } catch (e) { /* ignore */ }
      setImmediate(pump);
    };
    child.on('error', (e) => { run.error = `Could not start Claude: ${e.message}`; if (!child.pid) finish(-1); });
    child.on('close', finish);
    notify();
  }
  function canStart(r) {
    for (const a of activeRuns()) {
      if (r.taskId && a.taskId === r.taskId) return false;                       // one stage at a time per task
      if (r.kind === 'develop' && a.kind === 'develop') { // no two code edits in the same folder (separate workspaces may run side by side)
        const mine = [r.project, ...(r.extraProjects || [])].map((x) => keyOf(r.taskId, x));
        if ([a.project, ...(a.extraProjects || [])].map((x) => keyOf(a.taskId, x)).some((k) => mine.includes(k))) { r.waitReason = 'Waiting: another developer is already editing the same folder.'; return false; }
      }
      if (r.kind === 'qa' && a.kind === 'qa') { r.waitReason = 'Waiting: another QA is running (only one QA at a time).'; return false; }
    }
    delete r.waitReason;
    return true;
  }
  function pump() {
    const max = Math.max(1, Number(config.maxParallel) || 1);
    for (let i = 0; i < queue.length && active.size < max;) {
      if (!canStart(queue[i])) { i++; continue; }
      start(queue.splice(i, 1)[0]);
    }
  }
  // After a QA run: did EVERY case of the test plan get a result row? If not, start QA again for the missing cases (max 2 extra runs).
  function qaCoverage(run) {
    const file = docFile(run.project, run.taskId.slice(run.project.length + 1));
    const text = fs.readFileSync(file, 'utf8');
    const rowRe = /^\s*\|\s*\**\s*([A-Za-z]{1,6}[-_ ]?\d{1,3})\s*\**\s*\|/gm;
    const ids = (chunk) => { const set = new Set(); let m; rowRe.lastIndex = 0; while ((m = rowRe.exec(chunk))) set.add(m[1].toUpperCase().replace(/[\s_]/g, '-')); return set; };
    const ph = /^#{1,4}[^\n]*QA TEST PLAN[^\n]*$/im.exec(text);
    if (!ph) return null;
    const rest = text.slice(ph.index + ph[0].length);
    const nx = /^#{1,3}\s/m.exec(rest);
    const planned = ids(nx ? rest.slice(0, nx.index) : rest);
    // rows count from the last real markdown HEADING "STAGE 4 - QA ..." (a bold summary line written after the table must not hide the rows above it)
    const hs = [...text.matchAll(/^#{1,4}\s*STAGE\s*4\s*[-\u2014\u2013:]*\s*QA[^\n]*$/gim)];
    const ms = hs.length ? hs : [...text.matchAll(/^[#*>\s-]*STAGE\s*4\s*[-\u2014\u2013:]*\s*QA[^\n]*$/gim)];
    const last = ms[ms.length - 1];
    const tested = last ? ids(text.slice(last.index)) : new Set();
    const missing = [...planned].filter((x) => !tested.has(x));
    return { planned: planned.size, tested: planned.size - missing.length, missing };
  }
  function qaCoverageCheck(run, t) {
    if (!t) return;
    const c = qaCoverage(run);
    if (!c || !c.planned) return;
    run.coverage = { planned: c.planned, tested: c.tested };
    if (!c.missing.length) return;
    addLog(run, `QA covered ${c.tested} of ${c.planned} cases (missing: ${c.missing.slice(0, 12).join(', ')})`);
    if ((run.attempt || 1) >= (Number(config.qaAutoContinueMax) || 2) || config.qaAutoContinue === false) { run.warning = `QA only covered ${c.tested} of ${c.planned} cases. Click Start QA to continue.`; return; }
    const q = enqueue('qa', { id: t.id, attempt: (run.attempt || 1) + 1, prompt: `/qa ${t.name} CONTINUE: an earlier QA run already wrote results into the scope doc. Do NOT redo finished cases and do NOT start a new run section. Test ONLY these missing case IDs: ${c.missing.join(', ')}. Append their rows to the latest "STAGE 4 - QA RESULTS" section, then recompute the counts line and the QA VERDICT for ALL cases.` });
    if (q.ok) addLog(run, 'started a follow-up QA run for the missing cases'); else run.warning = `QA only covered ${c.tested} of ${c.planned} cases (${q.error}).`;
  }
  const archivedRounds = (d) => [...String(d).matchAll(/rounds-archived:\s*(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  // Which review round this is (earlier "STAGE 3 - CODE REVIEW" sections + 1): the reviewer gets stricter about NEW findings each round, so reviews converge.
  function reviewRound(t) {
    try {
      const d = fs.readFileSync(`${root}/docs/task-scope/${t.id}.md`, 'utf8');
      return ((d.match(/^[#*>\s-]*STAGE\s*3\s*[-\u2014\u2013:]*\s*(CODE\s+)?(RE-?\s?)?REVIEW/gim) || []).length) + archivedRounds(d) + 1;
    } catch (e) { return 1; }
  }
  // Cheap check (no tokens) whether a ticket can touch search engines, used only to decide if auto-advance runs the SEO check.
  function seoRelevant(t) {
    try {
      const d = fs.readFileSync(`${root}/docs/task-scope/${t.id}.md`, 'utf8');
      return /\b(seo|canonical|robots|sitemap|slug|meta (title|description|tag)|json-?ld|schema\.org|redirect|301|breadcrumb|hreflang|og:|open graph|structured data|<title>|noindex)\b/i.test(d) && !noSeo(t);
    } catch (e) { return false; }
  }
  // Optional chaining (config.autoAdvance): Developer -> Reviewer -> QA. Off by default: the user clicks each stage.
  function advance(run, t) {
    if (!config.autoAdvance || run.state !== 'done' || !t) return;
    if (run.kind === 'develop' && t.status === 'IN REVIEW') enqueue('review', { id: t.id });
    else if (run.kind === 'review' && /APPROVED/.test(t.reviewVerdict || '')) enqueue(config.seoStage !== false && seoRelevant(t) ? 'seo' : 'qa', { id: t.id });
    else if (run.kind === 'seo' && /SEO (PASSED|SKIPPED)/.test(t.seoVerdict || '')) enqueue('qa', { id: t.id });
  }

  /* ---- Discuss chat: read-only Q&A about one ticket (not part of the stage pipeline) ---- */
  const CHAT_DIR = path.join(dataDir, 'chats');
  fs.mkdirSync(CHAT_DIR, { recursive: true });
  const chatFile = (id) => path.join(CHAT_DIR, require('crypto').createHash('sha1').update(String(id)).digest('hex').slice(0, 16) + '.json');
  const asking = new Map(); // taskId -> { child, timer, stopRequested }
  let chatRev = 0;
  function readChat(id) { try { return JSON.parse(fs.readFileSync(chatFile(id), 'utf8')); } catch (e) { return { id, messages: [] }; } }
  function writeChat(c) { try { fs.writeFileSync(chatFile(c.id), JSON.stringify(c, null, 1)); } catch (e) { /* ignore */ } chatRev++; }
  function getChat(id) { const c = readChat(id); return { id, messages: c.messages, asking: asking.has(id) }; }
  function clearChat(id) { if (asking.has(id)) return { code: 409, error: 'Wait for the answer, or stop it first.' }; try { fs.unlinkSync(chatFile(id)); } catch (e) { /* none */ } chatRev++; notify(); return { code: 200, ok: true }; }
  function renameChat(oldId, newId) { const c = readChat(oldId); if (!c.messages || !c.messages.length) return; try { fs.unlinkSync(chatFile(oldId)); } catch (e) { /* ignore */ } c.id = newId; writeChat(c); }
  function stopAsk(id) { const a = asking.get(id); if (!a) return { code: 404, error: 'Nothing to stop.' }; a.stopRequested = true; killTree(a.child); return { code: 200, ok: true }; }

  const ASK_RULES = [
    'You are the Discuss assistant of the workflow dashboard. The user wants a question-and-answer conversation about ONE ticket (its scope doc, the review/QA results, and the project code).',
    'This is READ-ONLY. Never create, edit or delete any file, never run commands that change anything, never git commit or push, never read .env files or other secrets.',
    'Read the scope doc and the code you need before answering, and answer from what you actually read. Mention file paths (and function names) when it helps. If you are unsure, say so instead of guessing.',
    'Answer like a helpful senior colleague: short and clear, plain words, in the same language the user writes in. Give your opinion and trade-offs when asked to compare options. Use short lists only when they really help.',
    'If the user asks you to change code or the scope, do not do it. Say what you would change and suggest wording they can use in the dashboard (Reject, Send back with comment, or Comment), because development only starts after their approval.',
    'Your current directory is the primary project. Run plain read commands only (for example `git status`, `git diff`, `git log`). Do not use `cd` or chained commands.',
  ].join('\n');
  const ASK_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'Bash(dir:*)'];

  function ask(id, question, ctx0) {
    const q = String(question || '').trim();
    if (q.length < 2) return { code: 400, error: 'Type a question first.' };
    const t = (opts.getTasks() || []).find((x) => x.id === id);
    if (!t) return { code: 404, error: 'Ticket not found.' };
    if (asking.has(id)) return { code: 409, error: 'Still answering your last question. Wait for it, or stop it.' };
    if (!claudePath) claudePath = resolveClaude();
    if (!claudePath) return { code: 424, error: `Claude CLI not found ("${config.claudeCommand}"). Set "claudeCommand" in .shipgate/config.json.` };
    const cwd = dirOf(t.id, t.project);
    if (!fs.existsSync(cwd)) return { code: 400, error: `Project folder not found: ${cwd}` };
    const chat = readChat(id);
    const history = chat.messages.filter((m) => m.state !== 'error').slice(-14);
    chat.messages.push({ role: 'user', text: q, at: Date.now(), ...(ctx0 && ctx0.file ? { ref: String(ctx0.file).slice(0, 200) } : {}) });
    const answer = { role: 'assistant', text: '', at: Date.now(), state: 'thinking' };
    chat.messages.push(answer);
    writeChat(chat);

    const extra = affectedProjects(t.project, t.name).filter((x) => x !== t.project).map((n) => ({ name: n, path: dirOf(t.id, n) }));
    const rulesFile = path.join(RULES_DIR, `ask-${Date.now().toString(36)}.txt`);
    fs.writeFileSync(rulesFile, (secOff() ? ASK_RULES.replace('never read .env files or other secrets', 'secret-file protection is temporarily switched off by the owner, but never print secret values') : ASK_RULES) + (extra.length ? `\nOther projects of this ticket (read them by these exact paths): ${extra.map((e) => `${e.name} = ${e.path}`).join('; ')}.` : ''));
    const tools = [...ASK_TOOLS];
    for (const e of extra) for (const g of ['diff', 'status', 'log', 'show']) tools.push(`Bash(git -C ${e.path} ${g})`, `Bash(git -C ${e.path} ${g} *)`);
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--add-dir', `${root}/docs`];
    for (const e of extra) args.push('--add-dir', e.path);
    args.push('--allowedTools', tools.join(','), '--disallowedTools', 'ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor,RemoteTrigger,PushNotification,Workflow,EnterWorktree,ExitWorktree,ShareOnboardingGuide', '--append-system-prompt-file', rulesFile);
    const model = (config.models && config.models.ask) || config.model || 'sonnet';
    args.push('--model', String(model), '--max-turns', String(Number(config.askMaxTurns) || 25));
    const prompt = [
      `Ticket: ${t.id}`,
      `Scope doc (read it first): ${root}/docs/task-scope/${t.id}.md`,
      `Current status: ${t.status}. Primary project folder: ${cwd}`,
      ctx0 && ctx0.file ? `\nThe user is looking at the code change of this file in the dashboard's Changes tab: ${ctx0.file}${ctx0.project ? ' (project ' + ctx0.project + ')' : ''}${ctx0.branch ? ', branch ' + ctx0.branch : ''}. This is the diff they see (added lines start with +, removed with -):\n\`\`\`diff\n${String(ctx0.diff || '(no diff available)').slice(0, 14000)}\n\`\`\`\nAnswer about THIS change when the question refers to it ("this", "here", "why"). Explain what the change does, why it was probably made (use the scope doc), risks, and alternatives. You may read the surrounding code.` : '',
      history.length ? '\nConversation so far:\n' + history.map((m) => `${m.role === 'user' ? 'USER' : 'YOU'}: ${m.text}`).join('\n\n') : '',
      `\nUSER'S NEW QUESTION:\n${q}`,
    ].join('\n');
    const env = { ...process.env, SG_WORKSPACE_ROOT: root, SG_DASHBOARD_PORT: '9', SG_RUN_STAGE: 'review', SG_RUN_TASK: '', SG_RUN_PROJECTS: '' };
    let child;
    const finishErr = (msg) => { answer.state = 'error'; answer.text = msg; writeChat(chat); asking.delete(id); try { fs.unlinkSync(rulesFile); } catch (e) { /* ignore */ } notify(); };
    try { child = spawnClaude(claudePath, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { finishErr(`Could not start Claude: ${e.message}`); return { code: 200, ok: true }; }
    const ctx = { child, stopRequested: false, timedOut: false };
    ctx.timer = setTimeout(() => { ctx.timedOut = true; killTree(child); }, 10 * 60000);
    asking.set(id, ctx);
    child.stdin.on('error', () => { /* ignore */ });
    child.stdin.end(prompt);
    let buf = '', errTail = '', lastText = '', gotResult = false, isErr = false;
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let j; try { j = JSON.parse(line); } catch (e) { continue; }
        if (j.type === 'rate_limit_event') { noteRate(j.rate_limit_info); notify(); }
        else if (j.type === 'assistant' && j.message && Array.isArray(j.message.content) && !j.parent_tool_use_id) {
          const tx = j.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
          if (tx) lastText = tx;
          const tool = j.message.content.find((b) => b.type === 'tool_use');
          if (tool) { const inp = tool.input || {}; answer.note = `${tool.name} ${redact(String(inp.file_path || inp.command || inp.pattern || '').replace(/\s+/g, ' ').slice(0, 90))}`; writeChat(chat); notify(); }
        } else if (j.type === 'result') {
          gotResult = true; isErr = !!j.is_error;
          if (j.result) lastText = String(j.result);
          answer.costUsd = j.total_cost_usd; answer.turns = j.num_turns;
          try { const mu = j.modelUsage || {}; let tok = 0; for (const x of Object.values(mu)) tok += (x.inputTokens || 0) + (x.outputTokens || 0) + (x.cacheReadInputTokens || 0) + (x.cacheCreationInputTokens || 0); answer.tokens = tok; answer.model = Object.keys(mu)[0]; } catch (e) { /* info only */ }
        }
      }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-800); });
    let done = false;
    const end = (code) => {
      if (done) return; done = true;
      clearTimeout(ctx.timer); asking.delete(id); try { fs.unlinkSync(rulesFile); } catch (e) { /* ignore */ }
      delete answer.note; answer.endedAt = Date.now();
      if (ctx.stopRequested) { answer.state = 'error'; answer.text = (lastText ? lastText + '\n\n' : '') + '(Stopped.)'; }
      else if (ctx.timedOut) { answer.state = 'error'; answer.text = 'This took longer than 10 minutes and was stopped. Try a narrower question.'; }
      else if (code === 0 && gotResult && !isErr && lastText) { answer.state = 'done'; answer.text = lastText; }
      else { answer.state = 'error'; answer.text = (lastText || errTail || `Claude exited with code ${code}`).slice(0, 700); }
      writeChat(chat); notify();
    };
    child.on('error', (e) => { errTail = `Could not start Claude: ${e.message}`; if (!child.pid) end(-1); });
    child.on('close', end);
    notify();
    return { code: 200, ok: true };
  }

  /* ---- public: enqueue / stop ---- */
  function enqueue(kind, a) {
    if (kind === 'implement') kind = 'develop';
    if (!STAGE[kind]) return { code: 400, error: 'Unknown run type.' };
    if (!claudePath) claudePath = resolveClaude();
    if (!claudePath) return { code: 424, error: `Claude CLI not found ("${config.claudeCommand}"). Set "claudeCommand" in .shipgate/config.json.` };
    const minLeft = Number(config.minPlanLeftPct);
    if (minLeft > 0 && lastRate && lastRate.fiveHour && (lastRate.fiveHour.resetsAt || 0) * 1000 > Date.now()) {
      const left = Math.round((1 - lastRate.fiveHour.utilization) * 100);
      if (left < minLeft) return { code: 429, error: `Your plan's 5-hour limit has only ${left}% left (your minimum is ${minLeft}%). It resets at ${new Date(lastRate.fiveHour.resetsAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Change "minPlanLeftPct" in config.json to override.` };
    }
    const tasks = opts.getTasks() || [];
    let run;
    const base = { id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), kind, state: 'queued', queuedAt: Date.now(), log: [] };
    if (kind === 'scope') {
      const text = String(a.text || '').trim();
      const list = [...new Set((Array.isArray(a.projects) ? a.projects : [a.project]).filter(Boolean))];
      if (!list.length || list.some((p) => !projOf(p) || !fs.existsSync(`${root}/${projOf(p).path}`))) return { code: 400, error: 'Pick at least one project.' };
      if (text.length < 5) return { code: 400, error: 'Describe the task in at least 5 characters.' };
      const primary = list[0];
      const prompt = list.length > 1
        ? `/scope [This task spans these projects: ${list.join(', ')}. The primary project is ${primary}: write the scope doc under its folder, set "Affected projects: ${list.join(', ')}" (add more only if you find another affected project), and cover cross-project impact and the order the changes must be made in.] ${text}`
        : `/scope ${text}`;
      run = { ...base, project: primary, projects: list, extraProjects: list.slice(1), taskId: null, allowedProjects: [], prompt, label: `Analyst: new scope for ${list.join(' + ')}: "${text.replace(/\s+/g, ' ').slice(0, 70)}"` };
    } else {
      const t = tasks.find((x) => x.id === a.id);
      if (!t) return { code: 404, error: 'Scope doc not found.' };
      const ok = { revise: ['REJECTED'], develop: ['APPROVED', 'IN REVIEW'], review: ['APPROVED', 'IN REVIEW'], seo: ['APPROVED', 'IN REVIEW', 'DONE'], qa: ['APPROVED', 'IN REVIEW', 'DONE'] }[kind];
      if (!ok.includes(t.status)) return { code: 409, error: `Status is "${t.status}"; this needs ${ok.join(' or ')}.` };
      if ([...activeRuns(), ...queue].some((r) => r && r.taskId === t.id)) return { code: 409, error: 'Another stage is already running or queued for this task.' };
      if (kind === 'qa' && noBrowserQa(t)) return { code: 409, error: 'This ticket only changes projects that are tested by hand (or not at all). Test it yourself with the checklist in the scope doc, then click Mark DONE.' };
      if (kind === 'seo' && noSeo(t)) return { code: 409, error: 'The SEO check is switched off for the projects this ticket changes (set "seo": true on a project in shipgate.config.json to enable it).' };
      const prompts = {
        revise: `/scope Revise the REJECTED scope doc "${t.name}" for ${t.project}: read its Rejection Feedback, update that same doc (do not create a new one) and set Status back to AWAITING APPROVAL.`,
        develop: `/implement ${t.name}`,
        review: `/review ${t.name} ROUND ${reviewRound(t)}`,
        seo: `/seo ${t.name}`,
        qa: a.prompt || `/qa ${t.name}`,
      };
      const lab = { revise: `Analyst: revising ${t.name}`, develop: `Developer: ${t.status === 'IN REVIEW' ? 'reworking' : 'coding'} ${t.name}`, review: `Reviewer: reviewing ${t.name}`, seo: `SEO Checker: checking ${t.name}`, qa: `QA: testing ${t.name}` };
      run = { ...base, attempt: a.attempt || 1, project: t.project, taskId: t.id, allowedProjects: kind === 'develop' ? affectedProjects(t.project, t.name) : [], extraProjects: ['develop', 'review', 'seo', 'qa'].includes(kind) ? affectedProjects(t.project, t.name).filter((x) => x !== t.project) : [], prompt: prompts[kind], label: lab[kind] };
    }
    queue.push(run);
    notify();
    setImmediate(pump);
    return { code: 200, ok: true, run: slim(run) };
  }

  function stop(id) {
    const ctx = id ? active.get(id) : [...active.values()][0];
    if (ctx) { ctx.stopRequested = true; killTree(ctx.child); return { code: 200, ok: true }; }
    const i = queue.findIndex((r) => r.id === id);
    if (i >= 0) { const [r] = queue.splice(i, 1); r.state = 'stopped'; r.endedAt = Date.now(); runs.push(r); persist(); notify(); return { code: 200, ok: true }; }
    return { code: 404, error: 'No such active run.' };
  }
  function shutdown() { queue = []; for (const c of active.values()) { c.stopRequested = true; killTree(c.child); } for (const a of asking.values()) { a.stopRequested = true; killTree(a.child); } }

  // projects an agent is working in right now (code is being edited, reviewed or tested): git actions that change files wait
  function activeProjects() {
    const set = new Set();
    for (const r of activeRuns()) { if (!['develop', 'review', 'seo', 'qa'].includes(r.kind)) continue; if (r.project) set.add(r.project); for (const x of r.extraProjects || []) set.add(x); }
    return set;
  }
  // folders (project name for a main folder, "ws:<id>" for a workspace) an agent is working in right now
  function activeDirs() {
    const set = new Set();
    for (const r of activeRuns()) { if (!['develop', 'review', 'seo', 'qa'].includes(r.kind)) continue; for (const x of [r.project, ...(r.extraProjects || [])]) if (x) set.add(keyOf(r.taskId, x)); }
    return set;
  }
  const activeTasks = () => new Set(activeRuns().filter((r) => ['develop', 'review', 'seo', 'qa'].includes(r.kind) && r.taskId).map((r) => r.taskId));
  return { renameChat, activeDirs, activeTasks, activeProjects, snapshot, setConfig, enqueue, stop, shutdown, ask, getChat, clearChat, stopAsk, asking: () => [...asking.keys()], chatRev: () => chatRev, getConfig: () => ({ ...config }) };
}

module.exports = { createRunner, rulesText, TOOLS, STAGE };
