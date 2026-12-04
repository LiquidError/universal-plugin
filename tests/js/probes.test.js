'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

test('probe() slots follow declaration order and are written per frame', () => {
  const h = new Host();
  h.compile(`const a = probe("a"); const b = probe("b");
    let n = 0;
    function process(i, o) { n++; a.value = 0.25; b.value = n; }`);
  h.render(64);
  assert.equal(h.probes[0], 0.25);
  assert.equal(h.probes[1], 64);
  // a re-save restarts the numbering, like param()
  h.compile(`const only = probe("only"); function process(i, o) { only.value = 7; }`);
  h.render(1);
  assert.equal(h.probes[0], 7);
});

test('probe(name, n) is a named view over n slots, shared with the UI realm', () => {
  const h = new Host();
  h.compile(`const one = probe("one"); const many = probe("many", 3); const after = probe("after");
    function process(i, o) { many.values[0] = 1; many.values[2] = 3; after.value = 9; }`);
  h.render(1);
  assert.deepEqual(Array.from(h.probes.subarray(0, 5)), [0, 1, 0, 3, 9]);
});

test('too many probes is a compile error', () => {
  const h = new Host();
  let src = '';
  for (let i = 0; i < 65537; i++) src += `probe("p${i}");\n`;
  assert.throws(() => h.compile(src + 'function process(i, o) {}'), /too many probe slots/);
});
