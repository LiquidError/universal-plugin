// @uprender: --midi 0:903C64 --midi 30720:803C00 --blocks 120 --expect-rms 0:0.02:0.2
// Exercises the library's signals per frame through the real engine: a Saw → SVF →
// DCBlocker graph at top level, an ADSR, onMidi; the sweep and the memo do the stepping.
// One note (C4) for 60 blocks, then release. Must produce sound and not blow up.
const osc = new Saw(0);
const env = new ADSR(0.005, 0.1, 0.7, 0.15);
const filt = new SVF(osc, 1200, 1.5);
const dc = new DCBlocker(filt);

function onMidi(m) {
  if (m.type === 'noteOn') osc.freq = mtof(m.note);
  env.onMidi(m);   // a noteOn triggers it, a noteOff releases it
}

function init() {
  if (Math.abs(mtof(69) - 440) > 1e-9) throw new Error("mtof(69) should be 440");
  if (Math.abs(ftom(440) - 69) > 1e-9) throw new Error("ftom(440) should be 69");
  if (Math.abs(dbToGain(-6.0206) - 0.5) > 1e-4) throw new Error("dbToGain(-6) should be 0.5");
}

function process(inputs, outputs) {
  const s = dc.value * env.value * 0.3;
  outputs[0] = s;
  outputs[1] = s;
}
