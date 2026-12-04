// @uprender: --library tests/fixtures/library.js --blocks 100 --swap-library-at 50:tests/fixtures/library-v2.js --expect-rms 0:0.3950:0.3956
// The patch uses a class and a function defined in library.js. At block 50 the
// library changes (level 0.25 → 0.5): the context restarts and the patch is
// recompiled against the new library. Output = constant level, so
// RMS = sqrt((50·0.25² + 50·0.5²)/100) = 0.3953. `state.inits` proves the restart.
const lfo = new Wobble(2);

function init() {
  state.inits = (state.inits || 0) + 1;
  if (state.inits !== 1) throw new Error("library change should have reset state");
}

function process(inputs, outputs) {
  outputs[0] = levelFromLibrary();
}
