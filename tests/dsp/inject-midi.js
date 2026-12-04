// @uprender: --inject 2:903C64 --inject 2:B04A40 --blocks 4 --expect-probe 0:60:60 --expect-probe 1:64:64 --expect-probe 2:1:1 --quiet
// MIDI queued the way the plug-in's own UI sends it (JSEngineQueueMIDI, the keyboard
// widget's sendMidi) reaches onMidi() at frame 0 of the next block, in order.
const note = probe("note"), slide = probe("slide"), ch = probe("ch");
function onMidi(m) {
  if (m.type === 'noteOn') { note.value = m.note; ch.value = m.channel; }
  if (m.type === 'cc' && m.cc === 74) slide.value = m.value;
}
function process(inputs, outputs) {}
