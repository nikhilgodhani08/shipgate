'use strict';
/*
 * Command policy for automated runs (used when the dashboard answers Claude's permission prompts).
 * classify(command) -> { decision: 'allow' | 'ask' | 'deny', reason, key }
 *   allow: harmless, just run it (no popup)
 *   ask:   important: the dashboard shows a popup and the owner decides
 *   deny:  never allowed in an automated run (the agent is told why)
 * A command made of several parts (a && b | c ; d) is judged part by part: the strictest part wins.
 * `key` is a short normalised form (for example "npm run build") used to remember "allow for this run".
 */
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i;

const DENY = [
  [/^(sudo|su|doas)\b/i, 'Elevated commands are never allowed.'],
  [/^(rm|del|erase|rmdir|rd|shred)\b/i, 'Deleting files is never allowed in an automated run.'],
  [/^(Remove-Item|Format-Volume|Clear-Disk|Stop-Computer|Restart-Computer)\b/i, 'This command is never allowed.'],
  [/^(shutdown|reboot|halt|poweroff|format|mkfs|diskpart)\b/i, 'This command is never allowed.'],
  [/^git\s+(push|commit|add|reset|checkout|switch|clean|stash|rebase|merge|pull|apply|restore|rm|mv|cherry-pick|revert|am|tag)\b/i, 'Changing git history or the working tree is never allowed. Only read-only git commands (status, diff, log, show) are.'],
  [/^(chmod|chown|icacls|takeown)\b/i, 'Changing permissions is never allowed.'],
  [/^(reg|regedit|netsh|sc|schtasks|setx)\b/i, 'Changing system settings is never allowed.'],
];
const ASK = [
  [/^(npm|yarn|pnpm)\s+(?:(?:--prefix|-C|--cwd)[ =]\S+\s+)?(?:run\s+)?(build|build:\w+|start|start:\w+|dev|serve|preview)\b/i, 'Builds or starts the app.'],
  [/^(next|nuxt|vite|nodemon|pm2)\s+(build|start|dev|serve|preview)\b/i, 'Builds or starts the app.'],
  [/^(npm|yarn|pnpm)\s+(?:(?:--prefix|-C|--cwd)[ =]\S+\s+)?(install|i|ci|add|remove|rm|uninstall|update|up|upgrade|dedupe|link|audit\s+fix|version|publish)\b/i, 'Changes installed packages.'],
  [/^(npx|pnpm\s+dlx|yarn\s+dlx|bunx)\b/i, 'Downloads and runs a package.'],
  [/^(npm|yarn|pnpm)\s+(?:(?:--prefix|-C|--cwd)[ =]\S+\s+)?run\s+(truncate|migrate\S*|seed\S*|cleanup|sync-seo|db:\S+)\b/i, 'Changes database data or URLs.'],
  [/\b(knex|sequelize(-cli)?)\b[^|;&]*\b(migrate|seed|db:)/i, 'Runs a database migration or seed.'],
  [/^(kill|killall|pkill|taskkill|Stop-Process)\b/i, 'Stops a running process.'],
  [/^(docker|docker-compose|podman|kubectl)\b/i, 'Controls containers.'],
  [/^(node|python3?|py|ruby|php|bash|sh|powershell|pwsh|cmd)\b(?!\s+(-v|--version|-e\b|-p\b))/i, 'Runs a script or shell.'],
  [/^(start|explorer|open|xdg-open)\b/i, 'Opens a program or window.'],
  [/^(mv|move|cp|copy|xcopy|robocopy|ren|rename|touch|mkdir|md|tee|truncate|dd|ln)\b/i, 'Creates or changes files.'],
];
const SECRET = /(?:^|[\s"'\\/=<>])\.env(\.[\w.-]+)?(?=$|[\s"'|&;<>)])|\.(pem|key|jks|keystore|p12|pfx)(?=$|[\s"'|&;<>)])|(?:^|[\s"'\\/=<>])(?:keystore|signing|local)\.properties(?=$|[\s"'|&;<>)])/i;

// split on && || ; | and newlines, ignoring separators inside quotes
function parts(cmd) {
  const out = []; let cur = '', q = null;
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q && s[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; cur += c; continue; }
    if (c === '\n' || c === ';' || (c === '&' && s[i + 1] === '&') || (c === '|' && s[i + 1] === '|') || c === '|' || (c === '&' && s[i + 1] !== '>' && s[i - 1] !== '>' && s[i - 1] !== '&')) {
      if ((c === '&' || c === '|') && s[i + 1] === c) i++;
      if (cur.trim()) out.push(cur.trim());
      cur = ''; continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const clean = (p) => p.replace(/^\(+/, '').replace(/^(?:[A-Za-z_][\w]*=\S*\s+)+/, '').replace(/^(?:cmd\s*\/c\s+|call\s+)/i, '').trim();
const keyOf = (p) => p.split(/\s+/).slice(0, 3).join(' ').toLowerCase();

function classifyPart(raw, securityOff) {
  const p = clean(raw);
  if (!p) return { decision: 'allow' };
  if (!securityOff && SECRET.test(p)) return { decision: 'deny', reason: 'Secret files (.env, keys) must never be read.' };
  for (const [re, why] of DENY) if (re.test(p)) return { decision: 'deny', reason: why };
  if (/^(curl|wget|Invoke-WebRequest|iwr|irm|Invoke-RestMethod)\b/i.test(p)) {
    const hosts = [...p.matchAll(/https?:\/\/([^\s/:"'?#]+|\[[^\]]+\])/gi)].map((m) => m[1]);
    const ext = hosts.filter((h) => !LOCAL.test(h));
    if (ext.length) return { decision: 'deny', reason: `Only local URLs may be requested (not ${ext[0]}). Never touch production.` };
    if (/\s-X\s*(DELETE|PUT|PATCH)\b/i.test(p)) return { decision: 'ask', reason: 'Sends a DELETE/PUT/PATCH request that may change data.', key: keyOf(p) };
    return { decision: 'allow' };
  }
  for (const [re, why] of ASK) if (re.test(p)) return { decision: 'ask', reason: why, key: keyOf(p) };
  return { decision: 'allow' };
}

function classify(command, approvedKeys, securityOff) {
  const list = parts(command);
  if (!list.length) return { decision: 'allow' };
  let ask = null;
  for (const seg of list) {
    const r = classifyPart(seg, securityOff);
    if (r.decision === 'deny') return { decision: 'deny', reason: r.reason };
    if (r.decision === 'ask' && !(approvedKeys && approvedKeys.has(r.key))) ask = ask || r;
  }
  return ask ? { decision: 'ask', reason: ask.reason, key: ask.key } : { decision: 'allow' };
}

module.exports = { classify, parts, classifyPart };
