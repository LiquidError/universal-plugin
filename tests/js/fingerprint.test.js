'use strict';
// The library fingerprint: the C implementation (UPFingerprint.c, through `uprender
// --fingerprint`, built by tests/run.sh) must agree with the Node one, and both must follow
// the rules in UPFingerprint.h.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fingerprint } = require('./fingerprint');
const { ROOT } = require('./host');

const UPRENDER = path.join(ROOT, 'build', process.platform === 'win32' ? 'uprender.exe' : 'uprender');
const haveC = fs.existsSync(UPRENDER);
const c = (dir) => execFileSync(UPRENDER, ['--fingerprint', dir], { encoding: 'utf8' }).trim();

function folder(files, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upfp-'))) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const BASE = {
  'library.js': '// a library\nclass A {}\n',
  'new-sound.js': '// {{name}}\n',
  'examples/01-a.js': '// A\n',
  'examples/sub/x.wav': Buffer.from([0x52, 0x49, 0x46, 0x46, 0x0d, 0x0a, 0x00]),
  'name.txt': 'Mine\n',
};

test('the C fingerprint matches the Node one', { skip: !haveC && 'build/uprender not built (tests/run.sh builds it)' }, () => {
  const dir = folder(BASE);
  assert.equal(c(dir), fingerprint(dir));
  const def = path.join(ROOT, 'Extension', 'Resources', 'default-library');
  assert.equal(c(def), fingerprint(def));
});

test('a folder whose path is not ASCII', { skip: !haveC && 'build/uprender not built (tests/run.sh builds it)' }, () => {
  // Written in place, not copied: copied with fs.cpSync, this failed on GitHub's Windows runner (Node 22)
  // but not locally (Node 25). On the same runner uprender read a folder like it made with mkdirSync
  // (uprender.test.js). The cause wasn't found.
  const dir = folder(BASE, path.join(folder({}), 'Jos\u00e9 \u65e5\u672c'));
  assert.ok(fs.existsSync(path.join(dir, 'examples', 'sub', 'x.wav')));
  assert.equal(c(dir), fingerprint(dir));
});

test('name.txt, origin.txt and hidden files are not part of a version', () => {
  const a = fingerprint(folder(BASE));
  assert.equal(fingerprint(folder({ ...BASE, 'name.txt': 'Renamed\n' })), a);
  assert.equal(fingerprint(folder({ ...BASE, 'origin.txt': 'from Nina\n', '.DS_Store': 'x', 'examples/.DS_Store': 'y' })), a);
});

test('starters, examples and line endings: what counts', () => {
  const a = fingerprint(folder(BASE));
  assert.notEqual(fingerprint(folder({ ...BASE, 'new-sound.js': '// {{name}}!\n' })), a);
  assert.notEqual(fingerprint(folder({ ...BASE, 'examples/02-b.js': '// B\n' })), a);
  assert.equal(fingerprint(folder({ ...BASE, 'library.js': '// a library\r\nclass A {}\r\n' })), a);
  // a binary file is hashed as it is: its CR LF is not text
  assert.notEqual(fingerprint(folder({ ...BASE, 'examples/sub/x.wav': Buffer.from([0x52, 0x49, 0x46, 0x46, 0x0a, 0x00]) })), a);
});

test('a name.txt below the top counts (only the top one is skipped)', () => {
  const a = fingerprint(folder(BASE));
  assert.notEqual(fingerprint(folder({ ...BASE, 'examples/name.txt': 'x' })), a);
});
