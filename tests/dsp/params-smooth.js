// @uprender: --frames 480 --blocks 3 --param-at 1:0=1 --expect-rms 0:0.49:0.52
// .value glides toward a changed host value with a 10 ms time constant (default
// `smooth`), advanced by the runtime every frame. At 48 kHz that is 480 samples =
// one block here. Block 0 = 0 (default); block 1 ramps 0 → 0.63; block 2 ramps
// 0.63 → 0.86. RMS ≈ 0.50. A stepped value (.target) would give sqrt(2/3) = 0.816.
const level = param("Level", { min: 0, max: 1, default: 0 });

function process(inputs, outputs) {
  outputs[0] = level.value;
}
