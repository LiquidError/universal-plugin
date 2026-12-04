// {{name}} — a new patch.
//
// A place to start: an audio effect. What comes in goes out, through a lowpass filter and a
// gain. Change anything — try .hpf(), .delay(time), or .compress() — and press Save (⌘S)
// to hear it. The patch menu's examples show much more.

const cutoff = param("Cutoff", { min: 100, max: 20000, default: 20000, unit: "Hz", curve: "log" });
const gain = param("Gain", { min: 0, max: 2, default: 1 });

const left = input(0).lpf(cutoff).mul(gain);
const right = input(numInputs > 1 ? 1 : 0).lpf(cutoff).mul(gain);

function process(inputs, outputs) {
  outputs[0] = left.value;
  outputs[1] = right.value;
}
