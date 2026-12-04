// @uprender: --library tests/fixtures/library-broken.js --blocks 10 --expect-rms 0:0.2999:0.3001 --quiet
// @expect-exit: 1
// A library with a syntax error is reported (exit 1) but the patch, which
// doesn't depend on it, still compiles and runs.
function process(inputs, outputs) {
  outputs[0] = 0.3;
}
