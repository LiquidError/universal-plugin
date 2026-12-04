// @uprender: --blocks 5 --quiet
// @expect-exit: 1
// An infinite loop in process() must be stopped by the watchdog (~250 ms), reported
// as an error, and mute the instance — instead of hanging the render thread forever.
// The test itself proves it: without the watchdog this run would never finish.
function process(inputs, outputs) {
  while (true) {}
}
