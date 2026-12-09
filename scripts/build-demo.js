'use strict';
// Builds the static GitHub Pages demo into site/dist: the real dashboard page + the in-browser simulator + captured data.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const dist = path.join(root, 'site', 'dist');
fs.mkdirSync(dist, { recursive: true });
let html = fs.readFileSync(path.join(root, 'dashboard', 'public', 'index.html'), 'utf8');
const data = fs.readFileSync(path.join(root, 'site', 'mock-data.json'), 'utf8');
const mock = fs.readFileSync(path.join(root, 'site', 'mock.js'), 'utf8');
const inject = `<script>window.__SG_MOCK__ = ${data.replace(/</g, '\\u003c')};</script>\n<script>${mock}</script>\n`;
if (!html.includes('<script>')) throw new Error('index.html has no <script> tag');
html = html.replace('<script>', () => inject + '<script>');
fs.writeFileSync(path.join(dist, 'index.html'), html);
fs.writeFileSync(path.join(dist, '.nojekyll'), '');
console.log('Built site/dist/index.html (' + Math.round(html.length / 1024) + ' KB)');
