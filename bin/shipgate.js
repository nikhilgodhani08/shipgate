#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const kit = require('../dashboard/kit-config');
const setup = require('../lib/setup');

const pkg = require('../package.json');
const KIT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : undefined;
const rest = cmd ? argv.slice(1) : argv;
const opt = (name) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : null; };
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && !['--help'].includes(rest[i - 1])));

const HELP = `ShipGate ${pkg.version}: an approval-gated workflow for AI coding agents.

Usage: shipgate [command] [folder]

  (no command)      the easy way: set everything up, start the dashboard and open it in your browser

  init [folder]     set up a workspace: config file, docs, CLAUDE.md, Claude commands, agents and hooks
  start [folder]    open the dashboard (default http://localhost:4777; --port N to change)
  doctor [folder]   check the Claude CLI, hooks, commands and run a tiny read-only test
  pause [folder]    switch the approval gate off for a quick manual fix (secret protection stays on)
  resume [folder]   switch the gate back on
  demo [folder]     start a sample workspace driven by a fake agent: no Claude account, no cost
  version

A "workspace" is a folder that contains your project folders and a shipgate.config.json.`;

function workspace(arg) {
  const root = kit.findRoot(arg ? path.resolve(arg) : process.cwd());
  if (!root) { console.error(`No ${kit.CONFIG_NAME} found here or in a parent folder. Run "shipgate init" in your workspace folder first.`); process.exit(1); }
  return root;
}
const run = (file, root, extra, stdio) => spawn(process.execPath, [file], { stdio: stdio || 'inherit', env: { ...process.env, SG_WORKSPACE_ROOT: root, ...extra } });

switch (cmd) {
  case 'init': setup.init(positional()[0], { name: opt('name') || undefined, skipClaude: rest.includes('--no-claude') }); break;
  case 'start': {
    const root = workspace(positional()[0]);
    const extra = opt('port') ? { SG_DASHBOARD_PORT: opt('port') } : {};
    run(path.join(KIT, 'dashboard', 'server.js'), root, extra).on('exit', (c) => process.exit(c || 0));
    break;
  }
  case 'doctor': {
    const root = workspace(positional()[0]);
    run(path.join(KIT, 'dashboard', 'diagnose.js'), root, {}).on('exit', (c) => process.exit(c || 0));
    break;
  }
  case 'pause': setup.pause(workspace(positional()[0])); break;
  case 'resume': setup.resume(workspace(positional()[0])); break;
  case 'demo': {
    const { root } = setup.demoWorkspace(positional()[0] || undefined);
    console.log('Starting the dashboard with the fake agent. Click "New task", describe anything, approve the scope and watch the stages run.\n');
    run(path.join(KIT, 'dashboard', 'server.js'), root, { SG_NO_SYNC: '1', SG_DASHBOARD_PORT: opt('port') || process.env.SG_DASHBOARD_PORT || '4777' }).on('exit', (c) => process.exit(c || 0));
    break;
  }
  case 'version': case '--version': case '-v': console.log(pkg.version); break;
  case undefined: case 'open': {
    // One command does everything: prepare a workspace (default ~/ShipGate), install the hook, start the dashboard, open the browser.
    const os = require('os');
    const root = kit.findRoot(process.cwd()) || setup.ensure(process.env.SG_WORKSPACE_ROOT || path.join(os.homedir(), 'ShipGate'), console.log);
    setup.ensure(root);
    const port = opt('port') || process.env.SG_DASHBOARD_PORT || '4777';
    console.log(`ShipGate is starting. Workspace: ${root}\nOpening http://localhost:${port} ...`);
    if (!rest.includes('--no-open')) {
      const url = `http://localhost:${port}`;
      setTimeout(() => { try { if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref(); else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref(); } catch (e) { /* the URL is printed anyway */ } }, 1200);
    }
    run(path.join(KIT, 'dashboard', 'server.js'), root, { SG_DASHBOARD_PORT: port }).on('exit', (c) => process.exit(c || 0));
    break;
  }
  default: console.log(HELP); process.exit(cmd === 'help' || cmd === '--help' ? 0 : 1);
}
