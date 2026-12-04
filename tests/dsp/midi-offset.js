// @uprender: --frames 512 --blocks 1 --midi 300:903C64 --expect-rms 0:0.2999:0.3001
// Checks the 8-byte MIDI record layout on the block API: the uint16 LE frame offset
// of the single event is 300, emitted as a constant 0.300 so the RMS equals it.
function processBlock(inputs, outputs, frames, midi, midiCount) {
  let v = 0;
  if (midiCount === 1) {
    const offset = midi[0] | (midi[1] << 8);
    const len = midi[2];
    const status = midi[3], note = midi[4], vel = midi[5];
    if (len === 3 && status === 0x90 && note === 60 && vel === 100) v = offset / 1000;
  }
  for (let i = 0; i < frames; i++) outputs[0][i] = v;
}
