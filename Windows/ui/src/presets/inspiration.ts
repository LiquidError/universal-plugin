export interface InspirationPreset {
  id: string;
  title: string;
  category: "Synth" | "Bass" | "Pad" | "Perc" | "FX";
  accent: string;
  tagline: string;
  signalChain: string[];
  knobs: number;
  auditionNotes: number[];
  code: string;
}

export const INSPIRATION_PRESETS: InspirationPreset[] = [
  {
    id: "juno-poly",
    title: "Neon Analog Poly",
    category: "Synth",
    accent: "#f59e0b",
    tagline: "Detuned dual-saw polysynth with warm resonant filter & stereo drift. All 8 Move encoders mapped.",
    signalChain: ["MIDI", "2x Saw", "SVF Filter", "ADSR", "Drive", "Limit"],
    knobs: 8,
    auditionNotes: [60, 64, 67, 71],
    code: `// Neon Analog Poly — 8-knob Move-ready polysynth
const cutoff   = param("Cutoff",    { min: 100, max: 12000, default: 2400, unit: "Hz", curve: "log" });
const reso     = param("Resonance", { min: 0.5, max: 9,     default: 1.6 });
const envAmt   = param("Env Depth", { min: 0,   max: 6000,  default: 1800, unit: "Hz" });
const detune   = param("Detune",    { min: 0,   max: 25,    default: 8,    unit: "ct" });
const attack   = param("Attack",    { min: 0.003, max: 1.5, default: 0.012, unit: "s", curve: "log" });
const release  = param("Release",   { min: 0.03, max: 3.5,  default: 0.55, unit: "s", curve: "log" });
const drive    = param("Drive",     { min: 1,   max: 6,     default: 1.6 });
const level    = param("Level",     { min: 0,   max: 1,     default: 0.65 });

class NeonVoice extends Voice {
  constructor() {
    super();
    const ampEnv = new ADSR(attack, 0.25, 0.72, release);
    const fltEnv = new ADSR(0.005, 0.35, 0.2, release);
    const ratio = () => Math.pow(2, detune.value / 1200);
    const oscA = signal(() => this.pitch.value * ratio()).saw();
    const oscB = signal(() => this.pitch.value / ratio()).saw();
    const mix = oscA.add(oscB).mul(0.5);
    const fc = () => clamp(cutoff.value + fltEnv.value * envAmt.value, 60, 14000);
    const filtered = mix.lpf(fc, reso).map((x) => softClip(x * drive.value, 0.95));
    this.outL = filtered.mul(ampEnv).mul(() => 0.22 * level.value * (0.35 + 0.65 * this.velocity));
    this.outR = oscB.lpf(fc, reso).mul(ampEnv).mul(() => 0.22 * level.value * (0.35 + 0.65 * this.velocity));
  }
}

const synth = new Synth({ voice: NeonVoice, maxVoices: 8 });
const out = synth.limit({ right: synth.outR });
out.oscilloscope("Output");

function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) {
  outputs[0] = out.value;
  outputs[1] = out.outR.value;
}
`,
  },
  {
    id: "acid-303",
    title: "Acid 303 Mono",
    category: "Bass",
    accent: "#10b981",
    tagline: "Squelchy resonant mono acid bass with legato glide, accent punch, and warm distortion.",
    signalChain: ["MIDI Mono", "Glide", "Saw/Sqr", "Reso SVF", "Saturate"],
    knobs: 8,
    auditionNotes: [36, 48, 43],
    code: `// Acid 303 Mono — resonant mono bass with glide
const cutoff  = param("Cutoff",    { min: 80,  max: 9000, default: 620,  unit: "Hz", curve: "log" });
const reso    = param("Resonance", { min: 0.7, max: 14,   default: 5.5 });
const envMod  = param("Env Mod",   { min: 0,   max: 7000, default: 3200, unit: "Hz" });
const decay   = param("Decay",     { min: 0.04, max: 1.5, default: 0.24, unit: "s", curve: "log" });
const shape   = param("Saw / Sqr", { min: 0,   max: 1,    default: 0.2 });
const glide   = param("Glide",     { min: 0,   max: 120,  default: 22,   unit: "ms" });
const drive   = param("Drive",     { min: 1,   max: 8,    default: 2.6 });
const level   = param("Level",     { min: 0,   max: 1,    default: 0.7 });

class AcidVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(0.002, decay, 0.15, 0.08);
    const smoother = new Smoother(this.pitch, glide.value, this.pitch.value);
    const freq = signal(() => {
      if (smoother.ms !== glide.value) smoother.setTime(glide.value);
      return smoother.value;
    });
    const saw = freq.saw();
    const sqr = freq.pulse(0.5);
    const osc = signal(() => saw.value * (1 - shape.value) + sqr.value * shape.value);
    const fc = () => clamp(cutoff.value + env.value * envMod.value * (0.4 + 0.6 * this.velocity), 60, 14000);
    this.outL = osc.lpf(fc, reso).map((x) => softClip(x * drive.value, 0.9)).mul(env).mul(() => 0.4 * level.value);
  }
}

const synth = new Synth({ voice: AcidVoice, mode: "legato" });
const out = synth.limit();
out.oscilloscope("Acid");

function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
`,
  },
  {
    id: "glass-fm",
    title: "Crystal FM Bell",
    category: "Synth",
    accent: "#38bdf8",
    tagline: "DX-style 2-operator phase modulation bell with harmonic ratio, metallic bite, and lush tail.",
    signalChain: ["MIDI", "Mod Sine", "Carrier PM", "Bell Env", "Limit"],
    knobs: 6,
    auditionNotes: [64, 71, 76],
    code: `// Crystal FM Bell — 2-operator phase modulation
const ratio   = param("Ratio",   { min: 0.5, max: 7,   default: 3.5, step: 0.5 });
const index   = param("FM Index",{ min: 0,   max: 12,  default: 4.5 });
const brightness = param("Bright", { min: 300, max: 14000, default: 7500, unit: "Hz", curve: "log" });
const decay   = param("Decay",   { min: 0.1, max: 5,   default: 1.6, unit: "s", curve: "log" });
const release = param("Release", { min: 0.05, max: 4,  default: 1.2, unit: "s", curve: "log" });
const level   = param("Level",   { min: 0,   max: 1,   default: 0.65 });

class BellVoice extends Voice {
  constructor() {
    super();
    const amp = new ADSR(0.001, decay, 0.05, release);
    const modEnv = new ADSR(0.001, () => decay.value * 0.45, 0.0, release);
    const mod = signal(() => this.pitch.value * ratio.value).sine()
      .mul(() => modEnv.value * index.value * (0.3 + 0.7 * this.velocity));
    const carrier = new Sine(this.pitch).pm(mod);
    this.outL = carrier.lpf(brightness, 0.707).mul(amp).mul(() => 0.28 * level.value);
  }
}

const synth = new Synth({ voice: BellVoice, maxVoices: 8 });
const out = synth.limit();
out.oscilloscope("FM");

function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
`,
  },
  {
    id: "velvet-pad",
    title: "Velvet Drift Pad",
    category: "Pad",
    accent: "#a855f7",
    tagline: "Slow-blooming stereo triangle/saw pad with LFO filter drift and subtle tape air.",
    signalChain: ["MIDI", "Tri + Saw", "LFO -> SVF", "Slow ADSR", "Air"],
    knobs: 6,
    auditionNotes: [57, 60, 64, 67, 71],
    code: `// Velvet Drift Pad — lush ambient stereo chords
const cutoff  = param("Warmth",   { min: 180, max: 8000, default: 1350, unit: "Hz", curve: "log" });
const lfoRate = param("Drift Hz", { min: 0.05, max: 4,   default: 0.35, unit: "Hz", curve: "log" });
const lfoAmt  = param("Drift Amt",{ min: 0,   max: 1,    default: 0.45 });
const attack  = param("Bloom",    { min: 0.05, max: 3,   default: 0.65, unit: "s", curve: "log" });
const release = param("Tail",     { min: 0.2, max: 6,    default: 2.2,  unit: "s", curve: "log" });
const level   = param("Level",    { min: 0,   max: 1,    default: 0.65 });

const lfo = new Sine(lfoRate);

class PadVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(attack, 0.6, 0.85, release);
    const a = signal(() => this.pitch.value * 0.996).saw();
    const b = signal(() => this.pitch.value * 1.004).tri();
    const sub = signal(() => this.pitch.value * 0.5).sine().mul(0.35);
    const fcL = () => clamp(cutoff.value * (1 + lfo.value * lfoAmt.value * 0.65), 100, 12000);
    const fcR = () => clamp(cutoff.value * (1 - lfo.value * lfoAmt.value * 0.65), 100, 12000);
    this.outL = add(a, b, sub).mul(0.35).lpf(fcL, 1.1).mul(env).mul(() => 0.24 * level.value);
    this.outR = add(b, a, sub).mul(0.35).lpf(fcR, 1.1).mul(env).mul(() => 0.24 * level.value);
  }
}

const synth = new Synth({ voice: PadVoice, maxVoices: 8 });
const out = synth.limit({ right: synth.outR });
out.oscilloscope("Pad");

function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) {
  outputs[0] = out.value;
  outputs[1] = out.outR.value;
}
`,
  },
  {
    id: "sub-808",
    title: "Pitched 808 Sub",
    category: "Perc",
    accent: "#ef4444",
    tagline: "Playable tuned 808 kick & sub bass with snappy pitch drop and harmonic saturation.",
    signalChain: ["MIDI", "Pitch Drop", "Sine Sub", "Drive", "Limit"],
    knobs: 5,
    auditionNotes: [36, 39, 41],
    code: `// Pitched 808 Sub — playable 808 kick/bass
const punch   = param("Punch",  { min: 0, max: 300, default: 110, unit: "Hz" });
const snap    = param("Snap",   { min: 0.008, max: 0.15, default: 0.035, unit: "s", curve: "log" });
const decay   = param("Decay",  { min: 0.08, max: 3.0, default: 0.85, unit: "s", curve: "log" });
const drive   = param("Drive",  { min: 1, max: 8, default: 2.2 });
const level   = param("Level",  { min: 0, max: 1, default: 0.75 });

class SubVoice extends Voice {
  constructor() {
    super();
    const amp = new ADSR(0.001, decay, 0.0, 0.15);
    const pEnv = new ADSR(0.001, snap, 0.0, 0.02);
    const osc = signal(() => this.pitch.value + pEnv.value * punch.value).sine();
    this.outL = osc.map((x) => softClip(x * drive.value, 0.92)).mul(amp).mul(() => 0.55 * level.value);
  }
}

const synth = new Synth({ voice: SubVoice, mode: "mono" });
const out = synth.limit();
out.oscilloscope("808");

function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
`,
  },
  {
    id: "tape-delay",
    title: "Tape Echo FX",
    category: "FX",
    accent: "#ec4899",
    tagline: "Warm stereo audio-effect delay with wow modulation, damped feedback, and wet/dry mix.",
    signalChain: ["Audio In", "Stereo Delay", "LPF Damp", "Feedback", "Mix"],
    knobs: 5,
    auditionNotes: [],
    code: `// Tape Echo FX — stereo warm audio delay (use on Audio Effect track)
const timeL    = param("Time L",   { min: 0.02, max: 1.5, default: 0.32, unit: "s", curve: "log" });
const timeR    = param("Time R",   { min: 0.02, max: 1.5, default: 0.48, unit: "s", curve: "log" });
const feedback = param("Feedback", { min: 0,    max: 0.9, default: 0.52 });
const tone     = param("Tape Tone",{ min: 400,  max: 12000, default: 3400, unit: "Hz", curve: "log" });
const mix      = param("Mix",      { min: 0,    max: 1,   default: 0.4 });

state.bufL ??= new Float32Array(Math.ceil(2 * sampleRate));
state.bufR ??= new Float32Array(Math.ceil(2 * sampleRate));
const wow = new Sine(0.7).mul(0.0015);

const tapL = signal(() => input(0).value + tapR.value * feedback.value).lpf(tone, 0.7).delay(() => timeL.value + wow.value, state.bufL);
const tapR = signal(() => input(1).value + tapL.value * feedback.value).lpf(tone, 0.7).delay(() => timeR.value - wow.value, state.bufR);
tapL.oscilloscope("Echo");

function process(inputs, outputs) {
  const m = mix.value;
  outputs[0] = inputs[0] * (1 - m) + softClip(tapL.value) * m;
  outputs[1] = inputs[1] * (1 - m) + softClip(tapR.value) * m;
}
`,
  },
];

// Infer a readable visual signal chain from any patch source code
export function inferSignalChain(code: string): string[] {
  const nodes: string[] = [];
  if (/\bonMidi\b|\bSynth\b|\bVoice\b/.test(code)) nodes.push("MIDI");
  else if (/\binput\s*\(|\binputs\[/.test(code)) nodes.push("Audio In");

  if (/\bsaw\b|\bSaw\b/.test(code)) nodes.push("Saw");
  if (/\bpulse\b|\bPulse\b/.test(code)) nodes.push("Pulse");
  if (/\bsine\b|\bSine\b/.test(code)) nodes.push("Sine");
  if (/\btri\b|\bTri\b/.test(code)) nodes.push("Tri");
  if (/\bNoise\b/.test(code)) nodes.push("Noise");
  if (/\bADSR\b/.test(code)) nodes.push("ADSR");
  if (/\blpf\b|\bhpf\b|\bbpf\b|\bSVF\b|\bBiquad\b/.test(code)) nodes.push("Filter");
  if (/\bdelay\b|\bDelay\b/.test(code)) nodes.push("Delay");
  if (/\bsoftClip\b|\bcompress\b/.test(code)) nodes.push("Drive");
  if (/\blimit\b|\bLimiter\b/.test(code)) nodes.push("Limiter");
  nodes.push("Out");
  return nodes.slice(0, 7);
}
