// @uprender: --blocks 3 --quiet
// @expect-exit: 1
// Defining both process() and processBlock() is a compile error.
function process(inputs, outputs) {}
function processBlock(inputs, outputs, frames) {}
