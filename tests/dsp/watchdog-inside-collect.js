// @uprender: --blocks 20 --swap-at 5:tests/fixtures/unread-signal.js --expect-rms 0:0.255:0.265
// @expect-exit: 1
// The time limit stops this compile inside Signal.collect(), as an endless loop in a Voice's
// constructor would, and a stopped script runs no finally: the library's collector stays set. The
// next save's top-level signals must still be swept (the fixture's only moves when it is).
Signal.collect(() => { for (;;); });
function process() {}
