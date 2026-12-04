// @uprender: --blocks 100 --swap-at 50:tests/fixtures/broken.js --expect-rms 0:0.2999:0.3001 --quiet
// @expect-exit: 1
// A save that fails to compile is reported (exit 1) but the previous version keeps
// running: the output stays at the constant 0.3 for all 100 blocks.
function process(inputs, outputs) {
  outputs[0] = 0.3;
}
