// @uprender: --blocks 2 --quiet
// @expect-exit: 1
// An infinite loop in init() is stopped by the (longer, 5 s) compile watchdog.
function init() {
  let x = 0;
  while (true) { x++; }
}
function process(inputs, outputs) {
  outputs[0] = 0.1;
}
