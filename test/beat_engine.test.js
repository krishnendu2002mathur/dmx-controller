// Compiles and runs the ESP32 beat renderer on this computer. Run: node --test test/beat_engine.test.js
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cxx = ['clang++', 'g++'].find((c) => spawnSync(c, ['--version']).status === 0);
test('ESP32 beat renderer: trippy look, build-up, drop, blackout, beat clock', { skip: !cxx && 'needs a C++ compiler' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmx-')), exe = path.join(dir, 'beat');
  try {
    const built = spawnSync(cxx, ['-std=c++17', '-Wall', '-Werror', '-Wno-unused-function', '-fsanitize=undefined', '-o', exe, path.join(__dirname, 'beat_engine_test.cpp')], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const run = spawnSync(exe, { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stderr, '');
  } finally { fs.rmSync(dir, { recursive: true }); }
});
