#!/usr/bin/env node
/*
 * Workflow dashboard server (no dependencies). Run: node server.js  ->  http://localhost:4777
 *
 *  - Reads scope docs from <root>/docs/task-scope/<project>/*.md and works out each task's phase.
 *  - Receives agent activity from the Claude Code hooks (POST /api/event) and counts actions per agent.
 *  - Approve / Reject buttons edit the "Status:" line of the scope doc (and add the reject comment).
 *  - Approve auto-starts the Developer/Reviewer/QA run, Reject auto-starts a scope revision, "New task" starts the Analyst
 *    (all via runner.js, which runs Claude headlessly).
 *  - Listens on 127.0.0.1 only. POSTs need a JSON content type + custom header, so other websites can't call it.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createRunner } = require('./runner');
const kit = require('./kit-config');
const setupLib = require('../lib/setup');

const ROOT = kit.toPosix(process.env.SG_WORKSPACE_ROOT || kit.findRoot(process.cwd()) || kit.findRoot(path.join(__dirname, '..')) || process.cwd());
let CFG = kit.load(ROOT);
const PROJECT_NAMES = []; // refreshed in place when shipgate.config.json changes (shared with workspaces.js / git.js)
let cfgMtime = 0;
function reloadConfig(force) {
  let m = 0; try { m = fs.statSync(path.join(ROOT, kit.CONFIG_NAME)).mtimeMs; } catch (e) { /* none yet */ }
  if (!force && m === cfgMtime) return false;
  cfgMtime = m; CFG = kit.load(ROOT);
  PROJECT_NAMES.splice(0, PROJECT_NAMES.length, ...CFG.projects.map((p) => p.name));
  return true;
}
reloadConfig(true);
const PORT = Number(process.env.SG_DASHBOARD_PORT) || 4777;
const SCOPE_DIR = `${ROOT}/docs/task-scope`;
const QA_DATA = `${ROOT}/docs/qa-test-data.md`;
const QA_TEMPLATE = `# QA test data (DUMMY values only: never put real passwords, tokens or customer data here)

The QA agent reads this file and uses ONLY these values when it tests in the browser.

## Local URLs (QA only opens these, never production)
App URL: http://localhost:3000
API URL:

## Dummy values
Test user login:
Test user password:
Test phone / OTP (if your app uses one):
Admin test login:

## Notes for the tester
(For example: "OTP is always 123456 on local", "use the demo catalogue", "currency = EUR")
`;
const STATE_DIR = process.env.SG_STATE_DIR || `${ROOT}/.shipgate`; // all dashboard state (events, runs, logs, config.json) lives in the workspace
const DATA_DIR = path.join(STATE_DIR, 'data');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');
const EVENT_LOG = path.join(DATA_DIR, 'events.jsonl');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROLES = ['analyst', 'developer', 'reviewer', 'qa'];
const ACTIVE_STATUSES = ['AWAITING APPROVAL', 'APPROVED', 'IN REVIEW'];
const BUSY_MS = 15000;
const HOLD_MAX_MS = 30 * 60 * 1000;
const ADOPT_MS = 30 * 60 * 1000;
const MAX_EVENTS = 20000;
let runner = null;
const STATUS_RE = /^[ \t>*|\-]*\**Status\**[ \t]*[:|][ \t*|]*([^\r\n]*)/im;

/* ---------- scope doc parsing ---------- */
function normStatus(v) {
  const s = String(v || '').toUpperCase().replace(/[*`|_]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\bON[ -]?HOLD\b|\bHOLD\b/.test(s)) return 'ON HOLD';
  if (/AWAITING/.test(s)) return 'AWAITING APPROVAL';
  if (/\bREJECTED\b/.test(s)) return 'REJECTED';
  if (/\bIN REVIEW\b/.test(s)) return 'IN REVIEW';
  if (/\bAPPROVED\b/.test(s)) return 'APPROVED';
  if (/\bDONE\b/.test(s)) return 'DONE';
  return s || 'UNKNOWN';
}

function lastMatch(re, text) {
  let m, last = null;
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  while ((m = g.exec(text))) last = m;
  return last;
}

function derive(text, status) {
  // Use the LAST review / QA section and the last "User Feedback": a re-run or a comment after them makes older results stale.
  const s3 = lastMatch(/^[#*>\s-]*STAGE\s*3\s*[-\u2014\u2013:]*\s*(CODE\s+)?(RE-?\s?)?REVIEW/im, text);
  const s2 = lastMatch(/^[#*>\s-]*STAGE\s*2\s*[-\u2014\u2013:]*\s*(IMPLEMENTATION|REWORK|COMPLETE)/im, text);
  const s4 = lastMatch(/^[#*>\s-]*STAGE\s*4\s*[-\u2014\u2013:]*\s*QA/im, text);
  const s3b = lastMatch(/^[#*>\s-]*STAGE\s*3\s*B\b/im, text);
  const fb = lastMatch(/^#{1,4}\s*User Feedback/im, text);
  const stale = (idx) => (s3 && s3.index > idx) || (fb && fb.index > idx);
  const reviewRounds = (text.match(/^[#*>\s-]*STAGE\s*3\s*[-\u2014\u2013:]*\s*(CODE\s+)?(RE-?\s?)?REVIEW/gim) || []).length + [...text.matchAll(/rounds-archived:\s*(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  let reviewVerdict = null;
  if (s3) {
    const end = Math.min(...[s4, s3b].filter((x) => x && x.index > s3.index).map((x) => x.index), text.length);
    const m = lastMatch(/\b(APPROVED FOR QA|APPROVED WITH COMMENTS|CHANGES REQUIRED|BLOCKED)\b/i, text.slice(s3.index, end));
    reviewVerdict = m && !(fb && fb.index > s3.index) ? m[1].toUpperCase() : null;
  }
  let qaVerdict = null;
  const qv = lastMatch(/QA VERDICT:\s*[*`]*\s*(QA PASSED WITH MANUAL ITEMS|QA PASSED|QA FAILED|QA INCOMPLETE|QA BLOCKED)/i, text);
  if (qv && !(fb && fb.index > qv.index) && !(s3 && s3.index > qv.index)) qaVerdict = qv[1].toUpperCase();
  let seoVerdict = null;
  const sv = lastMatch(/SEO VERDICT:\s*[*`]*\s*(SEO PASSED WITH WARNINGS|SEO PASSED|SEO FAILED|SEO SKIPPED|SEO BLOCKED)/i, text);
  if (sv && !(fb && fb.index > sv.index) && !(s3 && s3.index > sv.index)) seoVerdict = sv[1].toUpperCase();
  let qa = null;
  const qc = lastMatch(/PASS:\s*(\d+)\s*\|\s*FAIL:\s*(\d+)\s*\|\s*NOT RUN:\s*(\d+)\s*\|\s*MANUAL:\s*(\d+)/i, text);
  if (qc && !(fb && fb.index > qc.index) && !(s3 && s3.index > qc.index)) qa = { pass: +qc[1], fail: +qc[2], notRun: +qc[3], manual: +qc[4] };

  let phase;
  if (status === 'REJECTED') phase = 'rejected';
  else if (status === 'ON HOLD') phase = 'hold';
  else if (status === 'AWAITING APPROVAL') phase = 'awaiting';
  else if (status === 'DONE') phase = 'done';
  else if (status === 'APPROVED' && !s2 && !s3 && !s4) phase = 'developing';
  // A manual Claude Code session may leave "Status: APPROVED" after coding, reviewing or testing: the sections in the doc show where the ticket really is.
  else if (status === 'IN REVIEW' || status === 'APPROVED') {
    if (qaVerdict === 'QA FAILED' || qaVerdict === 'QA BLOCKED' || qaVerdict === 'QA INCOMPLETE') phase = 'qa-failed';
    else if (qaVerdict) phase = 'done';
    else if (reviewVerdict === 'CHANGES REQUIRED' || reviewVerdict === 'BLOCKED') phase = 'review-failed';
    else if (reviewVerdict && (seoVerdict === 'SEO FAILED' || seoVerdict === 'SEO BLOCKED')) phase = 'seo-failed';
    else if (reviewVerdict) phase = 'qa';
    else phase = 'reviewing';
  } else phase = 'writing';
  return { phase, reviewVerdict, reviewRounds, seoVerdict, qaVerdict, qa };
}

const taskCache = new Map(); // path -> {sig, task}
function buildTask(project, name, text, st) {
  const m = STATUS_RE.exec(text);
  const status = m ? normStatus(m[1]) : 'UNKNOWN';
  const title = (/^#\s+(.+)$/m.exec(text) || [])[1] || name;
  const d = derive(text, status);
  const am = /^\W*Affected projects?\W*[:|]\s*(.+)$/im.exec(text);
  const affected = am ? PROJECT_NAMES.filter((p) => new RegExp('(^|[^\\w.-])' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\w.-])', 'i').test(am[1])) : [];
  const bm = /^[ \t>*|\-]*\**Branches\**[ \t]*[:|][ \t*|]*([^\r\n]*)/im.exec(text);
  const branches = {};
  if (bm) for (const part of bm[1].replace(/\|\s*$/, '').split(/[;,]/)) { const kv = /^\s*([\w-]+)\s*[=:]\s*(.+?)\s*$/.exec(part); if (kv) branches[kv[1]] = kv[2]; }
  let holdReason = '';
  if (status === 'ON HOLD') {
    const hm = /^[ \t>*|\-]*\**Hold reason\**[ \t]*[:|][ \t*|]*([^\r\n]*(?:\r?\n[ \t]+\S[^\r\n]*)*)/im.exec(text);
    holdReason = hm ? hm[1].replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  }
  return {
    holdReason, branches, id: `${project}/${name}`, project, name, affected, title: title.trim().slice(0, 140), status,
    ...d, createdAt: Math.round(st.birthtimeMs || st.ctimeMs || st.mtimeMs), mtime: Math.round(st.mtimeMs),
  };
}

// Keep the user-level slash commands and subagents (~/.claude) in step with the kit's templates (claude/), rendered with this
// workspace's config ({{ROOT}}, {{PROJECTS}} ...), so improvements apply after a restart.
function syncSetup() {
  if (process.env.SG_NO_SYNC) return;
  try {
    const src = path.join(__dirname, '..', 'claude'), dest = process.env.SG_CLAUDE_HOME || path.join(require('os').homedir(), '.claude');
    const changed = [];
    for (const [sub, names] of [['commands', ['scope', 'implement', 'review', 'seo', 'qa']], ['agents', ['code-reviewer', 'qa-tester']]]) {
      for (const n of names) {
        const from = path.join(src, sub, n + '.md'); if (!fs.existsSync(from)) continue;
        const to = path.join(dest, sub, n + '.md'), txt = Buffer.from(kit.render(fs.readFileSync(from, 'utf8'), CFG));
        let cur = null; try { cur = fs.readFileSync(to); } catch (e) { /* not installed */ }
        if (!cur || !cur.equals(txt)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, txt); changed.push(`${sub}/${n}.md`); }
      }
    }
    // the approval hook: refresh the installed copy (only when it is already installed)
    try {
      const hf = path.join(src, 'hooks', 'require-approval.js'), ht = path.join(dest, 'hooks', 'require-approval.js');
      if (fs.existsSync(hf) && fs.existsSync(ht) && !fs.readFileSync(hf).equals(fs.readFileSync(ht))) { fs.copyFileSync(hf, ht); changed.push('hooks/require-approval.js'); }
    } catch (e) { /* ignore */ }
    if (changed.length) console.log('Updated Claude commands/agents from the kit: ' + changed.join(', '));
  } catch (e) { console.log('Could not sync the kit templates to ~/.claude: ' + e.message); }
}

// Keep browser screenshots out of git status: local-only ignore (.git/info/exclude, never committed or pushed).
function ensureGitExcludes() {
  const lines = ['.playwright-mcp/', '/page-*.png', '/qa-*.png'];
  for (const p of PROJECT_NAMES) {
    try {
      const gd = `${ROOT}/${p}/.git`;
      if (!fs.existsSync(gd) || !fs.statSync(gd).isDirectory()) continue;
      const f = `${gd}/info/exclude`;
      fs.mkdirSync(`${gd}/info`, { recursive: true });
      const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      const add = lines.filter((l) => !cur.split(/\r?\n/).includes(l));
      if (add.length) fs.appendFileSync(f, (cur && !cur.endsWith('\n') ? '\n' : '') + '# workflow dashboard: browser screenshots\n' + add.join('\n') + '\n');
    } catch (e) { /* best effort */ }
  }
}

// Opens the operating system's own folder dialog on the machine that runs the dashboard and returns the chosen path.
let picking = false;
function pickFolder() {
  if (picking) return Promise.resolve({ ok: false, error: 'A folder dialog is already open. Look for it behind other windows.' });
  const { execFile } = require('child_process');
  const plat = process.platform;
  let cmd, args;
  if (plat === 'win32') {
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form; $f.TopMost = $true; $f.Opacity = 0; $f.ShowInTaskbar = $false; $f.StartPosition = 'CenterScreen'; $f.Show(); $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose the project folder'; $d.ShowNewFolderButton = $false; if ($d.ShowDialog($f) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $d.SelectedPath }; $f.Close()";
    cmd = 'powershell.exe'; args = ['-NoProfile', '-STA', '-Command', ps];
  } else if (plat === 'darwin') { cmd = 'osascript'; args = ['-e', 'POSIX path of (choose folder with prompt "Choose the project folder")']; }
  else { cmd = 'zenity'; args = ['--file-selection', '--directory', '--title=Choose the project folder']; }
  picking = true;
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 180000, windowsHide: false }, (err, stdout) => {
      picking = false;
      const out = String(stdout || '').trim().replace(/\/+$/, '');
      if (out) return resolve({ ok: true, path: out });
      if (err && err.code === 'ENOENT') return resolve({ ok: false, error: 'No folder dialog is available on this computer. Paste the path instead.' });
      resolve({ ok: false, cancelled: true, error: 'No folder was chosen.' });
    });
  });
}

// Check a folder the user picked as a project. Returns { ok, name, preset, real, needsLink, isGit, warnings } or { ok:false, error }.
const RESERVED = new Set(['docs', '_worktrees', 'node_modules', 'claude']);
function inspectProject(input, wantedName) {
  const fail = (error) => ({ ok: false, error });
  let p = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!p) return fail('Enter the full path of the project folder.');
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(require('os').homedir(), p.slice(1));
  if (!path.isAbsolute(p)) { const rel = path.join(ROOT, p); if (fs.existsSync(rel)) p = rel; else return fail('Use the full path, for example C:\\work\\shop (or just a folder name that is already inside the workspace).'); }
  let st; try { st = fs.statSync(p); } catch (e) { return fail('That folder does not exist: ' + p); }
  if (!st.isDirectory()) return fail('That path is a file, not a folder.');
  let real; try { real = kit.toPosix(fs.realpathSync(p)); } catch (e) { return fail('Cannot open that folder: ' + e.message); }
  try { fs.readdirSync(real); } catch (e) { return fail('That folder is not readable: ' + e.message); }
  const rootReal = kit.toPosix(fs.realpathSync(ROOT));
  const lc = (x) => x.toLowerCase();
  if (lc(real) === lc(rootReal)) return fail('That is the workspace folder itself. Pick one of the project folders inside it, or another project folder.');
  if (lc(rootReal).startsWith(lc(real) + '/')) return fail('That folder contains the whole workspace. Pick the project folder itself.');
  if (lc(real).startsWith(lc(rootReal) + '/' + '.shipgate') || /\/(docs|_worktrees|\.shipgate)(\/|$)/i.test(lc(real).slice(rootReal.length))) return fail('That folder is part of ShipGate\'s own files. Pick a real project folder.');
  const existing = CFG.projects.find((x) => { try { return lc(kit.toPosix(fs.realpathSync(`${ROOT}/${x.name}`))) === lc(real); } catch (e) { return false; } });
  if (existing) return fail(`That folder is already added as "${existing.name}".`);
  const inside = lc(real).startsWith(lc(rootReal) + '/') && real.slice(rootReal.length + 1).split('/').length === 1;
  if (lc(real).startsWith(lc(rootReal) + '/') && !inside) return fail('Pick the project folder directly inside the workspace, not a sub-folder of one.');
  let name = String(wantedName || '').trim() || path.posix.basename(real);
  if (inside) name = real.slice(rootReal.length + 1);
  if (!/^[\w.-]+$/.test(name)) return fail(`The name "${name}" has characters ShipGate cannot use. Use letters, numbers, - _ . only (type a different name).`);
  if (RESERVED.has(lc(name)) || name.startsWith('.')) return fail(`"${name}" is a reserved name. Type a different name.`);
  if (CFG.projects.some((x) => lc(x.name) === lc(name))) return fail(`A project named "${name}" already exists. Type a different name.`);
  let reuseLink = false;
  if (!inside && fs.existsSync(`${ROOT}/${name}`)) {
    let same = false; try { same = lc(kit.toPosix(fs.realpathSync(`${ROOT}/${name}`))) === lc(real); } catch (e) { /* not the same */ }
    if (!same) return fail(`The workspace already has something called "${name}". Type a different name.`);
    reuseLink = true; // an earlier link to this very folder (left behind after Remove)
  }
  const warnings = [];
  const isGit = fs.existsSync(path.join(real, '.git'));
  if (!isGit) warnings.push('This folder is not a git repository: the Changes tab and per-ticket workspaces will not work for it.');
  const preset = setupLib.detectPreset(real) || 'generic';
  if (preset === 'generic') warnings.push('No package.json, Gradle or Python files found, so the "generic" preset is used: set its check commands in shipgate.config.json if you want agents to run lint or tests.');
  if (!inside) warnings.push('The folder stays where it is: ShipGate links it into the workspace as "' + name + '".');
  return { ok: true, name, preset, real, needsLink: !inside && !reuseLink, isGit, warnings };
}

let tasks = [];
let tasksSig = '';
function listDocs(dir, rel, depth, acc) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory()) { if (depth < 2) listDocs(`${dir}/${e.name}`, rel ? `${rel}/${e.name}` : e.name, depth + 1, acc); }
    else if (e.name.toLowerCase().endsWith('.md') && !/^readme\.md$/i.test(e.name)) acc.push({ p: `${dir}/${e.name}`, name: (rel ? rel + '/' : '') + e.name.replace(/\.md$/i, ''), group: rel || null });
  }
  return acc;
}
function scan() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(SCOPE_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch (e) { /* none yet */ }
  const seen = new Set();
  for (const proj of dirs) {
    // docs directly in the project folder, plus one level of sub-folders (a group of related scopes)
    for (const f of listDocs(`${SCOPE_DIR}/${proj}`, '', 0, [])) {
      const p = f.p;
      let st;
      try { st = fs.statSync(p); } catch (e) { continue; }
      seen.add(p);
      const sig = `${st.mtimeMs}:${st.size}`;
      const c = taskCache.get(p);
      if (c && c.sig === sig) { if (c.task) out.push(c.task); continue; }
      try {
        const task = buildTask(proj, f.name, fs.readFileSync(p, 'utf8'), st);
        task.group = f.group;
        const keep = task.status !== 'REFERENCE'; // master plans / reference docs are not approvable tasks
        taskCache.set(p, { sig, task: keep ? task : null });
        if (keep) out.push(task);
      } catch (e) { /* unreadable, skip */ }
    }
  }
  for (const k of taskCache.keys()) if (!seen.has(k)) taskCache.delete(k);
  out.sort((a, b) => b.createdAt - a.createdAt);
  const sig = out.map((t) => `${t.id}:${t.mtime}`).join('|');
  const changed = sig !== tasksSig;
  tasks = out;
  tasksSig = sig;
  return changed;
}

/* ---------- activity events ---------- */
let events = [];
const sessions = new Map(); // session -> {stack:[{id,type}]}
const holds = new Map();      // `${role}|${taskId}` -> array of subagent start timestamps
const lastAt = new Map();     // `${role}|${taskId}` -> ts of last tool action
const lastAction = new Map(); // `${role}|${taskId}` -> {summary, tool, ts}
const hk = (role, task) => `${role}|${task || ''}`;
const RUN_ROLE = { scope: 'analyst', implement: 'developer', review: 'reviewer', seo: 'reviewer', qa: 'qa' };

const isPaused = () => fs.existsSync(`${ROOT}/.workflow-off`);
// Security rules switch: <root>/.security-off holds an expiry time (ms), empty = until switched on again.
function securityState() {
  const f = `${ROOT}/.security-off`;
  try {
    if (!fs.existsSync(f)) return { off: false };
    const n = Number(String(fs.readFileSync(f, 'utf8')).trim());
    if (n > 0 && Date.now() >= n) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } return { off: false }; }
    return { off: true, until: n > 0 ? n : null };
  } catch (e) { return { off: false }; }
}
const securityOff = () => securityState().off;

function projectFromCwd(cwd) {
  const p = String(cwd || '').replace(/\\/g, '/');
  if (!p.toLowerCase().startsWith(ROOT.toLowerCase() + '/')) return null;
  return p.slice(ROOT.length + 1).split('/')[0] || null;
}

// Which ticket is a manual Claude Code session in <project> working on? A ticket counts when it lives in that project OR lists the
// project under "Affected projects" (e.g. a ticket filed under web/performance that changes api).
// Tickets in work (APPROVED / IN REVIEW) win over tickets still waiting for approval; then the most recently edited one wins.
function activeTaskFor(project) {
  const act = tasks.filter((t) => ACTIVE_STATUSES.includes(t.status));
  const known = PROJECT_NAMES.includes(project);
  // cwd outside a project (the workspace root or its docs folder): any ticket in work can be the one.
  const mine = known ? act.filter((t) => t.project === project || (t.affected || []).includes(project)) : act;
  const rank = (t) => (t.status === 'AWAITING APPROVAL' ? 1 : 0);
  mine.sort((a, b) => rank(a) - rank(b) || (b.mtime || 0) - (a.mtime || 0));
  return mine[0] || null;
}

const redact = (s) => String(s)
  .replace(/\b(bearer|basic)\s+\S+/gi, '$1 ***')
  .replace(/((?:authorization|token|password|passwd|secret|api[-_]?key|access[-_]?key)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi, '$1***')
  .replace(/(--?(?:password|passwd|token|secret|api-?key)\s+)\S+/gi, '$1***');

function ingest(b) {
  if (b.summary) b.summary = redact(b.summary);
  const now = Date.now();
  const project = projectFromCwd(b.cwd);
  // Dashboard runs say exactly which task and stage they belong to; manual terminal sessions are guessed from the project.
  const runTask = b.runTask && tasks.find((t) => t.id === b.runTask) ? b.runTask : null;
  const sid = String(b.session || '').slice(0, 12);
  const sess = sessions.get(sid) || { stack: [] };
  sessions.set(sid, sess);
  // A manual session that opens or edits a scope doc is working on THAT ticket (this beats guessing from the project folder).
  if (!runTask && ['Read', 'Edit', 'Write', 'MultiEdit'].includes(b.tool)) {
    const m = /docs\/task-scope\/(.+?)\.md\b/i.exec(String(b.summary || ''));
    const t2 = m && tasks.find((x) => x.id.toLowerCase() === m[1].toLowerCase());
    const cur2 = sess.taskId && tasks.find((x) => x.id === sess.taskId);
    if (t2 && (b.tool !== 'Read' || !cur2 || ['DONE', 'REJECTED'].includes(cur2.status))) sess.taskId = t2.id;
  }
  const bound = !runTask && sess.taskId ? tasks.find((t) => t.id === sess.taskId) : null;
  const active = runTask ? tasks.find((t) => t.id === runTask) : (bound || activeTaskFor(project));
  const taskId = active ? active.id : null;
  const stageRole = RUN_ROLE[String(b.runStage || '').toLowerCase()] || null;
  const mainRole = stageRole || (active ? (active.status === 'AWAITING APPROVAL' ? 'analyst' : 'developer') : (isPaused() ? 'developer' : 'analyst'));

  const type = b.event === 'SubagentStart' ? 'start' : b.event === 'SubagentStop' ? 'stop' : 'tool';
  if (type === 'start') sess.stack.push({ id: b.agentId, type: b.agentType });
  let agent = b.agentType || (sess.stack.length ? sess.stack[sess.stack.length - 1].type : null);
  const roleOf = (t) => (t === 'code-reviewer' ? 'reviewer' : t === 'qa-tester' ? 'qa' : mainRole);
  const isSpawn = type === 'tool' && (b.tool === 'Agent' || b.tool === 'Task'); // launching a subagent is done by the main agent
  const role = isSpawn ? mainRole : roleOf(agent);

  if (type === 'start') { const k = hk(role, taskId); holds.set(k, [...(holds.get(k) || []), now]); }
  if (type === 'stop') {
    const i = sess.stack.findIndex((s2) => s2.id === b.agentId);
    const popped = i >= 0 ? sess.stack.splice(i, 1)[0] : sess.stack.pop();
    if (!agent && popped) agent = popped.type;
    const k = hk(roleOf(agent), taskId);
    const arr = holds.get(k) || []; arr.shift(); holds.set(k, arr);
  }
  if (type === 'tool') {
    const k = hk(role, taskId);
    lastAt.set(k, now);
    lastAction.set(k, { summary: String(b.summary || b.tool || '').slice(0, 120), tool: b.tool, ts: now });
  }

  const ev = {
    ts: now, type, role: type === 'stop' ? roleOf(agent) : role, agent: agent || 'main', tool: b.tool || null,
    summary: String(b.summary || (type === 'start' ? `${agent || 'agent'} started` : type === 'stop' ? `${agent || 'agent'} finished` : b.tool || '')).slice(0, 160),
    project, taskId, s: sid || undefined, b: bound ? 1 : undefined,
  };
  events.push(ev);
  if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  try { fs.appendFileSync(EVENT_LOG, JSON.stringify(ev) + '\n'); } catch (e) { /* ignore */ }
  statsKey = '';
}

function loadEvents() {
  try {
    const lines = fs.readFileSync(EVENT_LOG, 'utf8').split('\n').filter(Boolean).slice(-MAX_EVENTS);
    events = lines.map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    for (const ev of events) if (ev.s && ev.b && ev.taskId) sessions.set(ev.s, { stack: [], taskId: ev.taskId }); // keep sessions bound across a dashboard restart
    for (const ev of events) if (ev.type === 'tool') { const k = hk(ev.role, ev.taskId); lastAt.set(k, ev.ts); lastAction.set(k, { summary: ev.summary, tool: ev.tool, ts: ev.ts }); }
  } catch (e) { events = []; }
}

let statsKey = '';
let statsCache = {};
function emptyStats() {
  const roles = {};
  for (const r of ROLES) roles[r] = { count: 0, tools: {}, last: null };
  return { total: 0, roles };
}
function computeStats() {
  const key = `${events.length}|${tasksSig}`;
  if (key === statsKey) return statsCache;
  const stats = {};
  for (const t of tasks) stats[t.id] = emptyStats();
  const byProject = {};
  for (const t of tasks) (byProject[t.project] = byProject[t.project] || []).push(t);
  for (const k of Object.keys(byProject)) byProject[k].sort((a, b) => a.createdAt - b.createdAt);
  for (const ev of events) {
    if (ev.type !== 'tool') continue;
    let id = ev.taskId;
    if (!id || !stats[id]) {
      id = null;
      if (ev.role === 'analyst' && ev.project && byProject[ev.project]) {
        const t = byProject[ev.project].find((x) => x.createdAt >= ev.ts - 5000 && x.createdAt - ev.ts <= ADOPT_MS);
        if (t) id = t.id;
      }
    }
    if (!id || !stats[id]) continue;
    const s = stats[id];
    const r = s.roles[ev.role] || (s.roles[ev.role] = { count: 0, tools: {}, last: null });
    r.count++; s.total++;
    if (ev.tool) r.tools[ev.tool] = (r.tools[ev.tool] || 0) + 1;
    r.last = { summary: ev.summary, ts: ev.ts };
  }
  statsKey = key;
  statsCache = stats;
  return stats;
}

function buildState() {
  const now = Date.now();
  const stats = computeStats();
  for (const [k, arr] of holds) holds.set(k, arr.filter((t) => now - t < HOLD_MAX_MS));
  const liveFor = (taskId) => {
    const o = {};
    for (const r of ROLES) {
      const k = hk(r, taskId);
      o[r] = { busy: (holds.get(k) || []).length > 0 || (lastAt.has(k) && now - lastAt.get(k) < BUSY_MS), lastAction: lastAction.get(k) || null };
    }
    return o;
  };
  const live = {}; // across all tasks (used when nothing is selected)
  for (const r of ROLES) {
    let busy = false, last = null;
    for (const t of [...tasks.map((x) => x.id), '']) { const l = liveFor(t)[r]; if (l.busy) busy = true; if (l.lastAction && (!last || l.lastAction.ts > last.ts)) last = l.lastAction; }
    live[r] = { busy, lastAction: last };
  }
  return {
    now, paused: isPaused(), security: securityState(), root: ROOT,
    tasks: tasks.map((t) => ({ ...t, stats: stats[t.id] || emptyStats(), live: liveFor(t.id) })),
    live,
    feed: events.slice(-150).reverse(),
    projects: PROJECT_NAMES.filter((p) => fs.existsSync(`${ROOT}/${p}`)),
    brand: CFG.name,
    presets: kit.listPresets(),
    candidates: (() => { try { return setupLib.detectProjects(ROOT).filter((c) => !PROJECT_NAMES.includes(c.name)).map((c) => ({ ...c, path: `${ROOT}/${c.name}` })); } catch (e) { return []; } })(),
    projectInfo: CFG.projects.map((p) => ({ name: p.name, qa: p.qa, seo: p.seo, stack: p.stack || '' })),
    runs: runner ? runner.snapshot() : null,
    asks: pendingAsks(),
    workspaces: workspaces ? workspaces.list() : [],
    ...stashLists(),
  };
}

/* ---------- QA asks the owner for a value mid-test (OTP, login ...) ---------- */
const { classify } = require('./cmdpolicy');
const { createGit } = require('./git');
const { createWorkspaces } = require('./workspaces');
let workspaces = null;
let gitApi = null;
const gitReply = (res, p) => { p.then((r) => json(res, 200, r)).catch((e) => json(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'Git failed' })); };
let gitOvCache = { at: 0, v: null };
const runApproved = new Map(); // runId -> Set of command keys the owner allowed for the rest of that run
const qaAsks = new Map(); // id -> {id, taskId, runId, question, kind, createdAt, state, answer}
function pendingAsks() {
  const live = new Set(((runner && runner.snapshot().running) || []).map((r) => r.id));
  const out = [];
  for (const a of qaAsks.values()) {
    if (a.state === 'waiting' && !live.has(a.runId)) { a.state = 'gone'; continue; }   // the run ended: nobody is waiting any more
    if (a.state === 'waiting') out.push({ id: a.id, taskId: a.taskId, question: a.question, kind: a.kind, createdAt: a.createdAt, command: a.command, reason: a.reason });
  }
  for (const [k, a] of qaAsks) if (a.state !== 'waiting' && Date.now() - a.createdAt > 3600000) qaAsks.delete(k);
  return out;
}
function newAsk(b) {
  const live = ((runner && runner.snapshot().running) || []).find((r) => r.id === String(b.runId || ''));
  if (!live) return { code: 409, error: 'No active QA run' };
  const q = String(b.question || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (q.length < 3) return { code: 400, error: 'Empty question' };
  const id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  qaAsks.set(id, { id, taskId: String(b.taskId || ''), runId: live.id, question: q, kind: String(b.kind || 'text').slice(0, 20), createdAt: Date.now(), state: 'waiting', answer: '' });
  return { code: 200, id };
}
// Claude asks "may I run this?" (permission prompt of a headless run). Harmless commands: allow at once. Important ones: popup. Never-allowed ones: deny.
function permRequest(b) {
  const live = ((runner && runner.snapshot().running) || []).find((r) => r.id === String(b.runId || ''));
  if (!live) return { code: 409, error: 'No active run' };
  const tool = String(b.tool || ''), input = b.input && typeof b.input === 'object' ? b.input : {};
  if (tool !== 'Bash') return { code: 200, decision: 'deny', reason: `The tool "${tool}" is not allowed in this automated run.` };
  const cmd = String(input.command || '');
  const approved = runApproved.get(live.id);
  const c = classify(cmd, approved, securityOff());
  if (c.decision !== 'ask') return { code: 200, decision: c.decision, reason: c.reason };
  const id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  qaAsks.set(id, { id, taskId: String(b.taskId || live.taskId || ''), runId: live.id, question: 'May I run this command?', kind: 'perm', command: cmd.slice(0, 600), reason: c.reason, key: c.key, createdAt: Date.now(), state: 'waiting', answer: '', decision: '' });
  return { code: 200, decision: 'ask', id };
}
function answerAsk(b) {
  const a = qaAsks.get(String(b.id || ''));
  if (!a || a.state !== 'waiting') return { code: 404, error: 'That question is no longer waiting.' };
  if (a.kind === 'perm') {
    const d = String(b.decision || '');
    if (d === 'deny') { a.state = 'skipped'; a.decision = 'deny'; return { code: 200, ok: true }; }
    if (d !== 'once' && d !== 'run') return { code: 400, error: 'Choose Allow once, Allow for this run, or Deny.' };
    if (d === 'run' && a.key) { if (!runApproved.has(a.runId)) runApproved.set(a.runId, new Set()); runApproved.get(a.runId).add(a.key); }
    a.state = 'answered'; a.decision = d; return { code: 200, ok: true };
  }
  if (b.skip) { a.state = 'skipped'; return { code: 200, ok: true }; }
  const ans = String(b.answer || '').trim().slice(0, 500);
  if (!ans) return { code: 400, error: 'Type the answer first, or press "I can\'t provide this".' };
  a.answer = ans; a.state = 'answered';
  return { code: 200, ok: true };
}

/* ---------- approve / reject ---------- */
function setStatusInText(text, newStatus) {
  const m = STATUS_RE.exec(text);
  if (!m) return null;
  const valStart = m.index + m[0].length - m[1].length;
  const tail = /(\s*\|?\s*)$/.exec(m[1])[1];
  const core = m[1].length - tail.length;
  return text.slice(0, valStart) + newStatus + text.slice(valStart + core);
}
const stamp = () => {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
function docPath(id) {
  const m = /^([\w.-]+)\/([\w .()+&,'-]+(?:\/[\w .()+&,'-]+){0,2})$/.exec(String(id || ''));
  if (!m || m[1].startsWith('.') || m[2].split('/').some((x) => x.startsWith('.'))) return null;
  const p = `${SCOPE_DIR}/${m[1]}/${m[2]}.md`;
  return fs.existsSync(p) ? { p, project: m[1], name: m[2] } : null;
}
function markDone(id) {
  const d = docPath(id);
  if (!d) return { code: 404, error: 'Scope doc not found.' };
  const text = fs.readFileSync(d.p, 'utf8');
  const m = STATUS_RE.exec(text);
  if (!m) return { code: 422, error: 'No "Status:" line found in the scope doc.' };
  const st = normStatus(m[1]);
  if (st !== 'APPROVED' && st !== 'IN REVIEW') return { code: 409, error: `Status is "${st}". Only an APPROVED or IN REVIEW task can be marked DONE.` };
  if (runner && runner.snapshot().byTask[id] && ['running', 'queued'].includes(runner.snapshot().byTask[id].state)) return { code: 409, error: 'A stage is still running for this task. Stop it first.' };
  let out = setStatusInText(text, 'DONE');
  if (out === null) return { code: 422, error: 'Could not update the Status line.' };
  out = out.replace(/\s*$/, '\n') + `\n---\nMarked DONE from the dashboard on ${stamp()}.\n`;
  const tmp = `${d.p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, d.p);
  scan();
  return { code: 200, ok: true, id, status: 'DONE' };
}
function putOnHold(id, reason) {
  const d = docPath(id);
  if (!d) return { code: 404, error: 'Scope doc not found.' };
  const r = String(reason || '').replace(/\s+/g, ' ').trim();
  if (r.length < 3) return { code: 400, error: 'Please give a reason for the hold (at least 3 characters).' };
  const before = fs.statSync(d.p).mtimeMs;
  const text = fs.readFileSync(d.p, 'utf8');
  const m = STATUS_RE.exec(text);
  if (!m) return { code: 422, error: 'No "Status:" line found in the scope doc.' };
  const st = normStatus(m[1]);
  if (!['AWAITING APPROVAL', 'APPROVED', 'IN REVIEW', 'REJECTED'].includes(st)) return { code: 409, error: `Status is "${st}". Only an open task (awaiting, approved, in review or rejected) can be put on hold.` };
  const snap = runner && runner.snapshot().byTask[id];
  if (snap && ['running', 'queued'].includes(snap.state)) return { code: 409, error: 'A stage is still running for this task. Stop it first.' };
  let out = setStatusInText(text, 'ON HOLD');
  if (out === null) return { code: 422, error: 'Could not update the Status line.' };
  const nm = STATUS_RE.exec(out);
  const eol = out.indexOf('\n', nm.index) === -1 ? out.length : out.indexOf('\n', nm.index);
  const tbl = /^\s*\|/.test(nm[0]);
  const ins = tbl ? `\n| Hold reason | ${r} (${stamp()}) |\n| Held from | ${st} |` : `\nHold reason:       ${r} (${stamp()})\nHeld from:         ${st}`;
  out = out.slice(0, eol) + ins + out.slice(eol);
  if (fs.statSync(d.p).mtimeMs !== before) return { code: 409, error: 'The scope doc changed meanwhile. Reload and try again.' };
  const tmp = `${d.p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8'); fs.renameSync(tmp, d.p);
  scan();
  return { code: 200, ok: true, id, status: 'ON HOLD' };
}
function resumeHold(id) {
  const d = docPath(id);
  if (!d) return { code: 404, error: 'Scope doc not found.' };
  const before = fs.statSync(d.p).mtimeMs;
  const text = fs.readFileSync(d.p, 'utf8');
  const m = STATUS_RE.exec(text);
  if (!m) return { code: 422, error: 'No "Status:" line found in the scope doc.' };
  if (normStatus(m[1]) !== 'ON HOLD') return { code: 409, error: `Status is "${normStatus(m[1])}", not ON HOLD. Nothing changed.` };
  const hf = /^[ \t>*|\-]*\**Held from\**[ \t]*[:|][ \t*|]*([^\r\n]*)/im.exec(text);
  let back = hf ? normStatus(hf[1]) : 'AWAITING APPROVAL';
  if (!['AWAITING APPROVAL', 'APPROVED', 'IN REVIEW', 'REJECTED'].includes(back)) back = 'AWAITING APPROVAL';
  let out = setStatusInText(text, back);
  if (out === null) return { code: 422, error: 'Could not update the Status line.' };
  out = out.replace(/^([ \t>*|\-]*\**)Hold reason(\**[ \t]*[:|])/im, '$1Previous hold reason$2');
  out = out.replace(/^[ \t>*|\-]*\**Held from\**[ \t]*[:|][^\r\n]*\r?\n?/im, '');
  out = out.replace(/\s*$/, '\n') + `\n---\nResumed from hold on ${stamp()} (status back to ${back}).\n`;
  if (fs.statSync(d.p).mtimeMs !== before) return { code: 409, error: 'The scope doc changed meanwhile. Reload and try again.' };
  const tmp = `${d.p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8'); fs.renameSync(tmp, d.p);
  scan();
  return { code: 200, ok: true, id, status: back };
}
function addComment(id, comment, then) {
  const d = docPath(id);
  if (!d) return { code: 404, error: 'Scope doc not found.' };
  const c = String(comment || '').trim();
  if (c.length < 3) return { code: 400, error: 'Please write a comment (at least 3 characters).' };
  const text = fs.readFileSync(d.p, 'utf8');
  const m = STATUS_RE.exec(text);
  if (!m) return { code: 422, error: 'No "Status:" line found in the scope doc.' };
  const st = normStatus(m[1]);
  if (!['APPROVED', 'IN REVIEW', 'DONE'].includes(st)) return { code: 409, error: `Status is "${st}". Comments after review are for APPROVED, IN REVIEW or DONE tasks (use Reject for a scope that is awaiting approval).` };
  const snap = runner && runner.snapshot().byTask[id];
  if (snap && ['running', 'queued'].includes(snap.state)) return { code: 409, error: 'A stage is still running for this task. Wait for it or stop it first.' };
  let out = text;
  if (st === 'DONE' && then === 'develop') { out = setStatusInText(out, 'IN REVIEW') || out; } // sending finished work back reopens it
  out = out.replace(/\s*$/, '\n') + `\n## User Feedback (${stamp()})\n\n${c}\n`;
  const tmp = `${d.p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, d.p);
  scan();
  const res = { code: 200, ok: true, id };
  const kind = { develop: 'develop', review: 'review', seo: 'seo', qa: 'qa' }[then];
  if (kind) { const q = runner.enqueue(kind, { id }); if (q.ok) res.run = q.run; else res.runError = q.error; }
  return res;
}
function decide(id, decision, comment, force) {
  const d = docPath(id);
  if (!d) return { code: 404, error: 'Scope doc not found.' };
  const before = fs.statSync(d.p).mtimeMs;
  const text = fs.readFileSync(d.p, 'utf8');
  const m = STATUS_RE.exec(text);
  if (!m) return { code: 422, error: 'No "Status:" line found in the scope doc.' };
  if (force && normStatus(m[1]) === 'REJECTED') return { code: 409, error: 'This ticket is already rejected.' };
  if (!force && normStatus(m[1]) !== 'AWAITING APPROVAL') return { code: 409, error: `Status is "${normStatus(m[1])}", not AWAITING APPROVAL. Nothing changed.` };
  let out = setStatusInText(text, decision === 'approve' ? 'APPROVED' : 'REJECTED');
  if (out === null) return { code: 422, error: 'Could not update the Status line.' };
  out = out.replace(/\s*$/, '\n');
  if (decision === 'approve') out += `\n---\nApproved from the dashboard on ${stamp()}.\n`;
  else out += `\n## Rejection Feedback (${stamp()})\n\n${comment}\n`;
  if (fs.statSync(d.p).mtimeMs !== before) return { code: 409, error: 'The scope doc changed while you were deciding. Reload and try again.' };
  const tmp = `${d.p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, d.p);
  scan();
  return { code: 200, ok: true, id, status: decision === 'approve' ? 'APPROVED' : 'REJECTED', command: `/implement ${d.name}` };
}

/* ---------- ticket menu: delete (to Trash), archive, restore, rename, move ---------- */
const TRASH_DIR = `${SCOPE_DIR}/.trash`, ARCHIVE_DIR = `${SCOPE_DIR}/.archive`;
const NAME_RE = /^[\w .()+&,'-]{1,100}$/;
function ticketBusy(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t) return { code: 404, error: 'Ticket not found.' };
  const snap = runner ? runner.snapshot() : null;
  if (snap && [...(snap.running || []), ...(snap.queue || [])].some((r) => r.taskId === id)) return { code: 409, error: 'An agent is working on (or queued for) this ticket. Stop it first.' };
  return null;
}
function ticketGuard(id, needNoWorkspace) {
  const b = ticketBusy(id); if (b) return b;
  const ws = workspaces ? workspaces.forTask(id) : [];
  if (needNoWorkspace && ws.length) return { code: 409, error: `This ticket has a separate workspace (${ws.map((w) => w.branch).join(', ')}). Remove the workspace first (Git window, Remove workspace), then try again.` };
  return null;
}
function stashDoc(id, dir) {
  const g = ticketGuard(id, true); if (g) return g;
  const d = docPath(id); if (!d) return { code: 404, error: 'Scope doc not found.' };
  let dest = `${dir}/${d.project}/${d.name}.md`;
  if (fs.existsSync(dest)) dest = dest.replace(/\.md$/, `-${Date.now().toString(36)}.md`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(d.p, dest);
  scan();
  return { code: 200, ok: true };
}
function listStash(dir) {
  const out = [];
  const walk = (base, rel, depth) => {
    let ents = []; try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (depth < 3) walk(`${base}/${e.name}`, rel ? `${rel}/${e.name}` : e.name, depth + 1); continue; }
      if (!/\.md$/i.test(e.name)) continue;
      try {
        const st = fs.statSync(`${base}/${e.name}`); const r = rel ? `${rel}/${e.name}` : e.name;
        const text = fs.readFileSync(`${base}/${e.name}`, 'utf8').slice(0, 3000);
        out.push({ rel: r, project: r.split('/')[0], name: r.replace(/\.md$/i, '').split('/').slice(1).join('/'), title: ((/^#\s+(.+)$/m.exec(text) || [])[1] || e.name).slice(0, 120), at: Math.round(st.mtimeMs) });
      } catch (e2) { /* skip */ }
    }
  };
  walk(dir, '', 0);
  return out.sort((a, b) => b.at - a.at);
}
let stashCache = { at: 0, v: null };
function stashLists() { if (!stashCache.v || Date.now() - stashCache.at > 3000) stashCache = { at: Date.now(), v: { archived: listStash(ARCHIVE_DIR), trash: listStash(TRASH_DIR) } }; return stashCache.v; }
function restoreDoc(kind, rel) {
  const base = kind === 'trash' ? TRASH_DIR : kind === 'archive' ? ARCHIVE_DIR : null;
  if (!base || !/^[\w.-]+(\/[\w .()+&,'-]+){1,3}\.md$/.test(String(rel || '')) || String(rel).split('/').some((x) => x.startsWith('.') && x !== '')) return { code: 400, error: 'Bad request.' };
  const from = `${base}/${rel}`; if (!fs.existsSync(from)) return { code: 404, error: 'That file is not there any more.' };
  let to = `${SCOPE_DIR}/${rel}`;
  if (fs.existsSync(to)) to = to.replace(/\.md$/, `-restored-${Date.now().toString(36)}.md`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to); stashCache = { at: 0, v: null }; scan();
  return { code: 200, ok: true };
}
function purgeDoc(rel) {
  if (!/^[\w.-]+(\/[\w .()+&,'-]+){1,3}\.md$/.test(String(rel || ''))) return { code: 400, error: 'Bad request.' };
  const f = `${TRASH_DIR}/${rel}`; if (!fs.existsSync(f)) return { code: 404, error: 'That file is not in the Trash.' };
  fs.unlinkSync(f); stashCache = { at: 0, v: null };
  return { code: 200, ok: true };
}
function renameMove(id, newName, newGroup) {
  const g = ticketGuard(id, true); if (g) return g;
  const d = docPath(id); if (!d) return { code: 404, error: 'Scope doc not found.' };
  const parts = d.name.split('/'); const curName = parts.pop(); const curGroup = parts.join('/');
  const name = newName == null ? curName : String(newName).trim().replace(/\.md$/i, '');
  const group = newGroup == null ? curGroup : String(newGroup).trim().replace(/^\/+|\/+$/g, '');
  if (!NAME_RE.test(name) || name.startsWith('.')) return { code: 400, error: 'Use a name with letters, numbers, spaces and - _ . ( ) only.' };
  const gs = group ? group.split('/') : [];
  if (gs.length > 2 || gs.some((x) => !NAME_RE.test(x) || x.startsWith('.'))) return { code: 400, error: 'A folder name may use letters, numbers, spaces and - _ . ( ) only, at most 2 levels (a/b).' };
  const to = `${SCOPE_DIR}/${d.project}/${gs.length ? gs.join('/') + '/' : ''}${name}.md`;
  if (to === d.p) return { code: 200, ok: true, id };
  if (fs.existsSync(to)) return { code: 409, error: 'A ticket with that name already exists there.' };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(d.p, to);
  const newId = `${d.project}/${gs.length ? gs.join('/') + '/' : ''}${name}`;
  try { if (runner && runner.renameChat) runner.renameChat(id, newId); } catch (e) { /* ignore */ }
  scan();
  return { code: 200, ok: true, id: newId };
}

/* ---------- http ---------- */
const clients = new Set();
let pending = null;
function broadcast() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    if (!clients.size) return;
    const data = `data: ${JSON.stringify(buildState())}\n\n`;
    for (const res of clients) res.write(data);
  }, 120);
}

const hostOk = (req) => {
  const h = String(req.headers.host || '').toLowerCase();
  return h === `localhost:${PORT}` || h === `127.0.0.1:${PORT}`;
};
const originOk = (req) => {
  const o = req.headers.origin;
  return !o || o === `http://localhost:${PORT}` || o === `http://127.0.0.1:${PORT}`;
};
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
};
function readBody(req, cb) {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > 8 * 1024 * 1024) req.destroy(); else chunks.push(c); });
  req.on('end', () => { try { cb(null, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { cb(e); } });
}

function handler(req, res) {
  if (!hostOk(req)) { res.writeHead(403); return res.end('Forbidden host'); }
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'POST') {
    const okType = /^application\/json/i.test(req.headers['content-type'] || '');
    if (!okType || req.headers['x-wf-ui'] !== '1' || !originOk(req)) return json(res, 403, { error: 'Forbidden' });
    return readBody(req, (err, b) => {
      if (err) return json(res, 400, { error: 'Bad JSON' });
      if (url.pathname === '/api/event') { ingest(b); broadcast(); return json(res, 200, { ok: true }); }
      if (url.pathname === '/api/project/browse') { pickFolder().then((r) => json(res, r.ok ? 200 : 400, r)); return; }
      if (url.pathname === '/api/project/inspect') { const r = inspectProject(b.path, b.name); return json(res, r.ok ? 200 : 400, r); }
      if (url.pathname === '/api/project/add' || url.pathname === '/api/project/remove') {
        const cf = path.join(ROOT, kit.CONFIG_NAME);
        let raw = {}; try { raw = JSON.parse(fs.readFileSync(cf, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { raw = {}; }
        raw.projects = Array.isArray(raw.projects) ? raw.projects : [];
        if (url.pathname === '/api/project/remove') {
          const name = String(b.name || '').trim();
          if (!raw.projects.some((p) => p && p.name === name)) return json(res, 404, { error: 'No such project.' });
          raw.projects = raw.projects.filter((p) => !(p && p.name === name));
        } else {
          const ins = inspectProject(b.path, b.name);
          if (!ins.ok) return json(res, 400, ins);
          if (ins.needsLink) {
            try { fs.symlinkSync(ins.real, `${ROOT}/${ins.name}`, 'junction'); }
            catch (e) { return json(res, 500, { ok: false, error: `Could not link the folder into the workspace: ${e.message}` }); }
          }
          const preset = kit.listPresets().includes(b.preset) ? b.preset : ins.preset;
          const entry = { name: ins.name, preset };
          if (['browser', 'manual', 'none'].includes(b.qa)) entry.qa = b.qa;
          if (b.seo === true) entry.seo = true;
          raw.projects.push(entry);
        }
        fs.writeFileSync(cf, JSON.stringify(raw, null, 2) + '\n');
        reloadConfig(true); broadcast();
        return json(res, 200, { ok: true, name: url.pathname === '/api/project/add' ? raw.projects[raw.projects.length - 1].name : String(b.name || '') });
      }
      if (url.pathname === '/api/approve') {
        const r = decide(b.id, 'approve');
        if (r.ok && runner.getConfig().autoRunAfterApprove) {
          const q = runner.enqueue('develop', { id: b.id });
          if (q.ok) r.run = q.run; else r.runError = q.error;
        }
        broadcast(); return json(res, r.code, r);
      }
      if (url.pathname === '/api/new') { const r = runner.enqueue('scope', { project: b.project, projects: b.projects, text: b.text }); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/run') { const k = { develop: 'develop', implement: 'develop', review: 'review', seo: 'seo', qa: 'qa' }[b.kind]; const r = k ? runner.enqueue(k, { id: b.id }) : { code: 400, error: 'Unknown stage.' }; broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/comment') { const r = addComment(b.id, b.comment, b.then); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/security') {
        const flag = `${ROOT}/.security-off`;
        try {
          if (b.off === true) {
            const min = Math.max(1, Math.min(24 * 60, Number(b.minutes) || 60));
            fs.writeFileSync(flag, String(Date.now() + min * 60000));
            setTimeout(() => broadcast(), min * 60000 + 1000).unref();
          } else if (b.off === false) { try { fs.unlinkSync(flag); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
          else return json(res, 400, { error: 'Send { off: true, minutes } or { off: false }.' });
        } catch (e) { return json(res, 500, { error: 'Could not change the security switch: ' + e.message }); }
        broadcast(); return json(res, 200, { ok: true, security: securityState() });
      }
      if (url.pathname === '/api/workflow') {
        const flag = `${ROOT}/.workflow-off`;
        try {
          if (b.on === false) fs.writeFileSync(flag, 'paused from the dashboard ' + new Date().toISOString() + '\n');
          else if (b.on === true) { try { fs.unlinkSync(flag); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
          else return json(res, 400, { error: 'Send { on: true } or { on: false }.' });
        } catch (e) { return json(res, 500, { error: 'Could not change the switch: ' + e.message }); }
        broadcast(); return json(res, 200, { ok: true, paused: isPaused() });
      }
      if (url.pathname === '/api/qa-data') {
        const text = String(b.text == null ? '' : b.text);
        if (text.length > 100000) return json(res, 400, { error: 'Too long (max 100 KB).' });
        try { fs.mkdirSync(path.dirname(QA_DATA), { recursive: true }); fs.writeFileSync(QA_DATA, text); } catch (e) { return json(res, 500, { error: 'Could not save: ' + e.message }); }
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/ask') {
        const c = b.context;
        if (c && c.project && c.path && !gitApi.isSecret(String(c.path))) {
          return gitApi.diff(String(c.project), String(c.path), String(c.mode || 'unstaged')).then(async (d) => {
            let branch = ''; try { branch = (await gitApi.status(String(c.project))).branch; } catch (e) { /* optional */ }
            const proj = String(c.project).startsWith('ws:') && workspaces.get(String(c.project).slice(3)) ? workspaces.get(String(c.project).slice(3)).project : String(c.project);
            const r = runner.ask(b.id, b.question, { file: c.path, project: proj, branch, diff: d.text || d.note || '' }); broadcast(); json(res, r.code, r);
          }).catch(() => { const r = runner.ask(b.id, b.question); broadcast(); json(res, r.code, r); });
        }
        const r = runner.ask(b.id, b.question); broadcast(); return json(res, r.code, r);
      }
      if (url.pathname === '/api/ws/create') {
        const t = tasks.find((x) => x.id === b.taskId);
        if (!t) return json(res, 404, { error: 'Ticket not found.' });
        workspaces.create({ taskId: t.id, project: b.project, branch: b.branch, from: b.from }).then((r) => { gitOvCache = { at: 0, v: null }; broadcast(); json(res, 200, r); })
          .catch((e) => json(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'Could not create the workspace' }));
        return undefined;
      }
      if (url.pathname === '/api/ws/remove') {
        workspaces.remove(String(b.id || '')).then((r) => { gitOvCache = { at: 0, v: null }; broadcast(); json(res, 200, r); })
          .catch((e) => json(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'Could not remove the workspace' }));
        return undefined;
      }
      if (url.pathname === '/api/ask/stop') { const r = runner.stopAsk(b.id); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/chat/clear') { const r = runner.clearChat(b.id); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/qa/ask') { const r = newAsk(b); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/qa/perm') { const r = permRequest(b); return json(res, r.code, r); }
      if (url.pathname === '/api/qa/answer') { const r = answerAsk(b); broadcast(); return json(res, r.code, r); }
      if (url.pathname.startsWith('/api/git/')) {
        gitOvCache = { at: 0, v: null };
        const g = gitApi, act = url.pathname.slice(9);
        const map = {
          add: () => g.add(b.project, b), unstage: () => g.unstage(b.project, b), commit: () => g.commit(b.project, b.message),
          push: () => g.push(b.project), stash: () => g.stash(b.project, b), branch: () => g.createBranch(b.project, b.name), switch: () => g.switchBranch(b.project, b.name),
        };
        if (!map[act]) return json(res, 404, { error: 'Not found' });
        gitReply(res, map[act]()); return undefined;
      }
      if (url.pathname === '/api/ticket/delete') { const r = stashDoc(String(b.id || ''), TRASH_DIR); stashCache = { at: 0, v: null }; broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/ticket/archive') { const r = stashDoc(String(b.id || ''), ARCHIVE_DIR); stashCache = { at: 0, v: null }; broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/ticket/restore') { const r = restoreDoc(String(b.kind || ''), b.rel); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/ticket/purge') { const r = purgeDoc(b.rel); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/ticket/rename') { const r = renameMove(String(b.id || ''), b.name, null); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/ticket/move') { const r = renameMove(String(b.id || ''), null, String(b.group == null ? '' : b.group)); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/hold') { const r = putOnHold(b.id, b.reason); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/resume') { const r = resumeHold(b.id); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/done') { const r = markDone(b.id); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/stop') { const r = runner.stop(b.runId); broadcast(); return json(res, r.code, r); }
      if (url.pathname === '/api/config') { return json(res, 200, { ok: true, config: runner.setConfig(b || {}) }); }
      if (url.pathname === '/api/reject') {
        const c = String(b.comment || '').trim();
        if (c.length < 3) return json(res, 400, { error: 'Please write a rejection comment (at least 3 characters).' });
        if (b.force) { const g = ticketBusy(b.id); if (g) return json(res, g.code, g); }
        const r = decide(b.id, 'reject', c, !!b.force);
        if (r.ok && runner.getConfig().autoReviseAfterReject) {
          const q = runner.enqueue('revise', { id: b.id });
          if (q.ok) r.run = q.run; else r.runError = q.error;
        }
        broadcast(); return json(res, r.code, r);
      }
      return json(res, 404, { error: 'Not found' });
    });
  }
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  }
  if (url.pathname === '/api/state') return json(res, 200, buildState());
  if (url.pathname === '/api/git/overview') {
    if (gitOvCache.v && Date.now() - gitOvCache.at < 4000) return json(res, 200, gitOvCache.v);
    return gitApi.overview().then((v) => { gitOvCache = { at: Date.now(), v }; json(res, 200, v); }).catch((e) => json(res, 500, { error: e.message }));
  }
  if (url.pathname === '/api/git/status') return gitReply(res, gitApi.status(url.searchParams.get('project')));
  if (url.pathname === '/api/git/changes') return gitReply(res, gitApi.changes(url.searchParams.get('project')));
  if (url.pathname === '/api/git/diff') return gitReply(res, gitApi.diff(url.searchParams.get('project'), url.searchParams.get('path'), url.searchParams.get('mode')));
  if (url.pathname === '/api/qa/answer') {
    const a = qaAsks.get(String(url.searchParams.get('id') || ''));
    return json(res, 200, a ? { state: a.state, answer: a.state === 'answered' ? a.answer : undefined, decision: a.decision || undefined } : { state: 'gone' });
  }
  if (url.pathname === '/api/qa-data') {
    let text = ''; try { text = fs.readFileSync(QA_DATA, 'utf8'); } catch (e) { /* none yet */ }
    return json(res, 200, { text, file: QA_DATA });
  }
  if (url.pathname === '/api/chat') {
    const id = url.searchParams.get('id');
    if (!docPath(id)) return json(res, 404, { error: 'Not found' });
    return json(res, 200, runner.getChat(id));
  }
  if (url.pathname === '/api/doc') {
    const d = docPath(url.searchParams.get('id'));
    if (!d) return json(res, 404, { error: 'Not found' });
    return json(res, 200, { id: `${d.project}/${d.name}`, text: fs.readFileSync(d.p, 'utf8') });
  }
  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(buildState())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return undefined;
  }
  res.writeHead(404); return res.end('Not found');
}

function start() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadEvents();
  scan();
  let gitCommand = 'git';
  try { gitCommand = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')).gitCommand || 'git'; } catch (e) { /* default */ }
  workspaces = createWorkspaces({ root: ROOT, projects: PROJECT_NAMES, projectCfg: (n) => CFG.projects.find((p) => p.name === n), dataDir: DATA_DIR, gitCommand, busyTasks: () => (runner ? runner.activeTasks() : new Set()) });
  gitApi = createGit({ root: ROOT, projects: PROJECT_NAMES, workspaces, busyProjects: () => (runner ? runner.activeDirs() : new Set()), gitCommand });
  runner = createRunner({ root: ROOT, projects: () => CFG.projects, dataDir: DATA_DIR, configFile: CONFIG_FILE, port: PORT, workspaces, securityOff, getTasks: () => tasks, rescan: scan, onChange: broadcast });
  const server = http.createServer(handler);
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') { console.log(`The dashboard is already running: http://localhost:${PORT}`); process.exit(0); }
    throw e;
  });
  try { if (!fs.existsSync(QA_DATA)) { fs.mkdirSync(path.dirname(QA_DATA), { recursive: true }); fs.writeFileSync(QA_DATA, QA_TEMPLATE); } } catch (e) { /* ignore */ }
  syncSetup();
  ensureGitExcludes();
  server.listen(PORT, '127.0.0.1', () => console.log(`${CFG.name} dashboard running: http://localhost:${PORT}\nWatching: ${SCOPE_DIR}\n(Press Ctrl+C to stop)`));
  setInterval(() => { const c = reloadConfig(); if (scan() || c) broadcast(); }, 1500);
  setInterval(() => { if (clients.size) { pending = null; broadcast(); } }, 2500);
  setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);
  const bye = () => { try { runner.shutdown(); } catch (e) { /* ignore */ } setTimeout(() => process.exit(0), 300); };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}

module.exports = { derive, normStatus, setStatusInText, STATUS_RE };
if (require.main === module) start();
