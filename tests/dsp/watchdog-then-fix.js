// @uprender: --blocks 100 --swap-at 10:tests/fixtures/fixed.js --expect-rms 0:0.28:0.30
// @expect-exit: 1
// After the watchdog stops a runaway process() (block 0), a save with fixed code
// (block 10) must compile and run — the whole point. Blocks 10..99 output 0.3:
// RMS = sqrt(90·0.09/100) = 0.2846. Exit 1 because the loop was (rightly) reported.
function process(inputs, outputs) {
  while (true) {}
}
