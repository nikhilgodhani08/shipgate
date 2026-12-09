'use strict';
/*
 * Separate workspaces (git worktrees): one extra folder per ticket and project, on its own branch, so two tickets
 * can be developed at the same time without touching each other or your main folder.
 *
 *   <root>/_worktrees/<project>/<branch-slug>      (created with `git worktree add`)
 *
 * - dependency folders (per project "link" setting, default node_modules) are LINKED to the main folder's copy (junction on Windows), nothing is copied or installed.
 *   If a ticket changes package.json, run `npm install` in that workspace yourself (it then replaces nothing in main:
 *   remove the link first from the Git window, or use Remove workspace and create it again).
 * - .env files are COPIED from the main folder (they are never committed from here).
 * - Removing a workspace only deletes the link and the worktree folder; the branch and all commits stay.
 *   It is refused while the workspace has uncommitted changes, unpushed commits or a running agent.
 * Registry: data/workspaces.json  { list: [ { id, taskId, project, branch, path, base, createdAt } ] }
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*[\s~^:?*[\\])[A-Za-z0-9._\/-]{1,100}(?<![/.])$/;
const SECRET = /(^|\/)\.env(\.[\w.-]+)?$|(^|\/)(local|keystore|signing)\.properties$|\.(pem|key|pfx|p12|jks|keystore)$/i;
const SAFE_SECRET = /(^|\/)\.env\.(example|sample|template)$/i;
const isSecret = (p) => SECRET.test(p) && !SAFE_SECRET.test(p);

function createWorkspaces(opts) {
  const { root, projects, dataDir } = opts;
  const gitCmd = opts.gitCommand || 'git';
  const pcfg = (p) => (opts.projectCfg && opts.projectCfg(p)) || {};
  const linkDirs = (p) => (Array.isArray(pcfg(p).link) ? pcfg(p).link : ['node_modules']).filter((d) => /^[\w.-]+$/.test(d));
  const copyRes = (p) => (Array.isArray(pcfg(p).copyFiles) ? pcfg(p).copyFiles : ['.env', '.env.*']).map((g) => new RegExp('^' + String(g).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i'));
  const busyTasks = opts.busyTasks || (() => new Set());
  const FILE = path.join(dataDir, 'workspaces.json');
  const BASE_DIR = path.join(root, '_worktrees');
  const fail = (code, message) => Object.assign(new Error(message), { code });

  let list = [];
  try { list = JSON.parse(fs.readFileSync(FILE, 'utf8')).list || []; } catch (e) { list = []; }
  const save = () => { try { fs.writeFileSync(FILE, JSON.stringify({ list }, null, 1)); } catch (e) { /* ignore */ } };
  const posix = (p) => String(p).replace(/\\/g, '/');

  function git(cwd, args, o) {
    return new Promise((resolve) => {
      execFile(gitCmd, ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
        cwd, timeout: (o && o.timeout) || 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || ''), err: String(stderr || '').trim(), notFound: !!(err && err.code === 'ENOENT') }));
    });
  }
  const must = (r, what) => { if (r.code !== 0) throw fail(409, (r.err || r.out || `${what} failed`).slice(0, 1500)); return r; };

  const get = (id) => list.find((w) => w.id === id) || null;
  const forTask = (taskId) => list.filter((w) => w.taskId === taskId);
  const find = (taskId, project) => list.find((w) => w.taskId === taskId && w.project === project) || null;
  // path an agent should work in for this ticket + project (workspace if there is one, else the main folder)
  const dirFor = (taskId, project) => { const w = taskId && find(taskId, project); return w && fs.existsSync(w.path) ? w.path : `${root}/${project}`; };
  const keyFor = (taskId, project) => { const w = taskId && find(taskId, project); return w && fs.existsSync(w.path) ? 'ws:' + w.id : project; };

  const slug = (b) => String(b).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'work';

  async function baseRef(d) {
    const o = await git(d, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (o.code === 0 && o.out.trim()) return o.out.trim();
    for (const b of ['main', 'master', 'develop', 'origin/main', 'origin/master', 'origin/develop']) {
      if ((await git(d, ['rev-parse', '--verify', '--quiet', b])).code === 0) return b;
    }
    return 'HEAD';
  }

  // Make sure git ignores the linked folders (a link is a file to git, so "node_modules/" patterns may miss it).
  async function ignoreLink(wsPath, dirs) {
    for (const dir of dirs) {
      const chk = await git(wsPath, ['check-ignore', '-q', dir]);
      if (chk.code === 0) continue;
      const ex = await git(wsPath, ['rev-parse', '--git-path', 'info/exclude']);
      if (ex.code !== 0) return;
      const f = path.resolve(wsPath, ex.out.trim());
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
        if (!cur.split(/\r?\n/).includes('/' + dir)) fs.appendFileSync(f, (cur && !cur.endsWith('\n') ? '\n' : '') + '/' + dir + '\n');
      } catch (e) { /* ignore */ }
    }
  }

  function linkModules(main, wsPath, dirs) {
    const notes = []; let linked = true;
    for (const dir of dirs) {
      const from = path.join(main, dir), to = path.join(wsPath, dir);
      if (!fs.existsSync(from)) { linked = false; notes.push(`The main folder has no ${dir} yet (install the dependencies there once).`); continue; }
      try { fs.lstatSync(to); continue; } catch (e) { /* not there yet */ }
      try { fs.symlinkSync(from, to, 'junction'); }
      catch (e) { linked = false; notes.push(`Could not link ${dir}: ${e.message}`); }
    }
    return { linked: dirs.length ? linked : false, note: notes.join(' ') };
  }

  function copyEnv(main, wsPath, res) {
    const copied = [];
    try {
      for (const e of fs.readdirSync(main, { withFileTypes: true })) {
        if (!e.isFile() || !res.some((r) => r.test(e.name)) || SAFE_SECRET.test(e.name)) continue;
        const to = path.join(wsPath, e.name);
        if (!fs.existsSync(to)) { fs.copyFileSync(path.join(main, e.name), to); copied.push(e.name); }
      }
    } catch (e) { /* best effort */ }
    return copied;
  }

  async function create(o) {
    const taskId = String(o.taskId || ''), project = String(o.project || ''), branch = String(o.branch || '').trim();
    if (!taskId) throw fail(400, 'Ticket missing.');
    if (!projects.includes(project)) throw fail(400, 'Unknown project.');
    if (!BRANCH_RE.test(branch)) throw fail(400, 'Use letters, numbers, - _ . and / only (for example feature/login-fix).');
    if (find(taskId, project)) throw fail(409, 'This ticket already has a workspace for ' + project + '.');
    const main = path.join(root, project);
    if (!fs.existsSync(main)) throw fail(404, `The folder ${project} does not exist.`);
    const top = await git(main, ['rev-parse', '--show-toplevel']);
    if (top.notFound) throw fail(424, 'Git is not installed or not on PATH.');
    if (top.code !== 0) throw fail(409, `${project} is not a git repository.`);
    const wsPath = path.join(BASE_DIR, project, slug(branch));
    if (fs.existsSync(wsPath)) throw fail(409, `The folder ${posix(wsPath)} already exists.`);
    fs.mkdirSync(path.dirname(wsPath), { recursive: true });
    const exists = (await git(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
    let base = null;
    if (exists) must(await git(main, ['worktree', 'add', wsPath, branch]), 'git worktree add');
    else {
      base = String(o.from || '').trim() || await baseRef(main);
      if (!BRANCH_RE.test(base) && base !== 'HEAD') throw fail(400, 'Bad start point.');
      must(await git(main, ['worktree', 'add', '-b', branch, wsPath, base]), 'git worktree add');
    }
    const dirs = linkDirs(project);
    const link = linkModules(main, wsPath, dirs);
    await ignoreLink(wsPath, dirs);
    const env = copyEnv(main, wsPath, copyRes(project));
    const w = { id: crypto.randomBytes(4).toString('hex'), taskId, project, branch, path: posix(wsPath), base: base || null, createdAt: Date.now() };
    list.push(w); save();
    return { ok: true, workspace: w, linked: link.linked, note: link.note || '', env };
  }

  function removeLink(wsPath, dirs) {
    for (const dir of dirs) {
      const p = path.join(wsPath, dir);
      let st; try { st = fs.lstatSync(p); } catch (e) { continue; }
      if (!st.isSymbolicLink()) continue; // a real folder is never touched
      try { fs.unlinkSync(p); } catch (e) { try { fs.rmdirSync(p); } catch (e2) { /* leave it */ } }
    }
  }

  async function remove(id) {
    const w = get(id); if (!w) throw fail(404, 'Workspace not found.');
    if (busyTasks().has(w.taskId)) throw fail(409, 'An agent is working on this ticket right now. Wait for it to finish (or stop it) first.');
    const main = path.join(root, w.project);
    if (!fs.existsSync(w.path)) { // folder already gone: just forget it
      await git(main, ['worktree', 'prune']); list = list.filter((x) => x.id !== id); save(); return { ok: true, forgot: true };
    }
    const st = await git(w.path, ['status', '--porcelain=v1', '-z', '-uall']);
    must(st, 'git status');
    const dirty = st.out.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3)).filter((p) => !isSecret(p) && !linkDirs(w.project).includes(p));
    if (dirty.length) throw fail(409, `This workspace has ${dirty.length} uncommitted file(s) (${dirty.slice(0, 4).join(', ')}${dirty.length > 4 ? ', ...' : ''}). Commit or stash them first.`);
    const un = await git(w.path, ['rev-list', '--count', '@{u}..HEAD']);
    const hasUp = un.code === 0;
    if (hasUp && Number(un.out.trim()) > 0) throw fail(409, `${un.out.trim()} commit(s) are not pushed yet. Push the branch first (the commits stay in the branch either way, but pushing keeps a copy).`);
    if (!hasUp) {
      const base = w.base || await baseRef(main);
      const ahead = await git(w.path, ['rev-list', '--count', `${base}..HEAD`]);
      const hasRemote = !!(await git(w.path, ['remote'])).out.trim();
      if (ahead.code === 0 && Number(ahead.out.trim()) > 0 && hasRemote) {
        throw fail(409, 'This branch was never pushed. Push it first so a copy of the work exists on the remote.');
      }
    }
    removeLink(w.path, linkDirs(w.project));
    for (const f of fs.readdirSync(w.path)) if (copyRes(w.project).some((r) => r.test(f)) && !SAFE_SECRET.test(f)) { try { fs.unlinkSync(path.join(w.path, f)); } catch (e) { /* ignore */ } } // our own copies
    const r = await git(main, ['worktree', 'remove', w.path]);
    if (r.code !== 0) { linkModules(main, w.path, linkDirs(w.project)); copyEnv(main, w.path, copyRes(w.project)); throw fail(409, (r.err || r.out || 'git worktree remove failed').slice(0, 1500)); }
    list = list.filter((x) => x.id !== id); save();
    return { ok: true, branch: w.branch };
  }

  function view() { return list.map((w) => ({ ...w, exists: fs.existsSync(w.path) })); }
  return { create, remove, get, find, forTask, dirFor, keyFor, list: view, BASE_DIR };
}

module.exports = { createWorkspaces };
