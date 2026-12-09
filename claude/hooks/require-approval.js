#!/usr/bin/env node
/*
 * ShipGate: Claude Code PreToolUse guard for the staged workflow.
 * The workspace root is found from SG_WORKSPACE_ROOT (dashboard runs) or by walking up from the working folder to shipgate.config.json.
 * Outside a ShipGate workspace this hook does nothing.
 *
 *  1. No approved scope  => code edits inside the configured projects are BLOCKED.
 *  2. Secrets (.env, *.pem, *.key and the secretFiles of the config) are never read or edited in the workspace.
 *  3. Data-changing commands (each project's neverRun list, git push)
 *     always ask for confirmation.
 *
 * Automated dashboard runs (env SG_RUN_STAGE): scope/qa runs can never edit project code; implement runs can only
 * edit the projects listed in SG_RUN_PROJECTS ("Affected projects" line of the approved scope).
 *
 * Unlocked when a scope doc in <root>/docs/task-scope/<project>/*.md has its first
 * "Status" line set to APPROVED or IN REVIEW. DONE / AWAITING APPROVAL = locked.
 *
 * Exit 2 = block (message goes to Claude). Exit 0 = allow.
 * Any internal error => allow, so a bug here never bricks other work.
 */
const fs = require('fs');
const path = require('path');

const toPosix = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
let ROOT = process.env.SG_WORKSPACE_ROOT ? toPosix(process.env.SG_WORKSPACE_ROOT) : '';
let CFG = { projects: [], secretFiles: [] };
let PROJECTS = [];
let SECRET_RES = [];
const CONFIG_NAME = 'shipgate.config.json';
function findRoot(start) {
  let d = path.resolve(start || process.cwd());
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(d, CONFIG_NAME))) return toPosix(d);
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return '';
}
const globToRe = (g) => new RegExp('^' + String(g).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
function loadConfig() {
  try { CFG = JSON.parse(fs.readFileSync(`${ROOT}/${CONFIG_NAME}`, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { CFG = {}; }
  CFG.projects = (Array.isArray(CFG.projects) ? CFG.projects : []).filter((x) => x && x.name);
  PROJECTS = CFG.projects.map((x) => x.name);
  const presetDir = path.join(__dirname, '..', '..', 'presets'); // when the hook runs from the kit; the installer copies the presets to hooks/presets/
  const pre = (n) => { for (const d of [path.join(__dirname, 'presets'), presetDir]) { try { return JSON.parse(fs.readFileSync(path.join(d, String(n || 'generic') + '.json'), 'utf8')); } catch (e) { /* next */ } } return {}; };
  for (const x of CFG.projects) { const b = pre(x.preset); for (const k of ['secretFiles', 'neverRun', 'avoidBuild']) if (x[k] == null && b[k] != null) x[k] = b[k]; if (!x.checks && b.checks) x.checks = b.checks; }
  SECRET_RES = [...(CFG.secretFiles || []), ...CFG.projects.flatMap((x) => x.secretFiles || [])].map(globToRe);
}

const norm = (p, cwd) => {
  let s = String(p || '').replace(/\\/g, '/');
  if (!/^[a-zA-Z]:\//.test(s) && !s.startsWith('/')) s = String(cwd || '').replace(/\\/g, '/') + '/' + s;
  return path.posix.normalize(s);
};
const underRoot = (p) => p.toLowerCase().startsWith(ROOT.toLowerCase() + '/');
const projectOf = (p) => {
  if (!underRoot(p)) return null;
  const parts = p.slice(ROOT.length + 1).split('/');
  // separate workspaces (git worktrees) live in <root>/_worktrees/<project>/<branch>: they count as that project
  const seg = (parts[0].toLowerCase() === '_worktrees' ? parts[1] || '' : parts[0]).toLowerCase();
  return PROJECTS.find((x) => x.toLowerCase() === seg) || null;
};
const isSecretPath = (p) => {
  const base = p.split('/').pop().toLowerCase();
  if (/^\.env(\..+)?$/.test(base)) return base !== '.env.example';
  return /\.(pem|key)$/.test(base) || SECRET_RES.some((re) => re.test(base));
};

const STATUS_RE = /^[ \t>*|\-]*\**Status\**[ \t]*[:|][ \t*|]*([^\r\n]*)/im;
function hasApprovedScope() {
  // Pause switch: while <root>/.workflow-off exists, the approval lock is open.
  // Secret protection and "ask first" commands stay active.
  if (fs.existsSync(`${ROOT}/.workflow-off`)) return true;
  const base = `${ROOT}/docs/task-scope`;
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return false; }
    for (const e of ents) {
      if (e.isDirectory()) { if (e.name.startsWith('.')) continue; /* .trash / .archive hold removed tickets */ if (depth < 2 && walk(`${dir}/${e.name}`, depth + 1)) return true; continue; }
      if (!e.name.toLowerCase().endsWith('.md')) continue;
      try {
        const m = STATUS_RE.exec(fs.readFileSync(`${dir}/${e.name}`, 'utf8'));
        if (m && /\b(APPROVED|IN REVIEW)\b/i.test(m[1]) && !/\bNOT\b/i.test(m[1])) return true;
      } catch (err) { /* ignore unreadable file */ }
    }
    return false;
  };
  if (walk(base, 0)) return true;
  return false;
}

// Automated (headless) runs started by the dashboard set these env vars:
//   SG_RUN_STAGE = scope | implement | review | seo | qa      SG_RUN_PROJECTS = projects this run may edit (implement only)
const RUN_STAGE = (process.env.SG_RUN_STAGE || '').toLowerCase();
const RUN_PROJECTS = (process.env.SG_RUN_PROJECTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
function editAllowed(proj) {
  if (RUN_STAGE === 'scope' || RUN_STAGE === 'qa' || RUN_STAGE === 'review' || RUN_STAGE === 'seo') return false;
  if (RUN_STAGE === 'implement' && proj && !RUN_PROJECTS.includes(proj.toLowerCase())) return false;
  return hasApprovedScope();
}
function lockMessage(proj) {
  if (RUN_STAGE === 'scope' || RUN_STAGE === 'qa' || RUN_STAGE === 'review' || RUN_STAGE === 'seo') {
    return `BLOCKED: this automated ${RUN_STAGE} run is read-only for project code. Only the scope doc may be written.`;
  }
  if (RUN_STAGE === 'implement' && proj && !RUN_PROJECTS.includes(proj.toLowerCase())) {
    return `BLOCKED: ${proj} is not listed under "Affected projects" in the approved scope. Do not edit it. Stop and report that the scope needs to be widened and re-approved.`;
  }
  return NO_SCOPE;
}

const block = (msg) => { process.stderr.write(msg + '\n'); process.exit(2); };
const ask = (reason) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason },
  }));
  process.exit(0);
};
const NO_SCOPE =
  'BLOCKED by workflow: there is no approved scope. Do not change code yet. ' +
  'Run /scope <task>, wait for the user to review the scope doc, then /implement <name>.';
// Temporary switch: while <root>/.security-off exists (and has not expired) the owner has switched the secret-file protection off.
// The file holds an expiry time in milliseconds; an empty file means "until switched back on".
function securityOff() {
  try {
    const f = `${ROOT}/.security-off`;
    if (!fs.existsSync(f)) return false;
    const n = Number(String(fs.readFileSync(f, 'utf8')).trim());
    return !(n > 0) || Date.now() < n;
  } catch (e) { return false; }
}
const SECRET_MSG = 'Security Protection blocked this operation because it may expose sensitive credentials.';

// ---- Bash heuristics -------------------------------------------------------
const SEP = '(?:^|[;&|(]\\s*|\\bxargs\\s+|\\bsudo\\s+)';
const WRITE_PATTERNS = [
  />{1,2}\s*[^\s&]/,
  /\bsed\s+(-[a-z]*i|--in-place)/i,
  new RegExp(SEP + '(tee|rm|del|erase|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|ren|rename|touch|truncate|dd|chmod|ln)\\b', 'i'),
  new RegExp(SEP + 'git\\s+(checkout|switch|reset|clean|stash|merge|rebase|pull|apply|restore|rm|mv|cherry-pick|revert|am)\\b', 'i'),
  new RegExp(SEP + '(npm|yarn|pnpm)\\s+(install|i|add|remove|rm|uninstall|update|up|upgrade|ci|audit\\s+fix|dedupe|link|version)\\b', 'i'),
  /\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content)\b/i,
  /\b(writeFileSync|writeFile|appendFile|appendFileSync|unlinkSync|rmSync|renameSync)\b/,
];
const ASK_PATTERNS = [
  [/\bgit\s+push\b/i, 'git push publishes code.'],
  [/\bgit\s+reset\s+--hard\b/i, 'git reset --hard discards work.'],
];
const ENV_IN_CMD = /(?:^|[\s"'\\/=<>])\.env(\.[\w.-]+)?(?=$|[\s"'|&;<>)])/gi;
const KEY_IN_CMD = /\.(pem|key)(?=$|[\s"'|&;<>)])/i;
const cmdTouchesSecret = (cmd) => KEY_IN_CMD.test(cmd) || cmd.split(/[\s"'|&;<>()=]+/).some((tok) => tok && SECRET_RES.some((re) => re.test(tok.split('/').pop())));
const escRe = (t) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');

function guardBash(cmd, cwd) {
  const here = norm(cwd, cwd);
  if (!(underRoot(here + '/') || here.toLowerCase() === ROOT.toLowerCase())) return;

  if (!securityOff()) {
    for (const m of cmd.matchAll(ENV_IN_CMD)) if ((m[1] || '').toLowerCase() !== '.example') block(SECRET_MSG);
    if (cmdTouchesSecret(cmd)) block(SECRET_MSG);
  }

  if (!/task-scope/i.test(cmd)) {
    const cleaned = cmd.replace(/\d?>\s*&\d/g, '').replace(/\d?>>?\s*(\/dev\/null|nul)\b/gi, '');
    if (WRITE_PATTERNS.some((re) => re.test(cleaned)) && !editAllowed(null)) block(lockMessage(null));
  }
  for (const pr of CFG.projects) {
    const inProject = projectOf(here + '/') === pr.name || cmd.toLowerCase().includes(pr.name.toLowerCase());
    if (pr.avoidBuild && pr.checks && pr.checks.build && inProject && new RegExp('(^|[;&|(]\\s*)' + escRe(pr.checks.build)).test(cmd)) ask(`${pr.name}: ${pr.avoidBuild}.`);
    for (const nr of pr.neverRun || []) if (nr.trim() && new RegExp('(^|[;&|(\\s])' + escRe(nr) + '(?=$|[\\s;&|)])', 'i').test(cmd)) ask(`"${nr.trim()}" is on the never-run list of ${pr.name}.`);
  }
  for (const [re, why] of ASK_PATTERNS) if (re.test(cmd)) ask(why + ' Confirm before running.');
}

// ---- main ------------------------------------------------------------------
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!ROOT) ROOT = findRoot(input.cwd || process.cwd());
    if (!ROOT) process.exit(0); // not a ShipGate workspace
    loadConfig();
    const tool = input.tool_name;
    const ti = input.tool_input || {};
    const cwd = input.cwd || process.cwd();

    // Browser tools (Playwright): never let them save screenshots / snapshots into a project folder.
    // Without a filename the file goes to the tool's own output folder, so a filename is refused when we are inside the workspace.
    if (/^mcp__playwright__/.test(tool)) {
      const fn = ti.filename || ti.path || ti.file || '';
      if (fn && underRoot(norm(cwd, cwd) + '/')) block('BLOCKED: do not pass a filename to the browser tool: it can save the file inside the project (extra git changes). Call it again WITHOUT a filename; the file is saved in the tool\'s own output folder and its name is returned to you.');
      // run budgets (set by the dashboard): too many browser calls or screenshots only burn tokens
      const bf = process.env.SG_BUDGET_FILE;
      if (bf) {
        let b = { calls: 0, shots: 0 };
        try { b = { ...b, ...JSON.parse(fs.readFileSync(bf, 'utf8')) }; } catch (e) { /* first call */ }
        const isShot = tool === 'mcp__playwright__browser_take_screenshot';
        const maxC = Number(process.env.SG_MAX_CALLS) || 0, maxS = Number(process.env.SG_MAX_SHOTS) || 0;
        if (isShot && ti.fullPage) block('BLOCKED: full-page screenshots are huge and stay in the context. Take a normal screenshot only if you really need to see the layout, otherwise use browser_snapshot or browser_evaluate to read text.');
        if (maxC && b.calls >= maxC) block(`BLOCKED: the browser call budget of this run (${maxC}) is used up. Stop testing now: write the results you have, mark the remaining cases NOT RUN (BUDGET) and finish.`);
        if (isShot && maxS && b.shots >= maxS) block(`BLOCKED: the screenshot budget of this run (${maxS}) is used up. Use browser_snapshot or browser_evaluate for evidence and describe it in words.`);
        b.calls++; if (isShot) b.shots++;
        try { fs.mkdirSync(path.dirname(bf), { recursive: true }); fs.writeFileSync(bf, JSON.stringify(b)); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (tool === 'Bash') return guardBash(String(ti.command || ''), cwd);

    if (tool === 'Grep') {
      const vals = [ti.path, ti.glob].filter(Boolean).map((v) => String(v).replace(/\\/g, '/'));
      const secret = vals.some((v) => (/(^|\/)\.env/i.test(v) && !/\.env\.example/i.test(v)) || /\.(pem|key)\b/i.test(v) || SECRET_RES.some((re) => re.test(v.split('/').pop())));
      if (secret && !securityOff() && underRoot(norm(ti.path || cwd, cwd) + '/')) block(SECRET_MSG);
      return;
    }

    const target = ti.file_path || ti.notebook_path;
    if (!target) return;
    const p = norm(target, cwd);
    if (!underRoot(p)) return;

    if (isSecretPath(p) && !securityOff()) block(SECRET_MSG);
    if (tool === 'Read') return;

    const proj = projectOf(p);
    if (!proj) return; // workspace-level files (CLAUDE.md, docs/workflow.md) are not guarded
    if (p.toLowerCase().includes(`/${proj.toLowerCase()}/docs/task-scope/`)) {
      block(`BLOCKED: scope docs must not live inside a project. Write it to ${ROOT}/docs/task-scope/${proj}/<task-name>.md instead.`);
    }
    if (!editAllowed(proj)) block(lockMessage(proj));
  } catch (e) {
    process.exit(0);
  }
});
