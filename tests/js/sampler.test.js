"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host, ROOT } = require('./host');

const SRC = fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '10-sampler.js'), 'utf8');
const REC = 0, IN = 1, OUT = 2;
const WAVE = 0, SAMPLE = 12000, CURSORS = 12005;   // probe slots: 2×6000 bins, then [used, s, version, rec, ch], then 8 cursors

function recordSine(h, blocks) {
  for (let c = 0; c < h.inputs.length; c++) for (let i = 0; i < h.maxFrames; i++) h.inputs[c][i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / h.sampleRate);
  h.setParam(REC, 1);
  for (let i = 0; i < blocks; i++) h.render();
  h.setParam(REC, 0);
  h.render();
}

test('the sampler records the input while Record is held and shows it in the probes', () => {
  const h = new Host();
  h.compile(SRC);
  h.render();
  assert.equal(h.probes[SAMPLE], 0, 'nothing recorded yet');
  recordSine(h, 10);
  const frames = 10 * h.maxFrames;
  assert.ok(Math.abs(h.probes[SAMPLE + 1] - frames / h.sampleRate) < 1e-3, `seconds ${h.probes[SAMPLE + 1]}`);
  assert.equal(h.probes[SAMPLE + 3], 0, 'not recording any more');
  assert.equal(h.probes[SAMPLE + 4], 2, 'stereo in');
  const used = Math.ceil(frames / Math.ceil(60 * h.sampleRate / 6000));
  for (let b = 0; b < used - 1; b++) assert.ok(h.probes[WAVE + b] > 0.4, `bin ${b} has the sine's peak`);
  assert.ok(h.probes[WAVE + 6000] > 0.4, 'channel 1 too');
  assert.equal(h.probes[WAVE + used + 1], 0, 'nothing beyond the recording');
});

test('notes play the recording: middle C at speed, an octave up twice as fast, out before in backwards', () => {
  const h = new Host();
  h.compile(SRC);
  recordSine(h, 20);
  assert.equal(h.rms(), 0, 'silent without notes');
  h.noteOn(60, 100); h.render();
  assert.ok(h.rms() > 0.05, 'the sine plays back');
  const c60 = h.probes[CURSORS];
  assert.ok(c60 > 0, 'voice 0 has a cursor');
  h.render();
  const step60 = h.probes[CURSORS] - c60;
  h.noteOff(60); for (let i = 0; i < 12; i++) h.render();
  assert.equal(h.probes[CURSORS], -1, 'released: cursor gone');
  assert.equal(h.rms(), 0);

  h.noteOn(72, 100); h.render(); const a = h.probes[CURSORS]; h.render(); const step72 = h.probes[CURSORS] - a;
  assert.ok(Math.abs(step72 / step60 - 2) < 0.05, `octave up runs twice as fast (${step72 / step60})`);
  h.noteOff(72); for (let i = 0; i < 12; i++) h.render();

  h.setParam(IN, 100); h.setParam(OUT, 0);
  h.noteOn(60, 100); h.render(); const b0 = h.probes[CURSORS]; h.render(); const b1 = h.probes[CURSORS];
  assert.ok(b0 > 0 && b1 < b0, `backwards from the end (${b0} → ${b1})`);
  assert.ok(h.rms() > 0.05);
});

test('a note ends at the out point', () => {
  const h = new Host();
  h.compile(SRC);
  recordSine(h, 20);
  h.setParam(IN, 0); h.setParam(OUT, 10);          // a tenth of the recording: 2 blocks
  h.noteOn(60, 100);
  h.render(); assert.ok(h.rms() > 0.05);
  for (let i = 0; i < 4; i++) h.render();
  assert.equal(h.rms(), 0, 'stopped at the out point');
  assert.equal(h.probes[CURSORS], -1);
});
