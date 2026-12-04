// {{name}} — a new patch.
//
// A place to start: a synth, written with only what's built in. One voice: the last key
// held plays a sine, with a short fade in and out. Change anything and press Save (⌘S).

const attack = param("Attack", { min: 0.001, max: 2, default: 0.01, unit: "s", curve: "log" });
const release = param("Release", { min: 0.01, max: 4, default: 0.3, unit: "s", curve: "log" });
const level = param("Level", { min: 0, max: 1, default: 0.3 });

const held = [];                 // notes down, newest last
let freq = 440, velocity = 0, gate = 0, env = 0, phase = 0;

function onMidi(m) {
  if (m.type === "noteOn") { held.push(m.note); velocity = m.velocity / 127; }
  else if (m.type === "noteOff") { const i = held.lastIndexOf(m.note); if (i >= 0) held.splice(i, 1); }
  else return;
  gate = held.length > 0 ? 1 : 0;
  if (gate) freq = 440 * Math.pow(2, (held[held.length - 1] - 69) / 12);
}

function process(inputs, outputs) {
  const time = gate ? attack.value : release.value;
  env += (gate - env) * (1 - Math.exp(-1 / (time * sampleRate)));
  phase = (phase + freq / sampleRate) % 1;
  outputs[0] = outputs[1] = Math.sin(2 * Math.PI * phase) * env * velocity * level.value;
}
