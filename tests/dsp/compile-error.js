// @uprender: --blocks 3 --quiet
// @expect-exit: 1
// A syntax error must be reported as an engine error (exit 1), not crash.
function process(inputs, outputs, frames) {
  outputs[0][0] = ;
}
