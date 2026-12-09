'use strict';
/* ShipGate setup helpers: init a workspace, install the Claude hooks/commands, pause/resume, demo workspace. No dependencies. */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const kit = require('../dashboard/kit-config');

const KIT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(f, 'utf8');
const claudeHome = () => process.env.SG_CLAUDE_HOME || path.join(os.homedir(), '.claude');
const stripBom = (s) => s.replace(/^﻿/, '');

// Guess a preset from the files in a folder.
function detectPreset(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has('package.json')) {
    let pkg = {}; try { pkg = JSON.parse(stripBom(read(path.join(dir, 'package.json')))); } catch (e) { /* ignore */ }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return 'nextjs';
    if (deps.express || deps.fastify || deps.koa || deps['@nestjs/core']) return 'express-api';
    return 'node';
  }
  if (has('build.gradle') || has('build.gradle.kts') || has('settings.gradle') || has('settings.gradle.kts')) return 'android';
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) return 'python';
  if (has('.git')) return 'generic';
  return null;
}

function detectProjects(root) {
  const skip = /^(\.|_|node_modules$|docs$|dist$|build$)/;
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !skip.test(d.name) && /^[\w.-]+$/.test(d.name))
    .map((d) => ({ name: d.name, preset: detectPreset(path.join(root, d.name)) }))
    .filter((p) => p.preset);
}

function writeIfMissing(file, text, log) {
  if (fs.existsSync(file)) { log(`  kept     ${file} (already exists)`); return false; }
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); log(`  created  ${file}`); return true;
}

// Merge our hook entries into ~/.claude/settings.json (backup first, never touches other settings).
function installHooks(home, log) {
  const hooksDir = path.join(home, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const n of ['require-approval.js', 'dashboard-event.js']) fs.copyFileSync(path.join(KIT, 'claude', 'hooks', n), path.join(hooksDir, n));
  // the hook reads the presets (secret files, never-run lists) from a folder next to itself
  fs.mkdirSync(path.join(hooksDir, 'presets'), { recursive: true });
  for (const f of fs.readdirSync(path.join(KIT, 'presets'))) fs.copyFileSync(path.join(KIT, 'presets', f), path.join(hooksDir, 'presets', f));
  const sf = path.join(home, 'settings.json');
  let st = {};
  if (fs.existsSync(sf)) {
    const raw = stripBom(read(sf));
    try { st = raw.trim() ? JSON.parse(raw) : {}; } catch (e) { log(`  SKIPPED  ${sf} is not valid JSON, hooks not registered (fix the file and run init again)`); return false; }
    fs.copyFileSync(sf, sf + '.bak-' + Date.now());
  }
  const cmd = (n) => `node "${path.join(hooksDir, n).replace(/\\/g, '/')}"`;
  st.hooks = st.hooks || {};
  const put = (event, entry, marker) => {
    const arr = (st.hooks[event] = st.hooks[event] || []);
    const i = arr.findIndex((e) => JSON.stringify(e).includes(marker));
    if (i >= 0) arr[i] = entry; else arr.push(entry);
  };
  put('PreToolUse', { matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|mcp__playwright__.*', hooks: [{ type: 'command', command: cmd('require-approval.js') }] }, 'require-approval.js');
  for (const ev of ['PostToolUse', 'SubagentStart', 'SubagentStop']) put(ev, { hooks: [{ type: 'command', command: cmd('dashboard-event.js') }] }, 'dashboard-event.js');
  fs.writeFileSync(sf, JSON.stringify(st, null, 2) + '\n');
  log(`  hooks    registered in ${sf}`);
  return true;
}

function installTemplates(cfg, home, log) {
  let n = 0;
  for (const [sub, names] of [['commands', ['scope', 'implement', 'review', 'seo', 'qa']], ['agents', ['code-reviewer', 'qa-tester']]]) {
    for (const name of names) {
      const from = path.join(KIT, 'claude', sub, name + '.md');
      const to = path.join(home, sub, name + '.md');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, kit.render(read(from), cfg)); n++;
    }
  }
  log(`  commands ${n} slash commands / agents installed in ${home}`);
}

// Make a folder ready to be a workspace, quietly and only where something is missing (used by the one-command start).
function ensure(dirArg, log) {
  const root = kit.toPosix(path.resolve(dirArg));
  fs.mkdirSync(root, { recursive: true });
  const quiet = () => {};
  const cf = path.join(root, kit.CONFIG_NAME);
  if (!fs.existsSync(cf)) fs.writeFileSync(cf, JSON.stringify({ name: 'ShipGate', projects: [] }, null, 2) + '\n');
  const cfg = kit.load(root);
  fs.mkdirSync(path.join(root, 'docs', 'task-scope'), { recursive: true });
  writeIfMissing(path.join(root, 'docs', 'workflow.md'), read(path.join(KIT, 'templates', 'workflow.md')), quiet);
  writeIfMissing(path.join(root, 'docs', 'qa-test-data.md'), read(path.join(KIT, 'templates', 'qa-test-data.md')), quiet);
  writeIfMissing(path.join(root, 'CLAUDE.md'), kit.render(read(path.join(KIT, 'templates', 'CLAUDE.template.md')), cfg), quiet);
  const home = claudeHome();
  const hookOk = ['require-approval.js', 'dashboard-event.js'].every((n) => { try { return fs.readFileSync(path.join(home, 'hooks', n), 'utf8') === read(path.join(KIT, 'claude', 'hooks', n)); } catch (e) { return false; } });
  let regOk = false; try { const t = read(path.join(home, 'settings.json')); regOk = t.includes('require-approval.js') && t.includes('dashboard-event.js'); } catch (e) { /* none */ }
  if (!hookOk || !regOk) { installHooks(home, quiet); (log || quiet)('Installed the safety hook and Claude commands.'); }
  installTemplates(cfg, home, quiet);
  return root;
}

function init(dirArg, o) {
  o = o || {};
  const log = o.log || console.log;
  const root = kit.toPosix(path.resolve(dirArg || process.cwd()));
  if (!fs.existsSync(root)) throw new Error('Folder not found: ' + root);
  log(`ShipGate init in ${root}`);
  const cf = path.join(root, kit.CONFIG_NAME);
  if (!fs.existsSync(cf)) {
    const found = o.projects || detectProjects(root);
    const cfg = { name: o.name || 'ShipGate', projects: found.map((p) => ({ name: p.name, preset: p.preset })), secretFiles: [] };
    fs.writeFileSync(cf, JSON.stringify(cfg, null, 2) + '\n');
    log(`  created  ${cf}`);
    if (!found.length) log('  note     no project folders were detected: add them to "projects" in that file (each project is a sub-folder of this workspace)');
    else log('  detected ' + found.map((p) => `${p.name} (${p.preset})`).join(', ') + '  -> edit the file to adjust presets and checks');
  } else log(`  kept     ${cf} (already exists)`);
  const cfg = kit.load(root);
  fs.mkdirSync(path.join(root, 'docs', 'task-scope'), { recursive: true });
  writeIfMissing(path.join(root, 'docs', 'workflow.md'), read(path.join(KIT, 'templates', 'workflow.md')), log);
  writeIfMissing(path.join(root, 'docs', 'qa-test-data.md'), read(path.join(KIT, 'templates', 'qa-test-data.md')), log);
  const claudeMd = kit.render(read(path.join(KIT, 'templates', 'CLAUDE.template.md')), cfg);
  const cm = path.join(root, 'CLAUDE.md');
  if (fs.existsSync(cm)) {
    writeIfMissing(path.join(root, 'CLAUDE.shipgate.md'), claudeMd, log);
    log('  note     you already have a CLAUDE.md: merge the rules from CLAUDE.shipgate.md into it');
  } else writeIfMissing(cm, claudeMd, log);
  if (!o.skipClaude) {
    const home = claudeHome();
    installTemplates(cfg, home, log);
    installHooks(home, log);
  }
  log('\nDone. Next:\n  shipgate doctor   check that everything is wired up\n  shipgate start    open the dashboard at http://localhost:4777');
  return cfg;
}

const flag = (root, name) => path.join(root, name);
function pause(root, log) { fs.writeFileSync(flag(root, '.workflow-off'), 'paused\n'); (log || console.log)('Workflow PAUSED: agents may edit without an approved scope. Secret protection stays on. `shipgate resume` turns the gate back on.'); }
function resume(root, log) { try { fs.unlinkSync(flag(root, '.workflow-off')); } catch (e) { /* not paused */ } (log || console.log)('Workflow gate is ON again.'); }

// A self-contained sample workspace driven by the fake agent (no Claude account, no cost).
function demoWorkspace(dirArg, log) {
  log = log || console.log;
  const root = kit.toPosix(path.resolve(dirArg || path.join(os.tmpdir(), 'shipgate-demo')));
  fs.mkdirSync(root, { recursive: true });
  const git = (cwd, args) => { try { execFileSync('git', args, { cwd, stdio: 'ignore' }); } catch (e) { /* git optional */ } };
  const projects = {
    web: { preset: 'nextjs', seo: true, files: { 'package.json': '{ "name": "web", "dependencies": { "next": "14.0.0" } }\n', 'README.md': '# web (demo)\nA pretend storefront.\n', 'src/page.tsx': 'export default function Page() { return <h1>Demo shop</h1>; }\n' } },
    api: { preset: 'express-api', files: { 'package.json': '{ "name": "api", "dependencies": { "express": "4.19.0" } }\n', 'README.md': '# api (demo)\nA pretend API.\n', 'src/server.js': "app.get('/health', (req, res) => res.json({ ok: true }));\n" } },
  };
  const cfgProjects = [];
  for (const [name, p] of Object.entries(projects)) {
    const dir = path.join(root, name);
    if (!fs.existsSync(dir)) {
      for (const [f, t] of Object.entries(p.files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); }
      git(dir, ['init', '-q']); git(dir, ['add', '-A']); git(dir, ['-c', 'user.email=demo@example.com', '-c', 'user.name=ShipGate Demo', 'commit', '-q', '-m', 'initial demo commit']);
    }
    cfgProjects.push({ name, preset: p.preset, ...(p.seo ? { seo: true } : {}) });
  }
  const cf = path.join(root, kit.CONFIG_NAME);
  fs.writeFileSync(cf, JSON.stringify({ name: 'ShipGate Demo', projects: cfgProjects }, null, 2) + '\n');
  const cfg = kit.load(root);
  fs.mkdirSync(path.join(root, 'docs', 'task-scope'), { recursive: true });
  writeIfMissing(path.join(root, 'docs', 'workflow.md'), read(path.join(KIT, 'templates', 'workflow.md')), () => {});
  writeIfMissing(path.join(root, 'docs', 'qa-test-data.md'), read(path.join(KIT, 'templates', 'qa-test-data.md')), () => {});
  writeIfMissing(path.join(root, 'CLAUDE.md'), kit.render(read(path.join(KIT, 'templates', 'CLAUDE.template.md')), cfg), () => {});
  const state = path.join(root, '.shipgate');
  fs.mkdirSync(state, { recursive: true });
  const conf = path.join(state, 'config.json');
  fs.writeFileSync(conf, JSON.stringify({ claudeCommand: path.join(KIT, 'demo', 'fake-claude.js'), browserFor: { develop: false, review: false, qa: false }, commandPromptFor: { develop: false, review: false, qa: false }, qaAskUser: false, compactDocs: false, reviewDigest: false, qaDigest: false }, null, 2) + '\n');
  log(`Demo workspace ready: ${root}`);
  return { root, cfg };
}

module.exports = { ensure, init, pause, resume, demoWorkspace, detectPreset, detectProjects, installHooks, installTemplates, claudeHome };
