// @uprender: --midi 0:903C64 --midi 51200:803C00 --blocks 150 --expect-rms 0:0.03:0.3
// A synth inside a processBlock() patch: the user calls synth.processBlock(inputs,
// outputs, frames, midi, midiCount), which dispatches MIDI itself, then adds an effect.
class V extends Voice {
  constructor() { super(); this.osc = new Saw(this.pitch); this.env = new ADSR(0.005, 0.1, 0.7, 0.2); this.outL = this.osc.mul(this.env).mul(() => 0.2 * this.velocity); }
}
const synth = new Synth({ voice: V, maxVoices: 4 });

function processBlock(inputs, outputs, frames, midi, midiCount) {
  synth.processBlock(inputs, outputs, frames, midi, midiCount);
  for (let i = 0; i < frames; i++) { outputs[0][i] *= 0.8; outputs[1][i] *= 0.8; }
}
