// Swap target for tests/dsp/params-rename-and-clamp.js.
const a = param("Drive", { min: 0, max: 1,   default: 0.2 });
const b = param("Tone",  { min: 0, max: 0.5, default: 0.4 });

function process(inputs, outputs) {
  outputs[0] = a.value * 0.1;
}
