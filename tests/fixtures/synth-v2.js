// Swap target for synth-rebuilt-on-swap.js: darker filter, otherwise the same voice.
class V extends Voice {
  constructor() { super(); this.osc = new Saw(this.pitch); this.env = new ADSR(0.005, 0.1, 0.7, 0.2); this.filt = new SVF(this.osc, 600, 2); this.outL = this.filt.mul(this.env).mul(() => 0.2 * this.velocity); }
}

function init() {
  state.swaps = (state.swaps || 0) + 1;
  if (state.swaps !== 2) throw new Error('expected the second init() in the same state, got ' + state.swaps);
}
const synth = new Synth({ voice: V, maxVoices: 8 });
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }
