// @uprender: --blocks 100 --expect-rms 0:0.104:0.108 --expect-rms 1:0.104:0.108
// The same sine through the raw block API, processBlock(inputs, outputs, frames, midi, midiCount).
let phase = 0;
const freq = 220;
const gain = 0.15;

function processBlock(inputs, outputs, frames) {
  const inc = 2 * Math.PI * freq / sampleRate;
  for (let i = 0; i < frames; i++) {
    const s = Math.sin(phase) * gain;
    phase += inc;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    for (let c = 0; c < outputs.length; c++) outputs[c][i] = s;
  }
}
