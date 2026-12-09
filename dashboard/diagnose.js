/* Diagnose the dashboard's automatic runs. Usage: node diagnose.js   (or double-click diagnose.bat)
   Checks Claude CLI, flags, installed commands/hooks, then runs a tiny read-only test through the same launcher. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const root = (process.env.SG_WORKSPACE_ROOT || require('./kit-config').findRoot(process.cwd()) || path.resolve(__dirname, '..')).replace(/\\/g, '/');
const claudeDir = process.env.SG_CLAUDE_HOME || path.join(os.homedir(), '.claude');
const ok = (m) => console.log('  [OK]   ' + m);
const bad = (m) => console.log('  [FAIL] ' + m);
const info = (m) => console.log('         ' + m);

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(process.env.SG_STATE_DIR || path.join(root, '.shipgate'), 'config.json'), 'utf8').replace(/^﻿/, '')); } catch (e) { /* defaults */ }
const cmd = cfg.claudeCommand || 'claude';

console.log('\n1. Claude CLI');
let bin = null;
if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) bin = fs.existsSync(cmd) ? cmd : null;
else {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  const out = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (process.platform === 'win32') { for (const ext of ['.exe', '.cmd', '.bat']) { const m = out.find((p) => p.toLowerCase().endsWith(ext)); if (m) { bin = m; break; } } info('where found: ' + (out.join(' | ') || 'nothing')); }
  else bin = out[0] || null;
}
if (!bin) { bad('Claude CLI not found. Put its full path in .shipgate/config.json as "claudeCommand" (run `where claude` in a terminal).'); process.exit(1); }
ok('using ' + bin);

const shellMode = /\.(cmd|bat)$/i.test(bin);
const q = (a) => '"' + String(a).replace(/"/g, '\\"') + '"';
function run(args, input, cwd, env, ms) {
  return new Promise((resolve) => {
    const o = { cwd, env: env || process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    let child;
    try { child = shellMode ? spawn(q(bin), args.map(q), { ...o, shell: true }) : spawn(bin, args, o); }
    catch (e) { return resolve({ code: -1, out: '', err: 'spawn threw: ' + e.message }); }
    let out = '', err = '';
    const t = setTimeout(() => { try { if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F']); else child.kill(); } catch (e) { /* ignore */ } err += '\n[timed out]'; }, ms || 120000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += '\nspawn error: ' + e.message; });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

(async () => {
  const v = await run(['--version']);
  console.log('\n2. Version and flags');
  if (v.code !== 0) { bad('`claude --version` failed: ' + (v.err || v.out).trim().slice(0, 400)); process.exit(1); }
  ok('version ' + v.out.trim());
  const h = await run(['--help']);
  for (const f of ['--add-dir', '--allowedTools', '--permission-mode', '--output-format', '--max-budget-usd']) {
    (h.out + h.err).includes(f) ? ok(f + ' supported') : bad(f + ' NOT supported by this Claude version. Update Claude Code: npm i -g @anthropic-ai/claude-code (or `claude update`).');
  }

  console.log('\n3. Files the workflow needs');
  const need = [
    [path.join(claudeDir, 'commands', 'scope.md'), 'run shipgate init'],
    [path.join(claudeDir, 'commands', 'implement.md'), 'run shipgate init'],
    [path.join(claudeDir, 'agents', 'code-reviewer.md'), 'run shipgate init'],
    [path.join(claudeDir, 'agents', 'qa-tester.md'), 'run shipgate init'],
    [path.join(claudeDir, 'hooks', 'require-approval.js'), 'run shipgate init'],
    [path.join(claudeDir, 'hooks', 'dashboard-event.js'), 'run shipgate init'],
  ];
  for (const [f, fix] of need) fs.existsSync(f) ? ok(f) : bad(f + ' missing -> ' + fix);
  try {
    const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'claude', 'hooks', 'require-approval.js'), 'utf8');
    const hookInst = fs.readFileSync(path.join(claudeDir, 'hooks', 'require-approval.js'), 'utf8');
    hookSrc === hookInst ? ok('installed hook is the latest version') : bad('installed hook is OLD -> run shipgate init (needed for unattended runs)');
  } catch (e) { /* reported above */ }
  try {
    const s = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8').replace(/^﻿/, ''));
    ['PreToolUse', 'PostToolUse', 'SubagentStart', 'SubagentStop'].forEach((k) => (s.hooks && s.hooks[k] ? ok('settings.json has ' + k) : bad('settings.json missing ' + k + ' hook')));
  } catch (e) { bad('could not read ~/.claude/settings.json: ' + e.message); }

  console.log('\n4. Live test (read-only, takes about 20 seconds): claude -p through the same launcher');
  const proj = (require('./kit-config').load(root).projects.find((p) => fs.existsSync(path.join(root, p.name))) || { name: '.' }).name;
  const cwd = path.join(root, proj);
  const rf = path.join(os.tmpdir(), 'sg-diag-rules.txt'); fs.writeFileSync(rf, 'You are being tested. Be brief.');
  const args = ['-p', '--append-system-prompt-file', rf, '--output-format', 'text', '--permission-mode', 'acceptEdits', '--add-dir', root + '/docs', '--allowedTools', 'Read,Glob,Grep', '--max-turns', '3'];
  info('cwd: ' + cwd);
  const t = await run(args, 'Reply with exactly the single word PONG and do nothing else.', cwd, { ...process.env, SG_RUN_STAGE: 'scope', SG_WORKSPACE_ROOT: root }, 90000);
  if (t.code === 0 && /PONG/i.test(t.out)) ok('Claude answered: ' + t.out.trim().slice(0, 60));
  else { bad('live test failed (exit ' + t.code + ')'); info('stdout: ' + t.out.trim().slice(0, 600)); info('stderr: ' + t.err.trim().slice(0, 1200)); }

  console.log('\nDone. If anything above says FAIL, fix that first. Send me the whole output if it still does not work.\n');
})();
