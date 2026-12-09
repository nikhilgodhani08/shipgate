#!/usr/bin/env node
/*
 * Sends one small "activity" event to the ShipGate dashboard (http://127.0.0.1:4777).
 * Used for PostToolUse, SubagentStart and SubagentStop hooks.
 *
 * Privacy/safety: sends only the tool name and a SHORT summary (file name or first part of a command,
 * with token/password-like values masked). It never sends file contents or tool output.
 * Never blocks Claude: no output, always exit 0, gives up after 400 ms (dashboard not running = silent).
 */
const http = require('http');

const ROOT = String(process.env.SG_WORKSPACE_ROOT || '').replace(/\\/g, '/').replace(/\/+$/, '');
const PORT = Number(process.env.SG_DASHBOARD_PORT) || 4777;

const redact = (s) => String(s)
  .replace(/\b(bearer|basic)\s+\S+/gi, '$1 ***')
  .replace(/((?:authorization|token|password|passwd|secret|api[-_]?key|access[-_]?key)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi, '$1***')
  .replace(/(--?(?:password|passwd|token|secret|api-?key)\s+)\S+/gi, '$1***');
const rel = (p) => {
  const s = String(p || '').replace(/\\/g, '/');
  return ROOT && s.toLowerCase().startsWith(ROOT.toLowerCase() + '/') ? s.slice(ROOT.length + 1) : s;
};

function summarize(tool, ti) {
  ti = ti || {};
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit':
      return `${tool} ${rel(ti.file_path || ti.notebook_path)}`;
    case 'Bash': return `Bash: ${redact(String(ti.command || '').replace(/\s+/g, ' ').slice(0, 90))}`;
    case 'Grep': return `Grep: ${String(ti.pattern || '').slice(0, 50)}`;
    case 'Glob': return `Glob: ${String(ti.pattern || '').slice(0, 50)}`;
    case 'Task': case 'Agent': return `${tool}: ${String(ti.description || ti.subagent_type || '').slice(0, 60)}`;
    default: return tool || '';
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  const done = () => process.exit(0);
  try {
    const i = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const cwd = String(i.cwd || '').replace(/\\/g, '/');
    if (!(cwd.toLowerCase() === ROOT.toLowerCase() || cwd.toLowerCase().startsWith(ROOT.toLowerCase() + '/'))) return done();
    if (process.env.SG_DASHBOARD_DEBUG) { // diagnostics only: field NAMES, never contents
      try {
        require('fs').appendFileSync(require('path').join(require('os').homedir(), '.claude', 'dashboard-debug.log'),
          JSON.stringify({ t: new Date().toISOString(), event: i.hook_event_name, tool: i.tool_name || null, agent_type: i.agent_type || null, agent_id: i.agent_id || null, keys: Object.keys(i) }) + '\n');
      } catch (e) { /* ignore */ }
    }
    const body = JSON.stringify({
      event: i.hook_event_name, session: i.session_id, cwd,
      tool: i.tool_name || null,
      agentType: i.agent_type || null, agentId: i.agent_id || null,
      summary: summarize(i.tool_name, i.tool_input),
      runTask: process.env.SG_RUN_TASK || null, runStage: process.env.SG_RUN_STAGE || null, // set only for dashboard runs
    });
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/event', method: 'POST', timeout: 400,
      headers: { 'Content-Type': 'application/json', 'X-WF-UI': '1', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', done); });
    req.on('error', done);
    req.on('timeout', () => { req.destroy(); done(); });
    req.end(body);
    setTimeout(done, 600);
  } catch (e) { done(); }
});
