'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { tmpWorkspace, scopeDoc, hook } = require('./helpers');

const projects = [{ name: 'web', preset: 'nextjs' }, { name: 'app', preset: 'android', qa: 'manual' }];
const edit = (root, rel) => ({ tool_name: 'Edit', tool_input: { file_path: `${root}/${rel}` } });

test('code edits are blocked until a scope is approved', () => {
  const root = tmpWorkspace(projects);
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts')).code, 2);
  scopeDoc(root, 'web', 'one', 'AWAITING APPROVAL');
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts')).code, 2, 'awaiting approval stays locked');
  scopeDoc(root, 'web', 'two', 'APPROVED');
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts')).code, 0, 'an approved scope unlocks edits');
});

test('DONE tickets lock the project again', () => {
  const root = tmpWorkspace(projects);
  scopeDoc(root, 'web', 'old', 'DONE');
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts')).code, 2);
});

test('workspace-level docs are never guarded', () => {
  const root = tmpWorkspace(projects);
  assert.strictEqual(hook(root, edit(root, 'docs/task-scope/web/new.md')).code, 0);
  assert.strictEqual(hook(root, edit(root, 'CLAUDE.md')).code, 0);
});

test('secrets are blocked even when the scope is approved', () => {
  const root = tmpWorkspace(projects);
  scopeDoc(root, 'web', 'ok', 'APPROVED');
  for (const f of ['web/.env', 'web/.env.local', 'web/certs/site.pem', 'app/release.jks', 'app/local.properties']) {
    assert.strictEqual(hook(root, { tool_name: 'Read', tool_input: { file_path: `${root}/${f}` } }).code, 2, f);
  }
  assert.strictEqual(hook(root, { tool_name: 'Read', tool_input: { file_path: `${root}/web/.env.example` } }).code, 0, '.env.example is fine');
});

test('unattended runs: scope and qa stages can never edit project code, develop only the listed projects', () => {
  const root = tmpWorkspace(projects);
  scopeDoc(root, 'web', 'ok', 'APPROVED'); scopeDoc(root, 'app', 'ok', 'APPROVED');
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts'), { SG_RUN_STAGE: 'scope' }).code, 2);
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts'), { SG_RUN_STAGE: 'qa' }).code, 2);
  assert.strictEqual(hook(root, edit(root, 'web/src/a.ts'), { SG_RUN_STAGE: 'implement', SG_RUN_PROJECTS: 'web' }).code, 0);
  assert.strictEqual(hook(root, edit(root, 'app/src/a.kt'), { SG_RUN_STAGE: 'implement', SG_RUN_PROJECTS: 'web' }).code, 2);
});

test('dangerous commands ask for confirmation', () => {
  const root = tmpWorkspace(projects);
  const bash = (command) => hook(root, { tool_name: 'Bash', tool_input: { command } });
  assert.strictEqual(bash('git push origin main').ask && bash('git push origin main').ask.permissionDecision, 'ask');
  assert.strictEqual(bash('./gradlew assembleRelease').ask && bash('./gradlew assembleRelease').ask.permissionDecision, 'ask', 'project never-run list');
  assert.strictEqual(bash('git status').code, 0);
  assert.strictEqual(bash('git status').ask, null);
});

test('outside a ShipGate workspace the hook does nothing', () => {
  const os = require('os');
  const r = hook(os.tmpdir(), { cwd: os.tmpdir(), tool_name: 'Edit', tool_input: { file_path: os.tmpdir() + '/x.txt' } }, { SG_WORKSPACE_ROOT: '' });
  assert.strictEqual(r.code, 0);
});
