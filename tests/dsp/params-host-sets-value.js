// @uprender: --blocks 100 --param-at 1:0=0.5 --expect-rms 0:0.4975:0.4983 --expect-value 0:0.5:0.5
// The host writes slot 0 before block 1. Block 0 outputs the default 0.2, the other
// 99 blocks output 0.5: RMS = sqrt((0.04 + 99·0.25)/100) = 0.4979. Uses .target
// (unsmoothed) so the step is exact.
const level = param("Level", { min: 0, max: 1, default: 0.2 });

function process(inputs, outputs) {
  outputs[0] = level.target;
}
