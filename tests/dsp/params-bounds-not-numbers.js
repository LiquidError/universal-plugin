// @uprender: --blocks 20 --param-at 1:0=55 --swap-at 5:tests/dsp/params-bounds-not-numbers.js --expect-rms 0:0.2999:0.3001
// min and max that are text but not numbers pass param()'s own check ("high" < "low"). On a
// re-save, where Cutoff has a value to carry into that range, this took the Windows port's engine down. An
// engine may refuse the declaration or not (hence the try); the audio goes on either way.
state.saves = (state.saves || 0) + 1;
if (state.saves === 1) {
  param("Cutoff", { min: 0, max: 100, default: 10 });
} else {
  try { param("Cutoff", { min: "high", max: "low" }); } catch (e) {}
}

function process(inputs, outputs) {
  outputs[0] = 0.3;
}
