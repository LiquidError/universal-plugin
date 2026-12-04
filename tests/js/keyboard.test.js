'use strict';
// The keyboard tracker (library): always on, after the MIDI transforms; the notes down with
// pressure, slide and bend as four slots per note in the last 512 probe slots — what the
// keyboard widget draws.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host } = require('./host');

const PATCH = `function process(i, o) {}`;   // no onMidi at all: the tracker runs anyway
const KEYS = 65536 - 512;
const slot = (h, note) => Array.from(h.probes.subarray(KEYS + 4 * note, KEYS + 4 * note + 4));

test('a note down is velocity, pressure, slide and bend; up clears it', () => {
  const h = new Host();
  h.compile(PATCH);
  h.noteOn(60, 127); h.render(1);
  assert.deepEqual(slot(h, 60), [1, 0, 0, 0]);
  h.pressure(64); h.cc(74, 127); h.bend(8192 + 4096); h.render(1);   // channel messages reach the channel's notes
  const [v, p, s, b] = slot(h, 60);
  assert.equal(v, 1); assert.ok(Math.abs(p - 64 / 127) < 1e-6); assert.equal(s, 1);
  assert.ok(Math.abs(b - 1) < 1e-6, 'half the wheel at the default ±2 = 1 semitone');
  h.noteOff(60); h.render(1);
  assert.deepEqual(slot(h, 60), [0, 0, 0, 0]);
  h.noteOn(62, 0); h.render(1);                                        // note-on at velocity 0 = off
  assert.deepEqual(slot(h, 62), [0, 0, 0, 0]);
  h.noteOn(64, 100); h.noteOn(64, 90); h.noteOff(64); h.render(1);     // a sequencer's next on before the last off: still down
  assert.ok(slot(h, 64)[0] > 0);
  h.noteOff(64); h.render(1);
  assert.deepEqual(slot(h, 64), [0, 0, 0, 0]);
});

test('under MPE each channel expresses its own note; bend is ±48 unless announced', () => {
  const h = new Host();
  h.compile(PATCH);
  h.noteOn(60, 100, 0, 1); h.noteOn(64, 100, 0, 2); h.render(1);      // notes on two channels → MPE
  h.pressure(127, 0, 1); h.cc(74, 64, 0, 2); h.bend(8192 + 4096, 0, 1); h.render(1);
  assert.ok(Math.abs(slot(h, 60)[1] - 1) < 1e-6 && slot(h, 64)[1] === 0, 'pressure on channel 2 only');
  assert.ok(slot(h, 60)[2] === 0 && Math.abs(slot(h, 64)[2] - 64 / 127) < 1e-6, 'slide on channel 3 only');
  assert.ok(Math.abs(slot(h, 60)[3] - 24) < 1e-6 && slot(h, 64)[3] === 0, 'half the wheel at ±48 = 24 semitones');
  h.cc(101, 0, 0, 1); h.cc(100, 0, 0, 1); h.cc(6, 12, 0, 1); h.render(1);   // RPN 0: this channel bends ±12
  assert.ok(Math.abs(slot(h, 60)[3] - 6) < 1e-6);
  h.pushMIDI(0, 0xA0 | 2, 64, 100); h.render(1);                       // poly aftertouch: that note alone
  assert.ok(Math.abs(slot(h, 64)[1] - 100 / 127) < 1e-6);
  h.cc(123, 0); h.render(1);                                           // all notes off, any channel
  assert.deepEqual(slot(h, 60), [0, 0, 0, 0]); assert.deepEqual(slot(h, 64), [0, 0, 0, 0]);
});

test('the bundled poly synth example shows its notes on the keyboard without declaring anything', () => {
  const h = new Host();
  h.compile(fs.readFileSync(path.join(__dirname, '..', '..', 'Extension', 'Resources', 'default-library', 'examples', '08-polysynth-v1.js'), 'utf8'));
  h.noteOn(48, 80); h.render(64);
  assert.ok(Math.abs(h.probes[KEYS + 4 * 48] - 80 / 127) < 1e-6);
  assert.ok(h.rms() > 0.001, 'and still sounds');
});

test('the keyboard shows what the transforms let through: slideFix() conditions it, a transform can drop or rewrite', () => {
  const h = new Host();
  h.compile(`slideFix();
    midiTransform((m) => m.channel === 10 ? null : m);                 // no drums
    midiTransform((m) => { if (m.note != null) m.note += 12; return m; });   // an octave up
    let got = 0; function onMidi(m) { got++; } const n = probe("n");
    function process(i, o) { n.value = got; }`);
  h.noteOn(60, 100, 0, 0); h.cc(74, 0, 0, 0); h.render(1);
  h.cc(74, 50, 0, 0); h.render(1);                                     // the controller's jump: absorbed before anyone sees it
  assert.equal(slot(h, 72)[2], 0, 'slide stays put on the keyboard (and the note is an octave up)');
  assert.deepEqual(slot(h, 60), [0, 0, 0, 0]);
  h.noteOn(40, 100, 0, 9); h.render(1);                                // channel 10: dropped
  assert.deepEqual(slot(h, 52), [0, 0, 0, 0]);
  assert.equal(h.probes[0], 3, 'onMidi saw three messages, not four');
  h.compile(`function process(i, o) {}`);                              // a save starts the transforms over
  assert.equal(h.rt.midiTransforms.length, 0);
});
