// {{name}} — a new patch.
//
// A place to start: an audio effect, written with only what's built in. What comes in goes
// out through a one-pole lowpass and a gain. Change anything and press Save (⌘S).

const cutoff = param("Cutoff", { min: 100, max: 20000, default: 20000, unit: "Hz", curve: "log" });
const gain = param("Gain", { min: 0, max: 2, default: 1 });

const left = input(0), right = input(numInputs > 1 ? 1 : 0);
let l = 0, r = 0;

function process(inputs, outputs) {
  const a = 1 - Math.exp(-2 * Math.PI * cutoff.value / sampleRate);
  l += (left.value - l) * a;
  r += (right.value - r) * a;
  outputs[0] = l * gain.value;
  outputs[1] = r * gain.value;
}
