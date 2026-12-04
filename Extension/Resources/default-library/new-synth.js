// {{name}} — a new patch.
//
// A place to start: a polyphonic synth. You write one voice (an oscillator through a
// filter, shaped by an envelope); the library's Synth plays it for every key that's down.
// Change anything — the waveform (saw, pulse, tri, sine), the filter, the envelope's
// times — and press Save (⌘S) to hear it. The patch menu's examples show much more.

const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2400, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 10, default: 1 });
const release = param("Release", { min: 0.01, max: 4, default: 0.3, unit: "s" });
const level = param("Level", { min: 0, max: 1, default: 0.5 });

class MyVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(0.005, 0.2, 0.7, release);   // attack, decay, sustain, release
    this.outL = this.pitch.saw()                       // this.pitch: the note, in Hz
      .lpf(cutoff, reso)
      .mul(env)
      .mul(() => 0.2 * level.value * (0.3 + 0.7 * this.velocity));
  }
}

const synth = new Synth({ voice: MyVoice, maxVoices: 8 });
const out = synth.limit();   // keeps a big chord from clipping

function onMidi(m) {
  synth.onMidi(m);
}

function process(inputs, outputs) {
  outputs[0] = outputs[1] = out.value;
}
