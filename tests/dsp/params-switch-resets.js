// @uprender: --blocks 100 --param-at 1:0=55 --param-at 1:1=0.9 --switch-at 50:tests/fixtures/params-reordered.js --expect-value 0:0.2:0.2 --expect-value 1:0.4:0.4 --expect-value 2:10:10
// Switching to a different patch (linking a file, loading an example) resets
// every parameter to the new patch's defaults, even where names match.
const cutoff = param("Cutoff", { min: 0, max: 100, default: 10 });
const res    = param("Res",    { min: 0, max: 1,   default: 0.4 });

function process(inputs, outputs) {
  outputs[0] = cutoff.value / 100;
}
