'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

// Run a patch for n blocks and gather the largest |sample| per channel after `skip` blocks.
function peaks(h, n, skip = 0) {
  const p = [0, 0];
  for (let b = 0; b < n; b++) {
    const out = h.render();
    if (b < skip) continue;
    for (let c = 0; c < 2; c++) for (const x of out[c]) p[c] = Math.max(p[c], Math.abs(x));
  }
  return p;
}

test('limit(): a signal three times too loud never gets past -1 dBFS; a quiet one passes unchanged', () => {
  const h = new Host();
  h.compile(`const out = signal(220).sine().mul(3).limit();
    function process(i, o) { o[0] = out.value; o[1] = out.value; }`);
  const [loud] = peaks(h, 50);
  assert.ok(loud <= Math.pow(10, -1 / 20) + 1e-6, `peak ${loud}`);
  assert.ok(loud > 0.8, `still loud: ${loud}`);
  const q = new Host();
  q.compile(`const s = signal(220).sine().mul(0.25), out = s.limit();
    state.diff = 0; function process(i, o) { o[0] = out.value; state.diff = Math.max(state.diff, Math.abs(out.value - s.value)); }`);
  q.renderBlocks(20);
  assert.ok(q.state.diff < 1e-6, `a quiet signal is changed by ${q.state.diff}`);
});

test('a linked stereo limiter turns both sides down by the same amount', () => {
  const h = new Host();
  h.compile(`const l = signal(110).sine().mul(4), r = signal(110).sine().mul(0.5);
    const out = l.limit({ right: r });
    state.ratio = []; function process(i, o) { o[0] = out.value; o[1] = out.outR.value;
      if (Math.abs(l.value) > 0.5 && Math.abs(out.value) < 0.8) state.ratio.push((out.value / l.value) / (out.outR.value / r.value)); }`);
  const [pl, pr] = peaks(h, 50, 5);
  assert.ok(pl <= Math.pow(10, -1 / 20) + 1e-6, `left ${pl}`);
  assert.ok(pr < 0.5 / 4 * 1.3, `right turned down with the left: ${pr}`);
  const off = Array.from(h.state.ratio).slice(-500).filter(x => Math.abs(x - 1) > 0.02);
  assert.equal(off.length, 0, 'same gain on both sides (outside the soft ceiling)');
});

test('compress(): above the threshold, 4 dB in come out as 1 dB; .reduction says by how much', () => {
  const h = new Host();
  // a steady 0 dBFS square, 18 dB over a -18 dB threshold with no knee: 13.5 dB of reduction
  h.compile(`const sq = signal(100).pulse().mul(1), out = sq.compress({ threshold: -18, ratio: 4, knee: 0 });
    state.out = out; function process(i, o) { o[0] = out.value; }`);
  h.renderBlocks(200);
  assert.ok(Math.abs(h.state.out.reduction - 13.5) < 0.2, `reduction ${h.state.out.reduction}`);
});

test('softClip leaves small values alone and never passes the ceiling', () => {
  const h = new Host();
  h.compile(`state.v = [softClip(0.5), softClip(0.95), softClip(10), softClip(-10), softClip(0.3, 0.5), softClip(5, 0.5)]; function process() {}`);
  const [a, b, c, d, e, f] = Array.from(h.state.v);
  assert.equal(a, 0.5); assert.ok(b < 0.95 && b > 0.9); assert.ok(c <= 1 && c > 0.99); assert.ok(d >= -1 && d < -0.99);
  assert.equal(e, 0.3); assert.ok(f <= 0.5);
});

test('the output tracker: each channel\'s peak, falling back afterwards, and one clip per excursion past ±1', () => {
  const h = new Host();
  const at = h.probes.length - 512 - 4;   // OUTPUT_OFFSET: just below the keyboard's slots
  h.compile(`state.n = 0; function process(i, o) { state.n++; o[0] = state.n % 1000 < 5 ? 1.5 : 0.5; o[1] = -0.25; }`);
  h.renderBlocks(1);
  assert.ok(h.probes[at] > 1.3 && h.probes[at] <= 1.5, `left peak, falling back from 1.5 over the block: ${h.probes[at]}`);
  assert.ok(Math.abs(h.probes[at + 1] - 0.25) < 1e-6, `right peak ${h.probes[at + 1]}`);
  assert.equal(h.probes[at + 2], 1, 'five frames over is one clip');
  h.renderBlocks(Math.ceil(3 * h.sampleRate / h.maxFrames));   // three seconds: three more excursions a second
  assert.ok(h.probes[at + 2] > 100, `clips counted: ${h.probes[at + 2]}`);
  const q = new Host();
  q.compile(`state.n = 0; function process(i, o) { o[0] = ++state.n < 10 ? 0.8 : 0; }`);
  q.renderBlocks(Math.ceil(q.sampleRate / q.maxFrames));       // a second of silence after a blip
  assert.ok(q.probes[at] < 0.8 * 0.1, `the peak fell back: ${q.probes[at]}`);
  assert.equal(q.probes[at + 2], 0, 'nothing past ±1, no clips');
});
