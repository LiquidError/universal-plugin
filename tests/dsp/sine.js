// @uprender: --blocks 100 --expect-rms 0:0.104:0.108 --expect-rms 1:0.104:0.108
// The starter patch, per frame: a 220 Hz sine at amplitude 0.15 → RMS 0.15/√2 ≈ 0.106.
let phase = 0;
const freq = 220;
const gain = 0.15;

function process(inputs, outputs) {
  const s = Math.sin(phase) * gain;
  phase += 2 * Math.PI * freq / sampleRate;
  if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  outputs[0] = outputs[1] = s;
}
