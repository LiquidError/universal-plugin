'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host } = require('./host');

// The patches New starts from (UPAudioUnit.newPatchSourceNamed:kind:), with the name filled in.
const R = path.join(__dirname, '../../Extension/Resources/');
const source = (kind) => fs.readFileSync(R + 'default-library/new-' + kind + '.js', 'utf8').replace(/\{\{name\}\}/g, 'my patch');

test('the new synth compiles and plays a chord without clipping', () => {
  const h = new Host();
  h.compile(source('synth'));
  for (const n of [48, 55, 60, 64, 67, 72]) h.noteOn(n, 127);
  let peak = 0;
  for (let b = 0; b < 40; b++) for (const x of h.render()[0]) peak = Math.max(peak, Math.abs(x));
  assert.ok(peak > 0.05, `it sounds: ${peak}`);
  assert.ok(peak <= Math.pow(10, -1 / 20) + 1e-6, `the limiter holds: ${peak}`);
});

test('the new sound plays by itself, with no MIDI, and doesn\'t clip', () => {
  const h = new Host();
  h.compile(source('sound'));
  let peak = 0;
  for (let b = 0; b < 200; b++) for (const x of h.render()[0]) peak = Math.max(peak, Math.abs(x));
  assert.ok(peak > 0.05, `it sounds: ${peak}`);
  assert.ok(peak < 0.9, `it leaves headroom: ${peak}`);
});

test('the new effect passes its input through', () => {
  const h = new Host({ inputs: 2 });
  h.compile(source('effect'));
  h.inputs[0].fill(0.5); h.inputs[1].fill(-0.25);
  h.renderBlocks(20);
  const o = h.render();
  assert.ok(Math.abs(o[0][100] - 0.5) < 0.01, `left ${o[0][100]}`);
  assert.ok(Math.abs(o[1][100] + 0.25) < 0.01, `right ${o[1][100]}`);
});
