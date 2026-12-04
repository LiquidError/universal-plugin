// Sine wave v2: parameters — sine wave v1 with two knobs.
//
// The same sine as sine wave v1, with its two numbers turned into
// parameters. param() declares one: a knob above the editor, automatable in
// the host. Read it with .value — it is smoothed a little and updated every
// frame, so turning the knob doesn't click. (.target is the unsmoothed host
// value.) The knobs keep their positions across saves.

const freq = param("Frequency", { min: 20, max: 2000, default: 220, unit: "Hz", curve: "log" });
const gain = param("Gain", { min: 0, max: 1, default: 0.15 });

let phase = 0;

function process(inputs, outputs) {
  const s = Math.sin(phase) * gain.value;
  phase += 2 * Math.PI * freq.value / sampleRate;
  if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  outputs[0] = outputs[1] = s;
}
