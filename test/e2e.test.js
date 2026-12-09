'use strict';
// Full pipeline through the real dashboard server and the fake agent (no Claude, no network).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const setup = require('../lib/setup');
const { KIT } = require('./helpers');

const PORT = 4800 + Math.floor(Math.random() * 150);
const call = (method, url, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request({ host: '127.0.0.1', port: PORT, path: url, method, headers: data ? { 'Content-Type': 'application/json', 'X-WF-UI': '1', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(b); } });
  });
  req.on('error', reject); if (data) req.write(data); req.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what); await sleep(150); }
}
const task = async (id) => ((await call('GET', '/api/state')).tasks || []).find((t) => t.id === id);

let server, root;
test.before(async () => {
  root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-e2e-')), 'ws');
  setup.demoWorkspace(root, () => {});
  server = spawn(process.execPath, [path.join(KIT, 'dashboard', 'server.js')], { env: { ...process.env, SG_WORKSPACE_ROOT: root, SG_DASHBOARD_PORT: String(PORT), SG_NO_SYNC: '1', SG_FAKE_SPEED: '0' }, stdio: 'ignore' });
  await until(async () => { try { return (await call('GET', '/api/state')).root; } catch (e) { return false; } }, 'server start');
});
test.after(() => { if (server) server.kill(); });

test('scope -> approve -> develop -> review (2 rounds) -> SEO -> QA -> done', async () => {
  const id = 'web/add-promo-banner';
  assert.strictEqual((await call('POST', '/api/new', { project: 'web', projects: ['web'], text: 'Add promo banner' })).ok, true);
  await until(async () => (await task(id)) && (await task(id)).phase === 'awaiting', 'scope doc');
  assert.strictEqual((await call('POST', '/api/approve', { id })).ok, true); // auto-starts the developer
  await until(async () => (await task(id)).status === 'IN REVIEW', 'develop');

  await call('POST', '/api/run', { kind: 'review', id });
  await until(async () => (await task(id)).reviewVerdict === 'CHANGES REQUIRED', 'review round 1');
  await sleep(300);
  await call('POST', '/api/run', { kind: 'develop', id }); // rework
  await until(async () => /STAGE 2 - REWORK/.test(fs.readFileSync(`${root}/docs/task-scope/${id}.md`, 'utf8')), 'rework');
  await sleep(500);
  await call('POST', '/api/run', { kind: 'review', id });
  const t2 = await until(async () => { const t = await task(id); return t.reviewVerdict === 'APPROVED FOR QA' && t; }, 'review round 2');
  assert.strictEqual(t2.reviewRounds, 2);

  await call('POST', '/api/run', { kind: 'seo', id });
  await until(async () => (await task(id)).seoVerdict === 'SEO PASSED', 'seo');
  await call('POST', '/api/run', { kind: 'qa', id });
  const t3 = await until(async () => { const t = await task(id); return t.qaVerdict === 'QA PASSED' && t; }, 'qa');
  assert.deepStrictEqual(t3.qa, { pass: 3, fail: 0, notRun: 0, manual: 0 });
  assert.strictEqual((await call('POST', '/api/done', { id })).status, 'DONE');
});

test('SEO is refused for a project without seo: true', async () => {
  const id = 'api/add-health-check';
  await call('POST', '/api/new', { project: 'api', projects: ['api'], text: 'Add health check' });
  await until(async () => (await task(id)), 'scope doc');
  await call('POST', '/api/approve', { id });
  await until(async () => (await task(id)).status === 'IN REVIEW', 'develop');
  const r = await call('POST', '/api/run', { kind: 'seo', id });
  assert.strictEqual(r.code, 409);
});

test('projects are added by folder path with validation', async () => {
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ext-'));
  const proj = path.join(ext, 'shop-app'); fs.mkdirSync(proj); fs.writeFileSync(path.join(proj, 'package.json'), '{"dependencies":{"express":"4"}}');
  const bad = async (body, re) => { const r = await call('POST', '/api/project/add', body); assert.strictEqual(r.ok, false); assert.match(r.error, re, JSON.stringify(body)); };
  await bad({ path: '' }, /full path/i);
  await bad({ path: path.join(ext, 'missing') }, /does not exist/);
  await bad({ path: path.join(proj, 'package.json') }, /file, not a folder/);
  await bad({ path: root }, /workspace folder itself/);
  await bad({ path: path.dirname(root) }, /contains the whole workspace/);
  await bad({ path: path.join(root, 'web') }, /already added as "web"/);
  await bad({ path: proj, name: 'bad name!' }, /cannot use/);
  await bad({ path: proj, name: 'web' }, /already exists/);
  const ins = await call('POST', '/api/project/inspect', { path: proj });
  assert.strictEqual(ins.ok, true); assert.strictEqual(ins.name, 'shop-app'); assert.strictEqual(ins.preset, 'express-api'); assert.strictEqual(ins.needsLink, true);
  assert.ok(ins.warnings.some((w) => /not a git repository/.test(w)));
  const r = await call('POST', '/api/project/add', { path: proj, qa: 'manual' });
  assert.strictEqual(r.ok, true); assert.strictEqual(r.name, 'shop-app');
  assert.ok(fs.existsSync(path.join(root, 'shop-app', 'package.json')), 'the folder is linked into the workspace');
  const st = await call('GET', '/api/state');
  assert.ok(st.projects.includes('shop-app'));
  assert.strictEqual(st.projectInfo.find((p) => p.name === 'shop-app').qa, 'manual');
  await bad({ path: proj }, /already added as "shop-app"/);
  assert.strictEqual((await call('POST', '/api/project/remove', { name: 'shop-app' })).ok, true);
  assert.ok(!(await call('GET', '/api/state')).projects.includes('shop-app'));
  assert.ok(fs.existsSync(path.join(proj, 'package.json')), 'removing never touches the real folder');
  assert.strictEqual((await call('POST', '/api/project/add', { path: proj })).ok, true, 'adding it again reuses the old link');
});

test('requests without the UI header are refused', async () => {
  const r = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/new', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end('{}');
  });
  assert.strictEqual(r, 403);
});
