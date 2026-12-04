'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

const SINE = `
let phase = 0;
const freq = 220, gain = 0.15;
function process(inputs, outputs) {
  const s = Math.sin(phase) * gain; phase += 2 * Math.PI * freq / sampleRate; if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  outputs[0] = s; outputs[1] = s;
}`;

test('per-frame sine patch renders at the expected RMS', () => {
  const h = new Host();
  h.compile(SINE);
  const rms = h.renderBlocks(100);
  assert.ok(Math.abs(rms - 0.15 / Math.SQRT2) < 0.002, `rms ${rms}`);
});

test('processBlock() is the raw block API and gives the same result', () => {
  const h = new Host();
  h.compile(`
    let phase = 0;
    function processBlock(inputs, outputs, frames) {
      for (let i = 0; i < frames; i++) { const s = Math.sin(phase) * 0.15; phase += 2 * Math.PI * 220 / sampleRate; outputs[0][i] = s; outputs[1][i] = s; }
    }`);
  const rms = h.renderBlocks(100);
  assert.ok(Math.abs(rms - 0.15 / Math.SQRT2) < 0.002, `rms ${rms}`);
});

test('per frame: inputs carry one number per channel; outputs are zeroed before each call', () => {
  const h = new Host({ inputs: 2, outputs: 2 });
  h.compile(`function process(inputs, outputs) { outputs[0] = inputs[0] * 2; /* outputs[1] left alone → 0 */ }`);
  h.inputs[0].fill(0.25); h.inputs[1].fill(0.5);
  h.render();
  assert.equal(h.outputs[0][10], 0.5);
  assert.equal(h.outputs[1][10], 0);
});

test('defining both process() and processBlock() is an error; onMidi needs process()', () => {
  const h = new Host();
  assert.throws(() => h.compile(`function process(i, o) {} function processBlock() {}`), /not both/);
  assert.throws(() => h.compile(`function processBlock() {} function onMidi() {}`), /onMidi\(\) goes with process\(\)/);
});

test('onMidi() is called at the exact frame, before process() for that frame', () => {
  const h = new Host();
  h.compile(`
    let level = 0;
    function onMidi(m) { if (m.type === 'noteOn') level = m.velocity / 127; if (m.channel !== 3) throw new Error('channel ' + m.channel); }
    function process(inputs, outputs) { outputs[0] = level; }`);
  h.noteOn(60, 127, 100, 2);      // channel index 2 → channel 3
  h.render(512);
  for (let i = 0; i < 100; i++) assert.equal(h.outputs[0][i], 0, `frame ${i}`);
  assert.equal(h.outputs[0][100], 1);
  assert.equal(h.outputs[0][511], 1);
});

test('top-level let/const/class re-compile without redeclaration errors', () => {
  const h = new Host();
  const src = `let x = 1; const y = 2; class Foo { v() { return 3; } }
    function process(i, o) { o[0] = x + y + new Foo().v(); }`;
  h.compile(src);
  h.compile(src);
  h.compile(src);
  h.render();
  assert.equal(h.outputs[0][0], 6);
  assert.equal(h.rt.compileCount, 3);
});

test('state survives a save; init() runs again', () => {
  const h = new Host();
  h.compile(`
    function init() { state.buf ??= new Float32Array(4); state.inits = (state.inits || 0) + 1; state.buf[0] = 0.25; }
    function process(i, o) { o[0] = state.buf[0]; }`);
  h.render();
  assert.equal(h.outputs[0][0], 0.25);
  // v2 only reads state
  h.compile(`function process(i, o) { o[0] = state.buf[0] * 2; }`);
  h.render();
  assert.equal(h.outputs[0][0], 0.5);
  assert.equal(h.state.inits, 1);
  h.reset();
  assert.equal(h.state.inits, undefined);
});

test('a delay tail rings through a save when the buffer lives in state', () => {
  const h = new Host({ inputs: 1, outputs: 1 });
  const DELAY = (fb) => `
    const len = 480;
    function init() { state.d ??= new Float32Array(len); state.w ??= 0; }
    function process(inputs, outputs) {
      const d = state.d; const y = d[state.w]; d[state.w] = inputs[0] + y * ${fb}; state.w = (state.w + 1) % len; outputs[0] = y;
    }`;
  h.compile(DELAY(0.9));
  h.inputs[0][0] = 1;           // one impulse
  h.render();
  h.inputs[0].fill(0);
  h.render(); h.render();       // tail is ringing
  const before = h.rms();
  assert.ok(before > 0, 'tail audible before save');
  h.compile(DELAY(0.5));        // change feedback while it rings
  h.render();
  assert.ok(h.rms() > 0, 'tail still audible after save');
});

test('a compile error keeps the previous version running', () => {
  const h = new Host();
  h.compile(`function process(i, o) { o[0] = 0.3; }`);
  // The error comes from the vm context's realm, so match by name, not class.
  assert.throws(() => h.compile(`function process(i, o) { o[0] = ; }`), { name: 'SyntaxError' });
  h.render();
  assert.equal(h.outputs[0][0], Math.fround(0.3));
});

test('an init() that throws keeps the previous version running', () => {
  const h = new Host();
  h.compile(`function process(i, o) { o[0] = 0.3; }`);
  assert.throws(() => h.compile(`function init() { throw new Error('nope'); }
    function process(i, o) { o[0] = 0.9; }`), /nope/);
  h.render();
  assert.equal(h.outputs[0][0], Math.fround(0.3));
});

test('missing process() is a compile error with a helpful message', () => {
  const h = new Host();
  assert.throws(() => h.compile(`function init() {}`), /process\(inputs, outputs\)/);
});

test('the library defines globals for patches; changing it restarts the context', () => {
  const h = new Host();
  h.setLibrary(`class Helper { v() { return 0.25; } } const LEVEL = 0.25;`);
  h.compile(`const hlp = new Helper();
    function init() { state.inits = (state.inits || 0) + 1; }
    function process(i, o) { o[0] = hlp.v() + LEVEL; }`);
  h.render();
  assert.equal(h.outputs[0][0], 0.5);
  assert.equal(h.state.inits, 1);
  h.setLibrary(`class Helper { v() { return 0.5; } } const LEVEL = 0.5;`);
  assert.equal(h.state.inits, undefined, 'fresh state after a library change');
});

test('host reset calls the user reset() hook', () => {
  const h = new Host();
  h.compile(`function reset() { state.resets = (state.resets || 0) + 1; }
    function process(i, o) {}`);
  h.hostReset();
  h.hostReset();
  assert.equal(h.state.resets, 2);
});

test('runtime errors report dsp.js line numbers relative to the user source', () => {
  const h = new Host();
  h.compile(`let a = 1;\nlet b = 2;\nfunction process() { throw new Error('line three'); }\n`);
  try { h.render(); assert.fail('should throw'); }
  catch (e) {
    const m = /dsp\.js:(\d+)/.exec(e.stack);
    assert.ok(m, 'stack names dsp.js');
    assert.equal(Number(m[1]), 3);
  }
});

test('onMidi(m) gets the message parsed, with the bytes alongside; the old four-argument form is refused at compile', () => {
  const h = new Host();
  h.compile(`const seen = []; const p = probe("p", 12);
    function onMidi(m) { seen.push(m); }
    function process(i, o) {
      if (seen.length < 6) return;
      const [on, off, cc, bend, at, off0] = seen;
      p.values[0] = on.type === 'noteOn' && on.note === 60 && on.velocity === 100 && on.channel === 3 && on.status === 0x92 && on.d1 === 60 && on.d2 === 100 ? 1 : 0;
      p.values[1] = off.type === 'noteOff' && off.velocity === 0 ? 1 : 0;
      p.values[2] = cc.type === 'cc' && cc.cc === 74 && cc.value === 5 ? 1 : 0;
      p.values[3] = bend.type === 'pitchBend' && bend.bend === 4096 ? 1 : 0;
      p.values[4] = at.type === 'channelAftertouch' && at.pressure === 77 ? 1 : 0;
      p.values[5] = off0.type === 'noteOff' && off0.status === 0x92 && off0.d2 === 0 ? 1 : 0;   // a note-on at velocity 0 is a noteOff, bytes untouched
      p.values[6] = midiMessage(0xB0, 1, 2, 5).status === 0xB4 && midiMessage(0xB4, 1, 2).channel === 5 ? 1 : 0;
    }`);
  h.noteOn(60, 100, 0, 2); h.noteOff(60, 0, 2); h.cc(74, 5, 0, 2); h.bend(8192 + 4096, 0, 2); h.pressure(77, 0, 2); h.noteOn(62, 0, 0, 2);
  h.render();
  assert.deepEqual(Array.from(h.probes.subarray(0, 7)), [1, 1, 1, 1, 1, 1, 1]);
  assert.throws(() => h.compile(`function onMidi(status, d1, d2, channel) {} function process(i, o) {}`), /onMidi\(m\) takes one argument now/);
});
