#!/usr/bin/env node
/*
 * Tiny MCP server (stdio, no dependencies) that gives the QA agent ONE tool: ask_user.
 * The tool shows a question on the workflow dashboard and WAITS until the owner types the answer
 * (for example the OTP that was just sent to the dummy phone). The browser session stays open meanwhile.
 * Environment: WF_URL (dashboard, e.g. http://127.0.0.1:4777), WF_TASK, WF_RUN, WF_WAIT_MIN (default 30).
 */
const http = require('http');
const URL_BASE = process.env.WF_URL || 'http://127.0.0.1:4777';
const TASK = process.env.WF_TASK || '';
const RUN = process.env.WF_RUN || '';
const WAIT_MS = Math.max(1, Number(process.env.WF_WAIT_MIN) || 30) * 60000;

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const u = new URL(path, URL_BASE);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: { 'Content-Type': 'application/json', 'X-WF-UI': '1', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(new Error('Bad reply from dashboard')); } });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('Dashboard timeout')));
    if (data) req.write(data);
    req.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askUser(args) {
  const question = String(args.question || '').trim().slice(0, 600);
  if (question.length < 3) return { isError: true, text: 'Give a clear question.' };
  let r;
  try { r = await call('POST', '/api/qa/ask', { taskId: TASK, runId: RUN, question, kind: String(args.kind || 'text').slice(0, 20) }); }
  catch (e) { return { isError: true, text: 'Cannot reach the dashboard (' + e.message + '). Mark the dependent cases NOT RUN (NEEDS DATA) and continue.' }; }
  if (!r.id) return { isError: true, text: (r.error || 'The dashboard refused the question') + '. Mark the dependent cases NOT RUN (NEEDS DATA) and continue.' };
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    await sleep(2000);
    let a;
    try { a = await call('GET', '/api/qa/answer?id=' + encodeURIComponent(r.id)); } catch (e) { continue; }
    if (a.state === 'answered') return { text: 'ANSWER FROM OWNER: ' + a.answer };
    if (a.state === 'skipped') return { text: 'SKIPPED: the owner cannot provide this. Mark the cases that need it NOT RUN (NEEDS DATA: ' + question.slice(0, 80) + ') and continue with the other cases.' };
    if (a.state === 'gone') break;
  }
  return { text: 'NO ANSWER within ' + Math.round(WAIT_MS / 60000) + ' minutes. Mark the cases that need it NOT RUN (NEEDS DATA) and continue with the other cases.' };
}

// Permission prompt tool: Claude calls it when it wants to run something that is not pre-approved (--permission-prompt-tool).
async function approve(args) {
  const allow = (input) => ({ text: JSON.stringify({ behavior: 'allow', updatedInput: input || {} }) });
  const deny = (msg) => ({ text: JSON.stringify({ behavior: 'deny', message: msg }) });
  const input = args.input || {};
  let r;
  try { r = await call('POST', '/api/qa/perm', { taskId: TASK, runId: RUN, tool: String(args.tool_name || ''), input }); }
  catch (e) { return deny('Cannot reach the dashboard to ask the owner (' + e.message + '). Do not retry this command; mark the cases that need it NOT RUN.'); }
  if (r.decision === 'allow') return allow(input);
  if (r.decision === 'deny') return deny((r.reason || 'Not allowed') + ' Do not retry it. Continue with the cases that do not need it.');
  if (r.decision !== 'ask' || !r.id) return deny((r.error || 'The dashboard refused') + '. Do not retry this command.');
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    await sleep(1500);
    let a;
    try { a = await call('GET', '/api/qa/answer?id=' + encodeURIComponent(r.id)); } catch (e) { continue; }
    if (a.state === 'answered') return allow(input);
    if (a.state === 'skipped') return deny('The owner said NO to this command. Do not retry it. Mark the cases that need it NOT RUN (owner declined: ' + String(input.command || '').slice(0, 80) + ') and continue with the other cases.');
    if (a.state === 'gone') break;
  }
  return deny('The owner did not answer within ' + Math.round(WAIT_MS / 60000) + ' minutes. Do not retry. Mark the cases that need it NOT RUN and continue.');
}
const APPROVE_TOOL = {
  name: 'approve',
  description: 'Internal permission prompt tool of the workflow dashboard. Not for direct use.',
  inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
};
const TOOL = {
  name: 'ask_user',
  description: 'Ask the owner for a value you need in the middle of testing (for example the OTP that was just sent to the dummy phone, a missing login, or a yes/no). The question appears on the workflow dashboard and this call WAITS until the owner answers, so the browser session stays open. Ask only when you truly cannot continue without it, ask for everything you need in ONE question, and never ask again for something already answered. Never ask for real customer data or passwords of real accounts.',
  inputSchema: { type: 'object', properties: {
    question: { type: 'string', description: 'Exactly what you need, and why (include the phone number or page the value belongs to).' },
    kind: { type: 'string', enum: ['otp', 'phone', 'login', 'text', 'confirm'], description: 'Type of value.' },
  }, required: ['question'] },
};

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch (e) { continue; }
    handle(m);
  }
});
process.stdin.on('end', () => process.exit(0));
async function handle(m) {
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'wfask', version: '1.0.0' } } });
  }
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [TOOL, APPROVE_TOOL] } });
  if (m.method === 'tools/call') {
    if (!m.params || !['ask_user', 'approve'].includes(m.params.name)) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } });
    const r = m.params.name === 'approve' ? await approve(m.params.arguments || {}) : await askUser(m.params.arguments || {});
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: r.text }], isError: !!r.isError } });
  }
  if (m.id !== undefined && m.method) return send({ jsonrpc: '2.0', id: m.id, result: {} }); // ping etc.
  return undefined;
}
