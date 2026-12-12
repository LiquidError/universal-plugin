// @uprender: --blocks 2 --quiet
// @expect-exit: 1
// An endless loop around a short built-in one. V8's optimizer used to drop the outer loop's
// interrupt check here, so the watchdog fired and nothing stopped.
function process(inputs, outputs) {
  while (true) new Array(1000).fill(1.5);
}
