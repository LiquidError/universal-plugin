'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WRAP_PREFIX, WRAP_SUFFIX, ROOT } = require('./host');

// Decode a C string literal body ("..." without the quotes) — enough for \n, \t, \\, \".
function decodeC(lit) {
  return lit.replace(/\\(n|t|\\|")/g, (_, c) => ({ n: '\n', t: '\t', '\\': '\\', '"': '"' }[c]));
}

test('wrapper strings in host.js match JSEngine.h', () => {
  const header = fs.readFileSync(path.join(ROOT, 'Extension', 'Sources', 'JSEngine.h'), 'utf8');
  const prefix = header.match(/#define JSE_WRAP_PREFIX "((?:[^"\\]|\\.)*)"/);
  const suffix = header.match(/#define JSE_WRAP_SUFFIX "((?:[^"\\]|\\.)*)"/);
  assert.ok(prefix && suffix, 'both #defines present in JSEngine.h');
  assert.equal(decodeC(prefix[1]), WRAP_PREFIX);
  assert.equal(decodeC(suffix[1]), WRAP_SUFFIX);
});
