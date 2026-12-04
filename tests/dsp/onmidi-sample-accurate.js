// @uprender: --frames 512 --blocks 1 --midi 300:903C64 --expect-rms 0:0.6433:0.6437
// onMidi() is called at the event's exact frame, before process() for that frame.
// Frames 0..299 output 0, frames 300..511 output 1 → RMS = sqrt(212/512) = 0.64348.
let level = 0;

function onMidi(m) {
  if (m.type === 'noteOn' && m.note === 60 && m.velocity === 100 && m.channel === 1) level = 1;
}

function process(inputs, outputs) {
  outputs[0] = level;
}
