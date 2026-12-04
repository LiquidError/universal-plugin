// {{name}} — a new patch.
//
// A place to start: a sound that plays by itself, written with only what's built in. A sine
// whose pitch a slow sine wobbles. Change anything and press Save (⌘S) to hear it.

const pitch = param("Pitch", { min: 30, max: 2000, default: 220, unit: "Hz", curve: "log" });
const depth = param("Wobble", { min: 0, max: 1, default: 0.1 });
const level = param("Level", { min: 0, max: 1, default: 0.2 });

let phase = 0, lfo = 0;

function process(inputs, outputs) {
  lfo += 0.5 / sampleRate;                                  // half a turn a second
  const f = pitch.value * (1 + depth.value * Math.sin(2 * Math.PI * lfo));
  phase = (phase + f / sampleRate) % 1;
  outputs[0] = outputs[1] = Math.sin(2 * Math.PI * phase) * level.value;
}
