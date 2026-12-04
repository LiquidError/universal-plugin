// @uprender: --midi 0:903C64 --midi 512:904064 --midi 1024:904364 --midi 96000:803C00 --midi 96000:804000 --midi 96000:804300 --blocks 260 --expect-rms 0:0.02:0.3
// The bundled "polysynth v1" example, verbatim: a chord, then release. Must make sound
// and run without errors through the real engine.
// polysynth v1: bare bones — use it from AU Instruments on a software-instrument track.
//
// You write ONE voice; the library's Synth plays it for every key that's down,
// with voice stealing, sustain pedal, pitch bend and per-note expression (MPE).
// Edit the voice — the waveform, the envelope, the filter — press Save, play again.

const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2500, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 10, default: 1.2 });
const release = param("Release", { min: 0.02, max: 4, default: 0.5, unit: "s" });
const detune = param("Detune", { min: 0, max: 30, default: 8, unit: "cents" });

class SawVoice extends Voice {
  constructor() {
    super();
    // The voice is a graph of signals, built once here; the synth reads this.outL. this.pitch is
    // the note's frequency in Hz (with bend, per note under MPE); map() runs a function on a
    // value, and a plain function is a value computed when it's read.
    this.env = new ADSR(0.005, 0.15, 0.6, release);   // triggered by the note's noteOn, released by its noteOff
    const osc1 = this.pitch.saw();
    const osc2 = this.pitch.map((f) => f * Math.pow(2, detune.value * (1 + this.slide.value) / 1200)).saw(0.37);   // detuned; slide (CC 74) widens it
    const open = cutoff.map((c) => Math.min(c * (0.3 + 0.7 * this.env.value + this.pressure.value), 0.45 * sampleRate));   // the envelope and pressure open the filter
    this.outL = osc1.add(osc2).lpf(open, reso).mul(this.env).mul(() => 0.12 * (0.4 + 0.6 * this.velocity));   // the voice's sound; velocity is 0..1
  }
  // The synth hands every MIDI message for the note to the voice, and the voice to the signals
  // it made here: the envelope triggers and releases itself. The voice is done — free for the
  // next note — once the note is off and the envelope has finished. (To do more at a note,
  // override onMidi(m) and call super.onMidi(m); see the sampler.)
  level() { return this.env.value; }               // lets steal: 'quietest' pick sensibly
}

// The synth is a signal: its value is the mix of the sounding voices, rebuilt on every
// save (held notes stop; play again). Everything it does — voice allocation, stealing,
// the sustain pedal, pitch bend, per-note expression — is in the library's Synth class;
// read it, change it. With an MPE controller each note bends, presses and slides on its
// own. mpe.bendRange is the per-note bend range your controller is set to (MPE's default
// is 48; a LinnStrument often 24); bendRange is for a plain keyboard's wheel.
const synth = new Synth({ voice: SawVoice, maxVoices: 8, steal: 'oldest', bendRange: 2, mpe: { bendRange: 24 } });

function onMidi(m) {
  synth.onMidi(m);
}

function process(inputs, outputs) {
  outputs[0] = outputs[1] = synth.value;
  // ... add effects here, after the synth (synth.lpf(cutoff), say) ...
}
