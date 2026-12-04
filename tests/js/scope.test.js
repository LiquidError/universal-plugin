'use strict';
// x.scope(): the last two seconds of a signal as min/max bins in a probe, for addScopes().
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

test('scope() returns the signal and fills its probe with min/max bins as the frames go by', () => {
  const h = new Host();
  h.compile(`let n = 0;
    const ramp = signal(() => n++).scope("ramp");     // 0, 1, 2, … one per frame
    const s = ramp;
    function process(i, o) {}`);
  h.render(512);                                      // 512 frames: a few bins at 320 frames per bin (2 s / 300 bins)
  const v = h.probes;
  const bins = v[0];
  assert.equal(bins, 1, 'one full bin of 320 frames after 512 frames');
  assert.equal(v[1], 0, 'first bin min');
  assert.equal(v[2], 319, 'first bin max');
  for (let b = 0; b < 400; b++) h.render(512);        // ~4 s: the ring wraps and keeps the latest two seconds
  assert.ok(v[0] >= 0 && v[0] < 300, 'newest-bin index stays in range');
  const newest = (v[0] + 299) % 300;
  assert.ok(v[2 + 2 * newest] > 150000, 'the newest bin holds recent frames');
});

test('a scoped signal is read every frame even if process() never does; scopes reset per save', () => {
  const h = new Host();
  h.compile(`let ticks = 0; signal(() => ++ticks).scope(); const t = probe("ticks");
    function process(i, o) { t.value = ticks; }`);
  h.render(64);
  assert.equal(h.probes[601], 63, 'read once per frame, after process() (probe slot after the 601-slot scope)');
  h.compile(`const p = probe("only"); function process(i, o) { p.value = 1; }`);   // no scopes now
  h.render(1);
  assert.equal(h.probes[0], 1, 'the scope probe slots were released');
});

test('oscilloscope(): captures start at a rising crossing of the mean, so consecutive captures line up', () => {
  const h = new Host();
  h.compile(`const tone = signal(1000).sine().oscilloscope("tone"); function process(i, o) {}`);
  const caps = [];
  let last = 0;
  for (let b = 0; b < 40; b++) {                  // 40 blocks ≈ 0.43 s
    h.render(512);
    if (h.probes[0] !== last) { last = h.probes[0]; caps.push(Array.from(h.probes.subarray(2, 2 + 512))); }
  }
  assert.ok(caps.length >= 10, 'about 60 captures a second: ' + caps.length);
  const c = caps[caps.length - 1];
  assert.ok(Math.abs(c[0]) < 0.15 && c[1] > c[0], 'a capture starts near the mean, going up');
  assert.ok(Math.max(...c) > 0.95 && Math.min(...c) < -0.95, 'a 1 kHz sine fills the window');
  const d = caps[caps.length - 2];
  let diff = 0; for (let i = 0; i < 100; i++) diff = Math.max(diff, Math.abs(c[i] - d[i]));
  assert.ok(diff < 0.1, 'the picture is steady: consecutive captures differ by ' + diff.toFixed(3));
});

test('oscilloscope() of a signal that never crosses still captures (free-run), and returns the signal', () => {
  const h = new Host();
  h.compile(`const dc = signal(0.7).oscilloscope(); const same = dc; function process(i, o) {}`);
  for (let b = 0; b < 20; b++) h.render(512);      // 0.2 s > the 0.1 s free-run gap
  assert.ok(h.probes[0] >= 1, 'captured without a crossing');
  assert.ok(Math.abs(h.probes[2] - 0.7) < 1e-6);
});
