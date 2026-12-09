/*
 * ShipGate static demo: replaces fetch() and EventSource so the real dashboard page runs in the browser with NO server.
 * It starts from data captured from a real (fake-agent) run and simulates the stages with timers. Nothing here calls an AI.
 */
(function () {
  'use strict';
  var DATA = window.__SG_MOCK__;
  var S = JSON.parse(JSON.stringify(DATA.state));
  var DOCS = JSON.parse(JSON.stringify(DATA.docs));
  S.presets = ['android', 'express-api', 'generic', 'nextjs', 'node', 'python']; S.candidates = [];
  var listeners = [];
  var seq = 0;

  // move every captured timestamp so the data looks fresh
  (function shift() {
    var max = 0;
    (function scan(o) { if (o && typeof o === 'object') for (var k in o) scan(o[k]); else if (typeof o === 'number' && o > 1.7e12 && o < 1.9e12 && o > max) max = o; })(S);
    var delta = Date.now() - max - 20 * 60 * 1000;
    (function mv(o) { if (o && typeof o === 'object') for (var k in o) { if (typeof o[k] === 'number' && o[k] > 1.7e12 && o[k] < 1.9e12) o[k] += delta; else mv(o[k]); } })(S);
  })();

  var day = function () { return new Date().toISOString().slice(0, 10); };
  var task = function (id) { return S.tasks.filter(function (t) { return t.id === id; })[0]; };
  var info = function (name) { return (S.projectInfo || []).filter(function (p) { return p.name === name; })[0] || {}; };
  var kebab = function (s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task'; };
  var cap = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };

  function push() { S.now = Date.now(); var msg = { data: JSON.stringify(S) }; listeners.forEach(function (l) { try { l(msg); } catch (e) { /* ignore */ } }); }
  function setDoc(id, mut) { var d = DOCS[id] || { id: id, text: '' }; d.text = mut(d.text || ''); DOCS[id] = d; }
  function setStatusText(txt, st) { return txt.replace(/^(Status:\s*)[^\n]*/m, '$1' + st); }

  function slim(run) { return { id: run.id, kind: run.kind, taskId: run.taskId, project: run.project, label: run.label, state: run.state, queuedAt: run.queuedAt, startedAt: run.startedAt, endedAt: run.endedAt, log: run.log || [], liveTokens: run.liveTokens || 0 }; }
  function startRun(kind, id, project, label, ms, steps, done) {
    var run = { id: 'demo' + (++seq), kind: kind, taskId: id || null, project: project, label: label, state: 'running', queuedAt: Date.now(), startedAt: Date.now(), log: [], liveTokens: 0 };
    S.runs.running = [run]; S.runs.current = run; if (id) S.runs.byTask[id] = slim(run);
    var n = steps.length;
    steps.forEach(function (line, i) {
      setTimeout(function () {
        run.log.push({ ts: Date.now(), text: line }); run.liveTokens += 6200;
        var role = { scope: 'analyst', develop: 'developer', review: 'reviewer', seo: 'reviewer', qa: 'qa' }[kind] || 'developer';
        S.feed.unshift({ ts: Date.now(), type: 'tool', role: role, agent: 'main', tool: kind === 'develop' ? 'Edit' : 'Read', summary: line, project: project, taskId: id || null });
        var tk = id && task(id); if (tk && tk.stats) { tk.stats.total = (tk.stats.total || 0) + 1; tk.stats.roles = tk.stats.roles || {}; var rr = (tk.stats.roles[role] = tk.stats.roles[role] || { count: 0, tools: {}, last: null }); rr.count++; rr.last = Date.now(); }
        if (id) S.runs.byTask[id] = slim(run);
        S.runs.running = [Object.assign({}, slim(run), { log: run.log.slice(-10) })]; S.runs.current = S.runs.running[0];
        push();
      }, Math.round(ms * (i + 1) / (n + 1)));
    });
    setTimeout(function () {
      run.state = 'done'; run.endedAt = Date.now(); run.exitCode = 0;
      S.runs.running = []; S.runs.current = null; if (id) delete S.runs.byTask[id];
      S.runs.recent = [slim(run)].concat(S.runs.recent || []).slice(0, 15);
      done(); push();
    }, ms);
    push();
  }

  var scopeText = function (text, projects) {
    return '# ' + cap(text) + '\n\nStatus: AWAITING APPROVAL\n\n## 1. Task Summary\n\n' + text + '\n\nAffected projects: ' + projects.join(', ') + '\n\n## 2. Problem and root cause\n\nThe analyst traced the code path and found the smallest place to change.\n\n## 3. Options considered\n\n- **A (chosen):** smallest change in one file.\n- **B:** refactor the module (rejected: larger blast radius).\n\n## 11. QA TEST PLAN\n\n| ID | Steps | Expected | Priority |\n|---|---|---|---|\n| TC-01 | Open the page | It loads without errors | High |\n| TC-02 | Use the new behaviour | It works as described | High |\n\nSTAGE 1 STATUS: READY FOR APPROVAL\n';
  };

  var handlers = {
    '/api/new': function (b) {
      var text = String(b.text || '').trim(); if (text.length < 5) return { code: 400, error: 'Describe the task in at least 5 characters.' };
      var projects = (b.projects && b.projects.length ? b.projects : [b.project]).filter(Boolean); var p = projects[0]; var name = kebab(text); var id = p + '/' + name;
      startRun('scope', null, p, 'Analyst: new scope for ' + projects.join(' + ') + ': "' + text.slice(0, 60) + '"', 3200,
        ['Reading the ' + p + ' code', 'Comparing two approaches', 'Writing the scope doc'], function () {
          DOCS[id] = { id: id, text: scopeText(text, projects) };
          S.tasks.unshift({ holdReason: '', branches: {}, id: id, project: p, name: name, affected: projects, title: cap(text), status: 'AWAITING APPROVAL', phase: 'awaiting', reviewVerdict: null, reviewRounds: 0, seoVerdict: null, qaVerdict: null, qa: null, createdAt: Date.now(), mtime: Date.now(), group: null, stats: { total: 0, roles: {} }, live: {} });
        });
      return { code: 200, ok: true };
    },
    '/api/approve': function (b) {
      var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' };
      t.status = 'APPROVED'; t.phase = t.phase0 = 'developing'; setDoc(t.id, function (x) { return setStatusText(x, 'APPROVED'); });
      startRun('develop', t.id, t.project, 'Developer: coding ' + t.name, 3600, ['Reading the approved scope', 'Editing the file listed in the scope', 'Running lint and the build', 'Writing the Stage 2 report'], function () {
        t.status = 'IN REVIEW'; t.phase = t.phase0 = 'reviewing'; t.mtime = Date.now();
        setDoc(t.id, function (x) { return setStatusText(x, 'IN REVIEW') + '\n## STAGE 2 - IMPLEMENTATION REPORT (' + day() + ')\n\n- Changed one file, exactly as the scope says.\n- Checks: lint passed, build skipped (unattended).\n'; });
      });
      return { code: 200, ok: true, id: t.id, status: 'APPROVED', run: { id: 'x' } };
    },
    '/api/reject': function (b) {
      var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' };
      t.status = 'REJECTED'; t.phase = t.phase0 = 'rejected'; setDoc(t.id, function (x) { return setStatusText(x, 'REJECTED') + '\n## Rejection Feedback\n\n' + (b.comment || '(no comment)') + '\n'; }); push(); return { code: 200, ok: true };
    },
    '/api/run': function (b) {
      var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' };
      var k = b.kind;
      if (k === 'develop') {
        startRun('develop', t.id, t.project, 'Developer: reworking ' + t.name, 3000, ['Reading the latest review findings', 'Fixing only the listed findings', 'Re-running the checks'], function () {
          t.mtime = Date.now(); setDoc(t.id, function (x) { return x + '\n## STAGE 2 - REWORK REPORT (' + day() + ')\n\n- Fixed F1 and F2 from the review ledger.\n'; });
        });
      } else if (k === 'review') {
        var round = (t.reviewRounds || 0) + 1;
        startRun('review', t.id, t.project, 'Reviewer: reviewing ' + t.name + ' (round ' + round + ')', 3600, ['Tracing every requirement to file:line', 'Searching for callers of the changed code', 'Trying five ways to break the change'], function () {
          var bad = round === 1; t.reviewRounds = round; t.reviewVerdict = bad ? 'CHANGES REQUIRED' : 'APPROVED FOR QA'; t.phase = t.phase0 = bad ? 'review-failed' : 'qa'; t.mtime = Date.now();
          setDoc(t.id, function (x) {
            return x + '\n## STAGE 3 - CODE REVIEW (round ' + round + ', ' + day() + ')\n\n' + (bad
              ? '| ID | Severity | Finding | State |\n|---|---|---|---|\n| F1 | Major | Edge case: empty input is not handled | OPEN |\n| F2 | Minor | Missing note about the new behaviour | OPEN |\n\n**Verdict: CHANGES REQUIRED**\n'
              : 'Round ' + round + ' only verifies the earlier findings.\n\n| ID | Severity | Finding | State |\n|---|---|---|---|\n| F1 | Major | Edge case: empty input | FIXED |\n| F2 | Minor | Missing note | FIXED |\n\n**Verdict: APPROVED FOR QA**\n');
          });
        });
      } else if (k === 'seo') {
        if (!info(t.project).seo) return { code: 409, error: 'The SEO check is switched off for the projects this ticket changes (set "seo": true on a project in shipgate.config.json to enable it).' };
        startRun('seo', t.id, t.project, 'SEO Checker: checking ' + t.name, 2800, ['Reading the diff', 'Fetching the local page with curl'], function () {
          t.seoVerdict = 'SEO PASSED'; setDoc(t.id, function (x) { return x + '\n## STAGE 3B - SEO REVIEW (' + day() + ')\n\nSEO VERDICT: SEO PASSED\n'; });
        });
      } else if (k === 'qa') {
        startRun('qa', t.id, t.project, 'QA: testing ' + t.name, 4200, ['Smoke check of the local URL', 'Running TC-01 in the browser', 'Running TC-02 in the browser', 'Writing the QA results'], function () {
          t.qaVerdict = 'QA PASSED'; t.qa = { pass: 2, fail: 0, notRun: 0, manual: 0 }; t.phase = t.phase0 = 'done'; t.mtime = Date.now();
          setDoc(t.id, function (x) { return x + '\n## STAGE 4 - QA RESULTS (run 1, ' + day() + ')\n\n| Case | Result |\n|---|---|\n| TC-01 | PASS |\n| TC-02 | PASS |\n\nPASS: 2 | FAIL: 0 | NOT RUN: 0 | MANUAL: 0\n\nQA VERDICT: QA PASSED\n'; });
        });
      } else return { code: 400, error: 'Unknown stage.' };
      return { code: 200, ok: true, run: { id: 'x' } };
    },
    '/api/project/browse': function () { return { code: 200, ok: true, path: 'C:\\work\\mobile-app' }; },
    '/api/project/inspect': function (b) {
      var p = String(b.path || '').trim().replace(/[\\/]+$/, ''); if (!p) return { code: 400, ok: false, error: 'Enter the full path of the project folder.' };
      var n = String(b.name || '').trim() || p.split(/[\\/]/).pop();
      if (!/^[\w.-]+$/.test(n)) return { code: 400, ok: false, error: 'The name "' + n + '" has characters ShipGate cannot use. Use letters, numbers, - _ . only (type a different name).' };
      if (S.projectInfo.some(function (x) { return x.name.toLowerCase() === n.toLowerCase(); })) return { code: 400, ok: false, error: 'A project named "' + n + '" already exists. Type a different name.' };
      var preset = /android|mobile|app/i.test(n) ? 'android' : /api|server|backend/i.test(n) ? 'express-api' : /web|site|front/i.test(n) ? 'nextjs' : 'node';
      return { code: 200, ok: true, name: n, preset: preset, real: p.replace(/\\/g, '/'), isGit: true, needsLink: true, warnings: ['Demo: nothing on disk is checked here. In the real app the folder is validated and linked into the workspace.'] };
    },
    '/api/project/add': function (b) {
      var r = handlers['/api/project/inspect'](b); if (!r.ok) return r;
      S.projectInfo.push({ name: r.name, qa: b.qa || (r.preset === 'android' ? 'manual' : 'browser'), seo: !!b.seo, stack: b.preset || r.preset }); S.projects.push(r.name); push(); return { code: 200, ok: true, name: r.name };
    },
    '/api/project/remove': function (b) { S.projectInfo = S.projectInfo.filter(function (p) { return p.name !== b.name; }); S.projects = S.projects.filter(function (p) { return p !== b.name; }); push(); return { code: 200, ok: true }; },
    '/api/done': function (b) { var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' }; t.status = 'DONE'; t.phase = t.phase0 = 'done'; setDoc(t.id, function (x) { return setStatusText(x, 'DONE'); }); push(); return { code: 200, ok: true, status: 'DONE' }; },
    '/api/hold': function (b) { var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' }; t.holdReason = b.reason || ''; t.status = 'ON HOLD'; t.phase = t.phase0 = 'hold'; push(); return { code: 200, ok: true }; },
    '/api/resume': function (b) { var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' }; t.status = 'AWAITING APPROVAL'; t.phase = t.phase0 = 'awaiting'; push(); return { code: 200, ok: true }; },
    '/api/comment': function (b) { var t = task(b.id); if (!t) return { code: 404, error: 'Scope doc not found.' }; setDoc(t.id, function (x) { return x + '\n## User Feedback\n\n' + b.comment + '\n'; }); push(); return { code: 200, ok: true }; },
  };

  function reply(code, obj) { return Promise.resolve(new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json' } })); }
  var realFetch = window.fetch.bind(window);
  window.fetch = function (url, opt) {
    var u = new URL(String(url), location.href); var p = u.pathname.replace(/^.*(?=\/api\/)/, '');
    if (!/^\/api\//.test(p)) return realFetch(url, opt);
    if (p === '/api/state') { S.now = Date.now(); return reply(200, S); }
    if (p === '/api/doc') return reply(200, DOCS[u.searchParams.get('id')] || { text: '' });
    if (p === '/api/chat') return reply(200, { messages: [], busy: false });
    if (p === '/api/qa-data') return reply(200, { text: '# QA test data (demo)\n\nApp URL: http://localhost:3000\nTest login: demo@example.com\n' });
    if (opt && opt.method === 'POST') {
      var body = {}; try { body = JSON.parse(opt.body || '{}'); } catch (e) { /* ignore */ }
      var h = handlers[p];
      if (h) { var r = h(body); return reply(r.code || 200, r); }
      return reply(200, { ok: true, note: 'Not available in the static demo.' });
    }
    return reply(404, { error: 'Not available in the static demo.' });
  };
  window.EventSource = function () { var self = this; listeners.push(function (m) { if (self.onmessage) self.onmessage(m); }); setTimeout(function () { if (self.onmessage) self.onmessage({ data: JSON.stringify(Object.assign(S, { now: Date.now() })) }); }, 50); };

  document.addEventListener('DOMContentLoaded', function () {
    var bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#1f2937;color:#e5e7eb;border-top:1px solid #374151;font:12px/1.4 system-ui,sans-serif;padding:6px 12px;text-align:center';
    bar.innerHTML = 'ShipGate static demo: simulated data, no AI is called. Try: open a ticket, approve it, start the reviewer. <a style="color:#93c5fd" href="https://github.com/nikhilgodhani08/shipgate">GitHub</a>';
    document.body.appendChild(bar); document.body.style.paddingBottom = '40px';
  });
})();
