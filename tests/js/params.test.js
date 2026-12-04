'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;   // params is a Float32Array

test('param() declares slots in order with validated options and defaults', () => {
  const h = new Host();
  h.compile(`
    const cutoff = param("Cutoff", { min: 40, max: 12000, default: 800, unit: "Hz", curve: "log" });
    const reso   = param("Resonance");                       // defaults: 0..1, default 0
    const mode   = param("Mode", { choices: ["LP", "HP", "BP"], default: "BP" });
    const on     = param("On", { step: 1, max: 1, default: 1 });
    function init() { state.h = { cutoff, reso, mode, on }; }
    function process() {}`);
  assert.equal(h.decls.length, 4);
  assert.deepEqual(h.decls.map(d => d.name), ['Cutoff', 'Resonance', 'Mode', 'On']);
  assert.deepEqual(h.decls[0], { i: 0, name: 'Cutoff', min: 40, max: 12000, def: 800, unit: 'Hz', curve: 'log', step: 0, choices: null });
  assert.deepEqual(h.decls[1], { i: 1, name: 'Resonance', min: 0, max: 1, def: 0, unit: '', curve: 'linear', step: 0, choices: null });
  assert.deepEqual(h.decls[2], { i: 2, name: 'Mode', min: 0, max: 2, def: 2, unit: '', curve: 'linear', step: 1, choices: ['LP', 'HP', 'BP'] });
  // values start at defaults
  assert.deepEqual(Array.from(h.params.slice(0, 4)), [800, 0, 2, 1]);
  const { cutoff, mode } = h.state.h;
  assert.equal(cutoff.value, 800);
  assert.equal(mode.label, 'BP');
  assert.ok(near(cutoff.normalized, Math.log(20) / Math.log(300)));
});

test('param() rejects bad declarations with useful messages', () => {
  const h = new Host();
  assert.throws(() => h.compile(`param("", {}); function process(){}`), /name must be a non-empty string/);
  assert.throws(() => h.compile(`param("X", { min: 1, max: 1 }); function process(){}`), /min must be less than max/);
  assert.throws(() => h.compile(`param("X", { min: 0, max: 100, curve: "log" }); function process(){}`), /log curve needs min > 0/);
  assert.throws(() => h.compile(`param("X", { choices: ["only"] }); function process(){}`), /at least two labels/);
});

test('param() inside process() throws (declarations are closed)', () => {
  const h = new Host();
  h.compile(`function process() { param("Late"); }`);
  assert.throws(() => h.render(), /top level or in init\(\)/);
});

test('too many parameters is an error', () => {
  const h = new Host();
  const src = Array.from({ length: 65 }, (_, i) => `param("P${i}");`).join('\n') + '\nfunction process(){}';
  assert.throws(() => h.compile(src), /too many parameters \(max 64\)/);
  const ok = Array.from({ length: 64 }, (_, i) => `param("P${i}");`).join('\n') + '\nfunction process(){}';
  h.compile(ok); assert.equal(h.decls.length, 64, '64 fit');
});

test('re-save: same name keeps and clamps, new name takes default, a removed slot reads 0', () => {
  const h = new Host();
  h.compile(`param("Gain", { default: 0.1 }); param("Tone", { default: 0.4 }); param("Mix", { default: 0.6 }); function process(){}`);
  h.setParam(0, 0.9); h.setParam(1, 0.9); h.setParam(2, 0.9);
  h.compile(`param("Drive", { default: 0.2 }); param("Tone", { max: 0.5, default: 0.4 }); function process(){}`);
  assert.ok(near(h.params[0], 0.2), 'new name → default');
  assert.ok(near(h.params[1], 0.5), 'same name → clamped');
  assert.ok(near(h.params[2], 0), 'removed → 0: the host is told every slot exists, an unused one reads 0');
  assert.equal(h.decls.length, 2);
  // unchanged re-save keeps everything
  h.setParam(0, 0.33);
  h.compile(`param("Drive", { default: 0.2 }); param("Tone", { max: 0.5, default: 0.4 }); function process(){}`);
  assert.ok(near(h.params[0], 0.33, 1e-6));
});

test('values follow names: inserting or reordering param() calls keeps every value', () => {
  const h = new Host();
  h.compile(`param("Cutoff", { max: 100, default: 10 }); param("Res", { default: 0.4 }); function process(){}`);
  h.setParam(0, 55); h.setParam(1, 0.9);
  // insert a new param first, and swap the other two
  h.compile(`param("Drive", { default: 0.2 }); param("Res", { default: 0.4 }); param("Cutoff", { max: 100, default: 10 }); function process(){}`);
  assert.ok(near(h.params[0], 0.2), 'new name → default');
  assert.ok(near(h.params[1], 0.9), 'Res moved to slot 1 with its value');
  assert.equal(h.params[2], 55, 'Cutoff moved to slot 2 with its value');
  assert.deepEqual(h.decls.map(d => d.name), ['Drive', 'Res', 'Cutoff']);
});

test('switching patches resets every parameter to the new patch\'s defaults', () => {
  const h = new Host();
  h.compile(`param("Cutoff", { max: 100, default: 10 }); function process(){}`);
  h.setParam(0, 55);
  h.compile(`param("Cutoff", { max: 100, default: 10 }); function process(){}`, { switchPatch: true });
  assert.equal(h.params[0], 10, 'same name, but a different patch → default');
});

test('values survive a reset (they belong to the host)', () => {
  const h = new Host();
  const src = `const p = param("Level", { default: 0.3 }); function process(i, o) { o[0] = p.value; }`;
  h.compile(src);
  h.setParam(0, 0.7);
  h.reset();
  h.compile(src);
  h.render();
  assert.ok(near(h.outputs[0][0], 0.7, 1e-6));
});

test('.value snaps to step, glides per frame toward .target, and never falls out of step', () => {
  const h = new Host({ sampleRate: 48000 });
  h.compile(`
    const stepped = param("Steps", { min: 0, max: 10, step: 2 });
    const smooth  = param("Smooth", { smooth: 10 });
    const instant = param("Instant", { smooth: 0 });
    function init() { state.p = { stepped, smooth, instant }; }
    function process(i, o) { o[0] = smooth.value; }`);
  const { stepped, smooth, instant } = h.state.p;
  h.setParam(0, 5.4);
  assert.equal(stepped.value, 6);
  assert.equal(stepped.target, 6);
  // smooth: the first frame jumps to the host value, later frames glide
  h.setParam(1, 0.5);
  h.render(1);
  assert.ok(near(smooth.value, 0.5));
  h.setParam(1, 1.0);
  assert.ok(near(smooth.target, 1.0), '.target is the unsmoothed host value');
  h.render(1);
  const a = smooth.value;
  assert.ok(a > 0.5 && a < 0.51, `first glide step ${a}`);
  for (let b = 0; b < 5; b++) h.render(480);                     // 50 ms = 5 time constants
  assert.ok(smooth.value > 0.99, `converged ${smooth.value}`);
  // the runtime advances every frame whether or not the code reads .value
  h.setParam(1, 0.0);
  for (let b = 0; b < 5; b++) h.render(480);
  assert.ok(smooth.value < 0.01, `caught up ${smooth.value}`);
  // smooth: 0 means no glide
  h.setParam(2, 0.25); h.render(1);
  assert.equal(instant.value, 0.25);
  h.setParam(2, 0.75); h.render(1);
  assert.equal(instant.value, 0.75);
});

test('in a processBlock() patch .value is the unsmoothed host value', () => {
  const h = new Host();
  h.compile(`const p = param("P"); function processBlock(i, o, f) { o[0].fill(p.value, 0, f); }`);
  h.setParam(0, 0.7);
  h.render();
  assert.ok(near(h.outputs[0][0], 0.7));
});

test('choices: default by label, label getter, integer values', () => {
  const h = new Host();
  h.compile(`const m = param("Mode", { choices: ["Sine", "Saw", "Square"], default: "Saw" });
    function init() { state.m = m; } function process() {}`);
  assert.equal(h.params[0], 1);
  assert.equal(h.state.m.label, 'Saw');
  h.setParam(0, 1.6);
  assert.equal(h.state.m.value, 2);
  assert.equal(h.state.m.label, 'Square');
});

test('the same name is the same handle across saves; a handle kept in state keeps following the knob', () => {
  const h = new Host();
  h.compile(`const cutoff = param("Cutoff", { min: 40, max: 12000, default: 800, smooth: 0 });
    function init() { state.cutoff ??= cutoff; state.first = cutoff; }
    function process() {}`);
  const first = h.state.first;
  h.compile(`const gain = param("Gain"); const cutoff = param("Cutoff", { min: 40, max: 12000, default: 800, smooth: 0 });
    function init() { state.second = cutoff; }
    function process() {}`);
  assert.equal(h.state.second, first, 'the same object');
  assert.equal(first.index, 1, 're-initialized to its new slot');
  h.setParam(1, 5000); h.render();
  assert.equal(h.state.cutoff.value, 5000, 'the handle kept in state follows the knob');
  h.compile(`const a = param("Same"), b = param("Same"); function init() { state.a = a; state.b = b; } function process() {}`);
  assert.notEqual(h.state.a, h.state.b, 'two params with one name are distinct handles');
});

test('__rt.params is this compile\'s handles in declaration order', () => {
  const h = new Host();
  h.compile(`const b = param("B"); const a = param("A"); function process(i, o) {}`);
  assert.equal(h.rt.params.map((p) => p.name).join(), 'B,A');   // (joined: the array is the vm realm's)
  h.compile(`const only = param("Only"); function process(i, o) {}`);
  assert.equal(h.rt.params.map((p) => p.name).join(), 'Only');   // the same array, emptied by begin()
});
