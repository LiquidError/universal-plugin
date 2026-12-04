'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host, ROOT } = require('./host');

test('the poly envelopes example: one dot per sounding voice', () => {
  const h = new Host();
  h.compile(fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '09-polysynth-v2.js'), 'utf8'));
  h.noteOn(60, 100); h.noteOn(64, 100); h.noteOn(67, 100);
  for (let i = 0; i < 4; i++) h.render();
  assert.ok(h.rms() > 0.01, 'chord sounds');
  const stages = [];
  for (let v = 0; v < 8; v++) stages.push(h.probes[3 * v]);          // filter probe: 3 per voice, slots 0..23
  assert.equal(stages.filter(s => s >= 1 && s <= 3).length, 3, `three running envelopes: ${stages}`);
  assert.equal(stages.filter(s => s === 0).length, 5, 'five idle');
  const ampStages = [];
  for (let v = 0; v < 8; v++) ampStages.push(h.probes[24 + 3 * v]);   // amp probe follows: slots 24..47
  assert.equal(ampStages.filter(s => s >= 1 && s <= 3).length, 3);
  h.noteOff(64); h.render();
  assert.equal(ampStages.length, 8);
  assert.equal(Array.from({ length: 8 }, (_, v) => h.probes[24 + 3 * v]).filter(s => s === 4).length, 1, 'one releasing');
});

test('the signals and XY pad examples sound', () => {
  for (const name of ['03-sine-v3.js', '04-sine-v4.js']) {
    const h = new Host();
    h.compile(fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', name), 'utf8'));
    for (let i = 0; i < 3; i++) h.render();
    assert.ok(h.rms() > 0.05, name + ': sine at the default gain');
  }
});
