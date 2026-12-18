// A top-level signal that process() never reads: only the sweep after each frame moves it.
// Blocks 5..19 of 20 then output 0.3 (all but the first frame): RMS = 0.3 * sqrt(7679 / 10240) = 0.2598.
let n = 0;
new (class extends Signal { compute() { return ++n; } })();
function process(inputs, outputs) { outputs[0] = n > 0 ? 0.3 : 0; }
