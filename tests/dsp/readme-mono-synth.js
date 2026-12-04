// @uprender: --midi 0:903C64 --midi 20480:803C00 --swap-at 50:tests/dsp/readme-mono-synth.js --midi 26112:903C64 --midi 46080:803C00 --blocks 120 --expect-rms 0:0.03:0.2
// The bundled "monosynth v1" example, verbatim. A note (released at block 40), the source
// re-saved at block 50 (the graph is rebuilt), then the note again: the new graph must
// sound. (Parameter values are the host's and survive the save.)
// monosynth v1: processing MIDI directly — use it from AU Instruments.
//
// onMidi(m) is called for each MIDI event at the exact frame it happens (m.type, m.note…);
// process() is called once per frame. The sound is a graph of signals, built
// once from the knobs: a saw at the note's pitch, through a lowpass, times an
// envelope that takes the MIDI itself (a noteOn triggers it, a noteOff releases it).
// Each signal computes once per frame, the first time it is read, and
// reads the others (the filter reads the oscillator; all of them read the knobs).
// Save rebuilds the graph: loop a few notes in Logic while you edit, and hear it.
//
// (polysynth v1 does all of this per key with the library's Synth class.)

const cutoff = param("Cutoff", { min: 100, max: 12000, default: 1500, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 12, default: 2 });
const release = param("Release", { min: 0.02, max: 3, default: 0.3, unit: "s" });

let note = 60, held = 0;   // the latest note wins; the sound stops when every key is up
const pitch = signal(() => mtof(note));
const env = new ADSR(0.01, 0.2, 0.6, release);   // the release time follows the knob
const out = pitch.saw().lpf(cutoff, reso).mul(env).mul(0.25);

function onMidi(m) {
  if (m.type === 'noteOn') { note = m.note; held++; env.onMidi(m); }
  else if (m.type === 'noteOff') { held = Math.max(0, held - 1); if (held === 0) env.onMidi(m); }
}

function process(inputs, outputs) {
  outputs[0] = outputs[1] = out.value;
}
