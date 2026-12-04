// @uprender: --blocks 10 --expect-probe 0:0.5:0.5 --expect-probe 1:5119:5121 --expect-rms 0:0.0:0.001
// probe("name") declares a slot the patch writes for its UI; slot = declaration
// order. The host reads them (JSEngineCopyProbeValues) — here after the run.
const level = probe("level");
const count = probe("frames");
let n = 0;

function process(inputs, outputs) {
  n++;
  level.value = 0.5;
  count.value = n;
}
