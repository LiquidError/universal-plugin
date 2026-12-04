// @uprender: --midi 0:903C64 --midi 51200:803C00 --blocks 200 --expect-rms 0:0.06:0.13
// A hand-rolled mono sine synth on the block API, reading the MIDI records itself.
// Note-on at sample 0, note-off at block 100; env τ ≈ 500 samples, amplitude 0.2.
let phase = 0, freq = 440, gate = 0, env = 0;

function init() { phase = 0; gate = 0; env = 0; }

function processBlock(inputs, outputs, frames, midi, midiCount) {
  for (let e = 0; e < midiCount; e++) {
    const o = e * 8;
    const status = midi[o + 3] & 0xF0;
    const note = midi[o + 4], vel = midi[o + 5];
    if (status === 0x90 && vel > 0) {
      freq = 440 * Math.pow(2, (note - 69) / 12);
      gate = 1;
    } else if (status === 0x80 || (status === 0x90 && vel === 0)) {
      gate = 0;
    }
  }
  const inc = 2 * Math.PI * freq / sampleRate;
  const L = outputs[0], R = outputs[1] || outputs[0];
  for (let i = 0; i < frames; i++) {
    env += ((gate ? 1 : 0) - env) * 0.002;
    const s = Math.sin(phase) * env * 0.2;
    phase += inc;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    L[i] = s; R[i] = s;
  }
}
