// v2 for params-values-follow-names.js and params-switch-resets.js.
const drive  = param("Drive",  { min: 0, max: 1,   default: 0.2 });
const res    = param("Res",    { min: 0, max: 1,   default: 0.4 });
const cutoff = param("Cutoff", { min: 0, max: 100, default: 10 });

function process(inputs, outputs) {
  outputs[0] = cutoff.value / 100;
}
