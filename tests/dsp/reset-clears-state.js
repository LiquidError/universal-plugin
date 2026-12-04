// @uprender: --blocks 100 --swap-at 25:tests/dsp/reset-clears-state.js --reset-at 50 --expect-rms 0:0.1322:0.1324
// init() counts how many times it has run in this context. Output = count/10.
//   blocks  0–24: first compile, count 1        → 0.1
//   blocks 25–49: re-save of the same source     → 0.2 (state kept, top-level `let` re-evaluated fine)
//   blocks 50–99: reset → fresh state, count 1   → 0.1
// RMS = sqrt((25·0.01 + 25·0.04 + 50·0.01)/100) = 0.13229.
let level = 0;
function init() {
  state.inits = (state.inits || 0) + 1;
  level = state.inits / 10;
}
function process(inputs, outputs) {
  outputs[0] = level;
}
