'use strict';
// Runs every test/*.test.js with Node's test runner. Lists the files itself because cmd.exe (npm on Windows) does not expand
// globs and Node 18/20 cannot expand them either.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(dir, f));
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
