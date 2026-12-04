'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Host, ROOT } = require('./host');

const POLY = fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '08-polysynth-v1.js'), 'utf8');

// A minimal voice used by most tests: a sine with a plain AR envelope.
const SIMPLE = (extra = '') => `
class V extends Voice {
  constructor() { super(); this.osc = new Sine(this.pitch); this.env = new ADSR(0.001, 0.05, 1, 0.05); this.outL = this.osc.mul(this.env).mul(() => this.velocity * 0.2); ${extra} }
  onMidi(m) { super.onMidi(m); }
  level() { return this.env.value; }
}`;
// The wiring every synth patch has: a synth at the top level, the hooks forward to it.
// (state.synth is only so the test can look inside.)
const WIRED = (opts, extra = '') => SIMPLE(extra) + `
const synth = new Synth(${opts}); state.synth = synth;
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }`;

function synthOf(h) { return h.state.synth; }

test('note on makes sound, note off releases to silence', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 4 }`));
  const s = synthOf(h);
  assert.ok(s, 'synth built');
  assert.equal(s.voices.length, 4);
  h.render();
  assert.equal(h.rms(), 0, 'silent before any note');
  h.noteOn(60, 100);
  h.render(); h.render();
  assert.ok(h.rms() > 0.05, `sounding: ${h.rms()}`);
  assert.equal(s.activeVoices(), 1);
  assert.equal(s.heldVoices(), 1);
  h.noteOff(60);
  for (let i = 0; i < 30; i++) h.render();            // 30 × 512 / 48k = 0.32 s ≫ 50 ms release
  assert.ok(h.rms() < 1e-4, `silent after release: ${h.rms()}`);
  assert.equal(s.activeVoices(), 0);
});

test('sample-accurate: a note-on at offset 256 leaves the first 256 samples silent', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`));
  h.noteOn(60, 127, 256);
  h.render(512);
  const out = h.outputs[0];
  for (let i = 0; i < 256; i++) assert.equal(out[i], 0, `sample ${i}`);
  let energy = 0;
  for (let i = 256; i < 512; i++) energy += Math.abs(out[i]);
  assert.ok(energy > 0, 'energy after the offset');
});

test('polyphony and stealing: 9 notes on 8 voices steals the oldest; steal:none drops', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 8, steal: 'oldest' }`));
  let s = synthOf(h);
  for (let n = 0; n < 9; n++) { h.noteOn(48 + n, 100); h.render(); }
  assert.equal(s.activeVoices(), 8);
  assert.ok(!s.voices.some(v => v.note === 48), 'oldest (note 48) was stolen');
  assert.ok(s.voices.some(v => v.note === 56), 'newest is playing');
  h.compile(WIRED(`{ voice: V, maxVoices: 8, steal: 'none' }`));
  s = synthOf(h);
  for (let n = 0; n < 9; n++) h.noteOn(48 + n, 100);
  h.render();
  assert.equal(s.activeVoices(), 8);
  assert.ok(!s.voices.some(v => v.note === 56), '9th note dropped');
});

test('preferReleasing steals a released voice before a held one; quietest picks the lowest level', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 2, steal: 'quietest' }`));
  const s = synthOf(h);
  h.noteOn(60, 100); h.noteOn(64, 100); h.render();
  h.noteOff(60); h.render();                           // 60 is releasing
  h.noteOn(67, 100); h.render();
  assert.ok(s.voices.some(v => v.note === 67) && s.voices.some(v => v.note === 64) && !s.voices.some(v => v.note === 60));
});

test('sustain pedal holds note-offs until it is released', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`));
  const s = synthOf(h);
  h.cc(64, 127);
  h.noteOn(60, 100); h.render();
  h.noteOff(60); h.render();
  assert.equal(s.heldVoices(), 1, 'still gated while the pedal is down');
  assert.ok(s.voices.some(v => v.sustained));
  h.cc(64, 0); h.render();
  assert.equal(s.heldVoices(), 0, 'released when the pedal comes up');
});

test('pitch bend changes voice.freq(); CC state and channel filtering', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: 2, channel: 1 }`));
  const s = synthOf(h);
  h.noteOn(69, 100); h.render();
  const v = s.voices.find(x => x.active);
  assert.ok(Math.abs(v.freq() - 440) < 1e-9);
  h.bend(16383); h.render();                            // max up = (8191/8192) × 2 semitones
  assert.ok(Math.abs(v.freq() - 440 * Math.pow(2, (8191 / 8192) * 2 / 12)) < 1e-6, `bent: ${v.freq()}`);
  h.bend(8192); h.render();                             // centre
  assert.ok(Math.abs(v.freq() - 440) < 1e-9);
  h.cc(1, 64); h.render();
  assert.ok(Math.abs(s.modWheel.value - 64 / 127) < 1e-6);   // a Hold signal; cc[] is the raw array
  assert.ok(Math.abs(s.cc[1] - 64 / 127) < 1e-6);
  h.noteOn(72, 100, 0, 5);                              // channel 6: ignored
  h.render();
  assert.equal(s.activeVoices(), 1);
});

test('mono and legato modes keep a note stack', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, mode: 'legato' }`, `this.legatoCount = 0;`)
    .replace('onMidi(m) { super.onMidi(m);', 'onMidi(m) { super.onMidi(m); if (m.type === "noteOn" && m.legato) this.legatoCount++;'));
  const s = synthOf(h);
  assert.equal(s.voices.length, 1);
  const v = s.voices[0];
  h.noteOn(60, 100); h.render();
  h.noteOn(64, 100); h.render();
  assert.equal(v.note, 64);
  assert.equal(v.legatoCount, 1, 'second overlapping note is legato');
  h.noteOff(64); h.render();
  assert.equal(v.note, 60, 'falls back to the still-held note');
  assert.ok(v.gate);
  h.noteOff(60); h.render();
  assert.ok(!v.gate);
});

test('a save rebuilds the synth: held notes stop, the new voice code runs for new notes', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 4 }`));
  const s1 = synthOf(h);
  h.noteOn(60, 100); h.noteOn(64, 100);
  for (let i = 0; i < 5; i++) h.render();
  const before = h.rms();
  assert.ok(before > 0.05);
  h.compile(WIRED(`{ voice: V, maxVoices: 4 }`).replace('this.velocity * 0.2', 'this.velocity * 0.1'));
  const s2 = synthOf(h);
  assert.notEqual(s2, s1, 'a new synth object');
  assert.equal(s2.heldVoices(), 0, 'nothing held: the old notes are gone');
  h.render();
  assert.equal(h.rms(), 0, 'silent until played again');
  h.noteOn(60, 100); h.noteOn(64, 100);
  for (let i = 0; i < 5; i++) h.render();
  const after = h.rms();
  assert.ok(after > 0 && after < before, `new code is running (quieter): ${before} → ${after}`);
  // simple state next to it survives as usual
  h.compile(`let x; function init() { state.n ??= 0; state.n++; } function process(i, o) {}`);
  h.compile(`let x; function init() { state.n ??= 0; state.n++; } function process(i, o) {}`);
  assert.equal(h.state.n, 2);
});

test('composition: process() reads the synth, then an effect', () => {
  const h = new Host();
  h.compile(SIMPLE() + `
    const synth = new Synth({ voice: V });
    function onMidi(m) { synth.onMidi(m); }
    function process(inputs, outputs) {
      outputs[0] = outputs[1] = synth.value;
      outputs[0] += 0.05;   // "effect"
    }`);
  h.render();
  assert.ok(Math.abs(h.outputs[0][0] - 0.05) < 1e-6, 'process() ran with no notes: just the offset');
  h.noteOn(60, 100); h.render();
  assert.ok(h.rms() > 0.05, 'synth output plus offset');
});

test('a synth in a processBlock() patch dispatches MIDI itself via synth.processBlock()', () => {
  const h = new Host();
  h.compile(SIMPLE() + `
    function init() { state.synth = new Synth({ voice: V }); }
    function processBlock(inputs, outputs, frames, midi, midiCount) { state.synth.processBlock(inputs, outputs, frames, midi, midiCount); }`);
  h.noteOn(60, 100, 256);
  h.render(512);
  for (let i = 0; i < 256; i++) assert.equal(h.outputs[0][i], 0);
  assert.ok(h.rms() > 0, 'sound after the note-on');
});

test('all notes off (CC 123) and the user reset() hook release notes', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`) + ` function reset() { state.synth.allNotesOff(); }`);
  h.noteOn(60, 100); h.noteOn(64, 100); h.render();
  assert.equal(synthOf(h).heldVoices(), 2);
  h.cc(123, 0); h.render();
  assert.equal(synthOf(h).heldVoices(), 0, 'CC 123 handled by the synth');
  h.noteOn(60, 100); h.render();
  h.hostReset();
  assert.equal(synthOf(h).heldVoices(), 0, 'reset() forwarded by the user');
});

// ── per-note expression (MPE) ──
const A4 = 440;
function voiceOn(h, note, ch) { return synthOf(h).voices.find(v => v.active && v.note === note && v.channel === ch); }

test('the same note number on two channels is two notes; note-off matches the channel', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 4 }`));
  h.noteOn(60, 100, 0, 1); h.noteOn(60, 100, 0, 2); h.render();
  assert.equal(synthOf(h).heldVoices(), 2);
  h.noteOff(60, 0, 2); h.render();
  assert.equal(synthOf(h).heldVoices(), 1);
  assert.ok(voiceOn(h, 60, 2), 'channel 2 note (ch index 1) still held');
});

test('bend on a channel moves only the notes on that channel; several channels → MPE default ±48', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 4 }`));
  h.noteOn(69, 100, 0, 1); h.noteOn(69, 100, 0, 2); h.render();
  assert.ok(h.logLines.some(l => /treating them as MPE/.test(l)), 'the assumption is logged');
  h.bend(16383, 0, 1); h.render();                           // channel 2 (index 1) all the way up
  const v2 = voiceOn(h, 69, 2), v1 = voiceOn(h, 69, 3);   // host channel indices are 0-based
  assert.ok(Math.abs(v2.freq() - A4 * Math.pow(2, (8191 / 8192) * 48 / 12)) < 1e-3, `±48 on the member: ${v2.freq()}`);
  assert.ok(Math.abs(v1.freq() - A4) < 1e-9, 'the other channel is untouched');
});

test('mpe.bendRange overrides the MPE default (a LinnStrument at ±24)', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, mpe: { bendRange: 24 } }`));
  h.noteOn(69, 100, 0, 3); h.noteOn(60, 100, 0, 4); h.bend(16383, 0, 3); h.render();
  assert.ok(Math.abs(voiceOn(h, 69, 4).freq() - A4 * Math.pow(2, (8191 / 8192) * 24 / 12)) < 1e-3);
  assert.ok(!h.logLines.some(l => /treating them as MPE/.test(l)), 'no guess to announce');
});

test('an announced bend range (RPN 0) wins for that channel', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`));
  h.cc(101, 0, 0, 2); h.cc(100, 0, 0, 2); h.cc(6, 12, 0, 2);   // channel 3: ±12
  h.noteOn(69, 100, 0, 2); h.bend(16383, 0, 2); h.render();
  assert.ok(Math.abs(voiceOn(h, 69, 3).freq() - A4 * Math.pow(2, (8191 / 8192) * 12 / 12)) < 1e-3);
  assert.ok(h.logLines.some(l => /channel 3 announced/.test(l)));
});

test('the MPE configuration message makes a master channel whose bend reaches every note', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: 2 }`));
  h.cc(101, 0, 0, 0); h.cc(100, 6, 0, 0); h.cc(6, 15, 0, 0);   // lower zone: master ch 1, 15 members
  h.render();
  assert.equal(synthOf(h).master, 1);
  h.noteOn(69, 100, 0, 2); h.noteOn(69, 100, 0, 5); h.render();
  h.bend(16383, 0, 0); h.render();                             // master bend: ±2, to all
  for (const ch of [3, 6]) assert.ok(Math.abs(voiceOn(h, 69, ch).freq() - A4 * Math.pow(2, (8191 / 8192) * 2 / 12)) < 1e-3, `ch ${ch}`);
  h.bend(16383, 0, 2); h.render();                             // plus the note's own ±48
  assert.ok(Math.abs(voiceOn(h, 69, 3).freq() - A4 * Math.pow(2, (8191 / 8192) * 50 / 12)) < 1e-3);
});

test('pressure and slide sent before the note reach the voice at note-on; release velocity arrives', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`, `this.rel = -1;`).replace('onMidi(m) { super.onMidi(m);', 'onMidi(m) { super.onMidi(m); if (m.type === "noteOff") this.rel = m.velocity / 127;'));
  h.pressure(64, 0, 4); h.cc(74, 127, 0, 4); h.noteOn(60, 100, 0, 4); h.render();
  const v = voiceOn(h, 60, 5);
  assert.ok(Math.abs(v.pressure.value - 64 / 127) < 1e-6);
  assert.equal(v.slide.value, 1);
  h.pressure(127, 0, 4); h.render();
  assert.equal(v.pressure.value, 1);
  h.noteOff(60, 0, 4, 49); h.render();
  assert.ok(Math.abs(v.rel - 49 / 127) < 1e-6, 'release velocity in the noteOff message');
  assert.ok(Math.abs(v.releaseVelocity - 49 / 127) < 1e-6, 'and on the voice');
});

test('the sustain pedal holds every note whatever channel it is on', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`));
  h.noteOn(60, 100, 0, 2); h.noteOn(64, 100, 0, 7); h.cc(64, 127, 0, 0); h.render();
  h.noteOff(60, 0, 2); h.noteOff(64, 0, 7); h.render();
  assert.equal(synthOf(h).heldVoices(), 2, 'both sustained');
  h.cc(64, 0, 0, 0); h.render();
  assert.equal(synthOf(h).heldVoices(), 0);
});

test('bad options are rejected (init() throws, the save fails)', () => {
  const h = new Host();
  assert.throws(() => h.compile(`function init() { new Synth({}); } function process(i, o) {}`), /voice: YourVoiceClass/);
  assert.throws(() => h.compile(`class X {} function init() { new Synth({ voice: X }); } function process(i, o) {}`), /must extend Voice/);
  assert.throws(() => h.compile(WIRED(`{ voice: V, mode: 'duo' }`)), /mode must be/);
  assert.throws(() => h.compile(WIRED(`{ voice: V, maxVoices: 0 }`)), /maxVoices/);
  assert.throws(() => h.compile(WIRED(`{ voice: V, mpe: 'sometimes' }`)), /mpe must be/);
});

test('the bundled poly synth example plays a chord and is rebuilt by a re-save', () => {
  const h = new Host();
  h.compile(POLY);
  h.noteOn(60, 100); h.noteOn(64, 100); h.noteOn(67, 100);
  for (let i = 0; i < 4; i++) h.render();
  assert.ok(h.rms() > 0.02, `chord: ${h.rms()}`);
  h.compile(POLY.replace('default: 2500', 'default: 800'));
  h.render();
  assert.equal(h.rms(), 0, 'rebuilt: nothing held, silent until played again');
  h.noteOn(60, 100); h.noteOn(64, 100); h.noteOn(67, 100);
  for (let i = 0; i < 4; i++) h.render();
  assert.ok(h.rms() > 0.01, 'sounding again');
});

test('a voice owns its signals: collected at construction, swept only while the voice sounds', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 2 }`, `this.ticks = 0; this.counter = signal(() => ++this.ticks);`));
  const voices = synthOf(h).voices;
  assert.equal(voices[0].signals.length, 9, 'bend, pressure, slide, pitch, osc, env, the two mul() steps of outL, counter');
  h.render();
  assert.equal(voices[0].ticks, 0, 'an idle voice is not computed');
  h.noteOn(60, 100); h.render();
  assert.equal(voices[0].ticks, h.maxFrames, 'a sounding voice is swept every frame');
  assert.equal(voices[1].ticks, 0, 'the other voice is still idle');
  h.bend(8192 + 4096); h.render();                                   // +1 semitone of a ±2 range
  const v = voices[0];
  assert.ok(Math.abs(v.pitch.value - v.freq()) < 1e-9, 'pitch is freq() as a signal, bend included');
});

test('bend, pressure and slide are Hold signals: chainable, current at any moment, replaceable', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: 2 }`, `this.seen = -1; this.sl = this.slide.smooth(1);`) + `
    const seen = probe("seen");`);
  const s = synthOf(h);
  h.cc(74, 127); h.noteOn(60, 100); h.render();                       // the CC before the note, same block
  const v = s.voices.find(x => x.active);
  assert.equal(v.slide.value, 1, 'stored before noteOn');
  assert.ok(v.sl.value > 0.9, 'and chainable: a smoothed copy follows');
  h.pressure(64); h.render();
  assert.ok(Math.abs(v.pressure.value - 64 / 127) < 1e-6);
  h.bend(8192 + 4096); h.render();
  assert.ok(Math.abs(v.bend.value - 1) < 1e-6 && Math.abs(v.pitch.value - v.freq()) < 1e-9, 'bend in semitones, pitch follows');
  // a read inside noteOn sees a CC that arrived just before it (no memo on a Hold)
  h.compile(WIRED(`{ voice: V }`, `this.at = 0;`).replace('onMidi(m) { super.onMidi(m);', 'onMidi(m) { super.onMidi(m); if (m.type === "noteOn") this.at = this.slide.value;'));
  h.render();
  h.cc(74, 100); h.noteOn(60, 100); h.render();
  assert.ok(Math.abs(synthOf(h).voices.find(x => x.active).at - 100 / 127) < 1e-6, 'noteOn read the slide the CC just set');
  // a voice that assigns its own bend signal keeps it: the synth only writes Hold signals
  h.compile(WIRED(`{ voice: V }`, `this.bend = signal(() => 7);`));
  h.noteOn(60, 100); h.bend(16383); h.render();
  const w = synthOf(h).voices.find(x => x.active);
  assert.equal(w.bend.value, 7);
  assert.ok(Math.abs(w.freq() - mtofJS(67)) < 1e-6, 'pitch uses the voice\'s own bend');
});
function mtofJS(n) { return 440 * Math.pow(2, (n - 69) / 12); }

test('SlideFix: a controller that jumps mid-slide is delivered as a continuous CC 74', () => {
  const h = new Host();
  h.compile(`const fix = new SlideFix(); const out = probe("out", 64); let n = 0;
    function onMidi(m) { fix.transform(m); if (m.type === 'cc' && m.cc === 74) out.values[n++] = m.value; }
    function process(i, o) {}`);
  const feed = (vals, ch) => { for (const v of vals) h.cc(74, v, 0, ch); h.render(); };
  const got = (from, n) => Array.from(h.probes.subarray(from, from + n));
  const continuous = (xs) => xs.every((x, i) => i === 0 || Math.abs(x - xs[i - 1]) <= 24);
  // struck near the bottom, then slid upward: 0, a jump to 50, then smooth
  h.noteOn(60, 100, 0, 2); feed([0, 0, 50, 54, 58, 63, 70, 80, 90], 2);
  let d = got(0, 9);
  assert.deepEqual(d.slice(0, 3), [0, 0, 0], 'the jump is absorbed');
  assert.ok(continuous(d) && d[8] === 40, 'then it follows the finger: ' + d);
  // struck near the top (its own channel): 127 until the finger has moved, a jump down to 50, then smooth
  h.noteOn(64, 100, 0, 3); feed([127, 127, 50, 45, 40, 30], 3);
  d = got(9, 6);
  assert.deepEqual(d, [127, 127, 127, 122, 117, 107], 'continuous from 127: ' + d);
  // struck in the middle: 50, a jump to 127, then smooth downward
  h.noteOn(67, 100, 0, 4); feed([50, 127, 120, 110, 100], 4);
  d = got(15, 5);
  assert.deepEqual(d, [50, 50, 43, 33, 23], 'continuous from 50: ' + d);
  // a note-off starts the channel over: the next note's first value passes through
  h.noteOff(67, 0, 4); h.render();
  h.noteOn(60, 100, 0, 4); feed([120], 4);
  assert.equal(h.probes[20], 120);
  // other messages pass untouched
  h.compile(`const fix = new SlideFix(); const p = probe("p");
    function onMidi(m) { p.value = fix.transform(m).value; } function process(i, o) {}`);
  h.cc(1, 99); h.render(); assert.equal(h.probes[0], 99);
});

test('slideFix() at the top level conditions CC 74 before the synth sees it', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V }`) + ` slideFix();`);
  const s = synthOf(h);
  h.noteOn(60, 100, 0, 2); h.cc(74, 0, 0, 2); h.render();
  const v = s.voices.find(x => x.active);
  h.cc(74, 50, 0, 2); h.render();                        // the controller's jump
  assert.equal(v.slide.value, 0, 'absorbed');
  h.cc(74, 60, 0, 2); h.render();                        // the finger
  assert.ok(Math.abs(v.slide.value - 10 / 127) < 1e-6, 'followed');
  h.compile(WIRED(`{ voice: V }`) + ` slideFix({ gain: 2 });`)
  h.noteOn(60, 100, 0, 2); h.cc(74, 0, 0, 2); h.cc(74, 50, 0, 2); h.cc(74, 60, 0, 2); h.render();
  assert.ok(Math.abs(synthOf(h).voices.find(x => x.active).slide.value - 20 / 127) < 1e-6, 'gain applies');
});

test('a synth in a processBlock() patch goes through the transforms and the keyboard too', () => {
  const h = new Host();
  h.compile(SIMPLE() + `
    const synth = new Synth({ voice: V }); state.synth = synth;
    midiTransform((m) => { if (m.note != null) m.note += 7; return m; });
    function processBlock(inputs, outputs, frames, midi, midiCount) { synth.processBlock(inputs, outputs, frames, midi, midiCount); }`);
  h.noteOn(60, 100); h.render();
  assert.equal(synthOf(h).voices.find(x => x.active).note, 67, 'transformed');
  assert.ok(h.probes[65536 - 512 + 4 * 67] > 0, 'and on the keyboard');
});

// ─── one protocol: onMidi(m) on every signal ────────────────────────────────

test('a signal takes MIDI: an ADSR triggers on a noteOn (not a legato one), releases on a noteOff, is done once idle', () => {
  const h = new Host();
  h.compile(`
const env = new ADSR(0.001, 0.01, 1, 0.01); state.env = env;
function onMidi(m) { env.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = env.value; }`);
  const env = h.state.env;
  assert.ok(env.done(), 'idle from the start');
  h.noteOn(60, 100); h.render();
  assert.ok(!env.done() && h.rms() > 0.5, 'triggered by the noteOn');
  h.noteOff(60); for (let i = 0; i < 10; i++) h.render();
  assert.ok(env.done() && h.rms() < 1e-4, 'released by the noteOff, done once idle');
  env.onMidi({ type: 'noteOn', note: 60, velocity: 100, channel: 1, legato: true });
  assert.equal(env.stage, 0, 'a legato noteOn does not retrigger');
  env.onMidi({ type: 'cc', cc: 1, value: 3, channel: 1 });
  assert.equal(env.stage, 0, 'other messages are ignored');
});

test('a voice is its constructor: the synth hands the note\'s messages to the signals it made; done once the note is off and they are', () => {
  const h = new Host();
  h.compile(`
class V extends Voice {
  constructor() { super(); this.env = new ADSR(0.001, 0.05, 1, 0.02); this.outL = this.pitch.sine().mul(this.env).mul(() => this.velocity * 0.2); }
}
const synth = new Synth({ voice: V, maxVoices: 2 }); state.synth = synth;
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }`);
  const s = synthOf(h);
  h.noteOn(60, 100); h.render(); h.render();
  const v = s.voices.find(x => x.active);
  assert.ok(v && v.env.stage > 0 && h.rms() > 0.05, 'the envelope triggered, the voice sounds');
  assert.ok(!v.done(), 'held: not done, whatever the envelope says');
  h.noteOff(60); h.render();
  assert.equal(v.env.stage, 4, 'the envelope released');
  for (let i = 0; i < 20; i++) h.render();
  assert.ok(v.done() && !v.active && h.rms() < 1e-4, 'done once the release has ended; freed');
});

test('a voice with no envelope is gated: it sounds while the key is down and is freed at the note-off', () => {
  const h = new Host();
  h.compile(`
class G extends Voice { constructor() { super(); this.outL = this.pitch.sine().mul(0.2); } }
const synth = new Synth({ voice: G, maxVoices: 2 }); state.synth = synth;
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }`);
  const s = synthOf(h);
  h.noteOn(60, 100); h.render(); h.render();
  assert.ok(h.rms() > 0.1 && s.activeVoices() === 1, 'sounds while held');
  h.noteOff(60); h.render(); h.render();
  assert.ok(h.rms() < 1e-6 && s.activeVoices() === 0, 'silent and freed after the note-off');
});

test('every message for the note reaches the voice: channel messages, the mono stack\'s legato re-trigger, the pedal\'s release', () => {
  const SEEN = (opts) => `
class V extends Voice {
  constructor() { super(); this.env = new ADSR(0.001, 0.05, 1, 0.02); this.outL = this.pitch.sine().mul(this.env).mul(0.2); this.seen = []; }
  onMidi(m) { super.onMidi(m); this.seen.push(m.type + (m.legato ? '/legato' : '') + ':' + (m.note != null ? m.note : m.cc != null ? m.cc : '')); }
}
const synth = new Synth(${opts}); state.synth = synth;
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }`;
  let h = new Host();
  h.compile(SEEN(`{ voice: V, maxVoices: 2 }`));
  h.noteOn(60, 100); h.cc(74, 90); h.bend(9000); h.pressure(40); h.cc(1, 5); h.noteOff(60); h.render();
  const v = synthOf(h).voices.find(x => x.seen.length);
  assert.equal(v.seen.join(' '), 'noteOn:60 cc:74 pitchBend: channelAftertouch: cc:1 noteOff:60');
  assert.ok(Math.abs(v.slide.value - 90 / 127) < 1e-6 && Math.abs(v.pressure.value - 40 / 127) < 1e-6, 'expression set before the message arrives');

  h = new Host();
  h.compile(SEEN(`{ voice: V, mode: 'legato' }`));
  h.noteOn(60, 100); h.noteOn(64, 80); h.noteOff(64); h.noteOff(60); h.render();
  assert.equal(synthOf(h).voices[0].seen.join(' '), 'noteOn:60 noteOn/legato:64 noteOn/legato:60 noteOff:60',
    'the fall back to the held note is a legato noteOn the synth makes');

  h = new Host();
  h.compile(SEEN(`{ voice: V, maxVoices: 2 }`));
  h.cc(64, 127); h.noteOn(60, 100); h.noteOff(60); h.render();
  const w = synthOf(h).voices.find(x => x.seen.length);
  assert.equal(w.seen.join(' '), 'noteOn:60', 'held by the pedal: no noteOff yet');
  h.cc(64, 0); h.render();
  assert.equal(w.seen.join(' '), 'noteOn:60 noteOff:60 cc:64', 'the pedal up is the noteOff (then the CC itself, the voice still sounding)');
});

test('synth.noteOn(note, velocity, channel) and synth.noteOff(note, channel) from the patch are the same as the messages', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, maxVoices: 2 }`));
  const s = synthOf(h);
  s.noteOn(62, 0.5); h.render(); h.render();
  const v = s.voices.find(x => x.active);
  assert.ok(v && v.note === 62 && v.channel === 1 && Math.abs(v.velocity - 0.5) < 0.01 && h.rms() > 0.02, 'playing');
  s.noteOff(62); h.render();
  assert.ok(!v.gate && v.env.stage === 4, 'released');
});

test('bendRange { down, up }: a wheel that dives further than it rises', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: { down: 24, up: 3 } }`));
  h.noteOn(69, 100, 0, 0); h.bend(0, 0, 0); h.render();            // all the way down
  const v = voiceOn(h, 69, 1);
  assert.ok(Math.abs(v.freq() - A4 * Math.pow(2, -24 / 12)) < 1e-6, `two octaves down: ${v.freq()}`);
  h.bend(16383, 0, 0); h.render();                                   // all the way up
  assert.ok(Math.abs(v.freq() - A4 * Math.pow(2, (8191 / 8192) * 3 / 12)) < 1e-6, `a minor third up: ${v.freq()}`);
});

test('a plain keyboard on channel 1 bends by bendRange even when the patch gives mpe.bendRange', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: { down: 12, up: 2 }, mpe: { bendRange: 24 } }`));
  h.noteOn(69, 100, 0, 0); h.bend(0, 0, 0); h.render();
  assert.ok(Math.abs(voiceOn(h, 69, 1).freq() - A4 / 2) < 1e-6, 'the wheel, not the per-note range');
  h.noteOn(60, 100, 0, 3); h.bend(16383, 0, 3); h.render();          // a note on channel 4: an MPE member
  assert.ok(Math.abs(voiceOn(h, 60, 4).freq() - 261.6255653005986 * Math.pow(2, (8191 / 8192) * 24 / 12)) < 1e-3, 'the member uses mpe.bendRange');
});

test('bendRange given as params: turning the knob moves a held bend', () => {
  const h = new Host();
  h.compile(`const down = param("Bend down", { min: 0, max: 48, default: 12 });\n` + WIRED(`{ voice: V, bendRange: { down, up: 2 } }`));
  h.noteOn(69, 100, 0, 0); h.bend(0, 0, 0); h.render();
  const v = voiceOn(h, 69, 1);
  assert.ok(Math.abs(v.freq() - A4 / 2) < 1e-6, `an octave down: ${v.freq()}`);
  h.setParam(0, 24); for (let i = 0; i < 20; i++) h.render();       // (params glide: give it a few blocks)
  assert.ok(Math.abs(v.freq() - A4 / 4) < 1e-3, `two octaves down after the knob: ${v.freq()}`);
});

test('the on-screen keyboard\'s channel announces ±48 and leaves the wheel on channel 1 alone', () => {
  const h = new Host();
  h.compile(WIRED(`{ voice: V, bendRange: { down: 24, up: 3 } }`));
  h.cc(101, 0, 0, 1); h.cc(100, 0, 0, 1); h.cc(6, 48, 0, 1); h.cc(38, 0, 0, 1); h.cc(101, 127, 0, 1); h.cc(100, 127, 0, 1);   // channel 2, as the widget does
  h.noteOn(60, 100, 0, 1); h.noteOn(69, 100, 0, 0); h.render();
  assert.ok(!h.logLines.some(l => /treating them as MPE/.test(l)), 'a keyboard on 1 and the widget on 2 is not MPE');
  const fifth = Math.round(8192 + 8192 * 7 / 48);                   // what the widget sends for C → G
  h.bend(0, 0, 0); h.bend(fifth, 0, 1); h.render();
  assert.ok(Math.abs(voiceOn(h, 69, 1).freq() - A4 / 4) < 1e-6, 'the wheel dives two octaves');
  assert.ok(Math.abs(voiceOn(h, 60, 2).freq() - 261.6255653005986 * Math.pow(2, (fifth - 8192) / 8192 * 48 / 12)) < 1e-6, 'the widget bends C a fifth (to the nearest 14-bit step)');
});
