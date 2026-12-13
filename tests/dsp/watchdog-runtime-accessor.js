// @uprender: --runtime tests/dsp/watchdog-runtime-accessor.js --library none --blocks 2 --quiet
// @expect-exit: 1
// This file is the runtime here (--runtime). Reading the __rt it defines never returns: the limit
// on evaluating the runtime covers what the engine reads from it afterwards.
Object.defineProperty(globalThis, '__rt', { get() { while (true) {} } });
