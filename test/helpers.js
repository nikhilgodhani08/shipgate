'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const KIT = path.join(__dirname, '..');
function tmpWorkspace(projects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-test-')).replace(/\\/g, '/');
  for (const p of projects) fs.mkdirSync(path.join(root, p.name, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'shipgate.config.json'), JSON.stringify({ name: 'Test', projects }, null, 2));
  fs.mkdirSync(path.join(root, 'docs', 'task-scope'), { recursive: true });
  return root;
}
function scopeDoc(root, project, name, status) {
  const f = path.join(root, 'docs', 'task-scope', project, name + '.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `# ${name}\n\nStatus: ${status}\n\nAffected projects: ${project}\n`);
  return f;
}
// Runs the PreToolUse hook the way Claude Code does: JSON on stdin, exit code 2 = blocked, JSON "ask" on stdout.
function hook(root, input, env) {
  const r = spawnSync(process.execPath, [path.join(KIT, 'claude', 'hooks', 'require-approval.js')], {
    input: JSON.stringify({ cwd: root, ...input }), encoding: 'utf8', env: { ...process.env, SG_WORKSPACE_ROOT: root, SG_RUN_STAGE: '', SG_RUN_PROJECTS: '', ...env },
  });
  let ask = null; try { ask = JSON.parse(r.stdout).hookSpecificOutput; } catch (e) { /* no json */ }
  return { code: r.status, stderr: r.stderr, ask };
}
module.exports = { KIT, tmpWorkspace, scopeDoc, hook };
