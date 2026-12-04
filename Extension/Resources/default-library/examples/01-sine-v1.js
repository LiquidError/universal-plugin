// Sine wave v1: bare bones — the starter patch.
// (Universal Plug-In is by Alex Warth, Ink & Switch. MIT License.)
//
// process() is called once per frame of audio, 48,000 times a second or so.
// inputs has one number per input channel, outputs one slot per output
// channel. Put a number in outputs and you have a sound. Change something and
// press Save (Cmd-S): you hear it.
//
// See the patch menu's Examples for parameters (knobs), state that survives
// saves, MIDI, and synths where you write one voice and play many keys.

let phase = 0;
const freq = 220;
const gain = 0.15;

function process(inputs, outputs) {
  const s = Math.sin(phase) * gain;
  phase += 2 * Math.PI * freq / sampleRate;
  if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  outputs[0] = outputs[1] = s;
}
