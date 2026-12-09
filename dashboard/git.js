'use strict';
/*
 * Git helper for the dashboard: branch + status + changed files + diffs, and the everyday actions
 * (stage, unstage, commit, push, stash, new branch, switch). Runs in the project's own folder (the main
 * folder you already use). Every call uses execFile with an argument list (no shell), a timeout, and
 * GIT_TERMINAL_PROMPT=0 so nothing can hang waiting for a password in a hidden window.
 * Safety: secret files (.env, *.pem, *.key ...) are never staged or committed from here, nothing is ever
 * force-pushed or deleted, and switching branch / stashing is refused while an agent is working in the project.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SECRET = /(^|\/)\.env(\.[\w.-]+)?$|\.(pem|key|pfx|p12)$/i;
const SAFE_SECRET = /(^|\/)\.env\.(example|sample|template)$/i;
const isSecret = (p) => SECRET.test(p) && !SAFE_SECRET.test(p);
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*[\s~^:?*[\\])[A-Za-z0-9._\/-]{1,100}(?<![/.])$/;

function createGit(opts) {
  const root = opts.root;
  const projects = opts.projects;
  const busy = opts.busyProjects || (() => new Set());
  const gitCmd = opts.gitCommand || 'git';
  const fail = (code, message) => Object.assign(new Error(message), { code });

  function run(cwd, args, o) {
    o = o || {};
    return new Promise((resolve) => {
      execFile(gitCmd, ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
        cwd, timeout: o.timeout || 30000, maxBuffer: o.maxBuffer || 8 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GCM_INTERACTIVE: 'never' },
      }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : err.killed ? 124 : 1) : 0;
        resolve({ code, out: String(stdout || ''), err: String(stderr || (err && code === 1 && !stderr ? err.message : '') || '').trim(), notFound: !!(err && err.code === 'ENOENT') });
      });
    });
  }
  const wsm = opts.workspaces || null;
  // "project" may be a plain project name (its main folder) or "ws:<id>" (a separate workspace / git worktree of a ticket)
  function dir(project) {
    if (String(project).startsWith('ws:')) {
      const w = wsm && wsm.get(String(project).slice(3));
      if (!w) throw fail(404, 'Workspace not found.');
      if (!fs.existsSync(w.path)) throw fail(404, `The workspace folder ${w.path} is missing.`);
      return w.path;
    }
    if (!projects.includes(project)) throw fail(400, 'Unknown project.');
    const d = path.join(root, project);
    if (!fs.existsSync(d)) throw fail(404, `The folder ${project} does not exist.`);
    return d;
  }
  async function repoDir(project) {
    const d = dir(project);
    const r = await run(d, ['rev-parse', '--show-toplevel']);
    if (r.notFound) throw fail(424, 'Git is not installed or not on PATH.');
    if (r.code !== 0) throw fail(409, `${project} is not a git repository.`);
    return d;
  }
  const must = (r, what) => { if (r.code !== 0) throw fail(409, (r.err || r.out || `${what} failed`).slice(0, 1500)); return r; };
  const cleanPaths = (list) => (Array.isArray(list) ? list : []).map(String).filter((p) => p && !p.startsWith('-') && !p.includes('\0') && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..')).slice(0, 2000);

  async function baseBranch(d) {
    const o = await run(d, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (o.code === 0 && o.out.trim()) return o.out.trim();
    for (const b of ['main', 'master', 'develop', 'origin/main', 'origin/master', 'origin/develop']) {
      if ((await run(d, ['rev-parse', '--verify', '--quiet', b])).code === 0) return b;
    }
    return null;
  }

  function parseStatus(out) {
    const t = out.split('\0'); const files = [];
    for (let i = 0; i < t.length; i++) {
      const e = t[i]; if (!e || e.length < 4) continue;
      const x = e[0], y = e[1], p = e.slice(3); let orig = null;
      if (x === 'R' || x === 'C') orig = t[++i] || null;
      const untracked = x === '?' && y === '?';
      const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
      files.push({ path: p, orig, x, y, untracked, conflict, staged: !untracked && x !== ' ' && x !== '!', unstaged: untracked || (y !== ' ' && y !== '!'), secret: isSecret(p) });
    }
    return files;
  }

  async function status(project) {
    const d = await repoDir(project);
    const [br, st, sh, last, bl] = await Promise.all([
      run(d, ['rev-parse', '--abbrev-ref', 'HEAD']),
      run(d, ['status', '--porcelain=v1', '-z', '-uall']),
      run(d, ['stash', 'list']),
      run(d, ['log', '-1', '--pretty=%h%x09%s%x09%cr']),
      run(d, ['branch', '--format=%(refname:short)']),
    ]);
    must(st, 'git status');
    const branch = br.code === 0 ? br.out.trim() : '(no commits yet)';
    let upstream = null, ahead = 0, behind = 0;
    const up = await run(d, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (up.code === 0) {
      upstream = up.out.trim();
      const ab = await run(d, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
      if (ab.code === 0) { const m = ab.out.trim().split(/\s+/); behind = +m[0] || 0; ahead = +m[1] || 0; }
    }
    const remote = (await run(d, ['remote'])).out.split('\n').map((s) => s.trim()).filter(Boolean);
    const lp = last.out.trim().split('\t');
    const base = await baseBranch(d);
    return {
      project, workspace: String(project).startsWith('ws:') && wsm ? (wsm.get(String(project).slice(3)) || null) : null,
      branch, detached: branch === 'HEAD', upstream, ahead, behind, remote, base,
      files: parseStatus(st.out),
      stashes: sh.out.split('\n').filter(Boolean).map((l, i) => ({ index: i, text: l.replace(/^stash@\{\d+\}:\s*/, '') })),
      branches: bl.out.split('\n').map((s) => s.trim()).filter(Boolean),
      last: lp.length >= 3 ? { hash: lp[0], subject: lp[1], when: lp[2] } : null,
      busy: busy().has(project),
    };
  }

  async function overview() {
    const out = {};
    await Promise.all(projects.map(async (p) => {
      try {
        const d = path.join(root, p);
        if (!fs.existsSync(d)) return;
        const [br, st] = await Promise.all([run(d, ['rev-parse', '--abbrev-ref', 'HEAD']), run(d, ['status', '--porcelain=v1', '-uall'])]);
        if (br.code !== 0 && st.code !== 0) return;
        const ab = await run(d, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
        let ahead = 0, behind = 0; if (ab.code === 0) { const m = ab.out.trim().split(/\s+/); behind = +m[0] || 0; ahead = +m[1] || 0; }
        out[p] = { branch: br.out.trim() || '(no commits)', dirty: st.out.split('\n').filter(Boolean).length, ahead, behind };
      } catch (e) { /* skip */ }
    }));
    for (const w of (wsm ? wsm.list() : [])) {
      try {
        if (!w.exists) continue;
        const [br, st] = await Promise.all([run(w.path, ['rev-parse', '--abbrev-ref', 'HEAD']), run(w.path, ['status', '--porcelain=v1', '-uall'])]);
        if (br.code !== 0) continue;
        const ab = await run(w.path, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
        let ahead = 0, behind = 0; if (ab.code === 0) { const m = ab.out.trim().split(/\s+/); behind = +m[0] || 0; ahead = +m[1] || 0; }
        out['ws:' + w.id] = { branch: br.out.trim(), dirty: st.out.split('\n').filter(Boolean).length, ahead, behind, ws: true, project: w.project, taskId: w.taskId };
      } catch (e) { /* skip */ }
    }
    return out;
  }

  // changes of the current branch compared with the base branch (what a pull request would contain)
  async function changes(project) {
    const d = await repoDir(project);
    const base = await baseBranch(d);
    const br = (await run(d, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();
    if (!base) return { project, base: null, branch: br, files: [], note: 'No main / master / develop branch found to compare with.' };
    if (br === base || br === base.replace(/^origin\//, '')) return { project, base, branch: br, files: [], note: `You are on ${br}, the base branch itself: nothing to compare. Create a branch for the ticket to see its changes here.` };
    const ns = must(await run(d, ['diff', '--name-status', '-M', `${base}...HEAD`]), 'git diff');
    const nu = await run(d, ['diff', '--numstat', '-M', `${base}...HEAD`]);
    const stat = new Map();
    for (const l of nu.out.split('\n')) { const m = l.split('\t'); if (m.length >= 3) stat.set(m[m.length - 1], { add: m[0] === '-' ? null : +m[0], del: m[1] === '-' ? null : +m[1] }); }
    const files = ns.out.split('\n').filter(Boolean).map((l) => { const m = l.split('\t'); const p = m[m.length - 1]; return { path: p, orig: m.length > 2 ? m[1] : null, code: m[0][0], ...(stat.get(p) || {}) }; });
    const log = await run(d, ['log', '--pretty=%h%x09%s', '-n', '30', `${base}..HEAD`]);
    return { project, base, branch: br, files, commits: log.out.split('\n').filter(Boolean).map((l) => { const m = l.split('\t'); return { hash: m[0], subject: m[1] }; }) };
  }

  async function diff(project, p, mode) {
    const d = await repoDir(project);
    const rel = cleanPaths([p])[0];
    if (!rel) throw fail(400, 'Bad file path.');
    if (isSecret(rel)) return { path: rel, text: '', note: 'Secret files are not shown here.' };
    const cap = (t) => (t.length > 400000 ? { text: t.slice(0, 400000), truncated: true } : { text: t });
    if (mode === 'base') {
      const base = await baseBranch(d); if (!base) throw fail(409, 'No base branch to compare with.');
      return { path: rel, ...cap(must(await run(d, ['diff', '--no-color', '-U4', '-M', `${base}...HEAD`, '--', rel]), 'git diff').out) };
    }
    if (mode === 'staged') return { path: rel, ...cap(must(await run(d, ['diff', '--cached', '--no-color', '-U4', '-M', '--', rel]), 'git diff').out) };
    const tracked = (await run(d, ['ls-files', '--error-unmatch', '--', rel])).code === 0;
    if (tracked) return { path: rel, ...cap(must(await run(d, ['diff', '--no-color', '-U4', '--', rel]), 'git diff').out) };
    // untracked: show the whole file as added
    const full = path.resolve(d, rel);
    if (!full.startsWith(path.resolve(d) + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return { path: rel, text: '', note: 'File not found.' };
    const st = fs.statSync(full); if (st.size > 300000) return { path: rel, text: '', note: `New file (${Math.round(st.size / 1024)} KB): too large to show.` };
    const buf = fs.readFileSync(full); if (buf.includes(0)) return { path: rel, text: '', binary: true, note: 'New binary file.' };
    const lines = buf.toString('utf8').split('\n'); if (lines[lines.length - 1] === '') lines.pop();
    return { path: rel, text: `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => '+' + l).join('\n') + '\n' };
  }

  async function guardIdle(project, what) {
    if (busy().has(project)) throw fail(409, `An agent is working in ${project} right now. Wait for it to finish (or stop it) before you ${what}.`);
  }

  async function add(project, o) {
    const d = await repoDir(project);
    let list;
    if (o && o.all) list = parseStatus(must(await run(d, ['status', '--porcelain=v1', '-z', '-uall']), 'git status').out).filter((f) => f.unstaged);
    else { const want = new Set(cleanPaths(o && o.paths)); list = parseStatus(must(await run(d, ['status', '--porcelain=v1', '-z', '-uall']), 'git status').out).filter((f) => want.has(f.path)); }
    const skipped = list.filter((f) => f.secret).map((f) => f.path);
    const paths = list.filter((f) => !f.secret && !f.conflict).map((f) => f.path);
    if (!paths.length) throw fail(409, skipped.length ? `Nothing staged. These look like secret files and are never staged here: ${skipped.join(', ')}` : 'Nothing to stage.');
    for (let i = 0; i < paths.length; i += 100) must(await run(d, ['add', '-A', '--', ...paths.slice(i, i + 100)]), 'git add');
    return { ok: true, staged: paths.length, skipped };
  }
  async function unstage(project, o) {
    const d = await repoDir(project);
    const hasHead = (await run(d, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0;
    const paths = o && o.all ? [] : cleanPaths(o && o.paths);
    if (!(o && o.all) && !paths.length) throw fail(400, 'No files given.');
    if (hasHead) must(await run(d, ['restore', '--staged', '--', ...(paths.length ? paths : ['.'])]), 'git restore');
    else must(await run(d, ['rm', '--cached', '-r', '-q', '--', ...(paths.length ? paths : ['.'])]), 'git rm --cached');
    return { ok: true };
  }
  async function commit(project, message) {
    const d = await repoDir(project);
    const msg = String(message || '').replace(/\r/g, '').trim();
    if (msg.length < 3) throw fail(400, 'Write a commit message (at least 3 characters).');
    if (msg.length > 4000) throw fail(400, 'The commit message is too long.');
    const staged = must(await run(d, ['diff', '--cached', '--name-only', '-z']), 'git diff').out.split('\0').filter(Boolean);
    if (!staged.length) throw fail(409, 'Nothing is staged. Stage the files you want to commit first.');
    const bad = staged.filter(isSecret);
    if (bad.length) throw fail(409, `Secret files are staged: ${bad.join(', ')}. Unstage them first. This dashboard never commits secrets.`);
    const r = must(await run(d, ['commit', '-m', msg]), 'git commit');
    const h = await run(d, ['log', '-1', '--pretty=%h']);
    return { ok: true, hash: h.out.trim(), output: r.out.trim().split('\n').slice(0, 4).join('\n') };
  }
  async function push(project) {
    const d = await repoDir(project);
    const br = (await run(d, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();
    if (!br || br === 'HEAD') throw fail(409, 'You are not on a branch (detached HEAD). Switch to a branch first.');
    const up = await run(d, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const remotes = (await run(d, ['remote'])).out.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!remotes.length) throw fail(409, 'This repository has no remote to push to.');
    const args = up.code === 0 ? ['push'] : ['push', '-u', remotes.includes('origin') ? 'origin' : remotes[0], br];
    const r = await run(d, args, { timeout: 180000 });
    if (r.code !== 0) throw fail(409, (r.err || r.out || 'git push failed').slice(0, 1500));
    return { ok: true, branch: br, output: (r.err || r.out).trim().split('\n').slice(-6).join('\n') };
  }
  async function stash(project, o) {
    const d = await repoDir(project);
    const action = String((o && o.action) || 'push');
    await guardIdle(project, action === 'pop' ? 'restore a stash' : 'stash');
    if (action === 'push') {
      const st = parseStatus(must(await run(d, ['status', '--porcelain=v1', '-z', '-uall']), 'git status').out);
      if (!st.length) throw fail(409, 'Nothing to stash: the working tree is clean.');
      const msg = String((o && o.message) || '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'Stashed from the dashboard';
      // untracked secret files (.env ...) are left where they are; everything else (including new files) is stashed
      const keepSecret = st.filter((f) => f.secret && f.untracked).map((f) => f.path);
      const args = ['stash', 'push', '-u', '-m', msg]; if (keepSecret.length) args.push('--', '.', ...keepSecret.map((p) => ':(exclude)' + p));
      const r = must(await run(d, args), 'git stash');
      return { ok: true, output: r.out.trim() };
    }
    if (action === 'pop') {
      const idx = Number.isInteger(o && o.index) ? o.index : 0; if (idx < 0 || idx > 200) throw fail(400, 'Bad stash number.');
      const r = await run(d, ['stash', 'pop', `stash@{${idx}}`]);
      if (r.code !== 0) throw fail(409, ((r.err || '') + '\n' + (r.out || '')).trim().slice(0, 1500) || 'git stash pop failed');
      return { ok: true, output: r.out.trim().split('\n').slice(0, 4).join('\n') };
    }
    throw fail(400, 'Unknown stash action.');
  }
  async function createBranch(project, name) {
    const d = await repoDir(project);
    const n = String(name || '').trim();
    if (!BRANCH_RE.test(n)) throw fail(400, 'Use letters, numbers, - _ . and / only (for example feature/login-fix).');
    if ((await run(d, ['rev-parse', '--verify', '--quiet', `refs/heads/${n}`])).code === 0) throw fail(409, `The branch ${n} already exists. Switch to it instead.`);
    await guardIdle(project, 'create and switch to a new branch');
    must(await run(d, ['switch', '-c', n]), 'git switch -c');
    return { ok: true, branch: n };
  }
  async function switchBranch(project, name) {
    const d = await repoDir(project);
    const n = String(name || '').trim();
    if (!BRANCH_RE.test(n)) throw fail(400, 'Bad branch name.');
    await guardIdle(project, 'switch branch');
    const r = await run(d, ['switch', n]);
    if (r.code !== 0) throw fail(409, (r.err || r.out || 'git switch failed').slice(0, 1500));
    return { ok: true, branch: n };
  }

  return { status, overview, changes, diff, add, unstage, commit, push, stash, createBranch, switchBranch, isSecret };
}

module.exports = { createGit, isSecret };
