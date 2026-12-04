// @uprender: --blocks 100 --param-at 1:0=0.7 --reset-at 50 --expect-value 0:0.7:0.7 --expect-rms 0:0.6965:0.6975
// Parameter values belong to the host, so Restart (fresh JS context) keeps them:
// after the reset at block 50 the value is still 0.7, not the default.
// RMS = sqrt((0.3² + 99·0.7²)/100) = 0.6970. Uses .target so the step is exact.
const level = param("Level", { min: 0, max: 1, default: 0.3 });

function process(inputs, outputs) {
  outputs[0] = level.target;
}
