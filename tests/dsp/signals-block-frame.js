// @uprender: --blocks 20 --expect-rms 0:0.13:0.15 --expect-probe 0:1:1
// Signals in a processBlock() patch: the patch advances __rt.frame itself, once per frame,
// so a top-level Sine moves (its sweep happens here too, via Signal.sweep). A 0.2 sine → rms 0.1414.
const osc = new Sine(440);
const moved = probe("moved");
function processBlock(inputs, outputs, frames) {
  let last = 0;
  for (let i = 0; i < frames; i++) {
    __rt.frame++;
    const s = osc.value * 0.2;
    outputs[0][i] = s; outputs[1][i] = s;
    if (s !== last) moved.value = 1;
    last = s;
    Signal.sweep();
  }
}
