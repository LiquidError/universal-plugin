// @uprender: --blocks 2 --quiet
// @expect-exit: 1
// An endless loop around a short built-in one. In the Windows port's V8 engine the optimizer
// dropped the outer loop's interrupt check here, so the watchdog fired and nothing stopped.
function process(inputs, outputs) {
  while (true) new Array(1000).fill(1.5);
}
