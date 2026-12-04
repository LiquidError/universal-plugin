// @uprender: --blocks 100 --param-at 1:0=0.9 --param-at 1:1=0.9 --param-at 1:2=0.9 --swap-at 50:tests/fixtures/params-v2.js --expect-value 0:0.2:0.2 --expect-value 1:0.5:0.5 --expect-value 2:0:0 --expect-decl 0:Drive:0:1:0.2 --expect-decl 1:Tone:0:0.5:0.4
// The value rule on re-save:
//   slot 0 "Gain" → now "Drive" (a new name)  → takes the new default (0.2)
//   slot 1 "Tone"  same name, max 1 → 0.5    → value kept but clamped (0.9 → 0.5)
//   slot 2 "Mix"   no longer declared         → reads 0 (the host sees which slots are in use)
const a = param("Gain", { min: 0, max: 1, default: 0.1 });
const b = param("Tone", { min: 0, max: 1, default: 0.4 });
const c = param("Mix",  { min: 0, max: 1, default: 0.6 });

function process(inputs, outputs) {
  outputs[0] = a.value * 0.1;
}
