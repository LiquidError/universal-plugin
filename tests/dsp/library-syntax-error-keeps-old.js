// @uprender: --library tests/fixtures/library.js --blocks 100 --swap-library-at 50:tests/fixtures/library-broken.js --expect-rms 0:0.2499:0.2501 --quiet
// @expect-exit: 1
// At block 50 a library that doesn't parse arrives. It is refused (reported:
// exit 1) and the previous library keeps running: no context restart, so
// `state` survives and the level stays 0.25 for all 100 blocks.
const lfo = new Wobble(2);

function init() {
  state.inits = (state.inits || 0) + 1;
  if (state.inits !== 1) throw new Error("a refused library should not restart the context");
}

function process(inputs, outputs) {
  outputs[0] = levelFromLibrary();
}
