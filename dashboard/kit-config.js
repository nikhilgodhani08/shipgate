'use strict';
/*
 * ShipGate configuration: <workspace root>/shipgate.config.json
 *
 *   { "name": "My Workflow",
 *     "projects": [ { "name": "web", "preset": "nextjs", ... }, { "name": "api", "preset": "express-api" } ],
 *     "secretFiles": ["*.pem"] }
 *
 * A project may set: preset, stack, checks{lint,format,build,test}, avoidBuild (reason text), neverRun[],
 * secretFiles[], qa ("browser" | "manual" | "none"), seo (true/false), agentRules[], link[], copyFiles[].
 * Anything not set comes from the preset (node, nextjs, express-api, python, android, generic).
 */
const fs = require('fs');
const path = require('path');

const CONFIG_NAME = 'shipgate.config.json';
const PRESET_DIR = path.join(__dirname, '..', 'presets');
const toPosix = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');

function loadPreset(name) {
  const f = path.join(PRESET_DIR, `${String(name || 'generic').replace(/[^\w-]/g, '')}.json`);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return JSON.parse(fs.readFileSync(path.join(PRESET_DIR, 'generic.json'), 'utf8')); }
}
const listPresets = () => { try { return fs.readdirSync(PRESET_DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')); } catch (e) { return ['generic']; } };

// Walk up from a folder until a shipgate.config.json is found.
function findRoot(start) {
  let d = path.resolve(start || process.cwd());
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(d, CONFIG_NAME))) return toPosix(d);
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return null;
}

function normalizeProject(raw) {
  const base = loadPreset(raw.preset);
  const p = { ...base, ...raw };
  p.checks = { lint: null, format: null, build: null, test: null, ...(base.checks || {}), ...(raw.checks || {}) };
  p.name = String(raw.name || '').trim();
  p.path = p.name; // a project is a direct subfolder of the workspace root, named like the project
  p.qa = ['browser', 'manual', 'none'].includes(p.qa) ? p.qa : 'browser';
  p.seo = !!p.seo;
  for (const k of ['neverRun', 'secretFiles', 'agentRules', 'link', 'copyFiles']) p[k] = Array.isArray(p[k]) ? p[k].map(String) : [];
  if (!('link' in raw) && !('link' in base)) p.link = ['node_modules'];
  if (!('copyFiles' in raw) && !('copyFiles' in base)) p.copyFiles = ['.env', '.env.*'];
  p.avoidBuild = p.avoidBuild ? String(p.avoidBuild) : '';
  return p;
}

function load(root) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf8').replace(/^﻿/, '')); } catch (e) { raw = {}; }
  const projects = (Array.isArray(raw.projects) ? raw.projects : []).filter((p) => p && p.name && /^[\w.-]+$/.test(p.name)).map(normalizeProject);
  const secretFiles = Array.isArray(raw.secretFiles) ? raw.secretFiles.map(String) : [];
  return { name: String(raw.name || 'ShipGate'), root: toPosix(root), projects, secretFiles };
}

// "*.jks" -> /(^|\/)[^/]*\.jks$/i  (matched against the file's base name)
const globToRe = (g) => new RegExp('^' + String(g).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
const secretMatchers = (cfg) => [...cfg.secretFiles, ...cfg.projects.flatMap((p) => p.secretFiles)].map(globToRe);

// "npm run lint" -> run it in another folder:  npm --prefix <path> run lint ;  "./gradlew x" -> ./gradlew -p <path> x
function inFolder(cmd, p) {
  let m;
  if ((m = /^npm run (\S+)$/.exec(cmd))) return [`npm --prefix ${p} run ${m[1]}`];
  if (/^npm test$/.test(cmd)) return [`npm --prefix ${p} test`];
  if ((m = /^(\.\/gradlew|gradlew\.bat|gradlew) (.+)$/.exec(cmd))) return ['./gradlew', 'gradlew.bat', 'gradlew'].map((g) => `${g} -p ${p} ${m[2]}`);
  return [];
}
const here = (cmd) => { const m = /^(\.\/gradlew|gradlew\.bat|gradlew) (.+)$/.exec(cmd); return m ? ['./gradlew', 'gradlew.bat', 'gradlew'].map((g) => `${g} ${m[2]}`) : [cmd]; };
const STAGE_CHECKS = { implement: ['lint', 'format', 'build', 'test'], review: ['lint'], qa: ['lint', 'build', 'test'] };
// Bash allow-rules for the check commands of one project in one stage. folder = null: the run's own folder; else an absolute path.
function checkTools(project, stage, folder) {
  const out = [];
  for (const k of STAGE_CHECKS[stage] || []) {
    const cmd = project.checks[k]; if (!cmd) continue;
    for (const c of (folder ? inFolder(cmd, folder) : here(cmd))) out.push(`Bash(${c}:*)`);
  }
  return out;
}

function projectTable(cfg) {
  if (!cfg.projects.length) return '(no projects configured: edit shipgate.config.json)';
  return cfg.projects.map((p) => {
    const c = Object.entries(p.checks).filter(([, v]) => v).map(([k, v]) => `${k}: \`${v}\``).join(', ') || 'no check commands configured';
    const bits = [p.stack, c, p.qa === 'browser' ? 'QA: real browser' : p.qa === 'manual' ? 'QA: tested by hand (no agent run)' : 'QA: none', p.seo ? 'SEO check: on' : '', p.avoidBuild ? `do not run the build unattended (${p.avoidBuild})` : '', p.neverRun.length ? `never run: ${p.neverRun.join(', ')}` : ''].filter(Boolean);
    return `- **${p.name}**: ${bits.join('; ')}.`;
  }).join('\n');
}

// {{ROOT}} and friends in the Claude command / agent templates
function render(text, cfg) {
  const names = cfg.projects.map((p) => p.name);
  return String(text)
    .replace(/\{\{ROOT\}\}/g, cfg.root)
    .replace(/\{\{NAME\}\}/g, cfg.name)
    .replace(/\{\{PROJECT_TABLE\}\}/g, () => projectTable(cfg))
    .replace(/\{\{PROJECTS\}\}/g, names.join(', ') || '(none configured)')
    .replace(/\{\{PROJECTS_OR\}\}/g, names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1] : names[0] || 'the project');
}

module.exports = { CONFIG_NAME, load, findRoot, normalizeProject, loadPreset, listPresets, globToRe, secretMatchers, checkTools, inFolder, render, toPosix };
