// @uprender: --blocks 2 --quiet
// @expect-exit: 1
// The engine reads init, process and reset from what __rt.collect() returns. __rt is a plain
// global a patch can change, so those reads may run user code: the 5 s compile limit covers them.
__rt.collect = function () {
  return { get process() { while (true) {} } };
};
function process(inputs, outputs) {}
