// @uprender: --blocks 3 --quiet
// @expect-exit: 1
// An exception thrown inside process() is reported (exit 1) and mutes the output.
function process(inputs, outputs) {
  throw new Error("boom");
}
