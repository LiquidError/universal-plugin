// Sampler — hold ● rec to record what comes in (a minute at most), then play it
// on the keyboard: middle C is the speed it was recorded at, other keys faster
// or slower, bend included. Drag the triangles under the waveform to choose the
// part that plays; put "out" before "in" and it plays backwards. Polyphonic: a
// cursor per sounding note.
//
// It needs MIDI *and* audio, so use it from AU MIDI-controlled Effects
// (Instrument slot): the Side Chain menu in the plug-in header picks what it
// hears — an input (your microphone) or another track.
//
// "save .wav" writes the recording to ~/Music/Universal Plug-In/media/ (media.write);
// anything in that folder can be read back with media("name.wav").
//
// Everything about the UI is in ui(root) at the bottom; holdButton and
// WaveformView are library code.

const MAX_SECONDS = 60, BINS = 6000, VOICES = 8;

const rec = param("Record", { min: 0, max: 1, default: 0, step: 1 });
const inPt = param("In", { min: 0, max: 100, default: 0, unit: "%" });
const outPt = param("Out", { min: 0, max: 100, default: 100, unit: "%" });
const gain = param("Gain", { min: 0, max: 1, default: 0.8 });
const save = param("Save", { min: 0, max: 1, default: 0, step: 1 });   // ● save: the recording as a WAV in media/

const wave = probe("waveform", 2 * BINS);   // peak per bin: channel 0, then channel 1
const sample = probe("sample", 5);   // [bins used, seconds, version, recording, channels]
const cursors = probe("cursors", VOICES);   // each voice's position in bins, -1 when silent

class Sample extends Voice {
  constructor() {
    super();
    this.pos = 0; this.dir = 1; this.env = new ADSR(0.003, 0, 1, 0.03); this.finished = true; this.r = 0;
    this.outL = signal(() => this.step());                           // one frame of playback: the left sample…
    this.outR = signal(() => { this.outL.value; return this.r; });   // …and the right it left behind
  }
  onMidi(m) {
    super.onMidi(m);                                                // the envelope: triggered at the noteOn, released at the noteOff
    if (m.type !== 'noteOn') return;
    this.finished = false;
    this.pos = inPt.target / 100 * state.len;                       // start at the in point…
    this.dir = outPt.target >= inPt.target ? 1 : -1;                // …heading for the out point
  }
  done() { return this.finished; }                                  // step() says when playback ran out
  step() {
    const len = state.len, end = outPt.value / 100 * len;
    const rate = this.freq() / mtof(60) * this.dir;   // middle C = as recorded
    const p = this.pos;
    if (len === 0 || this.env.idle || (this.dir > 0 ? p >= end : p <= end)) {
      this.finished = true; cursors.values[this.index] = -1; this.r = 0; return 0;
    }
    const i = Math.min(Math.max(Math.floor(p), 0), len - 1), i1 = Math.min(i + 1, len - 1), t = p - i;
    const g = this.env.value * this.velocity * gain.value;
    const b = state.buf, l = (b[0][i] + (b[0][i1] - b[0][i]) * t) * g;
    this.r = state.channels > 1 ? (b[1][i] + (b[1][i1] - b[1][i]) * t) * g : l;
    this.pos = p + rate;
    cursors.values[this.index] = this.pos / state.binFrames;
    return l;
  }
}
const synth = new Synth({ voice: Sample, maxVoices: VOICES, bendRange: 2 });

function init() {
  const max = Math.ceil(MAX_SECONDS * sampleRate);
  if (!state.buf || state.buf[0].length !== max) {              // the recording survives saves
    state.buf = [new Float32Array(max), new Float32Array(max)];
    state.len = 0; state.channels = 1; state.version = 0;
  }
  state.binFrames = Math.ceil(max / BINS);
  state.wasRecording = false;
  cursors.values.fill(-1);
  rebuildOverview();                                            // the UI's copy may be stale after a save
}

function rebuildOverview() {
  wave.values.fill(0);
  const b = state.buf, bf = state.binFrames;
  for (let c = 0; c < state.channels; c++) {
    for (let f = 0; f < state.len; f++) {
      const v = Math.abs(b[c][f]), k = c * BINS + Math.floor(f / bf);
      if (v > wave.values[k]) wave.values[k] = v;
    }
  }
  publish();
}
function publish() {
  sample.values[0] = state.len / state.binFrames; sample.values[1] = state.len / sampleRate;
  sample.values[2] = ++state.version; sample.values[3] = state.wasRecording ? 1 : 0; sample.values[4] = state.channels;
}

function onMidi(m) {
  synth.onMidi(m);
}

function process(inputs, outputs) {
  const recording = rec.target >= 0.5 && inputs.length > 0;
  if (recording && !state.wasRecording) {                       // pressed: start over
    state.len = 0; state.channels = Math.min(2, inputs.length); wave.values.fill(0);
  }
  if (recording !== state.wasRecording) { state.wasRecording = recording; publish(); }
  if (save.target >= 0.5 && !state.saving && state.len > 0) {       // pressed: write media/sampler-<n>.wav
    state.saving = true; state.takes = (state.takes || 0) + 1;
    const chans = []; for (let c = 0; c < state.channels; c++) chans.push(state.buf[c].subarray(0, state.len));
    media.write("sampler-" + state.takes + ".wav", chans, { sampleRate });
  }
  if (save.target < 0.5) state.saving = false;
  if (recording && state.len < state.buf[0].length) {
    const f = state.len, k = Math.floor(f / state.binFrames);
    for (let c = 0; c < state.channels; c++) {
      const v = inputs[c]; state.buf[c][f] = v;
      const a = Math.abs(v); if (a > wave.values[c * BINS + k]) wave.values[c * BINS + k] = a;
    }
    state.len = f + 1;
    if ((f & 511) === 0) publish();                               // the UI redraws when the version moves
  }
  outputs[0] = synth.outL.value; outputs[1] = synth.outR.value;   // a stereo voice: both channels
}

function ui(root) {
  const take = addSection(root, "record", "Record");   // the two buttons, side by side in a panel like everything else
  take.style.display = "flex";
  holdButton(take, rec, "● rec");
  holdButton(take, save, "save .wav");
  const view = new WaveformView(root, { bins: wave, sample: sample, cursors: cursors, in: inPt, out: outPt, title: "Sample" });
  addKnobStrip(root, [gain]);
  addKeyboardWidget(root);
  onFrame(() => view.draw());
}
