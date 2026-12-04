// @uprender: --blocks 100 --swap-at 50:tests/fixtures/state-v2.js --expect-rms 0:0.3950:0.3956
// v1 (this file) parks a value in `state` and outputs 0.25. At block 50 the source
// is hot-swapped for state-v2.js, which only *reads* state and outputs 2× → 0.5.
// RMS over all 100 blocks = sqrt((50·0.25² + 50·0.5²)/100) = 0.3953.
function init() {
  state.level ??= new Float32Array(1);
  state.level[0] = 0.25;
}
function process(inputs, outputs) {
  outputs[0] = state.level[0];
}
