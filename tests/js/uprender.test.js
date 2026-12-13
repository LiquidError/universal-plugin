'use strict';
// What uprender does with its own arguments, where it matters beyond one patch (tests/dsp has the rest).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT } = require('./host');

const UPRENDER = path.join(ROOT, 'build', process.platform === 'win32' ? 'uprender.exe' : 'uprender');
const skip = !fs.existsSync(UPRENDER) && 'build/uprender not built (tests/run.sh builds it)';
const run = (...args) => spawnSync(UPRENDER, [...args, '--library', 'none'], { cwd: ROOT, encoding: 'utf8' });

function patch(dir, code) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uprender-')), dir, 'patch.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, code);
  return file;
}

test('files and folders whose path is not ASCII', { skip }, () => {
  const file = patch('Jos\u00e9 \u65e5\u672c', `const p = probe('n'); function process() { p.value = media.files.length; }`);
  const out = path.join(path.dirname(file), '\u00e9.wav');
  const r = run(file, '--blocks', '3', '--media', path.dirname(file), '--expect-probe', '0:1:1', '--wav', out);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(out));
});

// The DAW's transport exists in the Windows engine only.
const skipTransport = skip || (process.platform !== 'win32' && 'Windows only');

test('--transport takes the two documented forms and nothing else', { skip: skipTransport }, () => {
  const file = patch('', 'function process() {}');
  const status = (spec) => run(file, '--blocks', '1', '--transport', spec).status;
  for (const good of ['0:0:120:0', '0:1:120.5:-2', '0:1:120:0:1:5']) assert.equal(status(good), 0, good);
  for (const bad of ['0:2:120:0', '0:1:120', '0:1:120:0:1', '0:1:120:0:', '0:1:120:0:1:5:6', '0:1:120:0x', '0:1:120:0:1:5x']) assert.equal(status(bad), 3, bad);
});

test('the simulated playhead stays in its loop, however short', { skip: skipTransport }, () => {
  const file = patch('', `const p = probe('at'); function process() { p.value = __transport[3]; }`);
  // Blocks of a second at 120 BPM: two quarter notes each.
  const at = (spec, blocks, want) => {
    const r = run(file, '--sr', '4800', '--frames', '4800', '--blocks', String(blocks), '--transport', spec, '--expect-probe', `0:${want}:${want}`);
    assert.equal(r.status, 0, `${spec}, ${blocks} blocks: ${r.stderr}`);
  };
  at('0:1:120:0.75:0:1', 2, 0.75);
  at('0:1:120:0.75:0:1', 5, 0.75);
  at('0:1:120:3.5:3:4.5', 2, 4);      // 5.5: one past the end at 4.5
  at('0:1:120:0:0:4', 3, 0);
  at('0:1:120:5:0:4', 2, 7);          // it was past the loop already
  at('0:1:120:-1:0:0', 2, 1);         // a count-in, no loop
  at('0:1:120:0:4:2', 2, 2);          // a loop that ends before it starts is no loop
});
