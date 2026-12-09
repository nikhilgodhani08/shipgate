'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kit = require('../dashboard/kit-config');
const setup = require('../lib/setup');
const { tmpWorkspace } = require('./helpers');

test('presets fill in checks, QA mode and secret files', () => {
  const p = kit.normalizeProject({ name: 'app', preset: 'android' });
  assert.strictEqual(p.qa, 'manual');
  assert.strictEqual(p.checks.build, './gradlew assembleDebug');
  assert.ok(p.secretFiles.includes('*.jks'));
  assert.deepStrictEqual(p.link, []);
  const w = kit.normalizeProject({ name: 'web', preset: 'nextjs', seo: true });
  assert.strictEqual(w.qa, 'browser');
  assert.ok(w.avoidBuild);
  assert.deepStrictEqual(w.link, ['node_modules']);
});

test('settings in the config win over the preset, unknown presets fall back to generic', () => {
  const p = kit.normalizeProject({ name: 'x', preset: 'nope', checks: { lint: 'make lint' }, qa: 'none' });
  assert.strictEqual(p.checks.lint, 'make lint');
  assert.strictEqual(p.qa, 'none');
});

test('check commands become exact allow-rules per stage', () => {
  const w = kit.normalizeProject({ name: 'web', preset: 'nextjs' });
  const impl = kit.checkTools(w, 'implement', null);
  assert.ok(impl.includes('Bash(npm run lint:*)'));
  assert.ok(impl.includes('Bash(npm run build:*)'));
  assert.deepStrictEqual(kit.checkTools(w, 'review', null).filter((x) => /build/.test(x)), [], 'review may not build');
  const other = kit.checkTools(w, 'implement', '/ws/web');
  assert.ok(other.includes('Bash(npm --prefix /ws/web run lint:*)'));
  const a = kit.normalizeProject({ name: 'app', preset: 'android' });
  assert.ok(kit.checkTools(a, 'implement', '/ws/app').includes('Bash(./gradlew -p /ws/app assembleDebug:*)'));
  assert.deepStrictEqual(kit.checkTools(a, 'review', null).filter((x) => /assemble/.test(x)), []);
});

test('templates render the workspace values', () => {
  const root = tmpWorkspace([{ name: 'web', preset: 'nextjs' }, { name: 'api', preset: 'express-api' }]);
  const cfg = kit.load(root);
  const out = kit.render('{{NAME}} {{ROOT}} {{PROJECTS}} | {{PROJECTS_OR}}', cfg);
  assert.strictEqual(out, `Test ${root} web, api | web or api`);
  assert.match(kit.render('{{PROJECT_TABLE}}', cfg), /\*\*web\*\*.*lint: `npm run lint`/);
});

test('findRoot walks up to the config file', () => {
  const root = tmpWorkspace([{ name: 'web', preset: 'node' }]);
  assert.strictEqual(kit.findRoot(path.join(root, 'web', 'src')), root);
});

test('init detects projects, writes everything, keeps existing files and merges hook settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-init-')).replace(/\\/g, '/');
  fs.mkdirSync(`${root}/site`); fs.writeFileSync(`${root}/site/package.json`, '{"dependencies":{"next":"14"}}');
  fs.mkdirSync(`${root}/svc`); fs.writeFileSync(`${root}/svc/package.json`, '{"dependencies":{"express":"4"}}');
  fs.mkdirSync(`${root}/mobile`); fs.writeFileSync(`${root}/mobile/build.gradle.kts`, '');
  fs.mkdirSync(`${root}/notes`); // not a project
  fs.writeFileSync(`${root}/CLAUDE.md`, '# mine\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-home-'));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  process.env.SG_CLAUDE_HOME = home;
  const cfg = setup.init(root, { log: () => {} });
  setup.init(root, { log: () => {} }); // twice: must be idempotent
  assert.deepStrictEqual(cfg.projects.map((p) => `${p.name}:${p.qa}`).sort(), ['mobile:manual', 'site:browser', 'svc:browser']);
  assert.strictEqual(fs.readFileSync(`${root}/CLAUDE.md`, 'utf8'), '# mine\n', 'an existing CLAUDE.md is never overwritten');
  assert.ok(fs.existsSync(`${root}/CLAUDE.shipgate.md`));
  assert.ok(fs.existsSync(`${root}/docs/workflow.md`) && fs.existsSync(`${root}/docs/qa-test-data.md`));
  assert.ok(fs.existsSync(path.join(home, 'commands', 'scope.md')) && fs.existsSync(path.join(home, 'agents', 'code-reviewer.md')));
  assert.match(fs.readFileSync(path.join(home, 'commands', 'scope.md'), 'utf8'), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const st = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
  assert.strictEqual(st.theme, 'dark');
  assert.strictEqual(st.hooks.PreToolUse.length, 2, 'the existing hook stays, ours is added once');
  assert.ok(st.hooks.PostToolUse.length === 1 && st.hooks.SubagentStart.length === 1);
  assert.ok(fs.readdirSync(home).some((f) => f.startsWith('settings.json.bak-')));
  assert.ok(fs.existsSync(path.join(home, 'hooks', 'presets', 'android.json')));
});

test('pause and resume toggle the gate file', () => {
  const root = tmpWorkspace([{ name: 'web', preset: 'node' }]);
  setup.pause(root, () => {}); assert.ok(fs.existsSync(`${root}/.workflow-off`));
  setup.resume(root, () => {}); assert.ok(!fs.existsSync(`${root}/.workflow-off`));
});

test('ensure() prepares an empty workspace once and does not churn on later starts', () => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ens-')), 'ShipGate');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ensh-'));
  process.env.SG_CLAUDE_HOME = home;
  setup.ensure(root);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(`${root}/shipgate.config.json`, 'utf8')).projects, []);
  assert.ok(fs.existsSync(`${root}/docs/workflow.md`) && fs.existsSync(`${root}/CLAUDE.md`));
  assert.ok(fs.existsSync(path.join(home, 'hooks', 'require-approval.js')));
  const backups = () => fs.readdirSync(home).filter((f) => f.startsWith('settings.json.bak-')).length;
  const before = backups();
  setup.ensure(root); setup.ensure(root);
  assert.strictEqual(backups(), before, 'no new settings backups on later starts');
});
