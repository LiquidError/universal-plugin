// library.js — the default library: code shared by your patches.
// (Universal Plug-In is by Alex Warth, Ink & Switch. MIT License.)
//
// It is loaded into an instance after the built-in runtime and before the patch, for every
// patch that names it (`// @library: default <version> (Default)`). Anything defined at top
// level here (functions, classes, constants) is available to those patches. It is one way to
// write patches, not the only one, and it can't be changed in place: patches made with it rely
// on it staying the same. "Make my own copy" in the library tab gives you a library of your
// own with these files, to change as you like.
//
// The DSP building blocks live here on purpose — Signal, the oscillators,
// envelopes and filters built on it — so you can read them, change them, and
// add your own. Nothing in the plug-in depends on them — and so do Voice and
// Synth, the per-voice framework, and the knobs you see under the patch (Knob,
// addKnobStrip: the UI section at the end). What the runtime keeps for itself:
// `state`, param(), probe(), media(), the per-frame loop (with __rt.frame and
// __rt.afterProcess, which the signals use), MIDI constants, and the math
// helpers used below (mtof, clamp, TWO_PI, …).
//
// Saving a library restarts the instances using it from scratch (fresh
// `state`, init() again); saving a *patch* hot-swaps it and keeps the sound
// going. Parameter values are the host's and survive both. Everything here
// runs per sample, so: no allocation in compute().

// ─── signals: values that change once per frame ──────────────────────────
// A Signal is a time-varying value. Its compute() runs at most once per frame, the
// first time its .value is read; later reads in the same frame get the same number.
// Right after your process() the runtime has every top-level signal you did *not*
// read computed too (Signal.sweep), so an envelope or an LFO never falls out of step
// because you forgot it. A Synth does the same for each sounding voice's signals.
// A signal that reads itself — directly or around a loop — gets last frame's value:
// that's a one-sample feedback path, and it just works (see Delay).
//
//   const lfo  = new Sine(0.5);                       // a number, a param, a signal or a
//   const osc  = new Saw(freq);                       //   function: anything with a value
//   const filt = new SVF(osc, () => cutoff.value * (1 + lfo.value * 0.3), reso);
//   function process(inputs, outputs) { outputs[0] = outputs[1] = filt.value * env.value; }
//
// Chains read left to right — the receiver is the first input (a frequency for an
// oscillator, the audio for a filter):
//
//   const out = signal(110).pulse(lfo.scale(0.1, 0.9)).lpf(cutoff, reso);
//
// Create signals at top level, in init(), or in a Voice's constructor — never in
// process() (each method makes a new signal). Signals don't run in the UI realm
// (ui()); probes are the way to show them.
const RT = __rt;
// The number an input stands for right now: a number as it is, a function called, anything
// with .value (a param, a signal, a probe, an input) read. For your own signals' compute().
function val(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'function') { const r = x(); if (typeof r === 'string') notANumber(r); return r; }
  if (typeof x === 'string') notANumber(x);
  return x.value;
}
// Throws the "signal used in arithmetic" error, quoting the string it got.
function notANumber(s) { throw new Error(ARITHMETIC_HINT + ' (got the string ' + JSON.stringify(s.length > 24 ? s.slice(0, 24) + '…' : s) + ')'); }
// The message for a signal used with + - * … (which would quietly make a string).
const ARITHMETIC_HINT = 'a signal was used in arithmetic (+, -, *, …): read its .value, or chain — a.add(b), a.mul(k), add(a, b, c)';
// x, or a clear error if it isn't something val() can read. For your own signals'
// constructors: this.input = checkInput(in_, 'new Mine(): input').
function checkInput(x, what) {
  if (x == null) throw new Error(what + ' is missing: pass a number, a param, a signal, or a function');
  if (typeof x === 'string') throw new Error(what + ': ' + ARITHMETIC_HINT);
  if (typeof x !== 'number' && typeof x !== 'function' && typeof x.value !== 'number') throw new Error(what + ': pass a number, a param, a signal, or a function');
  return x;
}
let signalCollector = null;        // Signal.collect(): where new signals go instead of the top level
// A value that changes over time. compute() works out this frame's value; .value runs it at
// most once per frame (the first read) and remembers it. Write your own by extending it and
// defining compute(), or chain from any signal, param, probe or input: x.saw(), x.lpf(1000),
// x.mul(0.5)… (see "signals" above).
class Signal {
  constructor() {
    this._frame = 0; this._value = 0;
    const l = signalCollector || RT.signals;   // the runtime empties __rt.signals on every compile
    if (l.length >= 65536) throw new Error('too many signals (' + l.length + '): are you creating them in process()?');
    l.push(this);
  }
  get value() {   // this frame's value: compute() runs on the first read in a frame
    const f = RT.frame;
    if (this._frame !== f) { this._frame = f; this._value = this.compute(); }
    return this._value;
  }
  compute() { return 0; }   // this frame's value, worked out: define it in your own signal
  // MIDI reaches signals too. A Voice hands every message it gets to the signals its
  // constructor made, and a patch may call env.onMidi(m) itself: an ADSR triggers on a
  // noteOn (unless the synth marked it m.legato: a note continuing a held one) and
  // releases on a noteOff; most signals ignore messages. done() says whether a signal has
  // finished sounding after its note (an ADSR: its release has ended); a signal that
  // doesn't track notes is always done.
  onMidi(m) {}
  done() { return true; }   // finished sounding after its note? (see above)
  // `osc + 1` or `a * b` on signals is always a mistake (it would make a string, silently): say so
  // at the line it happens. String conversion (log(osc), `${osc}`) still works, via toString.
  valueOf() { throw new Error(ARITHMETIC_HINT); }
  toString() { return '[' + (this.constructor.name || 'Signal') + ']'; }   // '[Saw]': what log(x) shows
  // Run fn; return the signals it created (they are not top-level — a Voice's, say).
  static collect(fn) {
    const outer = signalCollector, mine = [];
    signalCollector = mine;
    try { fn(); } finally { signalCollector = outer; }
    return mine;
  }
  // Read every top-level signal (the runtime calls this after process()).
  static sweep() {
    const l = RT.signals; for (let i = 0; i < l.length; i++) l[i].value;
    const s = scopes(); for (let i = 0; i < s.length; i++) s[i].tick();
  }
  // Add a method to every signal, param and probe: Signal.define('ring', function (x) { … }).
  static define(name, fn) { for (const p of signalPrototypes) p[name] = fn; return fn; }
}
// A signal whose value is a function's, called every frame: new Fn(() => …). signal(fn) makes one.
class Fn extends Signal { constructor(fn) { super(); this.fn = fn; } compute() { return this.fn(); } }
// A signal that is always the same number. signal(k) makes one.
class Const extends Signal { constructor(k) { super(); this._value = k; } compute() { return this._value; } }
// A signal that reads anything with a .value (a param, a probe, an input) every frame.
// signal(x) makes one.
class Of extends Signal { constructor(x) { super(); this.x = x; } compute() { return this.x.value; } }
// A value something else sets (the synth, from MIDI): read at any moment, no per-frame memo,
// so a set() between two reads shows at once — a voice's bend, pressure and slide.
class Hold extends Signal {
  constructor(v) { super(); this._v = v || 0; }
  get value() { return this._v; }   // the last value set(), read at any moment
  set(v) { this._v = v; return this; }   // set it now (the synth does, from MIDI)
  compute() { return this._v; }
}
// signal(x): a function → computed once per frame; a number → a constant; a param, probe or
// other valued thing → a signal that reads it (so it can be chained).
function signal(x) {
  checkInput(x, 'signal(x)');
  return typeof x === 'function' ? new Fn(x) : typeof x === 'number' ? new Const(x) : x instanceof Signal ? x : new Of(x);
}
RT.afterProcess = Signal.sweep;   // and the output meter's tracker: afterFrame(), near the keyboard tracker

// ─── scopes: watch a signal in the UI ────────────────────────────────────
// sig.scope(label) returns sig and remembers it: after every frame its value is read (so a
// scoped signal always runs) and the last two seconds go to the UI as a min/max envelope
// in SCOPE_BINS bins, through a probe. addScopes(root) draws them; the default ui() does.
// Like the top-level signal list, the scopes are this compile's: a save starts over.
const SCOPE_BINS = 300, SCOPE_SECONDS = 2;
// scopes()'s list, and the compile it belongs to.
let scopeList = [], scopeStamp = -1;
// The scopes and oscilloscopes this compile registered (x.scope(), x.oscilloscope()), in order.
function scopes() {
  if (scopeStamp !== RT.compileCount) { scopeStamp = RT.compileCount; scopeList = []; }
  return scopeList;
}
// What x.scope(label) makes: each frame it keeps the lowest and highest value of x in one of
// 300 bins covering the last 2 seconds, in a probe that addScopes(root) draws.
class Scope {
  constructor(sig, label) {
    const list = scopes();
    this.index = list.length;
    this.sig = sig;
    this.label = label == null ? '' : String(label);
    this.p = probe('scope ' + (this.index + 1), 1 + 2 * SCOPE_BINS);   // [newest bin, then min, max per bin]
    this.values = this.p.values;
    this.decim = Math.max(1, Math.round(SCOPE_SECONDS * sampleRate / SCOPE_BINS));
    this.n = 0; this.lo = Infinity; this.hi = -Infinity; this.w = 0;
    list.push(this);
  }
  tick() {   // take in this frame (Signal.sweep calls it)
    const v = val(this.sig);
    if (v < this.lo) this.lo = v;
    if (v > this.hi) this.hi = v;
    if (++this.n < this.decim) return;
    const o = 1 + 2 * this.w;
    this.values[o] = this.lo; this.values[o + 1] = this.hi;
    this.w = this.w + 1 === SCOPE_BINS ? 0 : this.w + 1;
    this.values[0] = this.w;
    this.n = 0; this.lo = Infinity; this.hi = -Infinity;
  }
}

// x.oscilloscope(label): a steady picture of a periodic signal. Every capture is OSC_WINDOW
// consecutive samples starting at a rising crossing of the signal's slow running mean (so
// zero-mean audio and a 0..1 envelope both lock), at most 60 times a second; if nothing
// crosses for a tenth of a second it captures anyway. Same list and drawing as scope().
const OSC_WINDOW = 1024;
// What x.oscilloscope(label) makes: 1024 samples of x captured from a rising crossing, so a
// periodic wave stands still on screen; drawn by addScopes(root) with the scopes.
class Oscilloscope {
  constructor(sig, label) {
    const list = scopes();
    this.index = list.length;
    this.kind = 'oscilloscope';
    this.sig = sig;
    this.label = label == null ? '' : String(label);
    this.p = probe('oscilloscope ' + (this.index + 1), 2 + OSC_WINDOW);   // [capture count, trigger level, samples…]
    this.values = this.p.values;
    this.buf = new Float32Array(OSC_WINDOW);     // a capture in progress; copied over whole, so the UI never sees half of one
    this.mean = 0; this.prev = 0; this.level = 0;
    this.left = 0;                               // samples still to capture
    this.since = 0; this.captures = 0;
    this.minGap = Math.round(sampleRate / 60); this.maxGap = Math.round(sampleRate / 10);
    list.push(this);
  }
  tick() {   // take in this frame (Signal.sweep calls it)
    const v = val(this.sig);
    this.mean += (v - this.mean) * 1e-4;         // ~0.2 s: slower than anything periodic worth looking at
    this.since++;
    if (this.left > 0) {
      this.buf[OSC_WINDOW - this.left] = v;
      if (--this.left === 0) {
        this.values.set(this.buf, 2);
        this.values[1] = this.level;
        this.values[0] = ++this.captures;
        this.since = 0;
      }
    } else if (this.since >= this.minGap && ((this.prev < this.mean && v >= this.mean) || this.since >= this.maxGap)) {
      this.level = this.mean;
      this.buf[0] = v; this.left = OSC_WINDOW - 1;
    }
    this.prev = v;
  }
}

// ─── generators ──────────────────────────────────────────────────────────
// The band-limiting correction for a waveform's jump (PolyBLEP): t is the phase 0..1, dt the
// phase step per sample. Saw and Pulse subtract it, which keeps aliasing down.
function polyBlep(t, dt) {
  if (t < dt) { t /= dt; return t + t - t * t - 1; }
  if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
  return 0;
}

// A ramp 0..1 at `freq` Hz; the base of the oscillators. freq: number | param | signal | fn.
// sync: hard sync, as on a hardware synth — this oscillator's phase restarts every time the
// sync signal crosses zero going up (a sine, a saw, a pulse: any wave with a rising zero
// crossing once per cycle; a phasor never goes below zero, so use .saw() instead). The
// crossing's position inside the sample is interpolated, so the restart lands where it
// should. The pitch you hear is the sync signal's; sweep this one's frequency for the
// classic sound. Saw and Pulse smooth the restart's edge the way they smooth their own.
class Phasor extends Signal {
  constructor(freq, phase, sync) {
    super();
    this.freq = checkInput(freq, 'new ' + this.constructor.name + '(): freq');
    this.phase = phase || 0; this.inc = 0;
    this.sync = sync == null ? null : checkInput(sync, 'new ' + this.constructor.name + '(): sync');
    this.prevSync = 0;
    this.syncFrom = -1;     // ≥ 0 on a sample where sync restarted the phase: the phase it was restarted from
  }
  _advance() {
    let p = this.phase;
    this.inc = val(this.freq) / sampleRate;
    this.syncFrom = -1;
    const s = this.sync;
    if (s) {
      const v = val(s), prev = this.prevSync;
      this.prevSync = v;
      if (prev < 0 && v >= 0) {              // crossed zero going up, (1 - r) samples ago
        const d = 1 - (-prev / (v - prev));
        let from = p - d * this.inc; if (from < 0) from += 1;
        this.syncFrom = from;
        p = d * this.inc;
      }
    }
    this.phase = p + this.inc;
    if (this.phase >= 1) this.phase -= 1; else if (this.phase < 0) this.phase += 1;
    return p;
  }
  compute() { return this._advance(); }
  reset(phase) { this.phase = phase || 0; return this; }   // jump to phase (0..1) now
}
// A sine; .pm(x) adds a phase offset in radians, read every frame — phase modulation, the
// DX7's kind of FM (a modulator's output times an index). For a sine modulator this sounds
// the same as pushing the frequency around with .add(); feedback (an operator modulating
// itself) only works this way, because a self-modulated wave is no longer zero-mean.
class Sine extends Phasor {
  constructor(freq, phase, sync) { super(freq, phase, sync); this.phaseMod = 0; }
  pm(x) { this.phaseMod = checkInput(x, '.pm(x)'); return this; }   // phase modulation by x radians, every frame; returns the sine
  compute() { return Math.sin(TWO_PI * this._advance() + val(this.phaseMod)); }
}
class Saw extends Phasor {   // anti-aliased
  compute() {
    const p = this._advance(), from = this.syncFrom;
    if (from >= 0) return 2 * p - 1 + from * (1 - p / this.inc) * (1 - p / this.inc);   // the restart's edge, smoothed (a step of -2·from)
    return 2 * p - 1 - polyBlep(p, this.inc);
  }
}
// A triangle wave, -1..1, at freq Hz (a Phasor's arguments: freq, phase, sync). x.tri().
class Tri extends Phasor { compute() { const p = this._advance(); return p < 0.5 ? 4 * p - 1 : 3 - 4 * p; } }
// Anti-aliased pulse; width 0..1 (0.5 = square), itself a number | param | signal | fn;
// sync: see Phasor.
class Pulse extends Phasor {
  constructor(freq, width, sync, phase) { super(freq, phase, sync); this.width = width == null ? 0.5 : width; }
  compute() {
    const w = clamp(val(this.width), 0.01, 0.99);
    const p = this._advance(), dt = this.inc, from = this.syncFrom;
    let v = p < w ? 1 : -1;
    if (from < 0 || from >= w) v += polyBlep(p, dt);   // a rising edge at the wrap — or at the restart, if it was low; none if it restarted while high
    let t = p - w; if (t < 0) t += 1;
    v -= polyBlep(t, dt);
    return v;
  }
}

// xorshift32 white noise in [-1, 1); one new number per frame.
class Noise extends Signal {
  constructor(seed) { super(); this.s = (seed >>> 0) || 0x9e3779b9; }
  compute() { let s = this.s; s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; this.s = s; return s / 2147483648 - 1; }
}

// One-pole toward a target (number | param | signal | fn); ms = time to get ~63% there.
class Smoother extends Signal {
  constructor(target, ms, initial) {
    super();
    this.target = checkInput(target, 'new Smoother(): target');
    this._value = initial != null ? initial : typeof target === 'number' ? target : 0;
    this.setTime(ms == null ? 10 : ms);
  }
  setTime(ms) { this.ms = ms; this.a = ms <= 0 ? 1 : 1 - Math.exp(-1000 / (ms * sampleRate)); return this; }   // how long a glide takes: ~63% of the way in ms
  reset(v) { this._value = v == null ? val(this.target) : v; return this; }   // jump to v (or straight to the target), no glide
  compute() { return this._value + (val(this.target) - this._value) * this.a; }
}

// ─── envelopes ───────────────────────────────────────────────────────────
// Curved attack, exponential decay/release. Times in seconds, sustain 0..1 — each a
// number, a param, a signal or a function, read every frame (so knobs just work).
// The attack is an RC charge aimed above the top, like the Minimoog's: it rises
// toward ADSR.ATTACK_TARGET (1.3) and the stage ends the moment it reaches 1, so it
// moves fast at first and levels off toward the decay point, taking attackTime
// exactly. onMidi(m) triggers on a noteOn (not a legato one) and releases on a noteOff —
// a voice's envelopes get the voice's messages, a patch's can be given its own —
// and trigger()/release() do the same by hand. trigger() starts the attack from the
// *current* value, so retriggering or stealing a voice never clicks. Stages: 0 idle,
// 1 attack, 2 decay, 3 sustain, 4 release; done() once back at idle.
class ADSR extends Signal {
  constructor(a, d, s, r) {
    super();
    this.attackTime = a == null ? 0.01 : a;
    this.decayTime = d == null ? 0.1 : d;
    this.sustainLevel = s == null ? 1 : s;
    this.releaseTime = r == null ? 0.2 : r;
    this.stage = 0;
    this.time = 0; this.stageTime = 0;   // seconds since trigger() / since the stage began
    this._aT = NaN; this._dT = NaN; this._rT = NaN; this._aCoef = 1; this._dCoef = 1; this._rCoef = 1;
  }
  static _coef(t) { return 1 - Math.exp(-6.91 / Math.max(1, t * sampleRate)); }  // reach -60 dB in t
  // The attack's shape, normalized: value after fraction t of attackTime (the editor draws this).
  static attackShape(t) { return ADSR.ATTACK_TARGET * (1 - Math.exp(-ADSR.ATTACK_RATE * t)); }
  get idle() { return this.stage === 0; }   // not sounding
  get active() { return this.stage !== 0; }   // sounding (any stage but idle)
  trigger() { this.stage = 1; this.time = 0; this.stageTime = 0; return this; }   // start the attack, from where it is
  release() { if (this.stage !== 0 && this.stage !== 4) { this.stage = 4; this.stageTime = 0; } return this; }   // start the release
  kill() { this.stage = 0; this._value = 0; this.time = 0; this.stageTime = 0; return this; }   // silent at once, back to idle
  onMidi(m) {
    if (m.type === 'noteOn') { if (!m.legato) this.trigger(); }
    else if (m.type === 'noteOff') this.release();
  }
  done() { return this.stage === 0; }   // idle again: its release has ended
  compute() {
    let v = this._value;
    if (!this.stage) return 0;
    const dt = 1 / sampleRate; this.time += dt; this.stageTime += dt;
    switch (this.stage) {
      case 1: {
        const a = val(this.attackTime);
        if (a !== this._aT) { this._aT = a; this._aCoef = 1 - Math.exp(-ADSR.ATTACK_RATE / Math.max(1, a * sampleRate)); }
        v += (ADSR.ATTACK_TARGET - v) * this._aCoef;
        if (v >= 1 - 1e-6) { v = 1; this.stage = 2; this.stageTime = 0; }
        break;
      }
      case 2: {
        const d = val(this.decayTime), s = clamp(val(this.sustainLevel), 0, 1);
        if (d !== this._dT) { this._dT = d; this._dCoef = ADSR._coef(d); }
        v += (s - v) * this._dCoef;
        if (Math.abs(v - s) < 1e-4) { v = s; this.stage = 3; this.stageTime = 0; }
        break;
      }
      case 3: v = clamp(val(this.sustainLevel), 0, 1); break;
      case 4: {
        const r = val(this.releaseTime);
        if (r !== this._rT) { this._rT = r; this._rCoef = ADSR._coef(r); }
        v -= v * this._rCoef;
        if (v < 1e-4) { v = 0; this.stage = 0; this.stageTime = 0; }
        break;
      }
    }
    return v;
  }
}

ADSR.ATTACK_TARGET = 1.3;                                          // where the attack aims (> 1)
ADSR.ATTACK_RATE = Math.log(ADSR.ATTACK_TARGET / (ADSR.ATTACK_TARGET - 1));   // so that it reaches 1 at attackTime

// ─── filters: input first, then the controls (each number | param | signal | fn) ──
// A gentle lowpass, 6 dB per octave: new OnePole(input, cutoff Hz). x.onepole(cutoff).
class OnePole extends Signal {
  constructor(in_, cutoff) { super(); this.input = checkInput(in_, 'new OnePole(): input'); this.cutoff = cutoff == null ? 1000 : cutoff; this._fc = NaN; this.a = 1; }
  compute() {
    const fc = val(this.cutoff);
    if (fc !== this._fc) { this._fc = fc; this.a = 1 - Math.exp(-TWO_PI * clamp(fc, 0, sampleRate * 0.5) / sampleRate); }
    return this._value + this.a * (val(this.input) - this._value);
  }
  reset() { this._value = 0; return this; }   // forget its past: silence now
}

// Trapezoidal state-variable filter (Simper), 12 dB/oct. .value is the output named by
// `output` ('low' by default, or 'high' | 'band' | 'notch'); the other responses of the same
// step are the numbers .low, .high, .band, .notch (reading one forces this frame's step).
class SVF extends Signal {
  constructor(in_, cutoff, q, output) {
    super();
    this.input = checkInput(in_, 'new SVF(): input');
    this.cutoff = cutoff == null ? 1000 : cutoff; this.q = q == null ? 0.707 : q;
    this.output = output || 'low';
    if (!(this.output in SVF_OUT)) throw new Error("new SVF(): output must be 'low', 'high', 'band' or 'notch'");
    this.ic1 = 0; this.ic2 = 0; this._fc = NaN; this._q = NaN; this.g = 0; this.k = 1; this.a1 = 0; this.a2 = 0; this.a3 = 0;
    this._low = 0; this._band = 0; this._high = 0; this._notch = 0;
  }
  get low() { this.value; return this._low; }   // the lowpass output of this frame
  get high() { this.value; return this._high; }   // the highpass output
  get band() { this.value; return this._band; }   // the bandpass output
  get notch() { this.value; return this._notch; }   // the notch output
  _coeffs(fc, q) {
    this._fc = fc; this._q = q;
    this.g = Math.tan(Math.PI * clamp(fc, 1, sampleRate * 0.45) / sampleRate);
    this.k = 1 / clamp(q, 0.05, 40);
    this.a1 = 1 / (1 + this.g * (this.g + this.k));
    this.a2 = this.g * this.a1;
    this.a3 = this.g * this.a2;
  }
  compute() {
    const fc = val(this.cutoff), q = val(this.q);
    if (fc !== this._fc || q !== this._q) this._coeffs(fc, q);
    const v0 = val(this.input);
    const v3 = v0 - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    this._low = v2; this._band = v1; this._high = v0 - this.k * v1 - v2; this._notch = v0 - this.k * v1;
    return this.output === 'low' ? v2 : this.output === 'high' ? this._high : this.output === 'band' ? v1 : this._notch;
  }
  reset() { this.ic1 = this.ic2 = 0; return this; }   // forget its past: silence now
}
// The outputs an SVF can give: 'low', 'high', 'band', 'notch'.
const SVF_OUT = { low: 1, high: 1, band: 1, notch: 1 };

// RBJ cookbook biquad, transposed direct form II. type: 'lowpass' | 'highpass' | 'bandpass' |
// 'notch' | 'allpass' | 'peak' | 'lowshelf' | 'highshelf'.
class Biquad extends Signal {
  constructor(in_, type, cutoff, q, gainDb) {
    super();
    this.input = checkInput(in_, 'new Biquad(): input');
    this.type = type || 'lowpass'; this.cutoff = cutoff == null ? 1000 : cutoff; this.q = q == null ? 0.707 : q; this.gainDb = gainDb == null ? 0 : gainDb;
    this.z1 = 0; this.z2 = 0; this._fc = NaN; this._q = NaN; this._g = NaN; this._type = '';
    this._coeffs(val(this.cutoff), val(this.q), val(this.gainDb));   // validates the type now
  }
  _coeffs(freq, q, gainDb) {
    this._fc = freq; this._q = q; this._g = gainDb; this._type = this.type;
    const w0 = TWO_PI * clamp(freq, 1, sampleRate * 0.49) / sampleRate;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const Q = clamp(q, 0.05, 40);
    const alpha = sw / (2 * Q);
    const A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    switch (this.type) {
      case 'lowpass':  b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'highpass': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'bandpass': b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'notch':    b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'allpass':  b0 = 1 - alpha; b1 = -2 * cw; b2 = 1 + alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'peak':     b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
      case 'lowshelf': { const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + s); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s);
        a0 = (A + 1) + (A - 1) * cw + s; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s; break; }
      case 'highshelf': { const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
        a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s; break; }
      default: throw new Error('Biquad: unknown type ' + this.type);
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  compute() {
    const fc = val(this.cutoff), q = val(this.q), gdb = val(this.gainDb);
    if (fc !== this._fc || q !== this._q || gdb !== this._g || this.type !== this._type) this._coeffs(fc, q, gdb);
    const x = val(this.input);
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
  reset() { this.z1 = this.z2 = 0; return this; }   // forget its past: silence now
}

// Removes a constant offset (DC) and keeps everything else: new DCBlocker(input, r = 0.995);
// the closer r is to 1, the lower it cuts. x.dcblock().
class DCBlocker extends Signal {
  constructor(in_, r) { super(); this.input = checkInput(in_, 'new DCBlocker(): input'); this.r = r == null ? 0.995 : r; this.x1 = 0; this.y1 = 0; }
  compute() { const x = val(this.input); const y = x - this.x1 + this.r * this.y1; this.x1 = x; this.y1 = y; return y; }
  reset() { this.x1 = this.y1 = 0; return this; }   // forget its past: silence now
}

// A delay line: .value is the input as it was `time` seconds ago (interpolated, so a moving
// knob doesn't zipper). Feedback is the delay reading its own output, which is last frame's:
//   const echo = input(0).add(() => echo.value * feedback.value).delay(time, 1.5);
// The third argument is either the longest time in seconds, or a Float32Array to use as the
// line — keep one in `state` and the echoes survive a save while the graph is rebuilt:
//   state.line ??= new Float32Array(2 * sampleRate);  …  .delay(time, state.line)
class Delay extends Signal {
  constructor(in_, time, maxSecondsOrBuffer) {
    super();
    this.input = in_ == null ? 0 : in_; this.time = checkInput(time, 'new Delay(): time');
    const m = maxSecondsOrBuffer;
    this.buf = m instanceof Float32Array ? m : new Float32Array(Math.ceil((m == null ? 2 : m) * sampleRate) + 2);
    this.w = this.buf.w || 0;          // a kept line remembers where it was (the position rides on the array)
  }
  compute() {
    const b = this.buf, n = b.length;
    const d = clamp(val(this.time) * sampleRate, 1, n - 2);
    let r = this.w - d; if (r < 0) r += n;
    const i0 = Math.floor(r), t = r - i0, i1 = i0 + 1 === n ? 0 : i0 + 1;
    const out = b[i0] + (b[i1] - b[i0]) * t;
    b[this.w] = val(this.input);
    this.w = b.w = this.w + 1 === n ? 0 : this.w + 1;
    return out;
  }
  clear() { this.buf.fill(0); this.w = this.buf.w = 0; return this; }   // empty the line: no more echoes
}

// ─── dynamics: keeping a patch out of clipping ───────────────────────────
// Output past ±1 clips: it is cut flat, and you hear it as a hard, gritty distortion —
// typically when several voices or a hard hit add up. A limiter is the no-fuss cure: it
// turns the sound down just enough, just while it is too loud, so nothing gets out above
// its threshold (-1 dBFS), and leaves everything else alone. Put it last:
//
//   const out = synth.limit();
//   function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
//
// Stereo: give the right channel as `right`. Both sides get the same gain, so the stereo
// image doesn't lean; .value is the left, .outR the right:
//
//   const out = synth.limit({ right: synth.outR });
//   function process(inputs, outputs) { outputs[0] = out.value; outputs[1] = out.outR.value; }
//
// A compressor is the general tool (a limiter is one with an infinite ratio): above
// `threshold` (dBFS), every `ratio` dB more in comes out as 1 dB more — it evens out
// loud and soft, "glues" a mix, or makes a plucked sound sustain:
//
//   const glued = synth.compress({ threshold: -20, ratio: 3, makeup: 6 });
//
// Options, each a number, a param, a signal or a function (read every frame):
//   threshold  dBFS where it starts working      compressor -18,   limiter -1
//   ratio      dB in per dB out above it          4,                Infinity
//   knee       dB-wide soft corner at threshold   6,                0
//   attack     seconds to turn down               0.005,            0.001
//   release    seconds to come back up            0.15,             0.1
//   makeup     dB of gain added after             0,                0
//   right      a second (right) channel, linked
// .reduction is how many dB it is turning down right now: scope it to watch it work,
//   signal(() => out.reduction).scope('reduction')
// The limiter also rounds off whatever a fast onset gets past its attack (softClip, below),
// so its output stays under the threshold.
class Compressor extends Signal {
  constructor(in_, opts) {
    super();
    opts = opts || {};
    const o = (k, d) => (opts[k] == null ? d : checkInput(opts[k], 'compressor option ' + k));
    this.input = checkInput(in_, 'new Compressor(): input');
    this.right = opts.right == null ? null : checkInput(opts.right, 'new Compressor(): right');
    this.threshold = o('threshold', -18); this.ratio = o('ratio', 4); this.knee = o('knee', 6);
    this.attack = o('attack', 0.005); this.release = o('release', 0.15); this.makeup = o('makeup', 0);
    this.ceiling = false;                      // a limiter: softClip at the threshold
    this.reduction = 0;                        // dB, now
    this._r = 0;                               // this frame's right output
    this._tA = NaN; this._tR = NaN; this._aA = 0; this._aR = 0;
    this.outR = this.right ? new Fn(() => { this.value; return this._r; }) : this;
  }
  compute() {
    const x = val(this.input), xr = this.right ? val(this.right) : x;
    const peak = Math.max(Math.abs(x), Math.abs(xr));
    const T = val(this.threshold), R = val(this.ratio), K = Math.max(0, val(this.knee)), up = val(this.makeup);
    // how far above the threshold, and so how many dB to turn down (a soft corner K dB wide)
    const over = (peak > 1e-6 ? 20 * Math.log10(peak) : -120) - T;
    const slope = R >= 1e9 ? 1 : 1 - 1 / Math.max(1, R);
    let want = 0;
    if (2 * over >= K) want = slope * over;
    else if (2 * over > -K) { const k = over + K / 2; want = slope * k * k / (2 * K); }
    // down at the attack's speed, back up at the release's (one-pole, in dB)
    const tA = val(this.attack), tR = val(this.release);
    if (tA !== this._tA) { this._tA = tA; this._aA = tA > 0 ? Math.exp(-1 / (tA * sampleRate)) : 0; }
    if (tR !== this._tR) { this._tR = tR; this._aR = tR > 0 ? Math.exp(-1 / (tR * sampleRate)) : 0; }
    const a = want > this.reduction ? this._aA : this._aR;
    this.reduction = want + (this.reduction - want) * a;
    const g = Math.pow(10, (up - this.reduction) / 20);
    let y = x * g, yr = xr * g;
    if (this.ceiling) { const c = Math.pow(10, T / 20); y = softClip(y, c); yr = softClip(yr, c); }
    this._r = yr;
    return y;
  }
  reset() { this.reduction = 0; return this; }   // forget the gain reduction it was applying
}
// A Compressor set up as a limiter: threshold -1 dBFS, infinite ratio, a 1 ms attack, and a
// soft ceiling for whatever gets past the attack, so the output stays under the threshold.
// new Limiter(input, opts) or x.limit(opts); the options are a Compressor's.
class Limiter extends Compressor {
  constructor(in_, opts) {
    super(in_, Object.assign({ threshold: -1, ratio: Infinity, knee: 0, attack: 0.001, release: 0.1 }, opts));
    this.ceiling = true;
  }
}
// x unchanged up to 90% of `ceiling` (1 by default), then bent smoothly so it never
// passes it: a gentle saturation instead of a hard clip. A plain function, per sample:
//   outputs[0] = softClip(s);   or as a chain step: osc.map(softClip)
function softClip(x, ceiling) {
  const c = ceiling == null ? 1 : ceiling, t = 0.9 * c, ax = Math.abs(x);
  if (ax <= t) return x;
  const y = t + (c - t) * Math.tanh((ax - t) / (c - t));
  return x < 0 ? -y : y;
}

// ─── chaining: the same classes as methods on every signal, param and probe ──
// The receiver is the first input: a frequency for the oscillators, the audio for the rest.
//   lfo = signal(0.5).sine();  osc = freq.saw().lpf(cutoff, reso);  width = lfo.scale(0.2, 0.8)
// Add your own with Signal.define(name, fn) (also from a patch).
const signalPrototypes = [Signal.prototype, Param.prototype, Probe.prototype, Input.prototype];
Signal.define('scope', function (label) { new Scope(this, label); return this; });   // x.scope(): watch x in the UI
for (const p of signalPrototypes) if (!Object.prototype.hasOwnProperty.call(p, 'valueOf')) { p.valueOf = Signal.prototype.valueOf; p.toString = Signal.prototype.toString; }   // params, probes, inputs: the same guard
Signal.define('oscilloscope', function (label) { new Oscilloscope(this, label); return this; });   // x.oscilloscope(): a steady waveform
// The chain methods every signal, param, probe and input gets (installed by Signal.define,
// below): x.saw(), x.lpf(1000), x.mul(0.5)… The receiver is the first input; each call makes
// a new signal, so build chains at the top level or in a Voice's constructor, not in process().
const SIGNAL_OPS = {
  sine(phase, sync)  { return new Sine(this, phase, sync); },   // a sine at x Hz
  saw(phase, sync)   { return new Saw(this, phase, sync); },   // an anti-aliased saw at x Hz
  tri(phase, sync)   { return new Tri(this, phase, sync); },   // a triangle at x Hz
  pulse(width, sync, phase) { return new Pulse(this, width, sync, phase); },   // an anti-aliased pulse at x Hz; width 0..1 (0.5 = square)
  phasor(phase, sync) { return new Phasor(this, phase, sync); },   // a ramp 0..1 at x Hz
  lpf(cutoff, q)   { return new SVF(this, cutoff, q, 'low'); },   // x lowpassed (SVF, 12 dB/oct); q 0.707 = no peak, higher rings
  hpf(cutoff, q)   { return new SVF(this, cutoff, q, 'high'); },   // x highpassed (SVF, 12 dB/oct)
  bpf(cutoff, q)   { return new SVF(this, cutoff, q, 'band'); },   // x band-passed around cutoff (SVF)
  notch(cutoff, q) { return new SVF(this, cutoff, q, 'notch'); },   // x with a notch at cutoff (SVF)
  biquad(type, cutoff, q, gainDb) { return new Biquad(this, type, cutoff, q, gainDb); },   // x through an RBJ biquad of a type ('lowpass', 'peak', 'lowshelf'…)
  onepole(cutoff)  { return new OnePole(this, cutoff); },   // x lowpassed gently (6 dB/oct)
  dcblock()        { return new DCBlocker(this); },   // x without its DC offset
  delay(time, maxSecondsOrBuffer) { return new Delay(this, time, maxSecondsOrBuffer); },   // x, time seconds later (max seconds, or a Float32Array kept in state)
  smooth(ms)       { return new Smoother(this, ms); },   // x, glided: ~63% of a change in ms milliseconds
  compress(opts)   { return new Compressor(this, opts); },   // x compressed (opts: see Compressor)
  limit(opts)      { return new Limiter(this, opts); },   // x kept under -1 dBFS (opts: see Compressor)
  // arithmetic: x may be a number, a param, a signal or a function
  add(x)           { const a = this; checkInput(x, '.add(x)'); return new Fn(() => a.value + val(x)); },   // x + y, every frame
  mul(x)           { const a = this; checkInput(x, '.mul(x)'); return new Fn(() => a.value * val(x)); },   // x × y, every frame
  map(fn)          { const a = this; checkInput(fn, '.map(fn)'); return new Fn(() => fn(a.value)); },   // fn(x), every frame: arithmetic of your own
  scale(lo, hi)    { const a = this; return new Fn(() => { const t = (a.value + 1) * 0.5; return val(lo) + (val(hi) - val(lo)) * t; }); },   // -1..1 → lo..hi
};
for (const name in SIGNAL_OPS) Signal.define(name, SIGNAL_OPS[name]);
// add(a, b, c) is a.add(b).add(c) and mul(a, b, c) is a.mul(b).mul(c), for when a chain reads
// badly: each input a number, a function, a signal or a param, the result a signal. With no
// inputs add() is 0 and mul() is 1, so a reduce over an empty list comes out right.
function add(...xs) { return xs.length ? xs.reduce((a, x) => (typeof a.add === 'function' ? a : signal(a)).add(x)) : signal(0); }
// mul(a, b, c) is a.mul(b).mul(c), a signal; mul() is 1 (see add, above).
function mul(...xs) { return xs.length ? xs.reduce((a, x) => (typeof a.mul === 'function' ? a : signal(a)).mul(x)) : signal(1); }

// ─── MIDI ────────────────────────────────────────────────────────────────
// For processBlock() patches, which read the bytes: status constants (m.status & 0xf0 in a
// message object is one of these) and helpers for the `midi` argument, a Uint8Array of
// 8-byte records: [offsetLo, offsetHi, len, status, data1, data2, 0, 0]. onMidi(m) patches
// get the message parsed instead (m.type, m.note, …: see midiMessage in runtime.js).
const NOTE_OFF = 0x80, NOTE_ON = 0x90, POLY_AFTERTOUCH = 0xA0, CC = 0xB0,
      PROGRAM_CHANGE = 0xC0, CHANNEL_AFTERTOUCH = 0xD0, PITCH_BEND = 0xE0;
function midiOffset(midi, i) { const o = i * 8; return midi[o] | (midi[o + 1] << 8); }   // record i's frame within the block
function midiStatus(midi, i) { return midi[i * 8 + 3] & 0xF0; }   // record i's type (NOTE_ON, CC, …), without the channel
function midiChannel(midi, i) { return midi[i * 8 + 3] & 0x0F; }   // record i's channel, 0..15
function midiData1(midi, i) { return midi[i * 8 + 4]; }   // record i's first data byte (the note, the CC number)
function midiData2(midi, i) { return midi[i * 8 + 5]; }   // record i's second data byte (the velocity, the CC value)
// fn(status, data1, data2, frameOffset, channel). Pass a function you created
// in init(), not an arrow function you create every block.
function midiForEach(midi, count, fn) {
  for (let i = 0; i < count; i++) {
    const o = i * 8;
    fn(midi[o + 3] & 0xF0, midi[o + 4], midi[o + 5], midi[o] | (midi[o + 1] << 8), midi[o + 3] & 0x0F);
  }
}

// ─── slide conditioner ───────────────────────────────────────────────────
// Some controllers (the K-Board-C) start CC 74 at a coarse value when a key is struck and
// jump to a tracking value once the finger has moved: a cliff in the middle of a slide.
// SlideFix makes the stream continuous: the first value of a note passes through, and a
// later value that differs from the previous one by more than `jump` (of 127) is taken for
// the controller's catch-up, not the finger — an offset absorbs it, and the delivered value
// goes on from where it was, following the finger's movement from then on. Per channel, as
// MPE puts every note on its own; a note-off starts the channel over. slideFix() at the top
// of a patch installs it as a MIDI transform: every message is conditioned before the patch,
// the synth and the keyboard see it.
//   slideFix();                    // or slideFix({ jump: 24, gain: 1.5 })
// Options: jump (24), gain (1 — delivered travel per unit of finger travel; the range left
// after a jump is absorbed can be short, so 1.5 reaches further), cc (74).
class SlideFix {
  constructor(opts) {
    opts = opts || {};
    this.jump = opts.jump == null ? 24 : opts.jump;
    this.gain = opts.gain == null ? 1 : opts.gain;
    this.cc = opts.cc == null ? 74 : opts.cc;
    this.raw = new Float32Array(17).fill(-1);   // the last raw value per channel; -1 = none since the note
    this.out = new Float32Array(17);            // the last delivered value per channel
  }
  // Rewrites the message in place (m.value and m.d2, for the slide CC only) and returns it.
  transform(m) {
    const ch = m.channel;
    if (m.type === 'noteOff') { this.raw[ch] = -1; return m; }
    if (m.type !== 'cc' || m.cc !== this.cc) return m;
    const d2 = m.value, prev = this.raw[ch];
    this.raw[ch] = d2;
    if (prev < 0) { this.out[ch] = d2; return m; }
    let delta = d2 - prev;
    if (Math.abs(delta) > this.jump) delta = 0;     // the controller catching up: not the finger
    const v = clamp(this.out[ch] + delta * this.gain, 0, 127);
    this.out[ch] = v;
    m.value = m.d2 = Math.round(v);
    return m;
  }
}

function slideFix(opts) { const f = new SlideFix(opts); midiTransform((m) => f.transform(m)); return f; }

// ─── synth: one voice, many keys ─────────────────────────────────────────
// You write one Voice; a Synth plays it for every key that's down, with voice
// allocation, stealing, the sustain pedal and pitch bend. Wire it to the
// patch's hooks yourself, so nothing happens behind your back:
//
//   class MyVoice extends Voice {
//     constructor() {
//       super();
//       this.env = new ADSR(0.01, 0.1, 0.7, 0.3);
//       this.outL = this.pitch.saw().mul(this.env).mul(() => this.velocity * 0.2);   // the voice as a graph
//     }
//   }
//   const synth = new Synth({ voice: MyVoice, maxVoices: 8 });
//   function onMidi(m) { synth.onMidi(m); }
//   function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }
//
// A voice and a synth are signals. A voice's sound is this.outL (and this.outR for a
// stereo voice; it reads as outL otherwise): a signal, built in the constructor. The
// synth's value is the mix of the sounding voices' left channels and synth.outR.value the
// right (synth.outL is the synth itself); reading either computes both, and sweeps every
// voice's own signals (the ones its constructor created) so nothing a voice forgets to read
// stalls, then asks done(). this.pitch is the voice's frequency in Hz as a signal (note +
// detune + bend, per frame). MIDI: the synth sets the voice's note, velocity, channel and
// expression, then calls voice.onMidi(m) with the message — the noteOn (m.legato when it
// continues a held note in legato mode), the noteOff, the channel's cc / pitchBend /
// aftertouch — and the voice hands it to every signal its constructor made, so an ADSR
// triggers and releases itself. The voice is done (freed for the next note) once its note
// is off and every signal it made is done. A voice that needs more — a value fixed at the
// note, an oscillator reset — overrides onMidi(m) (and calls super.onMidi(m)); one with
// another idea of done overrides done(). A synth at the top level is rebuilt on every save:
// held notes stop; play again. (In a processBlock() patch call synth.processBlock(inputs, outputs,
// frames, midi, midiCount) instead; it dispatches the block's MIDI itself.) Being a signal,
// a synth chains: synth.oscilloscope(), synth.lpf(cutoff).
//
// Options: voice (required), maxVoices (8), steal ('oldest' | 'quietest' | 'none'),
// preferReleasing (true), retrigger ('same' | 'new'), mode ('poly' | 'mono' | 'legato'),
// bendRange (2 semitones; { down: 24, up: 3 } bends further down than up — a number or a param
// each), sustain (true), channel ('omni' | 1..16),
// mpe ('auto' | 'off' | { bendRange, master }). (A controller whose CC 74 jumps: slideFix(),
// above, at the top of the patch.)
// The synth handles CC 64 (sustain) and CC 120/123 (all notes off) itself.
//
// MPE needs nothing special: expression is tracked per MIDI channel, so a note on its own
// channel bends and presses on its own (voice.bend, .pressure, .slide — signals) and a plain keyboard,
// with everything on one channel, behaves as before. A zone master channel (whose messages
// reach every voice) exists only if the controller announces one (RPN 6) or mpe.master says
// so. Bend range per channel: announced by RPN 0; else, for a note on its own channel (MPE),
// mpe.bendRange or MPE's ±48; else (a plain keyboard's wheel, a zone master) bendRange. Hosts and
// controllers don't always pass the announcements on — the LinnStrument through Logic sent
// none — so set mpe: { bendRange: 24 } if the bends come out wrong.

// One voice of a Synth. Extend it and build its sound in the constructor as this.outL (and
// this.outR for stereo), from this.pitch (Hz), this.velocity (0..1) and this.bend /
// pressure / slide; an ADSR made there follows the voice's notes. new Synth({ voice: MyVoice }).
class Voice extends Signal {
  constructor() {
    super();
    this.note = 60; this.velocity = 0; this.gate = false; this.active = false;
    this.sustained = false; this.serial = 0; this.detune = 0; this.synth = null;
    // Per-note expression, kept current by the synth: from the note's own MIDI channel
    // (MPE gives every note its own), plus the zone master's if one was announced.
    this.index = 0;            // position in the synth's voice pool (stable; for per-voice probes)
    this.channel = 0;          // 1..16
    // These three are signals (Hold: the latest value, no memo), so they chain —
    // this.slide.smooth(20), this.pressure.scale(0.3, 1) — and read as .value. Assign your own
    // signal to one and the synth leaves it alone (a bend taken from another channel, say).
    this.bend = new Hold(0);       // semitones
    this.pressure = new Hold(0);   // 0..1 (channel or poly aftertouch)
    this.slide = new Hold(0);      // 0..1 (CC 74, MPE's third dimension)
    this.releaseVelocity = 0;  // 0..1
    this.signals = [];         // the signals this voice created (set by the synth)
    this.pitch = signal(() => mtof(this.note + this.detune + this.bend.value));   // Hz, per frame
    this._outL = null; this._outR = null;
  }
  // The sound: a signal (or a function), assigned in the constructor. outR reads as outL
  // until you set it, so a mono voice sets only outL.
  get outL() { return this._outL; }
  set outL(x) { this._outL = x; }
  get outR() { return this._outR == null ? this._outL : this._outR; }   // the right channel: outR if the voice set one, else outL
  set outR(x) { this._outR = x; }
  compute() { const o = this._outL; return o == null ? 0 : val(o); }   // the voice's value: its left channel
  // Every message for this voice, after the synth has set note, velocity, channel and the
  // expression: handed to each signal the constructor made (an ADSR triggers on a noteOn —
  // unless m.legato — and releases on a noteOff). Override to do more; call super.onMidi(m).
  onMidi(m) { const s = this.signals; for (let i = 0; i < s.length; i++) s[i].onMidi(m); }
  // Finished sounding, so the synth may reuse the voice: the note is off and every signal
  // the constructor made is done (an ADSR: its release has ended). Override for another rule.
  done() {
    if (this.gate) return false;
    const s = this.signals;
    for (let i = 0; i < s.length; i++) if (!s[i].done()) return false;
    return true;
  }
  // Current frequency incl. detune and bend.
  freq(offsetSemis) { return mtof(this.note + this.detune + (offsetSemis || 0) + this.bend.value); }
  // Override to help 'quietest' stealing (e.g. return this.env.value).
  level() { return 1; }
}

// new Synth(opts)'s options, checked (a bad one throws), with the defaults filled in.
function normalizeSynthOptions(o) {
  if (!o || typeof o.voice !== 'function') throw new Error('new Synth(): pass { voice: YourVoiceClass }');
  const mode = o.mode || 'poly';
  if (mode !== 'poly' && mode !== 'mono' && mode !== 'legato') throw new Error("new Synth(): mode must be 'poly', 'mono' or 'legato'");
  const steal = o.steal || 'oldest';
  if (steal !== 'oldest' && steal !== 'quietest' && steal !== 'none') throw new Error("new Synth(): steal must be 'oldest', 'quietest' or 'none'");
  let maxVoices = o.maxVoices == null ? 8 : Math.floor(o.maxVoices);
  if (!(maxVoices >= 1 && maxVoices <= 64)) throw new Error('new Synth(): maxVoices must be 1..64');
  if (mode !== 'poly') maxVoices = 1;
  let channel = o.channel == null ? 'omni' : o.channel;
  if (channel !== 'omni' && !(channel >= 1 && channel <= 16)) throw new Error("new Synth(): channel must be 'omni' or 1..16");
  // mpe: 'auto' (default) | 'off' | { bendRange, master }
  const m = o.mpe == null ? 'auto' : o.mpe;
  let mpe;
  if (m === 'auto') mpe = { auto: true, bendRange: null, master: null };
  else if (m === 'off') mpe = { auto: false, bendRange: null, master: null };
  else if (typeof m === 'object') {
    mpe = { auto: true, bendRange: m.bendRange == null ? null : +m.bendRange, master: m.master == null ? null : +m.master };
    if (mpe.master != null && !(mpe.master >= 1 && mpe.master <= 16)) throw new Error('new Synth(): mpe.master must be 1..16');
  } else throw new Error("new Synth(): mpe must be 'auto', 'off' or { bendRange, master }");
  // bendRange: one number (±N), or { down, up } for a wheel that bends further one way (a
  // two-octave dive down, a minor third up: { down: 24, up: 3 }); each a number or a param.
  function wheelRange(b) {
    if (b == null) return { down: 2, up: 2 };
    if (typeof b === 'object' && ('up' in b || 'down' in b)) {
      const up = b.up == null ? b.down : b.up, down = b.down == null ? b.up : b.down;
      return { down: down == null ? 2 : down, up: up == null ? 2 : up };
    }
    return { down: b, up: b };
  }
  return {
    voice: o.voice, mode, steal, maxVoices,
    preferReleasing: o.preferReleasing == null ? true : !!o.preferReleasing,
    retrigger: o.retrigger === 'new' ? 'new' : 'same',
    bendRange: wheelRange(o.bendRange),
    sustain: o.sustain == null ? true : !!o.sustain,
    channel, mpe
  };
}

// Plays a Voice class: new Synth({ voice: MyVoice, maxVoices: 8, mode: 'poly' | 'mono' |
// 'legato', … }). Pass it the patch's MIDI (onMidi(m) { synth.onMidi(m); }) and read it like
// any signal: synth.value is the left channel, synth.outR.value the right. Options and MPE: above.
class Synth extends Signal {
  constructor(opts) {
    super();
    this.opts = normalizeSynthOptions(opts);
    this._rangeKnobs = typeof this.opts.bendRange.down !== 'number' || typeof this.opts.bendRange.up !== 'number';
    this._rangeSeen = [NaN, NaN];
    this._right = 0;
    this.outR = signal(() => { this.value; return this._right; });   // the right channel: computing either channel computes both
    this.voices = [];
    this.cc = new Float32Array(128);        // last value of each CC, any channel, 0..1
    this.sustainDown = false;
    this.serial = 0;
    this.noteStack = new Uint8Array(128);   // mono/legato: held notes, oldest first
    this.noteCount = 0;
    // Expression per MIDI channel (index 1..16): bend as sent, pressure, slide, and the bend
    // range announced by the controller (RPN 0), or null. That is all MPE needs: a note is
    // expressed by its own channel; a plain keyboard puts everything on one channel.
    this.channels = [];
    for (let c = 0; c <= 16; c++) this.channels.push({ bendRaw: 0, pressure: 0, slide: 0, bendRange: null, rpn: 0x3fff });
    this.master = this.opts.mpe.master;     // the MPE zone's master channel (its messages reach every voice), or null
    this.bend = new Hold(0);                // zone-wide: the master channel's bend (semitones), pressure, and CC 1
    this.pressure = new Hold(0);
    this.modWheel = new Hold(0);
    this.members = 0;                       // member channels announced by the MPE configuration message
    this.mpeAssumed = this.master != null;  // notes seen on several channels → per-note bend range defaults to ±48
    this._noteChannels = 0;
    this._resizePool();
  }
  get poolSize() { return this.opts.maxVoices; }   // how many voices (maxVoices)
  static _set(sig, x) { if (sig instanceof Hold) sig.set(x); }   // a voice may have replaced the Hold with its own signal

  _newVoice() {
    let v = null;
    const signals = Signal.collect(() => { v = new this.opts.voice(); });   // its signals are its own, not top-level
    if (!(v instanceof Voice)) throw new Error('new Synth(): voice class must extend Voice');
    v.synth = this; v.index = this.voices.length;
    v.signals = signals.filter((s) => s !== v);   // its own signals; the voice itself is read by the synth
    return v;
  }
  _resizePool() {
    const target = this.opts.maxVoices;
    while (this.voices.length < target) this.voices.push(this._newVoice());
    while (this.voices.length > target) {
      const v = this.voices.pop();
      if (v.gate) { v.gate = false; v.onMidi(this._off(v)); }
    }
  }
  // The messages the synth makes itself: a noteOn back to a note still held (the mono
  // stack) and a noteOff when the pedal comes up, on all-notes-off or at a resize.
  _on(v, note, legato) { const m = midiMessage(0x90, note, Math.max(1, Math.round(v.velocity * 127)), v.channel); m.legato = legato; return m; }
  _off(v) { return midiMessage(0x80, v.note, 0, v.channel); }

  // ── queries ──
  activeVoices() { let n = 0; for (const v of this.voices) if (v.active) n++; return n; }   // how many voices are sounding (releases included)
  heldVoices() { let n = 0; for (const v of this.voices) if (v.gate) n++; return n; }   // how many voices have their key down (or sustained)

  // ── bend, per channel ──
  // Announced (RPN 0) wins, for its channel. Otherwise a wheel's channel — a plain keyboard's,
  // or the zone master — uses bendRange (down for a bend below centre, up above); an MPE
  // member, a note on a channel of its own, uses mpe.bendRange, else MPE's ±48. A channel
  // counts as a member once notes have come on several channels (or a zone was announced),
  // and, when the patch gives mpe.bendRange, from the first note on any channel but 1.
  bendRangeOf(ch, dir) {
    const c = this.channels[ch];
    if (c.bendRange != null) return c.bendRange;
    const member = ch !== this.master && (this.mpeAssumed || (this.opts.mpe.bendRange != null && ch !== 1));
    if (!member) { const w = this.opts.bendRange; return Math.abs(val(dir < 0 ? w.down : w.up)); }
    return this.opts.mpe.bendRange != null ? this.opts.mpe.bendRange : 48;
  }
  _bendOf(ch) { const b = this.channels[ch].bendRaw; return b / 8192 * this.bendRangeOf(ch, b); }
  _voiceBend(v) { return this._bendOf(v.channel) + (this.master && this.master !== v.channel ? this._bendOf(this.master) : 0); }
  _rebend() {
    for (const v of this.voices) if (v.active) Synth._set(v.bend, this._voiceBend(v));
    this.bend.set(this.master ? this._bendOf(this.master) : 0);
  }
  // The voices a channel message applies to: those on that channel — or every voice, from the zone master.
  _each(ch, fn) {
    const all = ch === this.master;
    for (const v of this.voices) if (v.active && (all || v.channel === ch)) fn(v);
  }

  // ── one frame, same shape as the patch's process(): ADD every active voice into outputs ──
  get outL() { return this; }
  // One frame: the sounding voices' left channels summed (the right kept for outR), each
  // voice's own signals swept, and a voice that says it is done freed for the next note.
  compute() {
    const vs = this.voices;
    let l = 0, r = 0;
    if (this._rangeKnobs) {   // bendRange given as params: a turned knob moves a held bend
      const w = this.opts.bendRange, d = val(w.down), u = val(w.up);
      if (d !== this._rangeSeen[0] || u !== this._rangeSeen[1]) { this._rangeSeen[0] = d; this._rangeSeen[1] = u; this._rebend(); }
    }
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if (!v.active) continue;
      l += v.value;
      const o = v.outR; r += o == null ? 0 : val(o);
      const s = v.signals;                              // whatever the voice didn't read, this frame
      for (let k = 0; k < s.length; k++) s[k].value;
      if (v.done()) v.active = false;
    }
    this._right = r;
    return l;
  }

  // ── a whole block, for processBlock() patches: MIDI at its frame, then voices ──
  processBlock(inputs, outputs, frames, midi, midiCount) {
    const nOut = outputs.length;
    let e = 0;
    for (let i = 0; i < frames; i++) {
      while (e < midiCount) {
        const o = e * 8;
        if ((midi[o] | (midi[o + 1] << 8)) > i) break;
        { const m = RT.midiIn(midi[o + 3], midi[o + 4], midi[o + 5]); if (m) this.onMidi(m); }   // through the transforms and the keyboard, like the frame loop
        e++;
      }
      RT.frame++;                                       // the runtime's per-frame work, done here
      const l = this.value, r = this.outR.value;
      Signal.sweep();
      for (let c = 0; c < nOut; c++) outputs[c][i] += c === 0 ? l : r;
    }
    while (e < midiCount) { const o = e * 8; const m = RT.midiIn(midi[o + 3], midi[o + 4], midi[o + 5]); if (m) this.onMidi(m); e++; }
  }

  // ── MIDI: the message object the patch's onMidi(m) gets (see midiMessage in runtime.js) ──
  onMidi(m) {
    const ch = m.channel;
    if (this.opts.channel !== 'omni' && ch !== this.opts.channel) return;
    const c = this.channels[ch];
    switch (m.type) {
      case 'noteOn': this._noteOn(m); break;
      case 'noteOff': this._noteOff(m, ch); break;
      case 'cc': this._controlChange(m); break;
      case 'pitchBend': c.bendRaw = m.bend;
        if (ch === this.master) this.bend.set(this._bendOf(ch));
        this._each(ch, v => { Synth._set(v.bend, this._voiceBend(v)); v.onMidi(m); });
        break;
      case 'channelAftertouch': c.pressure = m.pressure / 127;
        if (ch === this.master) this.pressure.set(c.pressure);
        this._each(ch, v => { Synth._set(v.pressure, c.pressure); v.onMidi(m); });
        break;
      case 'polyAftertouch': for (const v of this.voices) if (v.active && v.note === m.note && v.channel === ch) {
          Synth._set(v.pressure, m.pressure / 127); v.onMidi(m);
        }
        break;
      default: this._each(ch, v => v.onMidi(m));   // program changes and the rest: a voice may care
    }
  }
  _controlChange(m) {
    const num = m.cc, val = m.value, ch = m.channel;
    const c = this.channels[ch];
    this.cc[num] = val / 127;
    if (num === 1) this.modWheel.set(val / 127);
    // RPNs: pitch bend range (0) and the MPE configuration message (6, on a zone master).
    if (num === 101) { c.rpn = (c.rpn & 0x7f) | (val << 7); return; }
    if (num === 100) { c.rpn = (c.rpn & 0x3f80) | val; return; }
    if (num === 6) {
      if (c.rpn === 0) {
        if (c.bendRange !== val) log('Synth: channel ' + ch + ' announced a pitch bend range of ±' + val + ' semitones');
        c.bendRange = val;
        this._rebend();
      } else if (c.rpn === 6 && (ch === 1 || ch === 16)) {
        this.master = val > 0 ? ch : null; this.members = val;
        if (val > 0) this.mpeAssumed = true;
        log('Synth: MPE ' + (ch === 1 ? 'lower' : 'upper') + ' zone, master channel ' + ch + ', ' + val + ' member channels');
        this._rebend();
      }
      return;
    }
    if (num === 38) return;                 // RPN LSB (fine part): ignored
    if (num === 64 && this.opts.sustain) {  // the pedal holds everything, whatever channel it is on
      const down = val >= 64;
      if (this.sustainDown && !down) {
        for (const v of this.voices) if (v.sustained) { v.sustained = false; v.gate = false; v.onMidi(this._off(v)); }
      }
      this.sustainDown = down;
    } else if (num === 120 || num === 123) {
      this.allNotesOff();
    } else if (num === 74) {
      c.slide = val / 127;
      this._each(ch, v => { Synth._set(v.slide, c.slide); });
    }
    this._each(ch, v => v.onMidi(m));
  }

  // Play the synth from the patch (an arpeggiator, a sequencer): the same as the MIDI
  // messages. velocity and releaseVelocity are 0..1; channel defaults to 1.
  noteOn(note, velocity, channel) { this._noteOn(midiMessage(0x90, note, Math.max(1, Math.min(127, Math.round(velocity * 127))), channel || 1)); }
  noteOff(note, channel, releaseVelocity) { this._noteOff(midiMessage(0x80, note, Math.round((releaseVelocity || 0) * 127), channel || 1), channel || 0); }   // let go of a note (as from MIDI)
  _noteOn(m) {
    const ch = m.channel, note = m.note;
    if (!this.mpeAssumed && this.opts.mpe.auto) {
      // a channel that announced its own range (the on-screen keyboard's) needs no guess, and
      // doesn't make a plain keyboard on channel 1 look like MPE
      if (this.channels[ch].bendRange == null) this._noteChannels |= 1 << ch;
      if (this._noteChannels & (this._noteChannels - 1)) {   // notes on two or more channels
        this.mpeAssumed = true;
        if (this.opts.mpe.bendRange == null && this.master == null)
          log('Synth: notes on several channels — treating them as MPE, per-note bend range ±48. Set mpe: { bendRange: N } if your controller uses another.');
        this._rebend();
      }
    }
    if (this.opts.mode !== 'poly') return this._monoNoteOn(m);
    let v = null;
    if (this.opts.retrigger === 'same') for (const c of this.voices) if (c.active && c.note === note && c.channel === ch) { v = c; break; }
    if (!v) for (const c of this.voices) if (!c.active) { v = c; break; }
    if (!v) v = this._steal();
    if (!v) return;
    this._start(v, m, false);
  }
  // The voice's facts first (note, velocity 0..1, channel, the expression MPE sends before
  // the note), then the message, marked legato or not.
  _start(v, m, legato) {
    const ch = m.channel, c = this.channels[ch];
    v.note = m.note; v.velocity = m.velocity / 127; v.gate = true; v.active = true; v.sustained = false;
    v.channel = ch; v.releaseVelocity = 0;
    Synth._set(v.bend, this._voiceBend(v)); Synth._set(v.pressure, c.pressure); Synth._set(v.slide, c.slide);
    v.serial = ++this.serial;
    m.legato = legato;
    v.onMidi(m);
  }
  _steal() {
    const o = this.opts;
    if (o.steal === 'none') return null;
    let best = null;
    const pick = (cands) => {
      for (const c of cands) {
        if (!best) { best = c; continue; }
        if (o.steal === 'quietest' ? c.level() < best.level() : c.serial < best.serial) best = c;
      }
    };
    if (o.preferReleasing) {
      const releasing = [];
      for (const c of this.voices) if (c.active && !c.gate) releasing.push(c);
      if (releasing.length) pick(releasing);
    }
    if (!best) pick(this.voices);
    return best;
  }
  _noteOff(m, ch) {   // ch 0: any channel
    const note = m.note, rel = m.velocity / 127;
    if (this.opts.mode !== 'poly') return this._monoNoteOff(m);
    for (const v of this.voices) {
      if (v.gate && v.note === note && (!ch || v.channel === ch)) {
        v.releaseVelocity = rel;
        if (this.sustainDown && this.opts.sustain) v.sustained = true;
        else { v.gate = false; v.onMidi(m); }
      }
    }
  }

  _monoNoteOn(m) {
    const note = m.note;
    this._stackRemove(note);
    const wasHeld = this.noteCount > 0;
    this.noteStack[this.noteCount++] = note;
    const v = this.voices[0];
    const legato = this.opts.mode === 'legato' && wasHeld && v.active;
    this._start(v, m, legato);
  }
  _monoNoteOff(m) {
    const note = m.note;
    this._stackRemove(note);
    const v = this.voices[0];
    if (!v.gate || v.note !== note) return;
    v.releaseVelocity = m.velocity / 127;
    if (this.noteCount > 0) {
      const top = this.noteStack[this.noteCount - 1];
      v.note = top; v.gate = true;
      v.onMidi(this._on(v, top, this.opts.mode === 'legato'));   // back to the note still held
    } else if (this.sustainDown && this.opts.sustain) {
      v.sustained = true;
    } else {
      v.gate = false; v.onMidi(m);
    }
  }
  _stackRemove(note) {
    let w = 0;
    for (let r = 0; r < this.noteCount; r++) if (this.noteStack[r] !== note) this.noteStack[w++] = this.noteStack[r];
    this.noteCount = w;
  }

  allNotesOff() {   // release every note, pedal up (tails ring out)
    this.noteCount = 0;
    this.sustainDown = false;
    for (const v of this.voices) if (v.gate || v.sustained) { v.gate = false; v.sustained = false; v.onMidi(this._off(v)); }
  }
  panic() {   // silence every voice at once, no release
    this.noteCount = 0;
    for (const v of this.voices) { v.gate = false; v.sustained = false; v.active = false; }
  }
}

// ─── UI: building blocks for a custom ui(root) ────────────────────────────
// A patch may define ui(root): it runs in the plug-in window (a separate realm
// from the audio engine, same source), with the patch's param() handles (.value
// reads the host, assigning writes it — Logic records automation) and probe()
// handles (.value = what the audio side wrote), plus onFrame(fn). Without a
// ui(), addKnobStrip(root, params) below is what you see. Also here: EnvelopeEditor
// (an ADSR as a curve with draggable points) and EnvelopeProbe (where a note is
// on it), WaveformView, holdButton, and addKeyboardWidget (the notes being played,
// with their pressure, slide and bend, tracked by the library itself; the mouse plays it too) and
// addScopes (a graph per x.scope() and x.oscilloscope()), each in a collapsible section. These
// classes only touch the DOM when constructed, so the library can load in the engine too.

// The widgets style themselves with the page's tokens (theme.js: --panel, --ink, --accent, …),
// so they follow the Night and Light themes; a canvas redraws on a 'themechange' event.
const KNOB_CSS = `
.knobstrip { display: flex; flex-wrap: wrap; gap: 6px 8px; }
.knob { width: 64px; text-align: center; position: relative; }
.kslot { position: absolute; top: 0; left: 1px; font: 9px var(--mono); color: var(--ink-3); pointer-events: none; font-variant-numeric: tabular-nums; }   /* the DAW's "Knob 3" */
.kdial { width: 46px; height: 46px; display: block; margin: 0 auto 3px; cursor: ns-resize; touch-action: none; overflow: visible; }
.kface { fill: var(--knob-face, var(--panel)); stroke: var(--knob-edge, var(--line-2)); stroke-width: 1; }
:root[data-theme="light"] .kface { filter: drop-shadow(0 1px 1.5px rgba(16, 24, 40, 0.14)); }
.ktrack { fill: none; stroke: var(--knob-track, var(--line-2)); stroke-width: 3.5; stroke-linecap: round; }
.karc { fill: none; stroke: var(--accent); stroke-width: 3.5; stroke-linecap: round; }
.kneedle { stroke: var(--ink); stroke-width: 2.2; stroke-linecap: round; }
.kname { font: 500 11px var(--font); color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kvalue { font: 11px var(--mono); color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.knob.active .kvalue { color: var(--accent-text, var(--accent)); }
.kdial:focus { outline: none; }
.kdial:focus-visible .kface { stroke: var(--accent); stroke-width: 1.5; }   /* the keyboard is on this knob */
.kvalue { cursor: text; }
.kedit { width: 60px; box-sizing: border-box; margin: 0; padding: 0 2px; font: 11px var(--mono); color: var(--ink); text-align: center;
  background: var(--well, var(--raised)); border: 1px solid var(--accent); border-radius: 4px; outline: none; font-variant-numeric: tabular-nums; }
`;
// A style sheet by id, installed once; a later call with different css updates it (the UI
// realm's document outlives the patch: a restyled ui() must not keep the old sheet).
function uiStyle(id, css) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById(id);
  if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
  if (el.textContent !== css) el.textContent = css;
}
// An SVG element with attributes set: svgEl('circle', { cx: 5, cy: 5, r: 4 }).
function svgEl(name, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

// A knob for one param(): drag vertically (shift = fine), wheel, double-click for the default.
class Knob {
  constructor(parent, param) {
    uiStyle('knob-css', KNOB_CSS);
    this.param = param;
    this.value = param.target;
    this.dragging = false;
    const p = param;
    const cell = this.el = document.createElement('div');
    cell.className = 'knob';
    cell.title = p.name + (p.unit ? ' (' + p.unit + ')' : '') + '\n' + this.fmt(p.min) + ' … ' + this.fmt(p.max) + '\ndrag or arrow keys · shift = fine · double-click = default · click the value to type one'
      + '\nKnob ' + (p.index + 1) + ' in the DAW';
    // The DAW and a controller know a parameter by its slot ("Knob 3"), never by its name: the
    // small number says which one this is.
    const slotEl = document.createElement('div'); slotEl.className = 'kslot'; slotEl.textContent = p.index + 1;
    const nameEl = document.createElement('div'); nameEl.className = 'kname'; nameEl.textContent = p.name;
    const svg = svgEl('svg', { viewBox: '0 0 46 46', class: 'kdial' });
    this.track = svgEl('path', { class: 'ktrack', d: Knob.arc(0, 1) });
    this.arc = svgEl('path', { class: 'karc' });
    this.needle = svgEl('line', { class: 'kneedle' });
    svg.append(this.track, this.arc, svgEl('circle', { class: 'kface', cx: 23, cy: 23, r: 14 }), this.needle);
    this.valueEl = document.createElement('div'); this.valueEl.className = 'kvalue';
    cell.append(slotEl, svg, nameEl, this.valueEl);   // its slot's number, the dial, its name, its value
    parent.appendChild(cell);
    // the keyboard: Tab to it, arrows move it (shift: finer), Page Up/Down a tenth, Home/End the ends
    svg.setAttribute('tabindex', '0'); svg.setAttribute('role', 'slider'); svg.setAttribute('aria-label', p.name);
    svg.setAttribute('aria-valuemin', p.min); svg.setAttribute('aria-valuemax', p.max);
    svg.addEventListener('keydown', (e) => {
      const steps = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
      if (steps) {
        e.preventDefault();
        const unit = p.step > 0 ? p.step / (p.max - p.min) : e.shiftKey ? 0.001 : 0.01;
        let v = this.fromNorm(this.norm(this.value) + steps * unit);
        if (p.step > 0 && v === this.value) v = clamp(this.value + Math.sign(steps) * p.step, p.min, p.max);
        this.set(v);
      } else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); this.set(e.key === 'Home' ? p.min : p.max); }
      else if (e.key === 'Enter') { e.preventDefault(); this.edit(); }
    });
    this.valueEl.addEventListener('click', () => this.edit());

    let startY = 0, startNorm = 0;
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); svg.setPointerCapture(e.pointerId);
      this.dragging = true; startY = e.clientY; startNorm = this.norm(this.value);
      cell.classList.add('active');
    });
    svg.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dy = (startY - e.clientY) / 150 * (e.shiftKey ? 0.1 : 1);
      this.set(this.fromNorm(startNorm + dy));
    });
    const end = () => { if (!this.dragging) return; this.dragging = false; cell.classList.remove('active'); };
    svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
    svg.addEventListener('dblclick', () => this.set(p.default));
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const n = this.norm(this.value) - e.deltaY / 800 * (e.shiftKey ? 0.1 : 1);
      let v = this.fromNorm(n);
      if (p.step > 0 && v === this.value) v = this.fromNorm(n + (e.deltaY < 0 ? 1 : -1) * p.step / (p.max - p.min));
      this.set(v);
    }, { passive: false });
    this.render();
    if (typeof onFrame === 'function') onFrame(() => { if (!this.dragging && p.target !== this.value) { this.value = p.target; this.render(); } });
  }
  static arc(n0, n1) {              // 270° sweep around the face, gap at the bottom
    const polar = (deg) => { const a = (deg - 90) * Math.PI / 180; return [23 + 19.5 * Math.cos(a), 23 + 19.5 * Math.sin(a)]; };
    const a0 = 225 + 270 * n0, a1 = 225 + 270 * n1, p0 = polar(a0), p1 = polar(a1);
    return 'M' + p0[0].toFixed(2) + ' ' + p0[1].toFixed(2) + ' A19.5 19.5 0 ' + ((a1 - a0) > 180 ? 1 : 0) + ' 1 ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2);
  }
  norm(v) { const p = this.param; return p.curve === 'log' ? Math.log(v / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min); }   // the param's value as 0..1 along the knob (log params: log scale)
  fromNorm(n) {   // 0..1 along the knob → a param value
    const p = this.param; n = clamp(n, 0, 1);
    let v = p.curve === 'log' ? p.min * Math.pow(p.max / p.min, n) : p.min + (p.max - p.min) * n;
    if (p.step > 0) v = p.min + Math.round((v - p.min) / p.step) * p.step;
    return clamp(v, p.min, p.max);
  }
  fmt(v) {   // the value as the knob shows it, with its unit
    const p = this.param;
    if (p.choices) return p.choices[Math.round(v)] || '';
    if (p.step === 1 && p.min === 0 && p.max === 1 && !p.unit) return v >= 0.5 ? 'On' : 'Off';
    const s = (p.step > 0 && p.step % 1 === 0) ? String(Math.round(v)) : Number(v.toPrecision(3)).toString();
    return p.unit ? s + ' ' + p.unit : s;
  }
  set(v) { if (v === this.value) return; this.value = v; this.param.value = v; this.render(); }   // move the knob and the param to v
  // Type a value where it's shown: Enter sets it (a number, its unit optional; a choice by
  // name), Esc or a click elsewhere leaves it as it was.
  edit() {
    const p = this.param, input = document.createElement('input');
    input.className = 'kedit'; input.value = p.choices ? this.fmt(this.value) : this.fmt(this.value).replace(/\s.*$/, '');
    input.setAttribute('aria-label', p.name + ' value');
    this.valueEl.replaceWith(input); input.focus(); input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return; done = true;
      if (commit) {
        const t = input.value.trim();
        let v = p.choices ? p.choices.findIndex((c) => c.toLowerCase() === t.toLowerCase()) : parseFloat(t);
        if (p.choices && v < 0) v = parseFloat(t);
        if (Number.isFinite(v)) this.set(this.fromNorm(this.norm(clamp(v, p.min, p.max))));
      }
      input.replaceWith(this.valueEl); this.render();
      this.el.querySelector('.kdial').focus();
    };
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
    input.addEventListener('blur', () => finish(false));
  }
  render() {   // redraw
    const n = this.norm(this.value);
    this.arc.setAttribute('d', n > 0.001 ? Knob.arc(0, n) : '');
    const a = (225 + 270 * n - 90) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);   // the pointer, on the face
    this.needle.setAttribute('x1', (23 + 5 * c).toFixed(2)); this.needle.setAttribute('y1', (23 + 5 * s).toFixed(2));
    this.needle.setAttribute('x2', (23 + 11 * c).toFixed(2)); this.needle.setAttribute('y2', (23 + 11 * s).toFixed(2));
    this.valueEl.textContent = this.fmt(this.value);
    const dial = this.el.querySelector('.kdial');
    if (dial) { dial.setAttribute('aria-valuenow', this.value); dial.setAttribute('aria-valuetext', this.fmt(this.value)); }
  }
}

// The stylesheet for sections (addSection) and their packing (installed once by uiStyle).
const SECTION_CSS = `
.sections { position: relative; }   /* its sections are placed by packSections(); its height is theirs */
.sections + .sections, .sections + *, * + .sections { margin-top: 10px; }
.sect { position: absolute; left: 0; top: 0; box-sizing: border-box; min-width: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 9px 12px 11px; }
:root[data-theme="light"] .sect { box-shadow: 0 1px 2px rgba(16, 24, 40, 0.05), 0 1px 3px rgba(16, 24, 40, 0.05); }
.sections.ready > .sect, .sslot { transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1); }   /* after the first placing: moves glide */
.sections > .sect.lifted { transition: none; z-index: 2; box-shadow: var(--shadow-pop); }
.sslot { position: absolute; left: 0; top: 0; box-sizing: border-box; border: 1.5px dashed var(--line-2); border-radius: 12px; pointer-events: none; }
.shead { display: flex; align-items: center; gap: 6px; font: 600 11.5px var(--font); color: var(--ink-2); cursor: pointer; margin: 0 0 8px; white-space: nowrap; touch-action: none; -webkit-user-select: none; user-select: none; }
.shead:hover { color: var(--ink); }
.shead:focus { outline: none; }
.shead:focus-visible { color: var(--ink); box-shadow: 0 0 0 2px var(--accent); border-radius: 4px; }
.shead { cursor: grab; }
.sect.lifted .shead { cursor: grabbing; }
/* a grip along the top edge while the pointer is over a section: its title row drags it */
.sgrip { position: absolute; top: 2px; left: 50%; width: 18px; height: 3px; margin-left: -9px; border-radius: 2px; background: var(--line-2); opacity: 0; transition: opacity 0.12s; pointer-events: none; }
.sect:hover > .sgrip, .sect.lifted > .sgrip { opacity: 1; }
.sarrow { width: 10px; height: 10px; flex: none; color: var(--ink-3); transition: transform 0.15s cubic-bezier(0.16, 1, 0.3, 1); }
.sect.folded { padding: 6px 11px 6px 10px; border-radius: 10px; }
.sect.folded .shead { margin: 0; }
.sect.folded .sarrow { transform: rotate(-90deg); }
.sect.folded .sbody { display: none; }
.sx { position: absolute; top: -7px; right: -7px; width: 18px; height: 18px; box-sizing: border-box; padding: 0; display: grid; place-items: center;
  border-radius: 9px; border: 1px solid var(--line-2); background: var(--panel); color: var(--ink-2); cursor: pointer; opacity: 0; transition: opacity 0.12s; }
.sect:hover > .sx { opacity: 1; }
.sx:hover { color: var(--ink); border-color: var(--ink-3); }
.pempty { color: var(--ink-3); font: 12px var(--font); padding: 4px 2px; }
@media (prefers-reduced-motion: reduce) { .sections.ready > .sect, .sslot, .sarrow { transition: none; } }
`;
// A collapsible section of the UI: a title row to click, the content under it. `collapsed`
// is the default; what the user chose last time for this patch wins (the page remembers
// per patch, through uiFold()). addKnobStrip, addScopes and addKeyboardWidget each live
// in one. Sections added one after another share a `.sections` box (the first of them puts
// it at the end of root; anything else added to root after it starts a new one), where
// packSections() places them. Drag a title to move its section; the order is remembered
// per patch too (uiOrder()). Returns the element to put content in.
function addSection(root, key, title, collapsed) {
  uiStyle('section-css', SECTION_CSS);
  let flow = root.lastElementChild;
  if (!flow || !flow.classList.contains('sections')) {
    flow = document.createElement('div'); flow.className = 'sections'; root.appendChild(flow);
    if (typeof ResizeObserver !== 'undefined') flow.observer = new ResizeObserver(() => packLater(flow));
    if (flow.observer) flow.observer.observe(flow);   // a wider window, a section whose content grew: place them again
  }
  const remembered = typeof uiFold === 'function' ? uiFold(key) : undefined;
  let folded = remembered == null ? !!collapsed : !!remembered;
  const sect = document.createElement('div'); sect.className = 'sect' + (folded ? ' folded' : '');
  sect.dataset.key = key;
  const head = document.createElement('div'); head.className = 'shead';
  head.title = 'Click (or Return) to fold or open; drag to move';
  head.setAttribute('tabindex', '0'); head.setAttribute('role', 'button'); head.setAttribute('aria-expanded', folded ? 'false' : 'true');
  const arrow = svgEl('svg', { class: 'sarrow', viewBox: '0 0 10 10' });
  arrow.appendChild(svgEl('path', { d: 'M2 3.5l3 3 3-3', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  const label = document.createElement('span'); label.textContent = title;
  head.appendChild(arrow); head.appendChild(label);
  const body = document.createElement('div'); body.className = 'sbody';
  sect.appendChild(head); sect.appendChild(body);
  const grip = document.createElement('div'); grip.className = 'sgrip'; sect.appendChild(grip);
  if (panelShowing) {   // a registered panel (addPanels): a badge to take it away again
    const panelKey = panelShowing, x = document.createElement('button'); x.className = 'sx'; x.title = 'Take this panel away';
    const icon = svgEl('svg', { width: 8, height: 8, viewBox: '0 0 8 8' });
    icon.appendChild(svgEl('path', { d: 'M1.5 1.5l5 5M6.5 1.5l-5 5', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round' }));
    x.appendChild(icon);
    x.addEventListener('pointerdown', (e) => e.stopPropagation());
    x.addEventListener('click', (e) => { e.stopPropagation(); if (typeof uiPanelChoice === 'function') uiPanelChoice(panelKey, false); });
    sect.appendChild(x);
  }
  // in the remembered order: before the first section the user put after this one
  const order = (typeof uiOrder === 'function' && uiOrder()) || [];
  const rank = (s) => { const i = order.indexOf(s.dataset.key); return i < 0 ? Infinity : i; };
  flow.insertBefore(sect, sectionsIn(flow).find((s) => rank(s) > rank(sect)) || null);
  if (flow.observer) flow.observer.observe(sect);
  const toggle = () => {
    folded = !sect.classList.contains('folded');   // (fitting may have folded it: the class is the truth)
    sect.classList.toggle('folded', folded); head.setAttribute('aria-expanded', folded ? 'false' : 'true');
    if (sect.autoFolded) { sect.autoFolded = false; sect.kept = true; head.title = 'Click (or Return) to fold or open; drag to move'; }   // opened by hand: fitting leaves it alone
    if (typeof uiFold === 'function') uiFold(key, folded);
    packSections(flow);
  };
  dragSection(flow, sect, head, toggle);
  head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  packSections(flow);   // placed now, so the box has a height the moment ui() returns (the page
  packLater(flow);      // reads it then to decide whether there is a UI), and again once filled
  return body;
}
// A panel's titled widget (an envelope editor, a waveform): in a section of its own when it
// has a title, keyed by it so its fold is remembered; otherwise straight into the parent.
function titledBox(parent, kind, title) {
  return title ? addSection(parent, kind + ':' + title, title) : parent;
}
// A panel drawn at one size (a hardware front panel, a diagram with fixed positions) can't
// reflow the way sections do: in a window narrower than it, its controls would wrap or be
// cut off. fitWidth(el) keeps el laid out at its natural width and scales the whole of it
// down to the width its parent has, following the window; never up, unless opts.max says so
// (fitWidth(panel, { max: 1.5 })). Call it once el is in the page; it returns the box it put
// el in. Inside a scaled element, measure with getBoundingClientRect() (it reports the size
// on screen) instead of assuming the CSS sizes — a drag of 10 px is not 10 CSS px there.
function fitWidth(el, opts) {
  if (!el || !el.parentNode) throw new Error('fitWidth(el): add el to the page first');
  const max = opts && opts.max > 0 ? opts.max : 1;
  const box = document.createElement('div'); box.className = 'fitwidth';
  box.style.cssText = 'width: 100%; overflow: hidden;';
  // the width to fit comes from a ruler of no height (the box's own height follows the scale)
  const ruler = document.createElement('div'); ruler.style.cssText = 'width: 100%; height: 0;';
  el.parentNode.insertBefore(box, el); box.appendChild(ruler); box.appendChild(el);
  el.style.width = 'max-content'; el.style.transformOrigin = '0 0';
  let last = '';
  const fit = () => {
    const w = el.offsetWidth, h = el.offsetHeight, W = ruler.offsetWidth;   // offset sizes ignore the transform
    if (!w || !W) return;
    const k = Math.min(max, W / w), key = k + '|' + h;
    if (key === last) return;
    last = key;
    el.style.transform = k === 1 ? '' : 'scale(' + k + ')';
    box.style.height = Math.ceil(h * k) + 'px';
    box.scale = k;
  };
  // Fitted just after the observer returns, not inside it: changing the page's height there
  // is reported as a "ResizeObserver loop" error (the page watches its own height). A timer,
  // not a screen frame: frames stop while the window is hidden, and it should be right when shown.
  let pending = false;
  const later = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; fit(); }, 0); };
  if (typeof ResizeObserver !== 'undefined') { const ro = new ResizeObserver(later); ro.observe(ruler); ro.observe(el); }
  fit();
  return box;
}
// The sections in a .sections box, in DOM order.
function sectionsIn(flow) {
  return Array.from(flow.children).filter((s) => s.classList.contains('sect'));
}
// Repacks a .sections box at the next screen frame, once however often it's asked.
function packLater(flow) {
  if (flow.pending) return;
  flow.pending = true;
  requestAnimationFrame(() => { flow.pending = false; if (!flow.dropBox) packSections(flow); });   // not while a section is being dragged
}

// Packing: each open section, in order, goes to the highest place where it fits, then the
// leftmost (a skyline, the way a falling piece settles). The folded ones go last, whatever
// their place in the order, into the room that's left: at the end of the top row, stacked in
// a column there, so a folded section in the middle never pushes an open one down or leaves
// a hole under itself. (Opened again, it returns to its place.) A growing section (the scopes) is placed at its narrowest and then takes the
// rest of its band; a wide one (a waveform) takes the whole width. `size` maps each
// section to {w, h, grow}; returns [{s, x, y, w, h}].
const SECTION_GAP = 10;
// Where each section goes: in order, the highest place it fits, then the leftmost (see above).
function placeSections(sects, size, W) {
  const G = SECTION_GAP, placed = [];
  const isFolded = (s) => s.classList.contains('folded');
  for (const s of sects) {
    if (isFolded(s)) continue;
    const { w, h } = size.get(s);
    let best = null;
    for (const x of [0, ...placed.map((p) => p.x + p.w + G)]) {
      if (x > 0 && x + w > W) continue;
      let y = 0;   // below everything that overlaps [x, x + w)
      for (const p of placed) if (p.x < x + w + G && x < p.x + p.w + G) y = Math.max(y, p.y + p.h + G);
      if (!best || y < best.y || (y === best.y && x < best.x)) best = { x, y };
    }
    placed.push({ s, x: best.x, y: best.y, w, h });
  }
  // The folded ones come after every open one, wherever they are in the order, and go into
  // the room the open ones left: the highest free place, then the leftmost — which is the end
  // of the top row when it has room, a gap beside a short section otherwise, and a row of
  // their own only when there is neither. The next one goes under the one before while that
  // costs no height (a column of them at the end), else to the next free place.
  let openH = 0, prev = null;
  for (const p of placed) openH = Math.max(openH, p.y + p.h);
  const isFree = (x, y, w, h) => (x === 0 || x + w <= W) &&
    !placed.some((p) => x < p.x + p.w + G && p.x < x + w + G && y < p.y + p.h + G && p.y < y + h + G);
  for (const s of sects) {
    if (!isFolded(s)) continue;
    const { w, h } = size.get(s);
    let best = null;
    for (const x of [0, ...placed.map((p) => p.x + p.w + G)]) for (const y of [0, ...placed.map((p) => p.y + p.h + G)]) {
      if ((best && (y > best.y || (y === best.y && x >= best.x))) || !isFree(x, y, w, h)) continue;
      best = { x, y };
    }
    if (prev) {
      const y = prev.y + prev.h + G;
      if (isFree(prev.x, y, w, h) && y + h <= Math.max(openH, best.y + h)) best = { x: prev.x, y };
    }
    prev = { s, x: best.x, y: best.y, w, h };
    placed.push(prev);
  }
  for (const p of placed) if (size.get(p.s).grow) {
    let right = W;
    for (const q of placed) if (q.x >= p.x + p.w && q.y < p.y + p.h && p.y < q.y + q.h) right = Math.min(right, q.x - G);
    p.w = Math.max(p.w, right - p.x);
  }
  return placed;
}
// Measure every section (its natural width, at most the box's), place them, and move them there.
// Fitting a short window (Logic's 4:3 sizes): the page says how much room the patch's UI has
// (__uiRoom, px); when the open sections don't fit, the lowest-ranked fold for this layout
// only — never remembered, undone when there is room again, and a section opened by hand
// stays open. Knobs first (they're what you tweak), then the patch's own panels, then the
// scopes, the keyboard, MIDI and the output meter; among equals, the last in the code goes first.
const PANEL_RANK = { knobs: 0, scopes: 2, keyboard: 3, midi: 4, output: 5 };
// A section the patch's own ui() built ranks as the patch's (1), whatever library widget it
// is: in the MIDI monitor example, the monitor is the point, not a panel to fold first.
function panelRank(s) { const k = s.dataset.key; return s.dataset.own || !Object.prototype.hasOwnProperty.call(PANEL_RANK, k) ? (k === 'knobs' ? 0 : 1) : PANEL_RANK[k]; }
function packSections(flow) {
  const W = flow.clientWidth, sects = sectionsIn(flow);
  if (!W) return;   // not laid out yet: the ResizeObserver brings us back
  const room = typeof __uiRoom === 'number' && __uiRoom > 0 && !document.documentElement.classList.contains('bench')
    ? __uiRoom - (flow.getBoundingClientRect().top + (window.scrollY || 0)) - 12 : Infinity;
  // Which sections fold to fit is decided when the layout changes (the room, the window's
  // width, which sections there are) and for a second after, while canvases and fonts settle —
  // never because a section's content grew or shrank while playing (the keyboard would fold
  // and open as the MIDI monitor moved). Past that, what doesn't fit scrolls.
  const fitKey = Math.round(room) + '|' + W + '|' + sects.map((s) => s.dataset.key).join(',');
  const now = performance.now();
  if (fitKey !== flow.fitKey) { flow.fitKey = fitKey; flow.fitAt = now; }
  if (now - flow.fitAt > 1000) { const r0 = measureAndPlace(flow, sects, W); flow.sizes = r0.size; showPlaces(flow, r0.placed); return; }
  for (const s of sects) if (s.autoFolded) foldForRoom(s, false);
  let r = measureAndPlace(flow, sects, W);
  while (r.H > room) {
    const open = sects.filter((s) => !s.classList.contains('folded'));
    if (open.length < 2) break;   // the last one open stays open
    let pick = null;
    for (const s of open) if (!s.kept && (!pick || panelRank(s) >= panelRank(pick))) pick = s;
    if (!pick || panelRank(pick) === 0) break;
    foldForRoom(pick, true);
    r = measureAndPlace(flow, sects, W);
  }
  flow.sizes = r.size;
  showPlaces(flow, r.placed);
}
function foldForRoom(s, on) {
  s.autoFolded = on;
  s.classList.toggle('folded', on);
  const head = s.querySelector('.shead');
  if (head) { head.setAttribute('aria-expanded', on ? 'false' : 'true'); head.title = on ? 'Folded to fit this window: click to open' : 'Click (or Return) to fold or open; drag to move'; }
}
function measureAndPlace(flow, sects, W) {
  const size = new Map();
  for (const s of sects) {
    const open = !s.classList.contains('folded'), grow = open && s.classList.contains('grow');
    s.style.width = open && s.classList.contains('wide') ? W + 'px' : grow ? 'min-content' : 'max-content';
    const w = Math.min(s.offsetWidth, W);
    s.style.width = w + 'px';
    size.set(s, { w, h: s.offsetHeight, grow });
  }
  let placed = placeSections(sects, size, W);
  // a growing section is shorter when wider (its graphs share rows): place again at that height
  let again = false;
  for (const p of placed) if (size.get(p.s).grow) {
    p.s.style.width = p.w + 'px';
    const h = p.s.offsetHeight;
    if (h !== p.h) { size.get(p.s).h = h; again = true; }
  }
  if (again) placed = placeSections(sects, size, W);
  let H = 0;
  for (const p of placed) H = Math.max(H, p.y + p.h);
  return { placed, size, H };
}
// Move the sections there; `skip` (the one being dragged) stays with the pointer, and the
// dashed slot shows where it would land.
function showPlaces(flow, placed, skip) {
  let H = 0;
  for (const p of placed) {
    H = Math.max(H, p.y + p.h);
    if (p.s === skip) { if (flow.dropBox) { flow.dropBox.style.transform = `translate(${p.x}px, ${p.y}px)`; flow.dropBox.style.width = p.w + 'px'; flow.dropBox.style.height = p.h + 'px'; } continue; }
    p.s.style.width = p.w + 'px';
    p.s.style.transform = `translate(${p.x}px, ${p.y}px)`;
  }
  flow.style.height = H + 'px';
  // (Collapsed, the sections stay exactly where they were: hiding the code moves nothing.)
  // Moves glide only once the layout has settled: a fresh UI (every save rebuilds it) repacks
  // a few times as canvases, fonts and the panel's height arrive, and those should jump into
  // place, not drift across the window. Settled = 300 ms without another placing.
  if (!flow.classList.contains('ready')) {
    clearTimeout(flow.settle);
    flow.settle = setTimeout(() => flow.classList.add('ready'), 300);
  }
}
// Pack every sections box again (the window's mode changed).
function repackSections() { for (const f of document.querySelectorAll('.sections')) packLater(f); }
// The title row: a click folds or opens the section; a drag moves it. While it moves, the
// others make room for it at the place nearest the pointer; dropped, the new order is
// remembered for this patch. (The DOM is reordered only on the drop: moving the dragged
// element would end its pointer capture.)
function dragSection(flow, sect, head, onClick) {
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    head.setPointerCapture(e.pointerId);
    const s0 = sect.getBoundingClientRect(), grabX = e.clientX - s0.left, grabY = e.clientY - s0.top;
    let dragging = false, order = null;
    const centre = (p) => [p.x + p.w / 2, p.y + p.h / 2];
    const move = (ev) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
        dragging = true;
        packSections(flow);   // fresh sizes
        order = sectionsIn(flow);
        sect.classList.add('lifted');
        flow.dropBox = document.createElement('div'); flow.dropBox.className = 'sslot'; flow.appendChild(flow.dropBox);
      }
      const r = flow.getBoundingClientRect(), x = ev.clientX - r.left - grabX, y = ev.clientY - r.top - grabY;
      sect.style.transform = `translate(${x}px, ${y}px)`;
      const me = flow.sizes.get(sect), here = [x + me.w / 2, y + me.h / 2], W = flow.clientWidth;
      const dist = (o) => { const p = placeSections(o, flow.sizes, W).find((q) => q.s === sect), c = centre(p); return Math.hypot(c[0] - here[0], c[1] - here[1]); };
      const rest = order.filter((s) => s !== sect);
      let best = null;
      for (let i = 0; i <= rest.length; i++) {
        const o = rest.slice(0, i).concat([sect], rest.slice(i)), d = dist(o);
        if (!best || d < best.d) best = { d, o };
      }
      if (best.d < dist(order) - 14) order = best.o;   // a clear improvement only: no flicker between two places
      showPlaces(flow, placeSections(order, flow.sizes, W), sect);
    };
    const up = () => {
      head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up);
      if (!dragging) { onClick(); return; }
      sect.classList.remove('lifted');
      for (const s of order) flow.insertBefore(s, flow.dropBox);
      flow.dropBox.remove(); flow.dropBox = null;
      packSections(flow);
      if (typeof uiOrder === 'function') {
        const keys = sectionsIn(flow).map((s) => s.dataset.key);
        uiOrder(((uiOrder() || []).filter((k) => keys.indexOf(k) < 0)).concat(keys));
      }
    };
    head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
  });
}

// The knobs: a knob per param. addKnobStrip(root) shows every param the patch declared, in
// the order it declared them (so a new param() shows up as a knob on the next save);
// addKnobStrip(root, [cutoff, reso]) shows just those, for the parameters your own ui()
// doesn't give a custom control. Options: collapsed (false). No params, no section (the
// strip it returns is then left out of the page).
function addKnobStrip(root, params, opts) {
  uiStyle('knob-css', KNOB_CSS);
  const strip = document.createElement('div');
  strip.className = 'knobstrip';
  const list = (params || __rt.params || []).filter(p => p);
  for (const p of list) new Knob(strip, p);
  if (list.length) addSection(root, 'knobs', 'Knobs', opts && opts.collapsed).appendChild(strip);
  return strip;
}

// Where an ADSR is, for the UI: three numbers (stage, time in the stage, level) per
// voice, in one probe. Declare at top level; in the Voice's constructor `pos.watch(this.fEnv,
// this)` keeps it written while the voice sounds; hand it to EnvelopeEditor.follow().
class EnvelopeProbe {
  constructor(name, voices) {
    this.voices = voices == null ? 1 : Math.max(1, Math.floor(voices));
    this.p = probe(name, 3 * this.voices);
    this.values = this.p.values;
  }
  write(env, voiceIndex) {   // put an ADSR's stage, stage time and level in voice i's slots
    const o = 3 * (voiceIndex || 0), v = this.values;
    if (o + 2 >= v.length) return;
    v[o] = env.stage; v[o + 1] = env.stageTime; v[o + 2] = env.value;
  }
  // In a Voice's constructor: keeps this probe current for that voice while it sounds (a
  // signal the synth sweeps every frame), so the voice needs no per-frame code of its own.
  watch(env, voice) { return signal(() => { this.write(env, voice.index); return 0; }); }
  stage(i) { return this.values[3 * (i || 0)]; }   // voice i's stage (0 idle … 4 release)
  stageTime(i) { return this.values[3 * (i || 0) + 1]; }   // seconds voice i has been in its stage
  level(i) { return this.values[3 * (i || 0) + 2]; }   // voice i's envelope level
}

// The stylesheet for the envelope editor (installed once by uiStyle).
const ENVELOPE_CSS = `
.envelope { display: inline-block; vertical-align: top; -webkit-user-select: none; user-select: none; }
.envelope .etitle { font: 600 11.5px var(--font); color: var(--ink-2); margin-bottom: 6px; }
.envelope svg { display: block; overflow: visible; }
.envelope .ecurve { fill: none; stroke: var(--accent); stroke-width: 2; stroke-linejoin: round; pointer-events: none; }
.envelope .efill { fill: var(--accent); opacity: 0.14; pointer-events: none; }
.envelope .egrid { stroke: var(--line); stroke-width: 1; pointer-events: none; }
.envelope .epoint { fill: var(--panel); stroke: var(--accent); stroke-width: 2; cursor: grab; }
.envelope .epoint:hover, .envelope .epoint.active, .envelope .epoint:focus-visible { fill: var(--accent); }
.envelope .epoint:focus { outline: none; }
.envelope .epoint:focus-visible { stroke-width: 3.5; }
.envelope .ehold { stroke: transparent; stroke-width: 16; cursor: ns-resize; }   /* the only thing to grab on the line: the curve above it ignores the pointer */
.envelope .ehold:hover + .ecurve, .envelope .ehold.active + .ecurve { stroke-width: 2.5; }
.envelope .ehead { fill: var(--mark, var(--ink)); stroke: var(--panel); stroke-width: 1.5; pointer-events: none; }
.envelope .evalues { display: flex; gap: 12px; font: 11px var(--mono); color: var(--ink); margin-top: 8px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.envelope .evalues b { font-weight: 400; color: var(--ink-3); margin-right: 4px; }
`;

// An ADSR envelope as a curve with three draggable points, bound to four params:
//   new EnvelopeEditor(root, { attack, decay, sustain, release }, { title: 'Filter', width: 300, height: 110 })
// Drag the first point for attack, the second for decay, the third — at the corner where
// the hold turns into the release — for release: the tail runs from there to the right
// edge, so dragging it right shortens the release. Sustain is the hold line itself: drag
// it up or down. follow(envelopeProbe) marks where
// a sounding note is on the curve; call it from onFrame().
class EnvelopeEditor {
  constructor(parent, params, opts) {
    uiStyle('envelope-css', ENVELOPE_CSS);
    opts = opts || {};
    this.p = params;                       // { attack, decay, sustain, release }: Param handles
    this.title = opts.title || '';         // names its points for a screen reader
    this.w = opts.width || 300; this.h = opts.height || 110;
    this.pad = { l: 6, r: 6, t: 8, b: 6 };
    this.holdSecs = opts.hold == null ? 0.4 : opts.hold;   // how much "time" the sustain hold stands for
    const box = this.el = document.createElement('div'); box.className = 'envelope';
    parent = titledBox(parent, 'envelope', opts.title);   // a titled editor is a panel of its own
    const svg = this.svg = svgEl('svg', { width: this.w, height: this.h, viewBox: '0 0 ' + this.w + ' ' + this.h });
    this.grid = svgEl('line', { class: 'egrid' }); svg.appendChild(this.grid);
    this.fill = svgEl('path', { class: 'efill' }); svg.appendChild(this.fill);
    this.hold = svgEl('line', { class: 'ehold' }); svg.appendChild(this.hold); this.drag(this.hold, 'sustain');
    this.curve = svgEl('path', { class: 'ecurve' }); svg.appendChild(this.curve);
    this.heads = [];   // one dot per sounding voice, made as needed
    this.points = ['attack', 'decay', 'release'].map((k) => { const c = svgEl('circle', { class: 'epoint', r: 5 }); svg.appendChild(c); this.drag(c, k); return c; });
    box.appendChild(svg);
    this.values = document.createElement('div'); this.values.className = 'evalues'; box.appendChild(this.values);
    parent.appendChild(box);
    this.render();
    if (typeof onFrame === 'function') onFrame(() => this.render());
  }
  // geometry: x is time (linear), the sustain hold has a fixed share of the width
  layout() {
    const p = this.p, a = p.attack.target, d = p.decay.target, s = p.sustain.target, r = p.release.target;
    const total = a + d + r + this.holdSecs;
    const x0 = this.pad.l, x1 = this.w - this.pad.r, y0 = this.pad.t, y1 = this.h - this.pad.b;
    const px = (x1 - x0) / total;
    const y = (v) => y1 - v * (y1 - y0);
    return { a, d, s, r, x0, y0, y1, px, y,
             xA: x0 + a * px, xD: x0 + (a + d) * px, xH: x0 + (a + d + this.holdSecs) * px, xR: x1 };
  }
  render() {   // redraw the curve from the params
    const L = this.layout();
    const pts = [[L.x0, L.y(0)]];
    for (let i = 1; i <= 16; i++) { const t = i / 16; pts.push([L.x0 + (L.xA - L.x0) * t, L.y(Math.min(1, ADSR.attackShape(t)))]); }   // the ADSR's curved attack
    for (let i = 1; i <= 16; i++) { const t = i / 16; pts.push([L.xA + (L.xD - L.xA) * t, L.y(L.s + (1 - L.s) * Math.exp(-6.91 * t))]); }
    pts.push([L.xH, L.y(L.s)]);                                                // hold
    for (let i = 1; i <= 16; i++) { const t = i / 16; pts.push([L.xH + (L.xR - L.xH) * t, L.y(L.s * Math.exp(-6.91 * t))]); }
    const d = pts.map((q, i) => (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1)).join(' ');
    this.curve.setAttribute('d', d);
    this.fill.setAttribute('d', d + ' L' + L.xR + ' ' + L.y(0) + ' Z');
    this.grid.setAttribute('x1', L.x0); this.grid.setAttribute('x2', L.xR); this.grid.setAttribute('y1', L.y(0)); this.grid.setAttribute('y2', L.y(0));
    this.hold.setAttribute('x1', L.xD.toFixed(1)); this.hold.setAttribute('x2', L.xH.toFixed(1));
    this.hold.setAttribute('y1', L.y(L.s).toFixed(1)); this.hold.setAttribute('y2', L.y(L.s).toFixed(1));
    const at = (c, x, y) => { c.setAttribute('cx', x.toFixed(1)); c.setAttribute('cy', y.toFixed(1)); };
    at(this.points[0], L.xA, L.y(1)); at(this.points[1], L.xD, L.y(L.s)); at(this.points[2], L.xH, L.y(L.s));
    const ms = (v) => v < 1 ? Math.round(v * 1000) + ' ms' : v.toFixed(2) + ' s';
    const text = [['A', ms(L.a)], ['D', ms(L.d)], ['S', Math.round(L.s * 100) + '%'], ['R', ms(L.r)]];
    const key = text.join();
    if (key !== this.valuesKey) {      // rebuilt only when a value changed (render runs every frame)
      this.valuesKey = key;
      this.values.replaceChildren(...text.map(([k, v]) => { const s = document.createElement('span'), b = document.createElement('b'); b.textContent = k; s.append(b, v); return s; }));
    }
  }
  // The point goes where the mouse is: solve for the one parameter that puts it there,
  // given the other three (the time axis is total time, so the scale moves with the value).
  drag(c, which) {
    let dragging = false;
    const place = (e) => {
      const L = this.layout(), p = this.p;
      const box = this.svg.getBoundingClientRect();
      const x = (e.clientX - box.left) * this.w / box.width, y = (e.clientY - box.top) * this.h / box.height;
      const W = this.w - this.pad.l - this.pad.r;
      const X = clamp(x - L.x0, 0, W);                 // distance along the time axis, in px
      const H = this.holdSecs, SNAP = 4;                 // within 4 px of an edge = zero
      if (which === 'attack') {                          // X = a·W/(a+d+r+H)
        p.attack.value = X < SNAP ? 0 : X >= W ? p.attack.max : clamp(X * (L.d + L.r + H) / (W - X), p.attack.min, p.attack.max);
      } else if (which === 'decay') {                    // X = (a+d)·W/(a+d+r+H)
        p.decay.value = X >= W ? p.decay.max : clamp(X * (L.r + H) / (W - X) - L.a, p.decay.min, p.decay.max);
      } else if (which === 'sustain') {                  // the hold line: y only
        p.sustain.value = clamp((L.y1 - y) / (L.y1 - L.y0), p.sustain.min, p.sustain.max);
      } else {                                           // X = (a+d+H)·W/(a+d+r+H): right = shorter
        p.release.value = X > W - SNAP ? 0 : X <= 0 ? p.release.max : clamp((L.a + L.d + H) * (W - X) / X, p.release.min, p.release.max);
      }
      this.render();
    };
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); c.setPointerCapture(e.pointerId); c.classList.add('active');
      dragging = true;
    });
    c.addEventListener('pointermove', (e) => { if (dragging) place(e); });
    const end = () => { dragging = false; c.classList.remove('active'); };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end);
    // the keyboard, as on a knob: Tab to the point, arrows move it (⇧ finer); times change by
    // a ratio (5%, ⇧ 1%) so short and long ones both move sensibly, the sustain by 1% (⇧ 0.1%)
    const param = this.p[which], names = { attack: 'attack', decay: 'decay', sustain: 'sustain level', release: 'release' };
    c.setAttribute('tabindex', '0'); c.setAttribute('role', 'slider');
    c.setAttribute('aria-label', (this.title ? this.title + ' ' : 'envelope ') + names[which]);
    c.addEventListener('keydown', (e) => {
      const dir = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
      if (!dir && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      let v = param.value;
      if (e.key === 'Home') v = param.min; else if (e.key === 'End') v = param.max;
      else if (which === 'sustain') v += dir * (e.shiftKey ? 0.001 : 0.01) * (param.max - param.min);
      else { const f = e.shiftKey ? 1.01 : 1.05; v = dir > 0 ? Math.max(v * f, v + 0.001) : (v / f < 0.0005 ? 0 : v / f); }
      param.value = clamp(v, param.min, param.max);
      c.setAttribute('aria-valuetext', which === 'sustain' ? Math.round(param.value * 100) + '%' : param.value < 1 ? Math.round(param.value * 1000) + ' ms' : param.value.toFixed(2) + ' s');
      this.render();
    });
  }
  // Where the notes are on the curve: an EnvelopeProbe (one dot per voice whose
  // envelope is running), or one note as the three numbers (stage, stageTime, level).
  follow(probeOrStage, stageTime, level) {
    const L = this.layout();
    const n = probeOrStage && typeof probeOrStage === 'object' ? probeOrStage.voices : 1;
    while (this.heads.length < n) { const c = svgEl('circle', { class: 'ehead', r: 4, cx: -10, cy: -10 }); this.svg.appendChild(c); this.heads.push(c); }
    for (let i = 0; i < this.heads.length; i++) {
      let stage, t, v;
      if (i < n && typeof probeOrStage === 'object') { stage = probeOrStage.stage(i); t = probeOrStage.stageTime(i); v = probeOrStage.level(i); }
      else if (i === 0) { stage = probeOrStage; t = stageTime; v = level; }
      let x;
      if (stage === 1) x = L.x0 + Math.min(t, L.a) * L.px;
      else if (stage === 2) x = L.xA + Math.min(t, L.d) * L.px;
      else if (stage === 3) x = L.xD + Math.min(t, this.holdSecs) * L.px;
      else if (stage === 4) x = L.xH + Math.min(t, L.r) * L.px;
      else { this.heads[i].setAttribute('visibility', 'hidden'); continue; }
      this.heads[i].setAttribute('visibility', 'visible');
      this.heads[i].setAttribute('cx', x.toFixed(1)); this.heads[i].setAttribute('cy', L.y(clamp(v, 0, 1)).toFixed(1));
    }
  }
}

// A momentary button for a param(): the param is at its max while the pointer is
// down, at its min otherwise (a "rec" button, a "tap" button). Returns the element.
const HOLD_CSS = `
.hold { display: inline-flex; flex: none; white-space: nowrap; align-items: center; height: 26px; padding: 0 12px; margin: 0 6px 0 0; box-sizing: border-box; background: var(--panel); border: 1px solid var(--line-2); border-radius: 13px; font: 500 12px var(--font); color: var(--ink); cursor: pointer; touch-action: none; transition: background 80ms, border-color 80ms; }
.hold:hover { border-color: var(--ink-3); }
.hold:focus { outline: none; }
.hold:focus-visible { box-shadow: 0 0 0 2px var(--accent); }
.hold.down { background: var(--err); border-color: var(--err); color: #fff; }
`;
// A button that holds a param at its max while pressed and puts it back to its min when let
// go (the Sampler's ● rec): holdButton(root, param, label).
function holdButton(root, param, label) {
  uiStyle('hold-css', HOLD_CSS);
  const b = document.createElement('span');
  b.className = 'hold'; b.textContent = label || param.name;
  const down = (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); b.classList.add('down'); param.value = param.max; };
  const up = () => { if (!b.classList.contains('down')) return; b.classList.remove('down'); param.value = param.min; };
  b.addEventListener('pointerdown', down);
  b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('lostpointercapture', up);
  b.tabIndex = 0; b.setAttribute('role', 'button');   // the keyboard holds it too: Space or Return, down while held
  b.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); b.classList.add('down'); param.value = param.max; } });
  b.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') up(); });
  b.addEventListener('blur', up);
  root.appendChild(b);
  return b;
}

// A recorded waveform, with in/out points and a cursor per voice — the sampler's view.
//   new WaveformView(root, { bins, sample, cursors, in: inParam, out: outParam, title })
// bins:    probe(name, 2 * N): the peak of each of N bins, channel 0 then channel 1
// sample:  probe(name, 5): [bins used, seconds, version, recording (0/1), channels]
//          (the waveform is redrawn when `version` changes)
// cursors: probe(name, voices): each voice's position in bins, < 0 when silent
// in/out:  params in 0..100 (% of the recording); out before in means backwards.
// Call view.draw() from onFrame().
const WAVE_CSS = `
.wave { position: relative; }
.wtitle { font: 500 11px var(--font); color: var(--ink-2); margin-bottom: 4px; display: flex; justify-content: space-between; min-height: 15px; }
.wtitle span:last-child { font: 11px var(--mono); color: var(--ink); font-variant-numeric: tabular-nums; }
.wtitle .rec { color: var(--err) !important; }
.wave canvas { display: block; width: 100%; }
.wave svg { position: absolute; left: 0; top: 0; overflow: visible; }
.wregion { fill: var(--ink); opacity: 0.08; pointer-events: none; }   /* the part that plays: a selection, so neutral */
.wcursor { stroke: var(--mark, var(--ink)); stroke-width: 1.5; pointer-events: none; }
.wmark { fill: var(--ink); cursor: ew-resize; touch-action: none; }
.wmark.out { fill: var(--ink-3); }
.wmark:hover, .wmark.dragging { fill: var(--accent); }
.whit { fill: transparent; cursor: ew-resize; touch-action: none; }
`;
// A recording's overview for a ui() (the Sampler's): a canvas drawn from a probe of peak bins,
// in/out markers bound to two params, a cursor per playing voice.
// new WaveformView(root, { bins, sample, cursors, in, out, height }).
class WaveformView {
  constructor(root, opts) {
    uiStyle('wave-css', WAVE_CSS);
    this.bins = opts.bins; this.sample = opts.sample; this.cursors = opts.cursors;
    this.inParam = opts.in; this.outParam = opts.out;
    this.N = this.bins.length >> 1;                     // bins per channel
    this.laneH = opts.height || 48; this.markH = 12;
    const box = document.createElement('div'); box.className = 'wave';
    const title = document.createElement('div'); title.className = 'wtitle';
    this.label = document.createElement('span'); this.label.textContent = opts.title ? '' : 'sample';
    if (opts.title) { root = titledBox(root, 'waveform', opts.title); root.parentElement.classList.add('wide'); }   // a panel across the window
    this.status = document.createElement('span');
    title.append(this.label, this.status);
    this.canvas = document.createElement('canvas');
    this.svg = svgEl('svg', {});
    this.region = svgEl('rect', { class: 'wregion', y: 0 });
    this.svg.appendChild(this.region);
    this.cursorEls = [];
    for (let i = 0; i < this.cursors.length; i++) { const l = svgEl('line', { class: 'wcursor', y1: 0 }); this.svg.appendChild(l); this.cursorEls.push(l); }
    this.marks = {};
    for (const which of ['in', 'out']) {
      const hit = svgEl('rect', { class: 'whit', width: 16, height: this.markH + 4 });   // a fatter target than the triangle
      const tri = svgEl('path', { class: 'wmark ' + which });
      this.svg.append(hit, tri); this.marks[which] = { hit, tri };
      const param = which === 'in' ? this.inParam : this.outParam;
      const drag = (e) => { param.value = clamp((e.clientX - this.canvas.getBoundingClientRect().left) / this.W, 0, 1) * 100; };
      for (const el of [hit, tri]) el.addEventListener('pointerdown', (e) => {
        e.preventDefault(); el.setPointerCapture(e.pointerId); tri.classList.add('dragging'); drag(e);
        const move = (ev) => drag(ev);
        const up = () => { tri.classList.remove('dragging'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
        el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
      });
    }
    box.append(title, this.canvas, this.svg);
    root.appendChild(box);
    this.box = box; this.W = 0; this.H = 0; this.channels = 0; this.version = NaN;
    if (typeof window !== 'undefined') window.addEventListener('themechange', () => { this.version = NaN; });   // redraw in the new colours
    this._layout();
  }
  _layout() {
    const w = Math.max(40, Math.floor(this.box.clientWidth || 300));
    const ch = Math.max(1, Math.min(2, Math.round(this.sample.values[4]) || 1));
    if (w === this.W && ch === this.channels) return false;
    this.W = w; this.channels = ch; this.H = ch * this.laneH;
    const dpr = (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(this.H * dpr);
    this.canvas.style.height = this.H + 'px';
    this.svg.setAttribute('width', w); this.svg.setAttribute('height', this.H + this.markH);
    this.svg.style.top = this.canvas.offsetTop + 'px';
    this.region.setAttribute('height', this.H);
    for (const l of this.cursorEls) l.setAttribute('y2', this.H);
    this.version = NaN;                                   // redraw
    return true;
  }
  _drawWave() {
    const ctx = this.canvas.getContext('2d');
    const dpr = this.canvas.width / this.W;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    const used = this.sample.values[0];
    if (!(used > 0)) return;
    ctx.strokeStyle = getComputedStyle(this.box).getPropertyValue('--accent').trim() || '#ff8a62';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c < this.channels; c++) {
      const base = c * this.N, mid = c * this.laneH + this.laneH / 2, amp = this.laneH / 2 - 2;
      for (let x = 0; x < this.W; x++) {
        const b0 = Math.floor(used * x / this.W), b1 = Math.max(b0 + 1, Math.floor(used * (x + 1) / this.W));
        let peak = 0;
        for (let b = b0; b < b1 && b < this.N; b++) { const v = this.bins.values[base + b]; if (v > peak) peak = v; }
        const h = Math.max(0.5, Math.min(1, peak) * amp);
        ctx.moveTo(x + 0.5, mid - h); ctx.lineTo(x + 0.5, mid + h);
      }
    }
    ctx.stroke();
  }
  _mark(which, x) {
    const m = this.marks[which], y = this.H;
    m.tri.setAttribute('d', `M${x.toFixed(1)},${y} l-6,${this.markH} h12 z`);
    m.hit.setAttribute('x', (x - 8).toFixed(1)); m.hit.setAttribute('y', y - 2);
  }
  draw() {   // redraw from the probes
    this._layout();
    const top = this.canvas.offsetTop;   // the markers sit on the canvas, wherever the title row put it
    if (top !== this.svgTop) { this.svgTop = top; this.svg.style.top = top + 'px'; }
    const s = this.sample.values;
    if (s[2] !== this.version) { this.version = s[2]; this._drawWave(); }
    const used = s[0], secs = s[1], recording = s[3] >= 0.5;
    const text = recording ? '● recording ' + secs.toFixed(1) + ' s' : (used > 0 ? secs.toFixed(1) + ' s' : 'nothing recorded');
    if (text !== this.statusText) { this.statusText = text; this.status.textContent = text; this.status.className = recording ? 'rec' : ''; }
    const xi = this.W * this.inParam.value / 100, xo = this.W * this.outParam.value / 100;
    this.region.setAttribute('x', Math.min(xi, xo).toFixed(1)); this.region.setAttribute('width', Math.abs(xo - xi).toFixed(1));
    this._mark('in', xi); this._mark('out', xo);
    for (let i = 0; i < this.cursorEls.length; i++) {
      const p = this.cursors.values[i], el = this.cursorEls[i];
      if (!(p >= 0) || !(used > 0)) { el.setAttribute('x1', -10); el.setAttribute('x2', -10); continue; }
      const x = (this.W * p / used).toFixed(1);
      el.setAttribute('x1', x); el.setAttribute('x2', x);
    }
  }
}

// Which keys are down, for the UI: four numbers per note — velocity (0 = up), pressure,
// slide (CC 74) and bend in semitones. Always on: the tracker is the runtime's MIDI
// observer, fed every message after the transforms (so it shows what the synth gets), and
// it keeps its numbers in the last 512 probe slots — a fixed address both realms know, so
// no patch declares anything. A channel's pressure, slide and bend reach the notes on that
// channel: one note each under MPE (notes on several channels, bend ±48 unless RPN 0 says
// otherwise), all of them from a plain keyboard. addKeyboardWidget(root) draws it.
const KEYBOARD_SLOTS = 512, KEYBOARD_OFFSET = __probes.length - KEYBOARD_SLOTS;
// What the keyboard widget shows: every note that is down, with its velocity, pressure, slide
// and bend, from all the MIDI coming in (always on, as __rt.midiObserver; fixed probe slots).
class KeyboardTracker {
  constructor() {
    this.values = __probes.subarray(KEYBOARD_OFFSET, KEYBOARD_OFFSET + KEYBOARD_SLOTS);
    this.channelOf = new Uint8Array(128);       // note → the channel it sounds on (0 = up)
    this.presses = new Uint8Array(128);         // note-ons not yet matched by a note-off (a sequencer may send the next on before the last off)
    this.chan = [];                             // per channel 1..16
    for (let c = 0; c <= 16; c++) this.chan.push({ pressure: 0, slide: 0, bendRaw: 0, bend: 0, range: null, rpn: 0x3fff });
    this.noteChannels = 0; this.mpe = false;
  }
  onMidi(m) {
    const ch = m.channel, c = this.chan[ch], v = this.values;
    switch (m.type) {
      case 'noteOn': {
        const n = m.note;
        this.noteChannels |= 1 << ch;
        if (!this.mpe && (this.noteChannels & (this.noteChannels - 1))) { this.mpe = true; this._rebend(); }
        this.channelOf[n] = ch; if (this.presses[n] < 255) this.presses[n]++;
        v[4 * n] = m.velocity / 127; v[4 * n + 1] = c.pressure; v[4 * n + 2] = c.slide; v[4 * n + 3] = c.bend;
        break;
      }
      case 'noteOff': { const n = m.note; if (this.channelOf[n] === ch) { if (this.presses[n] > 1) this.presses[n]--; else this._up(n); } break; }
      case 'channelAftertouch': c.pressure = m.pressure / 127; this._each(ch, n => { v[4 * n + 1] = c.pressure; }); break;
      case 'polyAftertouch': if (this.channelOf[m.note] === ch) v[4 * m.note + 1] = m.pressure / 127; break;
      case 'pitchBend': c.bendRaw = m.bend; c.bend = c.bendRaw / 8192 * this.range(ch);
        this._each(ch, n => { v[4 * n + 3] = c.bend; });
        break;
      case 'cc': {
        const d1 = m.cc, d2 = m.value;
        if (d1 === 74) { c.slide = d2 / 127; this._each(ch, n => { v[4 * n + 2] = c.slide; }); }
        else if (d1 === 101) c.rpn = (c.rpn & 0x7f) | (d2 << 7);
        else if (d1 === 100) c.rpn = (c.rpn & 0x3f80) | d2;
        else if (d1 === 6) {
          if (c.rpn === 0) { c.range = d2; c.bend = c.bendRaw / 8192 * d2; this._each(ch, n => { v[4 * n + 3] = c.bend; }); }
          else if (c.rpn === 6 && d2 > 0) { this.mpe = true; this._rebend(); }
        }
        else if (d1 === 120 || d1 === 123) for (let n = 0; n < 128; n++) if (this.channelOf[n]) this._up(n);
        break;
      }
    }
  }
  range(ch) { const r = this.chan[ch].range; return r != null ? r : this.mpe ? 48 : 2; }   // channel ch's bend range, in semitones
  _up(n) { this.channelOf[n] = 0; this.presses[n] = 0; const v = this.values; v[4 * n] = v[4 * n + 1] = v[4 * n + 2] = v[4 * n + 3] = 0; }
  _each(ch, fn) { for (let n = 0; n < 128; n++) if (this.channelOf[n] === ch) fn(n); }
  _rebend() { for (let ch = 1; ch <= 16; ch++) { const c = this.chan[ch]; c.bend = c.bendRaw / 8192 * this.range(ch); this._each(ch, n => { this.values[4 * n + 3] = c.bend; }); } }
  down(n) { return this.values[4 * n] > 0; }   // is note n down?
  velocity(n) { return this.values[4 * n]; }   // note n's velocity, 0..1 (0 = up)
  pressure(n) { return this.values[4 * n + 1]; }   // note n's pressure, 0..1
  slide(n) { return this.values[4 * n + 2]; }   // note n's slide (CC 74), 0..1
  bend(n) { return this.values[4 * n + 3]; }   // note n's bend, in semitones
}

// The one KeyboardTracker: keyboard.down(60), keyboard.velocity(60)… in either realm.
const keyboard = new KeyboardTracker();
RT.midiObserver = (m) => { keyboard.onMidi(m); midiTracker.onMidi(m); };   // midiTracker: further down, with the output meter's

// How loud the output is, for the output panel (addOutputMeter): after every frame, each of
// the first two channels' peak — held, then falling back over about a quarter second — and
// how many times the output has gone past ±1 (clipped). Always on, in the four probe slots
// just below the keyboard's, so the UI realm knows where to look without a declaration.
// (A processBlock() patch runs no per-frame hook, so its meter stays still.)
const OUTPUT_SLOTS = 4, OUTPUT_OFFSET = KEYBOARD_OFFSET - OUTPUT_SLOTS;
// What the output meter shows: each channel's peak (falling back over 0.25 s) and how many
// times the output has gone past ±1.
class OutputTracker {
  constructor() {
    this.values = __probes.subarray(OUTPUT_OFFSET, OUTPUT_OFFSET + OUTPUT_SLOTS);   // [peak L, peak R, clips, 0]
    this.fall = Math.exp(-1 / (0.25 * sampleRate));
    this.over = false;
  }
  tick(out) {   // take in one frame's output
    const v = this.values, n = out.length;
    let over = false;
    for (let c = 0; c < 2; c++) {
      const x = Math.abs(n > c ? out[c] : n ? out[0] : 0);
      const p = v[c] * this.fall;
      v[c] = x > p ? x : p;
      if (x > 1) over = true;
    }
    if (over && !this.over) v[2]++;
    this.over = over;
  }
}
// The one OutputTracker, fed every frame right after process().
const outputTracker = new OutputTracker();
RT.afterProcess = function afterFrame(out) { Signal.sweep(); if (out) outputTracker.tick(out); };

// What the MIDI monitor shows (addMidiMonitor): per channel, the notes held with their
// velocities, pitch bend, pressure, program, every controller's latest value, and what the
// channel announced (pitch bend range, RPN 0; an MPE zone, RPN 6); MIDI clock's tempo and
// start/stop; and the last 64 messages as they came. Always on (fed by the same observer as
// the keyboard, so after any midiTransform), in fixed probe slots below the output meter's.
// Values are stored +1 where 0 must mean "never seen"; counters wrap at 2^23 (exact in a float).
const MIDI_SLOTS = 2632, MIDI_OFFSET = OUTPUT_OFFSET - MIDI_SLOTS;
const MIDI_AT = { count: 0, bpm: 1, transport: 2, ticks: 3,       // the header (8 slots)
                  chan: 8,        // 16 × 8: count, bend (-8192..8191), pressure+1, program+1, bend range+1, MPE zone members+1, bend seen, notes held
                  cc: 136,        // 16 × 128: value+1
                  noteCh: 2184,   // 128: the channel a note is down on (0 = up)
                  noteVel: 2312,  // 128: its velocity
                  log: 2440 };    // 64 × [status, d1, d2], oldest overwritten
const MIDI_WRAP = 8388608;
class MidiTracker {
  constructor() {
    this.v = __probes.subarray(MIDI_OFFSET, MIDI_OFFSET + MIDI_SLOTS);
    this.rpn = new Uint16Array(17).fill(0x3fff);
    this.lastTick = -1;
  }
  onMidi(m) {
    const v = this.v, A = MIDI_AT;
    let st = m.status, d1 = m.d1 | 0, d2 = m.d2 | 0;
    if (m.type !== 'system') {
      const ch = m.channel, c = A.chan + (ch - 1) * 8;
      if (ch < 1 || ch > 16) return;
      v[c] = (v[c] + 1) % MIDI_WRAP;
      switch (m.type) {
        case 'noteOn':
          if (!v[A.noteCh + m.note]) v[c + 7]++;
          v[A.noteCh + m.note] = ch; v[A.noteVel + m.note] = m.velocity;
          st = 0x90; d1 = m.note; d2 = m.velocity; break;
        case 'noteOff':
          if (v[A.noteCh + m.note] === ch) { v[A.noteCh + m.note] = 0; v[A.noteVel + m.note] = 0; if (v[c + 7] > 0) v[c + 7]--; }
          st = 0x80; d1 = m.note; d2 = m.velocity; break;
        case 'polyAftertouch': st = 0xA0; d1 = m.note; d2 = m.pressure; break;
        case 'cc': {
          st = 0xB0; d1 = m.cc; d2 = m.value;
          v[A.cc + (ch - 1) * 128 + d1] = d2 + 1;
          if (d1 === 101) this.rpn[ch] = (this.rpn[ch] & 0x7f) | (d2 << 7);
          else if (d1 === 100) this.rpn[ch] = (this.rpn[ch] & 0x3f80) | d2;
          else if (d1 === 6 && this.rpn[ch] === 0) v[c + 4] = d2 + 1;
          else if (d1 === 6 && this.rpn[ch] === 6) v[c + 5] = d2 + 1;
          else if (d1 === 120 || d1 === 123) {
            for (let n = 0; n < 128; n++) if (v[A.noteCh + n] === ch) { v[A.noteCh + n] = 0; v[A.noteVel + n] = 0; }
            v[c + 7] = 0;
          }
          break;
        }
        case 'programChange': st = 0xC0; d1 = m.program; d2 = 0; v[c + 3] = d1 + 1; break;
        case 'channelAftertouch': st = 0xD0; d1 = m.pressure; d2 = 0; v[c + 2] = d1 + 1; break;
        case 'pitchBend': st = 0xE0; d1 = (m.bend + 8192) & 127; d2 = (m.bend + 8192) >> 7; v[c + 1] = m.bend; v[c + 6] = 1; break;
      }
      st |= ch - 1;
    } else if (st === 0xF8) {   // clock: 24 per quarter note
      const f = RT.frame, dt = this.lastTick < 0 ? 0 : f - this.lastTick;   // the first tick has nothing to measure from
      this.lastTick = f;
      v[A.ticks] = (v[A.ticks] + 1) % MIDI_WRAP;
      if (dt > 0 && dt < sampleRate) { const bpm = 60 * sampleRate / (24 * dt); v[A.bpm] = v[A.bpm] ? v[A.bpm] * 0.9 + bpm * 0.1 : bpm; }
      return;                   // too many to log
    } else if (st === 0xFA || st === 0xFB) v[A.transport] = 1;
    else if (st === 0xFC) v[A.transport] = 2;
    const i = A.log + (v[A.count] % 64) * 3;
    v[i] = st; v[i + 1] = d1; v[i + 2] = d2;
    v[A.count] = (v[A.count] + 1) % MIDI_WRAP;
  }
}
// The one MidiTracker.
const midiTracker = new MidiTracker();

// The stylesheet for the keyboard widget (installed once by uiStyle).
const KEYBOARD_CSS = `
.keyboard { display: block; max-width: 100%; height: auto; -webkit-user-select: none; user-select: none; touch-action: none; cursor: pointer; }
.keyboard .kwhite { fill: var(--key-white); stroke: var(--key-white-edge); stroke-width: 1; }
.keyboard .kblack { fill: var(--key-black); }
.keyboard .klit { fill: var(--accent); pointer-events: none; }
.keyboard .klabel { font: 9px var(--font); fill: var(--key-label); pointer-events: none; }
.keyboard .kdot { fill: #111215; stroke: #ffffff; stroke-width: 1; pointer-events: none; }
.kdrag { display: flex; align-items: center; justify-content: flex-end; gap: 7px; margin-top: 7px; font: 500 11px var(--font); color: var(--ink-3); }
.kdrag .kseg { display: inline-flex; background: var(--raised); border-radius: 7px; padding: 3px; gap: 2px; }
.kdrag button { border: 0; background: transparent; color: var(--ink-2); font: 500 11px var(--font); padding: 1px 8px; border-radius: 4px; cursor: pointer; }
.kdrag button.on { background: var(--raised-on); color: var(--ink); box-shadow: var(--seg-shadow); }
.kdrag button:focus { outline: none; }
.kdrag button:focus-visible { box-shadow: 0 0 0 2px var(--accent); }
`;

// A keyboard that shows what is being played — and plays. Lit keys are the notes down
// (brighter = harder); a dot on the key shows the note's expression: its height is the
// slide (CC 74), its size the pressure, and it moves sideways with pitch bend.
//   addKeyboardWidget(root, { low: 36, high: 96, channel: 2, bendRange: 48 })
// (= new Keyboard(root, keyboard, opts) in a section; keyboard is the tracker above.)
// The mouse plays it through sendMidi(): click for a note
// (lower on the key = harder), slide up and down for CC 74, drag across for a glissando.
// It plays on a channel of its own (2 by default, so a controller's wheel on channel 1 keeps
// its own range) and, at every press, tells the synth that channel's bend range (RPN 0:
// bendRange, MPE's ±48 by default) — so its bends land on the keys whatever the patch's
// bendRange, and a synth rebuilt by a save hears it again at the next press.
// { drag: 'bend' }: dragging sideways bends the note you pressed instead of playing the
// keys you cross — to the key under the mouse: pitch runs along the keys as a continuous
// line through the middle of each white key, so halfway between C and D is C♯ (where the
// black key is) and halfway between E and F a quarter tone; press C, drag to G: a fifth.
// Up to bendRange semitones (48 by default: four octaves either way); the bend springs back when you let go. ⌥ while you press does the other of the two. The
// switch under the keys (glide / bend) changes it too, remembered per patch;
// { switch: false } hides it.
class Keyboard {
  constructor(parent, keys, opts) {
    uiStyle('keyboard-css', KEYBOARD_CSS);
    opts = opts || {};
    this.keys = keys;
    this.channel = opts.channel == null ? 2 : opts.channel;
    this.drag = opts.drag === 'bend' ? 'bend' : 'glide';
    this.bendRange = opts.bendRange > 0 ? Math.min(127, Math.round(opts.bendRange)) : 48;
    this.low = opts.low == null ? 36 : opts.low; this.high = opts.high == null ? 96 : opts.high;
    while (Keyboard.isBlack(this.low)) this.low--;
    while (Keyboard.isBlack(this.high)) this.high++;   // ends on white keys: a black key sits on the boundary below the next white
    const W = this.W = 16, H = this.H = 64, BW = 10, BH = 40;
    this.whiteOf = new Int16Array(128).fill(-1);   // note → white-key index from `low`
    let wi = 0;
    this.whites = [];   // white-key index → note
    for (let n = this.low; n <= this.high; n++) if (!Keyboard.isBlack(n)) { this.whiteOf[n] = wi++; this.whites.push(n); }
    const width = this.width = wi * W;
    const svg = this.svg = svgEl('svg', { class: 'keyboard', width: width, height: H, viewBox: '0 0 ' + width + ' ' + H });
    this.lit = []; this.dot = []; this.shown = new Float32Array(512).fill(-1);
    const black = [];
    for (let n = this.low; n <= this.high; n++) {
      if (Keyboard.isBlack(n)) { black.push(n); continue; }
      const x = this.whiteOf[n] * W;
      // keys round at the bottom only: the top corners are drawn above the view and cut off
      svg.appendChild(svgEl('rect', { class: 'kwhite', x: x + 0.5, y: -4, width: W - 1, height: H + 3.5, rx: 3, 'data-note': n }));
      this.lit[n] = svgEl('rect', { class: 'klit', x: x + 1.5, y: -4, width: W - 3, height: H + 2.5, rx: 2.5, opacity: 0 }); svg.appendChild(this.lit[n]);
      if (n % 12 === 0) { const t = svgEl('text', { class: 'klabel', x: x + W / 2, y: H - 4, 'text-anchor': 'middle' }); t.textContent = 'C' + (n / 12 - 2); svg.appendChild(t); }
    }
    for (const n of black) {   // over the whites, centred on the boundary below the next white key
      const x = this.blackX(n);
      svg.appendChild(svgEl('rect', { class: 'kblack', x: x, y: -4, width: BW, height: BH + 4, rx: 2, 'data-note': n }));
      this.lit[n] = svgEl('rect', { class: 'klit', x: x + 1, y: -4, width: BW - 2, height: BH + 3, rx: 1.5, opacity: 0 }); svg.appendChild(this.lit[n]);
    }
    for (let n = this.low; n <= this.high; n++) { this.dot[n] = svgEl('circle', { class: 'kdot', r: 3, cx: 0, cy: 0, visibility: 'hidden' }); svg.appendChild(this.dot[n]); }
    const tip = svgEl('title', {});
    svg.insertBefore(tip, svg.firstChild);
    parent.appendChild(svg);
    this.el = svg;
    // What a sideways drag does, as a switch under the keys: glide (play the keys you cross) or
    // bend (bend the note you pressed). The patch's `drag` option is where it starts; the
    // user's choice is remembered for this patch with its folds. { switch: false } hides it.
    const remembered = typeof uiFold === 'function' ? uiFold('keyboard-bend') : undefined;
    if (remembered != null) this.drag = remembered ? 'bend' : 'glide';
    const showDrag = () => {
      tip.textContent = this.drag === 'bend' ? 'Click to play (lower = harder); drag sideways to bend the note to the key under the mouse (between two keys: the pitch between them), up and down for CC 74; \u2325-drag across for a glissando'
                                             : 'Click to play (lower = harder); drag across for a glissando, up and down for CC 74; \u2325-drag sideways to bend';
      if (this.dragButtons) for (const b of this.dragButtons) { const on = b.dataset.drag === this.drag; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    };
    if (opts.switch !== false) {
      const row = document.createElement('div'); row.className = 'kdrag';
      const label = document.createElement('span'); label.textContent = 'drag';
      const seg = document.createElement('span'); seg.className = 'kseg'; seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Dragging sideways on the keyboard');
      this.dragButtons = [['glide', 'retrigger', 'Dragging across plays each key you pass, a new note on every one (a glissando)'], ['bend', 'bend', 'Dragging sideways bends the note you pressed to the key under the mouse, up to ' + this.bendRange + ' semitones']].map(([d, word, t]) => {
        const b = document.createElement('button'); b.type = 'button'; b.dataset.drag = d; b.textContent = word; b.title = t;
        b.addEventListener('click', () => {
          this.drag = d; showDrag();
          if (typeof uiFold === 'function') uiFold('keyboard-bend', d === 'bend');
        });
        seg.appendChild(b); return b;
      });
      row.append(label, seg); parent.appendChild(row);
    }
    showDrag();

    // ── the mouse plays ──
    let note = -1, lastSlide = -1, bending = false, x0 = 0, off0 = 0, far = 0, lastBend = 8192;
    const pos = (e) => { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left) * width / r.width, (e.clientY - r.top) * H / r.height]; };
    const bend = (v) => {   // 14-bit, 8192 = none
      v = Math.round(clamp(v, 0, 16383));
      if (v === lastBend) return;
      lastBend = v;
      if (typeof sendMidi === 'function') sendMidi(PITCH_BEND, v & 127, v >> 7, this.channel);
    };
    // The channel's bend range, as a controller announces it: RPN 0 = bendRange, then the
    // null RPN so a later data entry changes nothing.
    const announce = () => {
      if (typeof sendMidi !== 'function') return;
      for (const [cc, v] of [[101, 0], [100, 0], [6, this.bendRange], [38, 0], [101, 127], [100, 127]]) sendMidi(CC, cc, v, this.channel);
    };
    const off = () => {
      if (note >= 0 && typeof sendMidi === 'function') sendMidi(NOTE_OFF, note, 0, this.channel);
      if (bending) bend(8192);   // springs back
      note = -1; bending = false;
    };
    const on = (n, y) => {
      note = n; lastSlide = -1;
      const h = Keyboard.isBlack(n) ? BH : H;
      if (typeof sendMidi === 'function') sendMidi(NOTE_ON, n, Math.round(clamp(32 + 95 * y / h, 1, 127)), this.channel);
      slide(n, y);
    };
    const slide = (n, y) => {
      const h = Keyboard.isBlack(n) ? BH : H, s = Math.round(clamp(127 * (1 - y / h), 0, 127));
      if (s === lastSlide) return;
      lastSlide = s;
      if (typeof sendMidi === 'function') sendMidi(CC, 74, s, this.channel);
    };
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); try { svg.setPointerCapture(e.pointerId); } catch (_) {}   // (a synthetic event has no pointer to capture)
      const [x, y] = pos(e), n = this.noteAt(x, y);
      if (n < 0) return;
      bending = (this.drag === 'bend') !== e.altKey; x0 = x;
      announce();
      // where the press landed may be off the key's own pitch (the right edge of C is nearly
      // C♯): that offset fades out over the first white key of the drag, so the press makes
      // no jump and the bend lands exactly on the key under the mouse once you've moved
      off0 = this.pitchAt(x) - n; far = 0;
      if (bending) bend(8192);   // from no bend, whatever came before
      on(n, y);
    });
    svg.addEventListener('pointermove', (e) => {
      if (note < 0) return;
      const [x, y] = pos(e);
      if (bending) {   // sideways bends the pressed note to the pitch under the mouse; up and down is still the slide
        far = Math.max(far, Math.abs(x - x0));   // once gone, the offset stays gone for this drag
        const fade = Math.max(0, 1 - far / this.W);
        const semis = this.pitchAt(x) - note - off0 * fade;
        bend(8192 + 8192 * semis / this.bendRange);
        slide(note, y);
        return;
      }
      const n = this.noteAt(x, y);
      if (n < 0) return;
      if (n !== note) { off(); on(n, y); } else slide(n, y);
    });
    svg.addEventListener('pointerup', off); svg.addEventListener('pointercancel', off); svg.addEventListener('lostpointercapture', off);
    if (typeof onFrame === 'function') onFrame(() => this.render());
    this.render();
  }
  static isBlack(n) { const k = n % 12; return k === 1 || k === 3 || k === 6 || k === 8 || k === 10; }
  // Pitch along the keys: a line through the middle of each white key, straight between
  // neighbours (C to D: two semitones, so C♯ halfway, under the black key; E to F: one).
  pitchAt(x) {
    const w = this.whites, f = x / this.W - 0.5;
    const i = Math.max(0, Math.min(w.length - 2, Math.floor(f)));
    return w[i] + (f - i) * (w[i + 1] - w[i]);   // past either end: the end's step, extended
  }
  xAt(pitch) {   // the inverse: where a pitch sits along the keys
    const w = this.whites;
    let i = 0;
    while (i < w.length - 2 && pitch > w[i + 1]) i++;
    return (i + 0.5 + (pitch - w[i]) / (w[i + 1] - w[i])) * this.W;
  }
  blackX(n) { return this.whiteOf[n + 1] * this.W - 5; }   // a black key's x position
  noteAt(x, y) {   // the note under a point, and how far down the key
    for (let n = this.low; n <= this.high; n++) if (Keyboard.isBlack(n) && y <= 40) { const bx = this.blackX(n); if (x >= bx && x < bx + 10) return n; }
    const wi = Math.floor(x / this.W);
    for (let n = this.low; n <= this.high; n++) if (this.whiteOf[n] === wi) return n;
    return -1;
  }
  render() {   // redraw the keys and the notes down
    const v = this.keys.values, seen = this.shown;
    for (let n = this.low; n <= this.high; n++) {
      const o = 4 * n, vel = v[o], pr = v[o + 1], sl = v[o + 2], bd = v[o + 3];
      if (vel === seen[o] && pr === seen[o + 1] && sl === seen[o + 2] && bd === seen[o + 3]) continue;
      seen[o] = vel; seen[o + 1] = pr; seen[o + 2] = sl; seen[o + 3] = bd;
      this.lit[n].setAttribute('opacity', vel > 0 ? (0.35 + 0.65 * vel).toFixed(2) : 0);
      const dot = this.dot[n];
      if (vel <= 0) { dot.setAttribute('visibility', 'hidden'); continue; }
      const black = Keyboard.isBlack(n), h = black ? 40 : this.H, cx = black ? this.blackX(n) + 5 : this.whiteOf[n] * this.W + this.W / 2;
      dot.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', clamp(bd ? this.xAt(n + bd) : cx, 3, this.width - 3).toFixed(1));   // bend slides it along the keys, to where that pitch is
      dot.setAttribute('cy', (h - 7 - sl * (h - 14)).toFixed(1));
      dot.setAttribute('r', (2.5 + 4 * pr).toFixed(1));
    }
  }
}

// The stylesheet for the scopes (installed once by uiStyle).
const SCOPE_CSS = `
.scopes { display: flex; flex-wrap: wrap; gap: 10px 14px; }
.scope { flex: 1 1 300px; min-width: 240px; }   /* a graph grows with its panel, two side by side when they fit */
.scope .stitle { display: flex; justify-content: space-between; gap: 10px; font: 500 11px var(--font); color: var(--ink-2); white-space: nowrap; margin-bottom: 4px; }
.scope .svalue { font: 11px var(--mono); color: var(--ink); font-variant-numeric: tabular-nums; }
.scope canvas { display: block; max-width: 100%; }
`;
// One look for every waveform, the scope's and the oscilloscope's: a line in the accent
// with a soft fill toward zero, a hairline at zero, the range in the corners. Where a
// scope's column spans a range (a signal faster than the column), the fill covers it, so
// an audio-rate signal reads as its envelope and a slow one as a line.
function scopeColors(el) {
  const st = getComputedStyle(el);
  const v = (name, dflt) => st.getPropertyValue(name).trim() || dflt;
  return { accent: v('--accent', '#ff8a62'), line: v('--line', '#2a2d34'), label: v('--ink-3', '#868d99') };
}
// Draws a scope's zero line on a canvas and returns y(value) for the range lo..hi.
function scopeFrame(ctx, W, H, lo, hi, colors) {
  if (lo === hi) { const pad = Math.abs(lo) * 0.1 || 1; lo -= pad; hi += pad; }
  const y = (x) => H - 13 - (x - lo) / (hi - lo) * (H - 26);   // bands of 12 px at the top and bottom hold the range labels
  const zero = clamp(y(0), 0, H);
  ctx.clearRect(0, 0, W, H);
  ctx.strokeStyle = colors.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, Math.round(zero) + 0.5); ctx.lineTo(W, Math.round(zero) + 0.5); ctx.stroke();
  return { y, zero, lo, hi };
}
// Draws a scope's range labels: hi at the top, lo at the bottom.
function scopeLabels(ctx, W, H, lo, hi, colors) {
  ctx.fillStyle = colors.label; ctx.font = '10px ui-monospace, "SF Mono", Menlo, monospace';
  ctx.textBaseline = 'top'; ctx.fillText(ScopeView.fmt(hi), 0, 0);
  ctx.textBaseline = 'bottom'; ctx.fillText(ScopeView.fmt(lo), 0, H);
}
// One scope: the last two seconds of a signal, auto-ranged, newest at the right; the title
// shows the latest value, the corners the range.
class ScopeView {
  constructor(parent, scope, opts) {
    uiStyle('scope-css', SCOPE_CSS);
    opts = opts || {};
    this.scope = scope; this.fixed = !!opts.width; this.w = opts.width || SCOPE_BINS; this.h = opts.height || 76;
    const box = this.el = document.createElement('div'); box.className = 'scope';
    const title = document.createElement('div'); title.className = 'stitle';
    const name = document.createElement('span'); name.textContent = scope.label;
    this.valueEl = document.createElement('span'); this.valueEl.className = 'svalue';
    title.appendChild(name); title.appendChild(this.valueEl); box.appendChild(title);
    const c = this.canvas = document.createElement('canvas');
    this.ctx = c.getContext('2d');
    box.appendChild(c); parent.appendChild(box);
    if (this.fixed) box.style.flex = 'none';
    this.size(this.w);
    // Without a width option the graph is as wide as its place in the panel.
    if (!this.fixed && typeof ResizeObserver !== 'undefined') new ResizeObserver(() => {
      const w = Math.floor(box.clientWidth);
      if (w > 0 && w !== this.w) { this.size(w); this.seen = -1; this.draw(); }
    }).observe(box);
    this.colors = scopeColors(box);
    if (typeof window !== 'undefined') window.addEventListener('themechange', () => { this.colors = scopeColors(box); this.seen = -1; this.draw(); });
    this.draw();
  }
  size(w) {   // fit the canvas to width w
    const dpr = (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1, c = this.canvas;
    this.w = w; c.width = Math.round(w * dpr); c.height = Math.round(this.h * dpr);
    c.style.width = w + 'px'; c.style.height = this.h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  static fmt(v) { return Number.isFinite(v) ? Number(v.toPrecision(3)).toString() : '—'; }
  draw() {   // redraw from the probe
    const v = this.scope.values, n = SCOPE_BINS, w0 = v[0] | 0, ctx = this.ctx, W = this.w, H = this.h, C = this.colors;
    let lo = Infinity, hi = -Infinity, last = NaN;
    for (let i = 0; i < n; i++) { const a = v[1 + 2 * i], b = v[2 + 2 * i]; if (a < lo) lo = a; if (b > hi) hi = b; }
    if (!(lo <= hi)) { ctx.clearRect(0, 0, W, H); this.valueEl.textContent = '—'; return; }      // nothing written yet
    const F = scopeFrame(ctx, W, H, lo, hi, C), y = F.y, sx = W / n;
    // the fill: each column from zero out to the farther of its min and max
    ctx.fillStyle = C.accent; ctx.globalAlpha = 0.16;
    for (let i = 0; i < n; i++) {
      const bin = (w0 + i) % n, a = v[1 + 2 * bin], b = v[2 + 2 * bin];
      if (!(a <= b)) continue;
      const top = Math.min(y(b), F.zero), bottom = Math.max(y(a), F.zero);
      ctx.fillRect(i * sx, top, Math.max(sx, 1), Math.max(bottom - top, 1));
    }
    ctx.globalAlpha = 1;
    // the line: the max, and the min where it differs (both edges of a fast signal)
    ctx.strokeStyle = C.accent; ctx.lineWidth = 1.5; ctx.lineJoin = 'round';
    for (const k of [2, 1]) {
      ctx.beginPath(); let pen = false;
      for (let i = 0; i < n; i++) {
        const bin = (w0 + i) % n, a = v[1 + 2 * bin], b = v[2 + 2 * bin];
        if (!(a <= b)) { pen = false; continue; }
        const py = y(k === 2 ? b : a), px = i * sx + sx / 2;
        if (pen) ctx.lineTo(px, py); else { ctx.moveTo(px, py); pen = true; }
        if (k === 2) last = b;
      }
      ctx.stroke();
    }
    scopeLabels(ctx, W, H, F.lo, F.hi, C);
    this.valueEl.textContent = ScopeView.fmt(last);
  }
}
// One oscilloscope capture: the same look as a scope, the trigger level dashed; redrawn
// only when a new capture arrived.
class OscilloscopeView extends ScopeView {
  constructor(parent, scope, opts) { super(parent, scope, opts); this.seen = -1; }   // the scope's width: OSC_WINDOW samples squeezed into 300 px
  draw() {   // redraw when a new capture arrived
    const v = this.scope.values, n = OSC_WINDOW, ctx = this.ctx, W = this.w, H = this.h, C = this.colors;
    if (v[0] === this.seen) return;
    this.seen = v[0];
    if (v[0] === 0) { ctx.clearRect(0, 0, W, H); this.valueEl.textContent = '—'; return; }
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { const x = v[2 + i]; if (x < lo) lo = x; if (x > hi) hi = x; }
    if (!(lo <= hi)) { ctx.clearRect(0, 0, W, H); this.valueEl.textContent = '—'; return; }
    const F = scopeFrame(ctx, W, H, lo, hi, C), y = F.y, sx = W / n;
    ctx.strokeStyle = C.label; ctx.globalAlpha = 0.7; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(0, Math.round(y(v[1])) + 0.5); ctx.lineTo(W, Math.round(y(v[1])) + 0.5); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.moveTo(0, F.zero);
    for (let i = 0; i < n; i++) ctx.lineTo(i * sx, y(v[2 + i]));
    ctx.lineTo((n - 1) * sx, F.zero); ctx.closePath();
    ctx.fillStyle = C.accent; ctx.globalAlpha = 0.16; ctx.fill(); ctx.globalAlpha = 1;
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const px = i * sx, py = y(v[2 + i]); if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); }
    ctx.strokeStyle = C.accent; ctx.lineWidth = 1.5; ctx.lineJoin = 'round'; ctx.stroke();
    scopeLabels(ctx, W, H, F.lo, F.hi, C);
    this.valueEl.textContent = ScopeView.fmt(v[2 + n - 1]);
  }
}
// Every scoped signal, as a row of graphs, in a section (options: collapsed, false). The
// default ui() calls this after the knobs; nothing is added when nothing is scoped.
function addScopes(root, opts) {
  const list = scopes();
  if (!list.length) return null;
  uiStyle('scope-css', SCOPE_CSS);
  const body = addSection(root, 'scopes', 'Scopes', opts && opts.collapsed);
  body.parentElement.classList.add('grow');   // beside the knobs when a graph fits there, the others wrapping under it
  const row = document.createElement('div'); row.className = 'scopes';
  const views = list.map((s) => s.kind === 'oscilloscope' ? new OscilloscopeView(row, s, opts) : new ScopeView(row, s, opts));
  body.appendChild(row);
  if (typeof onFrame === 'function') onFrame(() => { for (const v of views) v.draw(); });
  return row;
}

// The keyboard (see Keyboard above) in a section, collapsed unless the patch asked otherwise
// or the user opened it last time. Options: low, high, channel, collapsed (true).
// opts: low, high, channel, collapsed, and drag: 'bend' (with bendRange) — see Keyboard.
function addKeyboardWidget(root, opts) {
  opts = opts || {};
  // open by default in a patch that plays MIDI (it should be playable at once), folded otherwise
  const plays = typeof __uiPlaysMidi !== 'undefined' && __uiPlaysMidi;
  const body = addSection(root, 'keyboard', 'Keyboard', opts.collapsed == null ? !plays : opts.collapsed);
  return new Keyboard(body, keyboard, opts);
}

// The output's level and its clips (the tracker above, OutputTracker): a bar per channel,
// the peak in dB, and a light that comes on when the output goes past ±1 — the hard
// distortion a limiter (x.limit()) prevents. Click the light to forget the clips so far.
const OUTPUT_CSS = `
.ometer { width: 200px; }
.obar { position: relative; height: 6px; border-radius: 3px; background: var(--raised); overflow: hidden; margin: 2px 0 6px; }
.obar i { position: absolute; left: 0; top: 0; bottom: 0; width: 0; border-radius: 3px; background: var(--ok); }
.obar.hot i { background: var(--warn); }
.oinfo { display: flex; justify-content: space-between; gap: 10px; font: 11px var(--mono); color: var(--ink-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.oclip { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
.oclip i { width: 7px; height: 7px; border-radius: 50%; background: var(--line-2); }
.oclip.lit { color: var(--err); }
.oclip.lit i { background: var(--err); }
`;
// The output panel: a level bar per channel (-48..0 dB), the held peak, and a light when the
// output went past ±1 (click it to reset). The + menu's Output.
function addOutputMeter(root, opts) {
  uiStyle('output-css', OUTPUT_CSS);
  const body = addSection(root, 'output', 'Output', opts && opts.collapsed);
  const box = document.createElement('div'); box.className = 'ometer';
  const bars = [0, 1].map(() => { const b = document.createElement('div'); b.className = 'obar'; b.appendChild(document.createElement('i')); box.appendChild(b); return b; });
  const info = document.createElement('div'); info.className = 'oinfo';
  const peakEl = document.createElement('span'), clipEl = document.createElement('span');
  clipEl.className = 'oclip'; clipEl.title = 'Comes on when the output goes past full scale (it clips). Click to forget.';
  clipEl.appendChild(document.createElement('i')); const clipText = document.createElement('span'); clipEl.appendChild(clipText);
  info.append(peakEl, clipEl); box.appendChild(info); body.appendChild(box);
  const v = __probes.subarray(OUTPUT_OFFSET, OUTPUT_OFFSET + OUTPUT_SLOTS);
  let since = v[2], lastCount = v[2], litUntil = 0, hold = 0, holdUntil = 0;
  clipEl.addEventListener('click', () => { since = lastCount = v[2]; litUntil = 0; });
  const dB = (x) => (x > 1e-5 ? 20 * Math.log10(x) : -Infinity);
  const draw = () => {
    const now = performance.now();
    for (let c = 0; c < 2; c++) {
      const d = dB(v[c]);
      bars[c].firstChild.style.width = (clamp((d + 48) / 48, 0, 1) * 100).toFixed(1) + '%';   // -48 dB … 0 dB
      bars[c].classList.toggle('hot', d > -6);
    }
    const p = Math.max(v[0], v[1]);
    if (p >= hold || now > holdUntil) { hold = p; holdUntil = now + 1500; }   // the peak readout holds for 1.5 s
    const hd = dB(hold);
    peakEl.textContent = 'peak ' + (hd === -Infinity ? '−∞' : (hd > 0 ? '+' : '') + hd.toFixed(1).replace('-', '−')) + ' dB';
    if (v[2] !== lastCount) { lastCount = v[2]; litUntil = now + 2000; }
    const n = v[2] - since;
    clipEl.classList.toggle('lit', now < litUntil);
    clipText.textContent = n ? 'clipped ' + n + '×' : 'no clips';
  };
  draw();
  if (typeof onFrame === 'function') onFrame(draw);
  return box;
}

// The MIDI monitor (the tracker above, MidiTracker): one line per channel that has sent
// anything — the notes held on it with their velocities, its pitch bend and pressure, each
// controller it has sent, its program, and what it announced (bend range, an MPE zone).
// What just moved lights up; a channel that has gone quiet fades. Under the lines, every
// message as text (fold open "messages"; a stream of one controller or bend is one line that
// counts up). MIDI clock shows its tempo. Under MPE each line is a finger: its channel, its
// note, its expression. The + menu's "MIDI in". Options: collapsed (false).
const MIDI_CSS = `
.mmon { width: 338px; max-width: 100%;   /* the columns to the end of one controller (slide): 22+64+80+66+66 + 4×10 */ font: 11px var(--font); color: var(--ink-2); }
.mmhead { display: flex; align-items: center; gap: 10px; margin: -2px 0 6px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
.mmhead .mmclock { color: var(--ink-2); }
.mmhead .mmclear { margin-left: auto; font: 11px var(--font); color: var(--ink-2); background: none; border: 1px solid var(--line-2); border-radius: 7px; padding: 1px 7px; cursor: pointer; }
.mmhead .mmclear:hover { color: var(--ink); border-color: var(--line-2); }
.mmempty { color: var(--ink-3); padding: 6px 0 4px; font-size: 12px; }
/* a fixed size, so playing never moves the panels around it: room for four held notes (one
   channel line each, as under MPE); more fall off the bottom */
.mmbody { height: 204px; overflow: hidden; }   /* 4 lines of 51px */
.mmon { contain: inline-size; }
.mmrow { display: grid; grid-template-columns: 22px 64px 80px 66px minmax(0, 1fr); column-gap: 10px; align-items: center; padding: 5px 0; border-top: 1px solid var(--line); transition: opacity 0.4s; }
.mmrow.idle { opacity: 0.45; }
.mmon.narrow .mmrow { grid-template-columns: 28px minmax(0, 1fr) 80px 66px; row-gap: 5px; }
.mmon.narrow .mmccs { grid-column: 2 / -1; }
.mmch { display: flex; align-items: center; gap: 5px; font: 600 12px var(--mono); color: var(--ink); font-variant-numeric: tabular-nums; }
.mmch i { width: 6px; height: 6px; border-radius: 50%; background: var(--line-2); flex: none; transition: background 0.3s; }
.mmch.live i { background: var(--accent); transition: none; }
.mmnotes { display: flex; flex-wrap: wrap; gap: 3px; min-height: 18px; align-items: center; }
.mmnotes .none { color: var(--ink-3); }
.mmnote { position: relative; display: inline-flex; align-items: baseline; gap: 3px; padding: 1px 5px 2px; border-radius: 4px; background: var(--raised-on, var(--raised)); color: var(--ink); font: 600 11px var(--mono); overflow: hidden; }
.mmnote small { font: 10px var(--mono); color: var(--ink-3); }
.mmnote::after { content: ''; position: absolute; left: 0; bottom: 0; height: 2px; width: calc(var(--v) * 100%); background: var(--accent); }
.mmm { display: grid; grid-template-columns: 1fr auto; row-gap: 2px; column-gap: 4px; min-width: 0; }
.mmm label { color: var(--ink-3); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mmm em { font: 10px var(--mono); font-style: normal; color: var(--ink-2); text-align: right; font-variant-numeric: tabular-nums; }
.mmm b { grid-column: 1 / 3; position: relative; height: 4px; border-radius: 2px; background: var(--raised); overflow: hidden; }
.mmm b i { position: absolute; top: 0; bottom: 0; left: 0; width: 0; border-radius: 2px; background: var(--ink-3); transition: background 0.4s; }
.mmm.bip b::before { content: ''; position: absolute; left: 50%; top: -1px; bottom: -1px; width: 1px; background: var(--line-2); }
.mmm.live b i { background: var(--accent); transition: none; }
.mmm.live em { color: var(--ink); }
.mmm.unseen { opacity: 0.35; }
.mmccs { display: flex; flex-wrap: wrap; gap: 5px 10px; align-items: center; min-width: 0; }
.mmccs .mmm { width: 66px; }
.mmtag { font: 11px var(--font); color: var(--ink-2); border: 1px solid var(--line-2); border-radius: 4px; padding: 0 5px; white-space: nowrap; }
.mmlog { margin-top: 6px; border-top: 1px solid var(--line); padding-top: 5px; }
.mmlog summary { display: flex; align-items: center; gap: 6px; cursor: pointer; color: var(--ink-3); list-style: none; -webkit-user-select: none; user-select: none; }
.mmlog summary:hover { color: var(--ink-2); }
.mmlog summary::-webkit-details-marker { display: none; }
.mmlog summary svg { width: 10px; height: 10px; flex: none; transform: rotate(-90deg); transition: transform 0.15s cubic-bezier(0.16, 1, 0.3, 1); }
.mmlog[open] summary svg { transform: none; }
.mmlines { max-height: 180px; overflow-y: auto; margin-top: 4px; font: 11px/1.55 var(--mono); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: pre; }
.mmlines .n { color: var(--ink-3); }
.mmlines .fresh { color: var(--ink); }
.mmrow.gone { opacity: 0; }
.mmsparks { grid-column: 1 / -1; position: relative; display: flex; flex-direction: column; gap: 2px; margin-top: 5px; }
.mmsparks:empty { display: none; }
/* a held note's line: each sparkline right under the bar it follows (bend, pressure, slide),
   as wide as it, placed by _placeLanes from where those bars are; the bar's number is the
   latest value. The note's name, under the notes, only when the channel holds several. */
.mmsp { position: relative; height: 16px; font: 10px var(--mono); color: var(--ink-2); font-variant-numeric: tabular-nums; transition: opacity 0.4s; }
.mmsp.up { opacity: 0.4; }
.mmsp > b { position: absolute; top: 1px; font: 600 11px var(--mono); color: var(--ink); }
.mmsp > span { position: absolute; top: 0; display: flex; align-items: center; height: 16px; }
.mmsp > b { display: none; }
.mmsparks.several .mmsp > b { display: block; }
.mmsp > span.unseen { opacity: 0.35; }   /* a name only when the channel holds more than one note */
.mmsp svg { width: 100%; height: 14px; overflow: visible; }
.mmsp polyline { fill: none; stroke: var(--accent); stroke-width: 1.25; stroke-linejoin: round; stroke-linecap: round; }
.mmsp line { stroke: var(--line-2); stroke-width: 1; }
@media (prefers-reduced-motion: reduce) { .mmrow, .mmsp, .mmch i, .mmm b i, .mmlog summary svg { transition: none; } }
`;
const CC_NAMES = { 0: 'bank', 1: 'mod wheel', 2: 'breath', 4: 'foot', 5: 'glide time', 7: 'volume', 10: 'pan', 11: 'expression',
  32: 'bank LSB', 64: 'sustain', 65: 'glide', 66: 'sostenuto', 67: 'soft', 71: 'resonance', 74: 'slide', 120: 'sound off', 121: 'reset all',
  123: 'notes off', 6: 'data', 38: 'data LSB', 100: 'RPN LSB', 101: 'RPN MSB', 98: 'NRPN LSB', 99: 'NRPN MSB' };
const CC_SHORT = { 1: 'mod', 2: 'breath', 4: 'foot', 7: 'volume', 10: 'pan', 11: 'expr', 64: 'sustain', 65: 'glide', 74: 'slide' };   // a meter's label (the tooltip says the rest)
class MidiMonitor {
  constructor(parent, opts) {
    uiStyle('midi-css', MIDI_CSS);
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    this.el = el;
    this.v = __probes.subarray(MIDI_OFFSET, MIDI_OFFSET + MIDI_SLOTS);
    const box = this.box = el('div', 'mmon');
    const head = el('div', 'mmhead');
    this.rateEl = el('span', 'mmrate'); this.clockEl = el('span', 'mmclock');
    const clear = el('button', 'mmclear', 'clear'); clear.title = 'Forget what has been seen so far';
    clear.addEventListener('click', () => this.clear());
    head.append(this.rateEl, this.clockEl, clear);
    this.emptyEl = el('div', 'mmempty', 'Nothing yet. Play your controller, or the keyboard.');
    this.rowsEl = el('div', 'mmrows');
    const log = this.logEl = el('details', 'mmlog');
    const sum = el('summary', null, 'messages'), chev = svgEl('svg', { viewBox: '0 0 10 10' });   // the sections' chevron
    chev.appendChild(svgEl('path', { d: 'M2 3.5l3 3 3-3', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    sum.prepend(chev); log.appendChild(sum);
    this.linesEl = el('div', 'mmlines'); log.appendChild(this.linesEl);
    const body = el('div', 'mmbody'); body.append(this.emptyEl, this.rowsEl);
    box.append(head, body, log);
    parent.appendChild(box);
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => box.classList.toggle('narrow', box.clientWidth < 330)).observe(box);
    this.kv = __probes.subarray(KEYBOARD_OFFSET, KEYBOARD_OFFSET + KEYBOARD_SLOTS);   // per note: velocity, pressure, slide, bend (the keyboard's tracker)
    this.sparks = opts && opts.sparklines === false ? null : new Map();   // note → its recent bend, pressure, slide
    this.rows = []; this.lines = []; this.rateCount = 0; this.rateAt = performance.now(); this.lastTicks = this.v[MIDI_AT.ticks]; this.tickAt = 0;
    this.clear(true);
  }
  // Start over: no lines, an empty log; a controller's value seen before shows again only once it changes.
  clear(first) {
    const v = this.v, A = MIDI_AT;
    for (const r of this.rows) if (r) r.el.remove();
    this.rows = new Array(17).fill(null);
    if (this.sparks) this.sparks.clear();
    this.seenCount = v[A.count];
    this.chanCount = []; this.ccBase = new Float32Array(16 * 128);
    for (let ch = 1; ch <= 16; ch++) this.chanCount[ch] = v[A.chan + (ch - 1) * 8];
    if (!first) this.ccBase.set(v.subarray(A.cc, A.cc + 16 * 128));
    this.lines = []; this.linesEl.textContent = '';
    if (first) for (let ch = 1; ch <= 16; ch++) {   // what is already known shows at once
      const c = A.chan + (ch - 1) * 8;
      if (v[c + 7] || v[c + 6] || v[c + 2] || v[c + 3] || v[c + 4] || v[c + 5] || this._anyCC(ch)) this._row(ch);
    }
    this.emptyEl.style.display = this.rows.some(Boolean) ? 'none' : '';
  }
  _anyCC(ch) { const v = this.v, o = MIDI_AT.cc + (ch - 1) * 128; for (let i = 0; i < 128; i++) if (v[o + i] !== this.ccBase[(ch - 1) * 128 + i]) return true; return false; }
  _meter(label, bip, title) {
    const el = this.el, m = el('span', 'mmm' + (bip ? ' bip' : '')), b = el('b');
    m.append(el('label', null, label), el('em'), b); b.appendChild(el('i'));
    if (title) m.title = title;
    return { el: m, em: m.querySelector('em'), bar: b.firstChild, last: NaN, at: 0 };
  }
  _row(ch) {
    const el = this.el, r = { ch, el: el('div', 'mmrow'), ccs: [], at: performance.now(), notesKey: null };
    r.chEl = el('span', 'mmch'); r.chEl.append(el('i'), document.createTextNode(String(ch))); r.chEl.title = 'channel ' + ch;
    r.notes = el('span', 'mmnotes');
    r.bend = this._meter('bend', true, 'pitch bend'); r.press = this._meter('pressure', false, 'channel pressure (aftertouch)');
    r.ccEl = el('span', 'mmccs'); r.tags = el('span'); r.tags.style.display = 'contents'; r.tagKey = '';
    r.sparks = el('div', 'mmsparks');
    r.el.append(r.chEl, r.notes, r.bend.el, r.press.el, r.ccEl, r.sparks);
    r.ccEl.appendChild(r.tags);
    const next = this.rows.slice(ch + 1).find(Boolean);
    this.rowsEl.insertBefore(r.el, next ? next.el : null);
    this.rows[ch] = r;
    this.emptyEl.style.display = 'none';
    return r;
  }
  _set(m, value, frac, text, now, bip) {   // a meter: lit for half a second after it moves
    if (value !== m.last) { if (m.last === m.last) m.at = now; m.last = value; m.em.textContent = text;
      if (bip) { m.bar.style.left = (50 + Math.min(0, frac) * 50) + '%'; m.bar.style.width = (Math.abs(frac) * 50) + '%'; }
      else m.bar.style.width = (frac * 100) + '%'; }
    m.el.classList.toggle('live', now - m.at < 500);
  }
  static noteName(n) { return ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][n % 12] + (Math.floor(n / 12) - 2); }   // C3 = 60, as the keyboard labels it
  draw() {
    const v = this.v, A = MIDI_AT, now = performance.now();
    // the log first: what arrived since the last frame
    const count = v[A.count], fresh = (count - this.seenCount + MIDI_WRAP) % MIDI_WRAP;
    if (fresh) {
      this.rateCount += fresh;
      if (fresh > 64) this._line(null, 0, 0, fresh - 64);
      for (let k = Math.max(0, fresh - 64); k < fresh; k++) {
        const i = A.log + ((this.seenCount + k) % 64) * 3;
        this._line(v[i], v[i + 1], v[i + 2]);
      }
      this.seenCount = count;
      this._renderLines();
    }
    if (now - this.rateAt >= 1000) { this.rateEl.textContent = this.rateCount ? Math.round(this.rateCount * 1000 / (now - this.rateAt)) + ' messages/s' : 'quiet'; this.rateCount = 0; this.rateAt = now; }
    const ticks = v[A.ticks];
    if (ticks !== this.lastTicks) { this.lastTicks = ticks; this.tickAt = now; }
    const running = now - this.tickAt < 500;
    this.clockEl.textContent = v[A.bpm] && this.tickAt ? 'clock ' + (running ? v[A.bpm].toFixed(1) + ' bpm' : 'stopped') + (v[A.transport] === 1 ? ' · ▶' : v[A.transport] === 2 ? ' · ■' : '') : '';
    for (let ch = 1; ch <= 16; ch++) {
      const c = A.chan + (ch - 1) * 8;
      let r = this.rows[ch];
      const moved = v[c] !== this.chanCount[ch];
      if (moved) this.chanCount[ch] = v[c];
      if (!r) { if (!moved) continue; r = this._row(ch); }
      if (moved) r.at = now;
      // A channel with nothing held goes soon after it falls quiet: faint after 0.8 s, gone at
      // 1.8 s (an MPE controller gives every note a channel, so rows would pile up). Anything
      // new on the channel brings it back.
      if (!v[c + 7] && !this._sparking(r) && now - r.at > 1800) { r.el.remove(); this.rows[ch] = null; continue; }
      r.chEl.classList.toggle('live', now - r.at < 150);
      r.el.classList.toggle('idle', !v[c + 7] && now - r.at > 800);
      r.el.classList.toggle('gone', !v[c + 7] && now - r.at > 1400);
      // notes
      let key = '';
      for (let n = 0; n < 128; n++) if (v[A.noteCh + n] === ch) key += n + ':' + v[A.noteVel + n] + ' ';
      if (key !== r.notesKey) {
        r.notesKey = key; r.notes.textContent = '';
        if (!key) r.notes.appendChild(this.el('span', 'none', '—'));
        for (const part of key.trim().split(' ')) if (part) {
          const [n, vel] = part.split(':').map(Number);
          const chip = this.el('span', 'mmnote', MidiMonitor.noteName(n)); chip.appendChild(this.el('small', null, String(vel)));
          chip.style.setProperty('--v', (vel / 127).toFixed(3)); chip.title = 'note ' + n + ', velocity ' + vel;
          r.notes.appendChild(chip);
        }
      }
      if (this.sparks) this._drawSparks(r, ch, now);
      // bend: in semitones once the channel has said its range (RPN 0), else the raw value
      // bend in semitones: by the range the channel announced (RPN 0); else as the keyboard
      // tracker reads it for a note held on the channel (±48 under MPE); else a wheel's ±2.
      // The raw 14-bit value is in the tooltip.
      const announced = v[c + 4] - 1, bend = v[c + 1];
      let semis = announced >= 0 ? bend / 8192 * announced : NaN, basis = announced >= 0 ? 'announced ±' + announced : '';
      if (semis !== semis) for (let n = 0; n < 128; n++) if (v[A.noteCh + n] === ch) { semis = this.kv[4 * n + 3]; basis = 'as the keyboard reads it'; break; }
      if (semis !== semis) { semis = bend / 8192 * 2; basis = 'assuming ±2: no range announced'; }
      this._set(r.bend, bend, bend / 8192, (semis > 0.004 ? '+' : semis < -0.004 ? '\u2212' : '') + Math.abs(semis).toFixed(2), now, true);
      const tip = 'pitch bend in semitones (' + basis + '); raw ' + (bend > 0 ? '+' : '') + bend + ' of \u00b18192';
      if (r.bend.el.title !== tip) r.bend.el.title = tip;
      r.bend.el.classList.toggle('unseen', !v[c + 6]);
      const p = v[c + 2] - 1;
      this._set(r.press, p, Math.max(0, p) / 127, p >= 0 ? String(p) : '–', now);
      r.press.el.classList.toggle('unseen', p < 0);
      // controllers, in the order they first moved
      const o = A.cc + (ch - 1) * 128;
      for (let i = 0; i < 128; i++) {
        const x = v[o + i];
        if (!x || (!r.ccs[i] && x === this.ccBase[(ch - 1) * 128 + i]) || (i >= 98 && i <= 101) || i === 6 || i === 38) continue;   // RPN plumbing shows as tags
        if (!r.ccs[i]) { r.ccs[i] = this._meter(CC_SHORT[i] || 'cc ' + i, false, 'controller ' + i + (CC_NAMES[i] ? ' (' + CC_NAMES[i] + ')' : '')); r.ccEl.insertBefore(r.ccs[i].el, r.tags); }
        this._set(r.ccs[i], x, (x - 1) / 127, String(x - 1), now);
      }
      // what the channel announced
      const tagKey = v[c + 3] + ',' + v[c + 4] + ',' + v[c + 5];
      if (tagKey !== r.tagKey) {
        r.tagKey = tagKey; r.tags.textContent = '';
        const tag = (t, title) => { const e = this.el('span', 'mmtag', t); e.title = title; r.tags.appendChild(e); };
        if (v[c + 3]) tag('program ' + (v[c + 3] - 1), 'program change');
        if (v[c + 4]) tag('bend ±' + (v[c + 4] - 1), 'pitch bend range in semitones, announced with RPN 0');
        if (v[c + 5]) tag(v[c + 5] - 1 ? 'MPE ' + (ch === 16 ? 'upper' : 'lower') + ' zone · ' + (v[c + 5] - 1) + ' channels' : 'MPE zone off', 'MPE configuration (RPN 6), sent on the zone’s master channel');
      }
    }
    const any = this.rows.some(Boolean);
    if (!any && this.seenCount) this.emptyEl.textContent = 'Nothing playing.';
    this.emptyEl.style.display = any ? 'none' : '';
  }
  // Sparklines: for each note held on the channel, the last two seconds of its bend, pressure
  // and slide (Tufte's word-sized graphs: no axes, the latest value as a dot and a number). A
  // released note's line stays, faint and still, for 1.5 s, then goes.
  _sparking(r) { for (const s of this.sparks ? this.sparks.values() : []) if (s.row === r) return true; return false; }
  // Where each lane goes: under the notes (the name), the bend bar, the pressure bar and the
  // slide bar (CC 74; where the first controller sits until slide has been seen). Measured
  // from the bars themselves, so it follows the wide and the narrow layout.
  _placeLanes(r) {
    const base = r.sparks.getBoundingClientRect().left;
    const at = (e) => { const b = e.getBoundingClientRect(); return [Math.round(b.left - base), Math.round(b.width)]; };
    const slide = r.ccs[74] ? r.ccs[74].el : null;
    const bend = at(r.bend.el), press = at(r.press.el), name = at(r.notes);
    const sl = slide ? at(slide) : [Math.round(r.ccEl.getBoundingClientRect().left - base), press[1]];
    if (sl[0] < name[0] + 36 && sl[0] + sl[1] > name[0]) name[0] = 0;   // narrow: slide sits under the notes, so the name goes under the channel
    const key = [name, bend, press, sl].join('|');
    if (key === r.laneKey) return;
    r.laneKey = key;
    for (const s of this.sparks.values()) if (s.row === r) {
      s.el.firstChild.style.left = name[0] + 'px';
      [bend, press, sl].forEach(([x, w], k) => { s.lanes[k].el.style.left = x + 'px'; s.lanes[k].el.style.width = w + 'px'; });
    }
  }
  _drawSparks(r, ch, now) {
    const kv = this.kv, A = MIDI_AT, v = this.v, SPAN = 2000, W = 64, H = 14;   // the last 2 s, by the clock (a host may throttle frames)
    for (let n = 0; n < 128; n++) {
      const held = v[A.noteCh + n] === ch && kv[4 * n] > 0;
      let s = this.sparks.get(n);
      if (held && (!s || s.upAt)) {   // a new note (or the same key again): a fresh line
        if (s) s.el.remove();
        s = { row: r, t: [], h: [[], [], []], upAt: 0, peak: 2, el: this.el('div', 'mmsp') };
        const name = this.el('b', null, MidiMonitor.noteName(n)); name.title = 'note ' + n;
        s.el.appendChild(name);
        // One sparkline and its latest value per lane, each under the channel's bar for the
        // same thing (bend, pressure, slide): the bar's label names the line, so none is repeated.
        s.lanes = [['pitch bend of the note, in semitones', true], ['pressure of the note, 0–127', false], ['slide (CC 74) of the note, 0–127', false]].map(([title, bip]) => {
          const lane = this.el('span'); lane.title = title;
          const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none' });
          if (bip) svg.appendChild(svgEl('line', { x1: 0, x2: W, y1: H / 2, y2: H / 2 }));
          const poly = svgEl('polyline', { points: '' });
          svg.appendChild(poly);
          lane.appendChild(svg); s.el.appendChild(lane);
          return { bip, poly, el: lane };
        });
        r.sparks.appendChild(s.el);
        this.sparks.set(n, s);
        r.laneKey = '';   // place the new line's lanes
      }
      if (!s) continue;
      if (s.row !== r) { if (!held) continue; }
      if (held) {   // sample this frame: bend (semitones), pressure, slide
        s.t.push(now); s.h[0].push(kv[4 * n + 3]); s.h[1].push(kv[4 * n + 1]); s.h[2].push(kv[4 * n + 2]);
        while (s.t.length > 2 && now - s.t[1] > SPAN) { s.t.shift(); for (const a of s.h) a.shift(); }
        s.peak = Math.max(s.peak, Math.abs(kv[4 * n + 3]));
      } else if (!s.upAt) { s.upAt = now; s.el.classList.add('up'); }
      if (s.upAt && now - s.upAt > 1500) { s.el.remove(); this.sparks.delete(n); continue; }
      if (s.upAt) continue;   // still: nothing new to draw
      for (let k = 0; k < 3; k++) {
        const L = s.lanes[k], pts = [];
        const y = (x) => L.bip ? H / 2 - x / s.peak * (H / 2 - 1) : H - 0.5 - Math.max(0, Math.min(1, x)) * (H - 1.5);
        const h = s.h[k];
        for (let i = 0; i < h.length; i++) pts.push(Math.max(0, W - (now - s.t[i]) / SPAN * W).toFixed(1) + ',' + y(h[i]).toFixed(1));
        L.poly.setAttribute('points', pts.join(' '));
      }
    }
    if (r.sparks.firstChild) {
      r.sparks.classList.toggle('several', r.sparks.children.length > 1);
      // a lane whose bar hasn't seen its message yet (no pressure, no slide) is as faint as the bar
      const unseen = [r.bend.el.classList.contains('unseen'), r.press.el.classList.contains('unseen'), !r.ccs[74]];
      for (const s of this.sparks.values()) if (s.row === r) s.lanes.forEach((L, k) => L.el.classList.toggle('unseen', unseen[k]));
      this._placeLanes(r);
    }
  }
  // One log line; a run of the same continuous message (bend, pressure, one controller) is one line that counts.
  _line(st, d1, d2, skipped) {
    const L = this.lines;
    if (skipped) { L.unshift({ text: '… ' + skipped + ' more', n: 0 }); return; }
    const t = st & 0xf0, ch = (st & 15) + 1, nn = (n) => MidiMonitor.noteName(n) + ' (' + n + ')';
    let what, val = '', key = null;
    switch (t) {
      case 0x90: what = 'note on'; val = nn(d1) + '  vel ' + d2; break;
      case 0x80: what = 'note off'; val = nn(d1) + (d2 ? '  vel ' + d2 : ''); break;
      case 0xA0: what = 'poly pressure'; val = nn(d1) + '  ' + d2; key = st + ':' + d1; break;
      case 0xB0: what = 'cc ' + d1 + (CC_NAMES[d1] ? ' ' + CC_NAMES[d1] : ''); val = String(d2); key = st + ':' + d1; break;
      case 0xC0: what = 'program'; val = String(d1); break;
      case 0xD0: what = 'pressure'; val = String(d1); key = st; break;
      case 0xE0: { const b = (d2 << 7 | d1) - 8192; what = 'bend'; val = (b > 0 ? '+' : '') + b; key = st; break; }
      default: what = { 0xFA: 'start', 0xFB: 'continue', 0xFC: 'stop', 0xFE: 'active sensing', 0xFF: 'reset' }[st] || 'system ' + st.toString(16);
    }
    const prefix = t < 0xF0 ? 'ch ' + String(ch).padEnd(3) : '      ';
    const text = prefix + what.padEnd(19) + val;
    if (key != null && L.length && L[0].key === key) { L[0].text = text; L[0].n++; L[0].fresh = true; return; }
    L.unshift({ text, key, n: 1, fresh: true });
    if (L.length > 60) L.length = 60;
  }
  _renderLines() {
    if (!this.logEl.open) return;   // folded: kept, drawn when opened
    const box = this.linesEl; box.textContent = '';
    for (const l of this.lines) {
      const d = this.el('div', l.fresh ? 'fresh' : null, l.text);
      if (l.n > 1) d.appendChild(this.el('span', 'n', '  ×' + l.n));
      box.appendChild(d); l.fresh = false;
    }
  }
}
function addMidiMonitor(root, opts) {
  const body = addSection(root, 'midi', 'MIDI in', opts && opts.collapsed);
  const mon = new MidiMonitor(body, opts);
  mon.logEl.addEventListener('toggle', () => mon._renderLines());
  if (typeof onFrame === 'function') onFrame(() => mon.draw());
  return mon;
}

// ─── panels: what the window can show ────────────────────────────────────
// A panel is a part of the patch's window that the user can add or take away with the +
// in the window's corner (remembered per patch). The library registers its own below; a
// patch can register more at the top level (per compile, like scopes):
//   uiPanel('voices', { title: 'Voices', about: 'which voice plays which note', show(root) { … } });
// show(root) builds it, usually in an addSection keyed like the panel. byDefault: part of
// the window of a patch that has no ui() — true, or a function of what the patch is
// ({ midi }: it has an onMidi). available() (optional): whether it has anything to show now;
// unavailable: what to do about it. So a patch without ui() shows everything that applies to
// it: its knobs, its scopes, a keyboard if it plays MIDI, the output level. A patch's own
// ui() gets none of them until the user adds them; a panel its code already shows (an
// addKeyboardWidget(root) in ui()) is listed as the patch's.
let panelList = [], panelStamp = -1;
// This compile's registered panels: the library's, then any the patch added with uiPanel().
function uiPanels() {
  if (panelStamp !== RT.compileCount) { panelStamp = RT.compileCount; panelList = LIBRARY_PANELS.slice(); }
  return panelList;
}
function uiPanel(key, opts) {
  const list = uiPanels(), p = Object.assign({ key: String(key), title: String(key), about: '' }, opts);
  if (typeof p.show !== 'function') throw new Error('uiPanel(' + JSON.stringify(p.key) + '): show(root) is missing');
  const i = list.findIndex((q) => q.key === p.key);
  if (i >= 0) list[i] = p; else list.push(p);
  return p;
}
// The library's own panels: knobs, scopes, keyboard, output, MIDI in (registered as uiPanel does).
const LIBRARY_PANELS = [
  { key: 'knobs', title: 'Knobs', about: 'every parameter', byDefault: true,
    available: () => (RT.params || []).length > 0, unavailable: 'none: the patch declares no param()', show: (root) => addKnobStrip(root) },
  { key: 'scopes', title: 'Scopes', about: 'the signals marked .scope() or .oscilloscope()', byDefault: true,
    available: () => scopes().length > 0, unavailable: 'none yet: add .scope() to a signal', show: (root) => addScopes(root) },
  { key: 'keyboard', title: 'Keyboard', about: 'play it; see the notes coming in', byDefault: (patch) => patch.midi !== false,
    show: (root) => addKeyboardWidget(root, { collapsed: false }) },   // open: a patch that plays MIDI should be playable at once (a short window folds it to fit)
  { key: 'output', title: 'Output', about: 'the level, and a light when it clips', byDefault: true, show: (root) => addOutputMeter(root) },
  { key: 'midi', title: 'MIDI in', about: 'what arrives, channel by channel, and as text', show: (root) => addMidiMonitor(root) },
];
// The registered panels in the window (the UI realm calls this after the patch's ui(), if
// any): with a ui(), the ones the user added; without, the defaults, less the ones the user
// took away, plus the ones added. patch: what the patch is ({ midi }), for byDefault.
// Returns the list the + menu shows.
let panelShowing = null;   // the panel being built: its sections get the take-away badge
// Shows the registered panels this window should have; returns the + menu's list (see above).
function addPanels(root, custom, patch) {
  const chosen = (typeof uiPanelChoice === 'function' && uiPanelChoice()) || {};
  const own = Array.from(root.querySelectorAll('.sect'));
  for (const s of own) s.dataset.own = '1';   // built by the patch's ui(): ranks as the patch's when fitting
  const inCode = new Set(own.map((s) => s.dataset.key));
  const menu = [];
  let removed = false;
  for (const p of uiPanels()) {
    const ok = !p.available || p.available(), fromCode = inCode.has(p.key);
    const byDefault = typeof p.byDefault === 'function' ? p.byDefault(patch || {}) : p.byDefault;
    const want = chosen[p.key] != null ? !!chosen[p.key] : !custom && !!byDefault;
    if (!want && chosen[p.key] === false) removed = true;
    const on = ok && want && !fromCode;
    if (on) { panelShowing = p.key; try { p.show(root); } finally { panelShowing = null; } }
    menu.push({ key: p.key, title: p.title, about: p.about, on: on || fromCode, fromCode, unavailable: ok ? '' : (p.unavailable || 'nothing to show yet') });
  }
  if (!custom && removed && !root.querySelector('.sect')) {   // all taken away: say where they went
    const n = document.createElement('div'); n.className = 'pempty'; n.textContent = 'No panels: the + in the corner adds them back.';
    uiStyle('section-css', SECTION_CSS); root.appendChild(n);
  }
  return menu;   // the page shows it from the + in the corner of the patch's UI
}

// ─── yours ───────────────────────────────────────────────────────────────
// Example: a helper every patch can use.
function noteName(midiNote) {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  return names[midiNote % 12] + (Math.floor(midiNote / 12) - 1);
}
