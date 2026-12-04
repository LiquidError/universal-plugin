// @uprender: --midi 0:903C64 --midi 0:904064 --midi 0:904364 --blocks 200 --swap-at 60:tests/fixtures/synth-v2.js --midi 31232:903C64 --midi 31232:904064 --midi 31232:904364 --midi 76800:803C00 --midi 76800:804000 --midi 76800:804300 --expect-rms 0:0.03:0.3
// A chord is held; at block 60 the source is hot-swapped for a version with a
// different filter. init() runs again and rebuilds the synth, so the old notes
// stop (no migration, by design) and the chord is played again at block 61.
// state.swaps proves init ran twice in the same state (the synth itself is top level).
class V extends Voice {
  constructor() { super(); this.osc = new Saw(this.pitch); this.env = new ADSR(0.005, 0.1, 0.7, 0.2); this.filt = new SVF(this.osc, 3000, 1); this.outL = this.filt.mul(this.env).mul(() => 0.2 * this.velocity); }
}

function init() {
  state.swaps = (state.swaps || 0) + 1;
}
const synth = new Synth({ voice: V, maxVoices: 8 });
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }
