'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host, ROOT } = require('./host');

test('key tracking: with it on, a high note is brighter than with it off', () => {
  const brightness = (h) => { const o = h.outputs[0]; let hp = 0, e = 0; for (let i = 1; i < o.length; i++) { const d = o[i] - o[i - 1]; hp += d * d; e += o[i] * o[i]; } return Math.sqrt(hp / e); };
  const run = (track) => {
    const h = new Host();
    h.compile(fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '09-polysynth-v2.js'), 'utf8'));
    h.setParam(2, 0); h.setParam(3, track);   // no envelope on the filter; Key track = track
    h.noteOn(84, 100);                        // two octaves above middle C
    for (let i = 0; i < 30; i++) h.render();
    return brightness(h);
  };
  const off = run(0), on = run(1);
  assert.ok(on > off * 1.3, `tracked cutoff (${on.toFixed(3)}) brighter than fixed (${off.toFixed(3)})`);
});

test('the envelopes example sounds and its probes follow the envelopes', () => {
  const h = new Host();
  h.compile(fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '07-monosynth-v2.js'), 'utf8'));
  h.render();
  assert.equal(h.probes[0], 0, 'filter stage idle before a note');
  h.noteOn(60, 100);
  for (let i = 0; i < 4; i++) h.render();
  assert.ok(h.rms() > 0.01, 'sounding');
  assert.ok(h.probes[0] >= 1 && h.probes[0] <= 3, `filter stage ${h.probes[0]}`);
  assert.ok(h.probes[1] > 0, 'stage time advanced');
  assert.ok(h.probes[3] >= 1 && h.probes[3] <= 3, 'amp stage');
  h.noteOff(60);
  h.render();
  assert.equal(h.probes[3], 4, 'amp envelope releasing');
});

test('ADSR attack: convex, reaches 1 at attackTime exactly, and zero means one sample', () => {
  const h = new Host({ sampleRate: 1000 });
  h.compile(`const env = new ADSR(0.1, 1, 0.5, 0.1); state.env = env; state.v = [];
    function process(i, o) { state.v.push(env.value); }`);
  h.state.env.trigger();
  h.render(100);
  const v = Array.from(h.state.v);
  assert.ok(v[24] > 0.35 && v[24] < 0.5, `a quarter in, well past a quarter of the way (linear would be 0.25) (${v[24].toFixed(3)})`);
  assert.ok(v[49] > 0.6 && v[49] < 0.8, `halfway in, two thirds of the way (${v[49].toFixed(3)})`);
  assert.ok(v[98] < 1 && v[99] >= 0.999, `reaches the top at attackTime (${v[98].toFixed(4)} → ${v[99].toFixed(4)})`);
  assert.equal(h.state.env.stage, 2, 'in the decay right after');
  const h0 = new Host({ sampleRate: 1000 });
  h0.compile(`const env = new ADSR(0, 1, 0.5, 0.1); state.env = env; state.v = [];
    function process(i, o) { state.v.push(env.value); }`);
  h0.state.env.trigger();
  h0.render(2);
  assert.equal(h0.state.v[0], 1, 'zero attack: at the top in one sample');
});

test('ADSR keeps time since trigger and within the stage', () => {
  const h = new Host({ sampleRate: 1000 });
  h.compile(`const env = new ADSR(0.1, 0.1, 0.5, 0.1); state.env = env;
    const t = probe("t"), st = probe("st"), stage = probe("stage");
    function process(i, o) { env.value; t.value = env.time; st.value = env.stageTime; stage.value = env.stage; }`);
  h.state.env.trigger();
  h.render(150);                                   // 150 ms: attack (100 ms) done, 50 ms into decay
  assert.ok(Math.abs(h.probes[0] - 0.15) < 1e-3, `time ${h.probes[0]}`);
  assert.equal(h.probes[2], 2);
  assert.ok(Math.abs(h.probes[1] - 0.05) < 2e-3, `stage time ${h.probes[1]}`);
});
