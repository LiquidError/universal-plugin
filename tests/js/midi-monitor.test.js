'use strict';
// The MIDI tracker (library): always on, like the keyboard's; what the MIDI monitor panel
// draws, in fixed probe slots below the output meter's (MIDI_OFFSET, MIDI_AT in library.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host } = require('./host');

const PATCH = `function process(i, o) {}`;   // no onMidi: the tracker runs anyway
const OFFSET = 65536 - 512 - 4 - 2632;
const AT = { count: 0, bpm: 1, transport: 2, chan: 8, cc: 136, noteCh: 2184, noteVel: 2312, log: 2440 };
const v = (h, i) => h.probes[OFFSET + i];
const chan = (h, ch, k) => v(h, AT.chan + (ch - 1) * 8 + k);
const logEntry = (h, i) => [0, 1, 2].map((k) => v(h, AT.log + (i % 64) * 3 + k));

test('the library and the tests agree on where the tracker is', () => {
  const h = new Host();
  h.compile(PATCH + `\nlog(MIDI_OFFSET, MIDI_SLOTS, JSON.stringify(MIDI_AT))`);
  const line = h.logLines.join('\n');
  assert.ok(line.includes(OFFSET + ' 2632'), line);
  for (const k of Object.keys(AT)) assert.ok(line.includes('"' + k + '":' + AT[k]), k);
});

test('per channel: notes with velocities, bend, pressure, program, controllers, announcements', () => {
  const h = new Host();
  h.compile(PATCH);
  h.noteOn(60, 96, 0, 1); h.noteOn(64, 50, 0, 1); h.render(1);
  assert.equal(v(h, AT.noteCh + 60), 2); assert.equal(v(h, AT.noteVel + 60), 96);
  assert.equal(chan(h, 2, 7), 2, 'two notes held on channel 2');
  h.noteOff(60, 0, 1); h.noteOn(64, 0, 0, 1); h.render(1);             // velocity-0 note-on = off
  assert.equal(v(h, AT.noteCh + 60), 0); assert.equal(v(h, AT.noteCh + 64), 0); assert.equal(chan(h, 2, 7), 0);
  h.bend(8192 - 4096, 0, 2); h.pressure(70, 0, 2); h.pushMIDI(0, 0xC2, 5); h.cc(74, 100, 0, 2); h.render(1);
  assert.equal(chan(h, 3, 1), -4096); assert.equal(chan(h, 3, 6), 1);
  assert.equal(chan(h, 3, 2), 71, 'pressure + 1'); assert.equal(chan(h, 3, 3), 6, 'program + 1');
  assert.equal(v(h, AT.cc + 2 * 128 + 74), 101, 'controller value + 1');
  assert.equal(v(h, AT.cc + 2 * 128 + 1), 0, 'never sent = 0');
  h.cc(101, 0, 0, 0); h.cc(100, 0, 0, 0); h.cc(6, 48, 0, 0); h.render(1);   // RPN 0 on channel 1
  assert.equal(chan(h, 1, 4), 49);
  h.cc(101, 0, 0, 0); h.cc(100, 6, 0, 0); h.cc(6, 15, 0, 0); h.render(1);   // RPN 6: an MPE lower zone of 15
  assert.equal(chan(h, 1, 5), 16);
  assert.ok(chan(h, 1, 0) === 6 && chan(h, 3, 0) === 4, 'messages counted per channel');
});

test('the log keeps the last 64 messages as they came; clock is a tempo, not a log entry', () => {
  const h = new Host();
  h.compile(PATCH);
  h.noteOn(60, 96, 0, 3); h.bend(8192 + 100, 0, 3); h.render(1);
  assert.equal(v(h, AT.count), 2);
  assert.deepEqual(logEntry(h, 0), [0x93, 60, 96]);
  assert.deepEqual(logEntry(h, 1), [0xE3, (8292) & 127, 8292 >> 7]);
  for (let i = 0; i < 70; i++) h.cc(1, i);
  h.render(1);
  assert.equal(v(h, AT.count), 72);
  assert.deepEqual(logEntry(h, 71), [0xB0, 1, 69]);
  const spt = 48000 / 24 / 2;   // 120 bpm: 24 clocks per beat, two beats a second
  h.pushMIDI(0, 0xFA);
  h.render(1);
  for (let k = 0; k < 48; k++) { h.pushMIDI(0, 0xF8); h.render(spt / 2); h.render(spt / 2); }
  assert.ok(Math.abs(v(h, AT.bpm) - 120) < 0.5, 'bpm ' + v(h, AT.bpm));
  assert.equal(v(h, AT.transport), 1);
  assert.equal(v(h, AT.count), 73, 'start logged, clocks not');
});

test('the MIDI monitor example runs, silent', () => {
  const h = new Host();
  h.compile(fs.readFileSync(path.join(__dirname, '..', '..', 'Extension', 'Resources', 'default-library', 'examples', '11-midi-monitor.js'), 'utf8'));
  h.noteOn(60, 100); h.render(64);
  assert.equal(h.rms(), 0);
  assert.equal(v(h, AT.noteCh + 60), 1);
});
