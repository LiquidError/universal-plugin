// @uprender: --input sine:440:0.5 --blocks 50 --expect-rms 0:0.352:0.356 --expect-rms 1:0.352:0.356
// Input sine at amplitude 0.5 → RMS 0.3536 must come out unchanged, per frame.
function process(inputs, outputs) {
  outputs[0] = inputs[0];
  outputs[1] = inputs[1];
}
