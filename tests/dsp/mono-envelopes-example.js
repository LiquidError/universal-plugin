// @uprender: --midi 0:903C64 --midi 40000:803C00 --blocks 90 --expect-rms 0:0.01:0.3 --expect-probe 0:4:4 --expect-probe 3:4:4
// The bundled "monosynth v2" example, verbatim: a note, then release.
// Must sound; at the end of the run (during the release) both envelope probes say stage 4.
// monosynth v2: fancy envelope UI — a filter envelope and an amp envelope you can see
// and drag, with a dot riding each curve while a note sounds. Use it from AU
// Instruments.
//
// ui(root) runs in the plug-in window: the same file, a different realm. The
// EnvelopeEditor and the knobs are library code, bound to this patch's params;
// the EnvelopeProbes carry each envelope's position from process() to the UI.

const cutoff = param("Cutoff", { min: 100, max: 12000, default: 900, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 12, default: 3 });
const envAmt = param("Env amount", { min: 0, max: 4, default: 2.5 });
const keyTrack = param("Key track", { min: 0, max: 1, default: 1 });   // 1: the cutoff follows the note (middle C = as set); 0: fixed
const fA = param("Filter A", { min: 0, max: 4, default: 0.01, unit: "s" });
const fD = param("Filter D", { min: 0.01, max: 4, default: 0.35, unit: "s", curve: "log" });
const fS = param("Filter S", { min: 0, max: 1, default: 0.2 });
const fR = param("Filter R", { min: 0, max: 6, default: 0.4, unit: "s" });
const aA = param("Amp A", { min: 0, max: 4, default: 0.005, unit: "s" });
const aD = param("Amp D", { min: 0.01, max: 4, default: 0.2, unit: "s", curve: "log" });
const aS = param("Amp S", { min: 0, max: 1, default: 0.7 });
const aR = param("Amp R", { min: 0, max: 6, default: 0.3, unit: "s" });

const filterPos = new EnvelopeProbe("filter");   // audio writes, UI reads
const ampPos = new EnvelopeProbe("amp");

class Lead extends Voice {
  constructor() {
    super();
    this.fEnv = new ADSR(fA, fD, fS, fR);            // the envelopes read their times from the knobs
    this.aEnv = new ADSR(aA, aD, aS, aR);
    const open = cutoff.map((c) => {   // the cutoff: the knob, key tracking, the filter envelope
      const track = Math.pow(this.pitch.value / mtof(60), keyTrack.value);   // bend included
      return Math.min(c * track * Math.pow(2, envAmt.value * this.fEnv.value), 0.45 * sampleRate);
    });
    this.outL = this.pitch.saw().lpf(open, reso).mul(this.aEnv).mul(() => 0.25 * (0.5 + 0.5 * this.velocity));
    filterPos.watch(this.fEnv, this); ampPos.watch(this.aEnv, this);   // the UI's dots follow this voice
  }
  // Both envelopes get the note's MIDI from the voice: they trigger at the noteOn and release
  // at the noteOff; the voice is done once the note is off and both have finished (so the
  // filter's dot finishes its curve too).
}

const synth = new Synth({ voice: Lead, mode: 'legato', bendRange: 2 });

function onMidi(m) {
  synth.onMidi(m);
}

function process(inputs, outputs) {
  outputs[0] = outputs[1] = synth.value;
}

function ui(root) {
  const filter = new EnvelopeEditor(root, { attack: fA, decay: fD, sustain: fS, release: fR }, { title: "Filter envelope" });
  const amp = new EnvelopeEditor(root, { attack: aA, decay: aD, sustain: aS, release: aR }, { title: "Amp envelope" });
  addKnobStrip(root, [cutoff, reso, envAmt, keyTrack]);
  addKeyboardWidget(root);
  onFrame(() => { filter.follow(filterPos); amp.follow(ampPos); });
}
