// @uprender: --blocks 5 --quiet
// @expect-exit: 1
// The text of what process() throws comes from its toString(), which is user code too: an
// infinite loop there must be stopped like one in process(), not hang the render thread after
// process() has returned.
function process(inputs, outputs) {
  throw { toString() { while (true) {} } };
}
