#!/usr/bin/env node
'use strict';
/*
 * A fake "claude -p" for the ShipGate demo and the test suite. It speaks the same stream-json output the dashboard parses, writes
 * realistic scope docs / review / SEO / QA sections, and makes a tiny real edit in the project, but it never calls any AI and costs nothing.
 *
 *   review round 1 -> CHANGES REQUIRED (two findings), round 2 -> APPROVED FOR QA   (so you can watch the rework loop converge)
 */
const fs = require('fs');
const path = require('path');

const root = (process.env.SG_WORKSPACE_ROOT || process.cwd()).replace(/\\/g, '/');
const stage = process.env.SG_RUN_STAGE || 'scope';
const taskId = process.env.SG_RUN_TASK || '';
const SPEED = Number(process.env.SG_FAKE_SPEED || 1); // 0 = no delays (tests)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * SPEED));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let msg = 0;
const say = (text, tool) => {
  const content = [{ type: 'text', text }];
  if (tool) content.push({ type: 'tool_use', id: 'tu' + (++msg), name: tool.name, input: tool.input });
  out({ type: 'assistant', message: { id: 'm' + (++msg), model: 'fake-agent', content, usage: { input_tokens: 1200, output_tokens: 180, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0 } } });
};
const today = () => new Date().toISOString().slice(0, 10);
const kebab = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task';
const setStatus = (text, st) => (/^[ \t>*|-]*\**Status\**[ \t]*[:|]/im.test(text) ? text.replace(/^([ \t>*|-]*\**Status\**[ \t]*[:|][ \t*|]*)[^\r\n]*/im, `$1${st}`) : `Status: ${st}\n` + text);

async function main() {
  let prompt = '';
  for await (const c of process.stdin) prompt += c;
  prompt = prompt.trim();
  const projectDir = process.cwd().replace(/\\/g, '/');
  await sleep(600);

  if (stage === 'scope') {
    const multi = /This task spans these projects: ([^.]+)\./.exec(prompt);
    const project = path.basename(projectDir);
    const projects = multi ? multi[1].split(',').map((s) => s.trim()) : [project];
    const text = prompt.replace(/^\/scope\s*/, '').replace(/^\[[^\]]*\]\s*/, '').trim();
    const revise = /^\/scope Revise the REJECTED scope doc "([^"]+)"/.exec(prompt);
    const name = revise ? revise[1] : kebab(text);
    const file = `${root}/docs/task-scope/${project}/${name}.md`;
    say(`Reading the ${project} code to understand: ${text.slice(0, 80)}`, { name: 'Grep', input: { pattern: kebab(text).split('-')[0] } }); await sleep(700);
    say('Comparing two approaches and picking the smaller change.', { name: 'Read', input: { file_path: `${projectDir}/README.md` } }); await sleep(700);
    if (revise && fs.existsSync(file)) {
      let d = setStatus(fs.readFileSync(file, 'utf8'), 'AWAITING APPROVAL');
      d += `\n## Changes since rejection\n\nAddressed every point of the rejection feedback (demo agent).\n`;
      fs.writeFileSync(file, d);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, scopeDoc(text, project, projects));
    }
    say(`Scope doc written: docs/task-scope/${project}/${name}.md. Waiting for your approval.`);
    return result('STAGE 1 STATUS: READY FOR APPROVAL. Open the dashboard and approve or reject the scope.');
  }

  const file = `${root}/docs/task-scope/${taskId}.md`;
  const project = taskId.split('/')[0];
  if (!fs.existsSync(file)) { say('Scope doc not found: ' + file); return result('Scope doc not found.', true); }
  let doc = fs.readFileSync(file, 'utf8');

  if (stage === 'implement') {
    const rework = /STAGE 3 - CODE REVIEW/i.test(doc) && /CHANGES REQUIRED/i.test(doc);
    say(rework ? 'Rework run: fixing only the findings of the latest review.' : 'Implementing the approved scope.', { name: 'Read', input: { file_path: file } }); await sleep(800);
    const f = path.join(projectDir, 'DEMO_CHANGE.md');
    const prev = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# Demo changes made by the fake agent\n';
    fs.writeFileSync(f, prev + `\n- ${rework ? 'rework' : 'change'} for "${taskId}" (${new Date().toISOString()})\n`);
    say('Edited DEMO_CHANGE.md and ran the project checks.', { name: 'Edit', input: { file_path: f } }); await sleep(800);
    doc = setStatus(doc, 'IN REVIEW') + `\n## STAGE 2 - ${rework ? 'REWORK' : 'IMPLEMENTATION'} REPORT (${today()})\n\n- Changed: \`DEMO_CHANGE.md\` (demo file, one line).\n- Checks: lint passed, build skipped (unattended).\n- Status set to IN REVIEW.\n`;
    fs.writeFileSync(file, doc);
    return result('Stage 2 done: status is IN REVIEW. Start the Reviewer when you are ready.');
  }

  if (stage === 'review') {
    const round = Number((/ROUND\s+(\d+)/i.exec(prompt) || [])[1]) || 1;
    say(`Review round ${round}: tracing every requirement to file:line.`, { name: 'Grep', input: { pattern: 'DEMO_CHANGE' } }); await sleep(900);
    say('Trying five ways to break the change.', { name: 'Read', input: { file_path: `${projectDir}/DEMO_CHANGE.md` } }); await sleep(900);
    const bad = round === 1;
    doc += `\n## STAGE 3 - CODE REVIEW (round ${round}, ${today()})\n\n| Requirement | Evidence | Result |\n|---|---|---|\n| R1 behaviour implemented | DEMO_CHANGE.md:3 | PASS |\n\n` +
      (bad
        ? `Findings ledger:\n\n| ID | Severity | Finding | State |\n|---|---|---|---|\n| F1 | Major | Edge case: empty input is not handled (DEMO_CHANGE.md:3) | OPEN |\n| F2 | Minor | Missing note about the new behaviour | OPEN |\n\n**Verdict: CHANGES REQUIRED**\n`
        : `Findings ledger:\n\n| ID | Severity | Finding | State |\n|---|---|---|---|\n| F1 | Major | Edge case: empty input is not handled | FIXED |\n| F2 | Minor | Missing note | FIXED |\n\nNo new Critical issues.\n\n**Verdict: APPROVED FOR QA**\n`);
    fs.writeFileSync(file, doc);
    return result(bad ? 'Review found 2 issues: send it back to the Developer (round 2 only verifies the fixes).' : 'Review passed. Start QA when you want it.');
  }

  if (stage === 'seo') {
    say('Reading the diff and fetching the local page.', { name: 'Bash', input: { command: 'curl -s -i http://localhost:3000/' } }); await sleep(900);
    doc += `\n## STAGE 3B - SEO REVIEW (${today()})\n\n| Check | Result | Evidence |\n|---|---|---|\n| Canonical unchanged | PASS | layout.tsx:12 |\n| Robots / sitemap untouched | PASS | no diff |\n| Title and description present | PASS | page.tsx:8 |\n\nSEO VERDICT: SEO PASSED\n`;
    fs.writeFileSync(file, doc);
    return result('SEO check passed.');
  }

  if (stage === 'qa') {
    const ids = [...new Set([...(/QA TEST PLAN[\s\S]*?(?=\n#{1,3}\s|$)/i.exec(doc) || [''])[0].matchAll(/^\s*\|\s*(TC-\d+)\s*\|/gm)].map((m) => m[1]))];
    say(`Smoke check, then ${ids.length} cases in batches.`, { name: 'Bash', input: { command: 'curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/' } }); await sleep(900);
    let rows = '';
    for (const id of ids) { say(`Testing ${id} in the browser (desktop and mobile).`, { name: 'mcp__playwright__browser_snapshot', input: {} }); await sleep(500); rows += `| ${id} | PASS | desktop + mobile checked |\n`; }
    doc += `\n## STAGE 4 - QA RESULTS (run 1, ${today()})\n\n| Case | Result | Note |\n|---|---|---|\n${rows}\nPASS: ${ids.length} | FAIL: 0 | NOT RUN: 0 | MANUAL: 0\n\nQA VERDICT: QA PASSED\n`;
    fs.writeFileSync(file, doc);
    return result(`QA passed: ${ids.length} of ${ids.length} cases.`);
  }
  return result('Nothing to do for stage ' + stage);
}

function scopeDoc(text, project, projects) {
  return `# ${text.charAt(0).toUpperCase() + text.slice(1)}\n\nStatus: AWAITING APPROVAL\n\n## 1. Task Summary\n\n${text}\n\nAffected projects: ${projects.join(', ')}\n\n## 2. Problem and root cause\n\nDemo agent: a realistic analysis would trace the code path here.\n\n## 3. Options considered\n\n- A (chosen): smallest change in one file.\n- B: refactor the module (rejected: larger blast radius).\n\n## 4. Files to change\n\n| File | Why | What | Why minimal |\n|---|---|---|---|\n| DEMO_CHANGE.md | demo | one line | smallest possible |\n\n## 10. Validation plan\n\nRun the project checks listed in CLAUDE.md.\n\n## 11. QA TEST PLAN\n\n| ID | Steps | Expected | Priority |\n|---|---|---|---|\n| TC-01 | Open the page | It loads without errors | High |\n| TC-02 | Use the new behaviour | It works as described | High |\n| TC-03 | Check mobile width | Layout is intact | Medium |\n\n## 12. Open questions\n\nNone.\n\nSTAGE 1 STATUS: READY FOR APPROVAL\n`;
}

function result(text, isError) {
  out({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: !!isError, result: text, num_turns: 4, total_cost_usd: 0.0123,
    usage: { input_tokens: 4800, output_tokens: 720, cache_read_input_tokens: 16000, cache_creation_input_tokens: 0 } });
  process.exit(isError ? 1 : 0);
}

main().catch((e) => { say('Fake agent crashed: ' + e.message); result('crash', true); });
