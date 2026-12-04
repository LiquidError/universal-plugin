// @uprender: --blocks 100 --param-at 1:0=55 --param-at 1:1=0.9 --swap-at 50:tests/fixtures/params-reordered.js --expect-value 0:0.2:0.2 --expect-value 1:0.9:0.9 --expect-value 2:55:55 --expect-decl 0:Drive:0:1:0.2 --expect-decl 2:Cutoff:0:100:10
// Values follow names on a re-save: the v2 file inserts "Drive" first and swaps the
// other two. Cutoff keeps 55 in its new slot 2, Res keeps 0.9 in slot 1, Drive
// starts at its default.
const cutoff = param("Cutoff", { min: 0, max: 100, default: 10 });
const res    = param("Res",    { min: 0, max: 1,   default: 0.4 });

function process(inputs, outputs) {
  outputs[0] = cutoff.value / 100;
}
