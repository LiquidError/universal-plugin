// {{name}} — a new patch.
//
// A place to start: a sound that plays by itself, no MIDI needed. Two saws a little apart in
// pitch, through a filter that a slow sine (an LFO) opens and closes. Change anything — the
// waveforms, the LFO's rate, the filter — and press Save (⌘S) to hear it. The patch menu's
// examples show much more.

const pitch = param("Pitch", { min: 30, max: 1000, default: 110, unit: "Hz", curve: "log" });
const cutoff = param("Cutoff", { min: 100, max: 8000, default: 1200, unit: "Hz", curve: "log" });
const rate = param("Rate", { min: 0.02, max: 10, default: 0.2, unit: "Hz", curve: "log" });
const level = param("Level", { min: 0, max: 1, default: 0.3 });

const lfo = rate.sine();                                   // -1..1, `rate` times a second
const osc = add(pitch.saw(), pitch.mul(1.006).saw());      // two saws, slightly out of tune
const out = osc
  .lpf(lfo.map((x) => cutoff.value * Math.pow(2, x)), 2)   // the cutoff sweeps an octave each way
  .mul(level)
  .mul(0.5)
  .scope("out");                                           // draws it in the window

function process(inputs, outputs) {
  outputs[0] = outputs[1] = out.value;
}
