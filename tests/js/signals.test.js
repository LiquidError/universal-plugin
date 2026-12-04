"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Host } = require('./host');

test('__rt.frame advances once per frame; afterProcess runs right after process(); none of it in processBlock patches', () => {
  const h = new Host();
  h.compile(`state.log = []; const f0 = __rt.frame;
    __rt.afterProcess = () => state.log.push('after' + __rt.frame);
    function process(i, o) { state.log.push('proc' + __rt.frame); if (__rt.frame === f0 + 1) state.f0 = f0; }`);
  h.render(3);
  assert.deepEqual(Array.from(h.state.log), ['proc1', 'after1', 'proc2', 'after2', 'proc3', 'after3']);
  const hb = new Host();
  hb.compile(`state.n = 0; __rt.afterProcess = () => state.n++; const f = __rt.frame;
    function processBlock(i, o, frames) { state.frame = __rt.frame - f; }`);
  hb.render(4);
  assert.equal(hb.state.n, 0); assert.equal(hb.state.frame, 0, 'a block patch advances the frame itself');
  const hn = new Host({ library: null });
  hn.compile(`function process(i, o) { o[0] = 1; }`);
  hn.render(); assert.equal(hn.outputs[0][0], 1, 'the loop runs with no library (no hook)');
});

test('a signal computes once per frame, the first time it is read; unread top-level signals are swept after process()', () => {
  const h = new Host();
  h.compile(`state.computes = 0; state.swept = 0;
    const a = signal(() => ++state.computes);
    const unread = signal(() => ++state.swept);          // nobody reads it: the sweep does
    function process(i, o) { o[0] = a.value + a.value; }`);
  h.render(5);
  assert.equal(h.state.computes, 5, 'two reads, one compute per frame');
  assert.equal(h.state.swept, 5, 'swept every frame');
  assert.equal(h.outputs[0][4], 10, 'both reads saw the same number');
});

test('the sweep runs in creation order, and a cyclic read gets last frame\'s value', () => {
  const h = new Host();
  h.compile(`state.order = [];
    const b = signal(() => { state.order.push('b'); return 1; });
    const a = signal(() => { state.order.push('a'); return b.value + 1; });
    const acc = signal(() => acc.value + 1);              // reads itself: a one-frame delay
    function process(i, o) {}`);
  h.render(2);
  assert.deepEqual(Array.from(h.state.order), ['b', 'a', 'b', 'a']);
  h.compile(`const acc = signal(() => acc.value + 1); state.acc = acc; function process(i, o) { o[0] = acc.value; }`);
  h.render(3);
  assert.equal(h.outputs[0][2], 3, 'counts frames: each compute saw the previous value');
});

test('inputs: numbers, functions, params, probes, signals; a missing one throws at construction', () => {
  const h = new Host();
  h.compile(`const knob = param("Freq", { min: 1, max: 20000, default: 100, smooth: 0 });
    const p = probe("p"); p.value = 7;
    const s = signal(() => 3);
    state.vals = { n: val(2), f: val(() => 5), k: val(knob), p: val(p), s: val(s) };
    function process(i, o) {}`);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.vals)), { n: 2, f: 5, k: 100, p: 7, s: 0 });   // s: not computed before the first frame
  assert.throws(() => h.compile(`const x = new SVF(); function process() {}`), /new SVF\(\): input is missing/);
  assert.throws(() => h.compile(`const x = new Saw("a"); function process() {}`), /new Saw\(\): freq/);
});

test('Signal.collect gathers the signals a function creates and keeps them off the top level', () => {
  const h = new Host();
  h.compile(`state.n = 0;
    const mine = Signal.collect(() => { signal(() => ++state.n); Signal.collect(() => { signal(() => 0); }); });
    state.mine = mine.length;
    function process(i, o) {}`);
  assert.equal(h.state.mine, 1, 'the inner collect took its own');
  h.render(2);
  assert.equal(h.state.n, 0, 'collected signals are not swept by the top level');
});

test('a save resets the top-level list; a signal kept in state still computes when read and follows its param', () => {
  const h = new Host();
  h.compile(`state.a = 0; const knob = param("K", { min: 0, max: 10, default: 1, smooth: 0 });
    state.sig ??= signal(() => { state.a++; return knob.value; });
    function process(i, o) {}`);
  h.render(2);
  assert.equal(h.state.a, 2);
  h.compile(`const knob = param("K", { min: 0, max: 10, default: 1, smooth: 0 });
    function process(i, o) { o[0] = state.sig.value; }`);
  h.setParam(0, 4);
  h.render(2);
  assert.equal(h.state.a, 4, 'computed when read (not swept: it is not in the new compile\'s list)');
  assert.equal(h.outputs[0][1], 4, 'the knob handle it holds is the live one');
});

test('Delay with feedback: a signal reading itself decays by the feedback each round trip', () => {
  const h = new Host({ sampleRate: 1000 });
  h.compile(`state.x = 0;
    const d = new Delay(() => state.x + d.value * 0.5, 0.01, 0.1);   // 10 frames
    function process(i, o) { o[0] = d.value; state.x = 0; }`);
  h.state.x = 1; h.render(40);
  const o = Array.from(h.outputs[0]);
  // The self-read is last frame's output, so each round trip is the delay plus one frame.
  assert.ok(Math.abs(o[10] - 1) < 1e-6 && Math.abs(o[21] - 0.5) < 1e-6 && Math.abs(o[32] - 0.25) < 1e-6, `echoes ${o[10]}, ${o[21]}, ${o[32]}`);
});

test('signal(x) forms and chaining: constants, pass-through params, methods on signals, params and probes, Signal.define', () => {
  const h = new Host();
  h.compile(`const freq = param("Freq", { min: 1, max: 20000, default: 440, smooth: 0 });
    const level = probe("level");
    const k = signal(5), p = signal(freq), f = signal(() => 2);
    const osc = freq.sine(), filtered = osc.saw ? osc.lpf(1000, 1) : null;   // a Sine is a Signal: it chains too
    const pw = level.pulse(0.3), two = k.mul(2).add(1), ranged = signal(() => 1).scale(10, 20);
    Signal.define('half', function () { return this.map((v) => v / 2); });
    state.t = { k: k.constructor.name, p: p.constructor.name, f: f.constructor.name, osc: osc.constructor.name, filtered: filtered && filtered.constructor.name,
                pw: pw.constructor.name, pwWidth: pw.width, half: typeof freq.half, halfProbe: typeof level.half };
    state.sigs = { k, two, ranged, halfK: k.half(), osc };
    function process(i, o) {}`);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.t)), { k: 'Const', p: 'Of', f: 'Fn', osc: 'Sine', filtered: 'SVF', pw: 'Pulse', pwWidth: 0.3, half: 'function', halfProbe: 'function' });
  h.render();
  const { k, two, ranged, halfK, osc } = h.state.sigs;
  assert.equal(k.value, 5); assert.equal(two.value, 11); assert.equal(ranged.value, 20); assert.equal(halfK.value, 2.5);
  assert.equal(osc.freq.name, 'Freq', 'the param itself is the oscillator\'s frequency input');
  assert.equal(h.rt.signals.length, 11, 'every node went on the compile\'s list (mul+add and signal+scale are two each)');
  h.compile(`function process(i, o) {}`);
  assert.equal(h.rt.signals.length, 0, 'a new compile starts with an empty list');
});

test('input(c): this frame\'s input sample as a value, chainable; 0 beyond the channels', () => {
  const h = new Host();
  h.compile(`const inL = input(0), inR = input(1), none = input(5);
    const half = inL.mul(0.5);
    function process(i, o) { o[0] = inL.value + inR.value; o[1] = half.value + none.value; }`);
  for (let i = 0; i < h.maxFrames; i++) { h.inputs[0][i] = 0.25; h.inputs[1][i] = 0.5; }
  h.render();
  assert.ok(Math.abs(h.outputs[0][7] - 0.75) < 1e-6 && Math.abs(h.outputs[1][7] - 0.125) < 1e-6);
  assert.equal(vm.runInContext('input(0) === input(0)', h.context), true, 'one handle per channel');
});

test('Delay over a buffer kept in state: the echoes survive a save that rebuilds the graph', () => {
  const h = new Host({ sampleRate: 1000 });
  const SRC = `const t = param("T", { min: 0.001, max: 0.5, default: 0.01, smooth: 0 });
    state.line ??= new Float32Array(102);
    const echo = input(0).delay(t, state.line);
    function process(i, o) { o[0] = echo.value; }`;
  h.compile(SRC);
  h.inputs[0].fill(0); h.inputs[0][0] = 1; h.render(5); h.inputs[0][0] = 0;   // an impulse, 5 frames in
  h.compile(SRC);                                                         // a save: new Delay, same line
  h.render(10);
  assert.ok(h.outputs[0][5] > 0.9, 'the impulse comes out of the kept line, 10 ms after it went in (frame 1 → frame 11)');
});

test('add(a, b, c) and mul(a, b, c) are the chains written as calls; empty ones are 0 and 1', () => {
  const h = new Host();
  h.compile(`const s = signal(2);
    const p = probe("out", 6);
    const sum = add(s, 3, () => 4), prod = mul(s, 3, () => 4), fromNumber = add(1, s), one = add(s);
    function process(i, o) { p.values[0] = sum.value; p.values[1] = prod.value; p.values[2] = add().value; p.values[3] = mul().value; p.values[4] = fromNumber.value; p.values[5] = one.value; }`);
  h.render(1);
  assert.deepEqual(Array.from(h.probes.subarray(0, 6)), [9, 24, 0, 1, 3, 2]);
});

test('arithmetic on a signal, a param or a probe throws at the line, with the chain as the hint; strings never reach val()', () => {
  const h = new Host();
  assert.throws(() => h.compile(`const a = signal(1), b = signal(2); const c = a + b; function process(i, o) {}`), /a signal was used in arithmetic.*add\(a, b, c\)/);
  assert.throws(() => h.compile(`const g = param("G"); const x = g * 2; function process(i, o) {}`), /used in arithmetic/);
  assert.throws(() => h.compile(`const p = probe("p"); const x = 1 - p; function process(i, o) {}`), /used in arithmetic/);
  assert.throws(() => h.compile(`const s = signal(1).mul("12"); function process(i, o) {}`), /\.mul\(x\): a signal was used in arithmetic/);
  h.compile(`const a = signal(1); const text = \`\${a} \` + String(a); const t = probe("t"); log(a); setStatus(a);
    function process(i, o) { t.value = text === "[Const] [Const]" ? 1 : 0; }`);       // string conversion is fine (not "" + a: that is the mistake)
  h.render(1);
  assert.equal(h.probes[0], 1);
  h.compile(`const s = signal(1); const d = s.add(() => "x");     // a function that hands back a string, read per frame
    function process(i, o) { d.value; }`);
  assert.throws(() => h.render(1), /used in arithmetic.*got the string "x"/);
});
