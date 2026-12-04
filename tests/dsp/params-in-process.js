// @uprender: --blocks 3 --quiet
// @expect-exit: 1
// param() inside process() is an error (declarations only at top level / init()).
function process(inputs, outputs) {
  const p = param("Late", { min: 0, max: 1 });
  outputs[0] = p.value;
}
