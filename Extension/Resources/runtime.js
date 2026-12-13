// runtime.js — the Universal Plug-In JavaScript runtime.
//
// Evaluated once per JS context, *before* your dsp.js. Everything here is a
// plain, writable global, so you can read it, override it, or paste it into
// your own code and change it. Nothing in the per-sample paths allocates.
//
// What it provides:
//   your hooks           process(inputs, outputs) per frame · onMidi(m) (a message object)
//                        · init(sampleRate) · reset() · or processBlock(...) for raw blocks
//   state                persists across ⌘S saves (cleared by ⇧⌘S / Restart)
//   param(name, opts)    declares a host-visible parameter; .value is smoothed per frame
//                        (the same name on the next save gives the same handle object)
//   input(c)             this frame's input sample on channel c, as a signal-like value
//   probe(name)          a number for the patch's UI: .value = x here, .value read in ui()
//   media(name)          an audio file from ~/Music/Universal Plug-In/media/ (decoded by the
//                        host; .ready, .channels[], .sampleRate, .frames, .onLoad(fn));
//                        media.files, media.onChange(fn), media.write(name, channels, opts)
//   mtof, ftom, dbToGain, gainToDb, clamp, lerp, TWO_PI
//   sampleRate, numInputs, numOutputs, maxFrames  the host's sample rate, the channels in
//                        and out, the longest block it will ask for (set before your code)
//   midiMessage(status, d1, d2, channel)  the object onMidi(m) receives, from the bytes
//   midiTransform(fn)    fn(m) → m (edited) or null (dropped), run on every message before
//                        the patch's onMidi, the synth and the keyboard see it (per compile)
//   (The MIDI constants (NOTE_ON, CC, PITCH_BEND…) and record helpers, Signal and the DSP classes built on it — Saw, Pulse, Tri, Sine, Phasor, Noise,
//   ADSR, Smoother, OnePole, SVF, Biquad, DCBlocker, Delay — and Voice/Synth live in
//   the library, ~/Music/Universal Plug-In/library/default.js, so you can change them.)
//   __rt                 internal: begin()/collect()/onHostReset() used by the host;
//                        __rt.frame (+1 per frame), __rt.afterProcess(outFrame) (called once
//                        per frame right after process(), with the frame it wrote) and __rt.signals (this compile's
//                        top-level signals) are what the library's signals use
//
'use strict';
(function (g) {

  // ─── core ────────────────────────────────────────────────────────────────
  // Persists across saves (⌘S); Restart (⇧⌘S) and switching patches empty it. Keep data here
  // (state.buf ??= new Float32Array(n)), not signals: the graph is rebuilt on every save.
  const state = {};

  // Per-frame scratch: one slot per channel, reused every frame.
  const inFrame = new Float32Array(g.numInputs || 0);
  const outFrame = new Float32Array(g.numOutputs || 0);
  let frameMode = true;        // false while a processBlock() patch runs (params unsmoothed)

  const rt = {
    compileCount: 0,
    hooks: null,
    // The frame counter: +1 per frame in the loop below, for the life of the context (a
    // processBlock() patch advances it itself; the library's Synth.processBlock does).
    frame: 0,
    // Called once per frame right after process(), if set: the library's signals use it to
    // compute whatever process() didn't read, so nothing falls out of step.
    afterProcess: null,
    // This compile's top-level signals (the library pushes them; emptied on every compile,
    // like the param handles, so a save never leaves the previous version's signals running).
    signals: [],
    // The MIDI stage. midiTransforms: this compile's midiTransform() functions, run on every
    // message in order (a transform returns the message, edited or not, or null to drop it).
    // midiObserver: set by the library (its keyboard tracker); sees what the patch will see.
    midiTransforms: [],
    midiObserver: null,
    midiIn(status, d1, d2) {
      let m = midiMessage(status, d1, d2);
      const ts = this.midiTransforms;
      for (let i = 0; i < ts.length && m; i++) m = ts[i](m);
      if (m && this.midiObserver) this.midiObserver(m);
      return m;
    },
    // This compile's param() handles in declaration (= slot) order, the same array for the
    // life of the context: what addKnobStrip() shows when it isn't given a list.
    get params() { return paramHandles; },
    begin() {
      this.compileCount++; paramCount = 0; paramHandles.length = 0; probeCount = 0; this.signals.length = 0; this.midiTransforms.length = 0;
      prevParams = thisParams; thisParams = new Map();   // handles by name: see param()
      // The library's Signal.collect() target. A compile stopped by the time limit inside it (a
      // Voice's constructor) runs no finally, so the next compile's top-level signals would go
      // into that list, never swept. (Found by name, like scopes() in keep(): any library version.
      // The try: a library that threw before its declaration leaves the name uninitialized.)
      try { if (typeof signalCollector !== 'undefined') signalCollector = null; } catch (e) {}
    },
    // Before begin(): remembers the version that runs. Calling the result after a failed compile
    // puts back what begin(), collect() and param() changed, so that version goes on as it was.
    // (compileCount stays: the next compile needs a number of its own.)
    keep() {
      const lists = [paramHandles, this.signals, this.midiTransforms].map(l => [l, l.slice()]);
      const fields = paramHandles.map(p => [p, Object.assign({}, p)]);
      const hooks = this.hooks, mode = frameMode, params = paramCount, probes = probeCount;
      const prev = prevParams, byName = new Map(thisParams);
      // The library's list of scopes: it starts a new one at the first scopes() of a compile, so it
      // is asked for again afterwards. (Found by name: that works for every version of the library.)
      const scopes = () => { try { const l = g.scopes(); return Array.isArray(l) ? l : []; } catch (e) { return []; } };
      const watched = scopes().slice();
      const put = (l, was) => { l.length = 0; for (const x of was) l.push(x); };
      return () => {
        for (const [l, was] of lists) put(l, was);
        for (const [p, was] of fields) Object.assign(p, was);
        this.hooks = hooks; frameMode = mode; paramCount = params; probeCount = probes;
        prevParams = prev; thisParams = byName;
        // Last and on its own: a library's list may refuse it (frozen), and the rest is back by then.
        try { put(scopes(), watched); } catch (e) {}
      };
    },

    // The user's hooks, as found by the wrapper. Returns what the engine calls:
    // { init, process(inputs, outputs, frames, midi, midiCount), reset }.
    //   process(inputs, outputs)         per frame (the normal way)
    //   processBlock(inputs, outputs, frames, midi, midiCount)   the raw block API
    //   onMidi(m)                        called at the event's exact frame with the message parsed
    collect(h) {
      if (h.process && h.processBlock) throw new Error('define process() or processBlock(), not both');
      if (h.onMidi && h.onMidi.length > 1) throw new Error('onMidi(m) takes one argument now: the message — m.type ("noteOn", "noteOff", "cc", "pitchBend", …), m.channel, m.note, m.velocity, m.cc, m.value, m.bend, … and the bytes as m.status, m.d1, m.d2');
      let block;
      if (h.processBlock) {
        if (h.onMidi) throw new Error('onMidi() goes with process(); with processBlock() read the midi records yourself');
        frameMode = false;
        block = h.processBlock;
      } else {
        const user = h.process;
        if (!user) throw new Error('define a global function process(inputs, outputs)');
        const onMidi = h.onMidi || null;
        frameMode = true;
        // The loop: MIDI at its frame, smoothed params, then one frame of audio.
        block = function (inputs, outputs, frames, midi, midiCount) {
          const nIn = inputs.length, nOut = outputs.length;
          let e = 0;
          for (let i = 0; i < frames; i++) {
            while (e < midiCount) {
              const o = e * 8;
              if ((midi[o] | (midi[o + 1] << 8)) > i) break;
              { const m = rt.midiIn(midi[o + 3], midi[o + 4], midi[o + 5]); if (m && onMidi) onMidi(m); }
              e++;
            }
            advanceParams();
            rt.frame++;
            for (let c = 0; c < nIn; c++) inFrame[c] = inputs[c][i];
            for (let c = 0; c < nOut; c++) outFrame[c] = 0;
            user(inFrame, outFrame);
            const after = rt.afterProcess;
            if (after) after(outFrame);
            for (let c = 0; c < nOut; c++) outputs[c][i] = outFrame[c];
          }
          while (e < midiCount) {
            const o = e * 8;
            { const m = rt.midiIn(midi[o + 3], midi[o + 4], midi[o + 5]); if (m && onMidi) onMidi(m); }
            e++;
          }
        };
      }
      const hooks = { init: h.init, process: block, reset: h.reset };
      this.hooks = hooks;
      return hooks;
    },
    // Host reset (transport stop, AUAudioUnit reset): the user's reset(), if any.
    onHostReset() {
      if (this.hooks && typeof this.hooks.reset === 'function') this.hooks.reset();
    }
  };

  // ─── parameters ──────────────────────────────────────────────────────────
  // The host provides `__params` (a Float32Array over its value slots, host-owned,
  // automatable) and `__declareParam(...)`. Declaration order = slot index; the
  // counter restarts every compile, so the same code always maps the same way.
  //
  //   const cutoff = param("Cutoff", { min: 40, max: 12000, default: 800, unit: "Hz", curve: "log" });
  //   const mode   = param("Mode",   { choices: ["LP", "HP", "BP"] });
  //   ... cutoff.value   the value to use (smoothed a little, updated every frame)
  //       cutoff.target  the host's value, unsmoothed
  //
  // Options: min (0), max (1), default (min), unit ("Hz", "dB", "%", "s", "ms", …),
  // curve ("log" for frequency-like ranges; min must be > 0), step (snap; 1 for
  // integers), choices (array of labels → integer index), smooth (ms, default 10;
  // 0 = none). Stepped and choice parameters never smooth.
  const MAX_PARAMS = typeof g.__params !== 'undefined' ? g.__params.length : 64;
  let paramCount = 0;
  const paramHandles = [];     // this compile's handles, advanced once per frame
  // The same name is the same handle: a Param declared with a name the previous compile
  // also declared is that compile's object, re-initialized — so a signal kept in `state`
  // across saves (new SVF(osc, cutoff, reso)) keeps following the knob. Two params with
  // one name in a compile still get distinct handles (the match is consumed).
  let prevParams = new Map(), thisParams = new Map();

  // What param(name, opts) returns: .value (smoothed every frame), .target (the host's value,
  // unsmoothed), .name, .min, .max, .default, .unit; chainable like a signal (cutoff.lpf…).
  class Param {
    constructor(index, name, o) { this._z = NaN; this._init(index, name, o); }
    _init(index, name, o) {
      this.index = index; this.name = name;
      this.min = o.min; this.max = o.max; this.default = o.default;
      this.unit = o.unit; this.step = o.step; this.curve = o.curve; this.choices = o.choices;
      const ms = o.smooth == null ? 10 : o.smooth;
      this._a = ms <= 0 ? 1 : 1 - Math.exp(-1000 / (ms * g.sampleRate));
    }
    _raw() { return g.__params[this.index]; }
    // The host's value: snapped to step, not smoothed.
    get target() {
      const v = this._raw();
      if (this.step > 0) return clamp(this.min + Math.round((v - this.min) / this.step) * this.step, this.min, this.max);
      return v;
    }
    // The value to use in process(): smoothed toward the target, advanced by the
    // runtime once per frame so it can never fall out of step. In processBlock()
    // patches it is simply the target.
    get value() {
      if (this.step > 0 || !frameMode) return this.target;
      if (this._z !== this._z) this._z = this.target;
      return this._z;
    }
    _advance() {
      if (this.step > 0) return;
      const t = this._raw();
      if (this._z !== this._z) this._z = t;       // first frame: jump, don't glide
      else this._z += (t - this._z) * this._a;
    }
    get normalized() {
      const v = this._raw();
      if (this.curve === 'log') return Math.log(v / this.min) / Math.log(this.max / this.min);
      return (v - this.min) / (this.max - this.min);
    }
    // For choices: the selected label.
    get label() { return this.choices ? this.choices[Math.round(this._raw())] : undefined; }
  }

  function advanceParams() {
    for (let i = 0; i < paramHandles.length; i++) paramHandles[i]._advance();
  }

  function param(name, opts) {
    const o = Object.assign({}, opts || {});
    if (typeof name !== 'string' || !name) throw new Error('param(): name must be a non-empty string');
    if (paramCount >= MAX_PARAMS) throw new Error('param(): too many parameters (max ' + MAX_PARAMS + ')');
    if (Array.isArray(o.choices)) {
      if (o.choices.length < 2) throw new Error("param('" + name + "'): choices needs at least two labels");
      o.min = 0; o.max = o.choices.length - 1; o.step = 1;
      if (typeof o.default === 'string') o.default = Math.max(0, o.choices.indexOf(o.default));
    } else {
      o.choices = null;
    }
    if (o.min == null) o.min = 0;
    if (o.max == null) o.max = 1;
    if (!(o.min < o.max)) throw new Error("param('" + name + "'): min must be less than max");
    if (o.default == null) o.default = o.min;
    o.default = clamp(o.default, o.min, o.max);
    o.step = o.step > 0 ? o.step : 0;
    o.unit = typeof o.unit === 'string' ? o.unit : '';
    if (o.curve === 'log' && o.min <= 0) throw new Error("param('" + name + "'): a log curve needs min > 0");
    o.curve = o.curve === 'log' ? 'log' : 'linear';
    const index = paramCount++;
    if (typeof g.__declareParam === 'function') {
      g.__declareParam(index, name, o.min, o.max, o.default, o.unit, o.curve === 'log' ? 1 : 0, o.step,
                       o.choices ? o.choices.join('\u001f') : '');
    }
    let p = prevParams.get(name);
    if (p) { prevParams.delete(name); p._init(index, name, o); }   // the previous compile's handle, kept (smoothing continues)
    else p = new Param(index, name, o);
    thisParams.set(name, p);
    paramHandles.push(p);
    return p;
  }

  // ─── audio input as a value ──────────────────────────────────────────────
  // const inL = input(0);  ... inL.value is this frame's sample on channel 0 (0 if there is
  // no such channel). It is read like a signal and chains like one (inL.delay(time)), so an
  // effect can be written as a graph. For process() patches; processBlock() reads its arrays.
  const inputHandles = [];
  // What input(c) returns: .value is this frame's input sample on channel c; chainable like a
  // signal (input(0).lpf(800)).
  class Input {
    constructor(c) { this.channel = c; this.name = 'input ' + c; }
    get value() { const v = inFrame[this.channel]; return v === undefined ? 0 : v; }
  }
  function input(c) {
    const i = c == null ? 0 : Math.max(0, Math.floor(c));
    return inputHandles[i] || (inputHandles[i] = new Input(i));
  }

  // ─── probes: numbers for the UI ──────────────────────────────────────────
  // const pos = probe("env");  ... in process(): pos.value = env.value;
  // The same line in the UI realm gives a handle whose .value is the latest
  // number (≈60 Hz). probe("name", n) takes n consecutive slots: .values is a
  // Float32Array view over them (zero-copy, both realms) — a shared array with
  // a name. Declaration order = slot, like param(); declare at top level, where
  // both realms see the same order. 65536 slots in all — enough for a waveform overview,
  // or a short recording both realms can see (the wavetable example records into one).
  const MAX_PROBES = typeof g.__probes !== 'undefined' ? g.__probes.length : 65536;
  let probeCount = 0;
  // What probe(name, n) returns: .value (slot 0) and .values (all n), written on the audio
  // side and read in ui().
  class Probe {
    constructor(index, name, length) {
      this.index = index; this.name = name; this.length = length;
      this.values = g.__probes.subarray(index, index + length);
    }
    get value() { return g.__probes[this.index]; }
    set value(v) { g.__probes[this.index] = v; }
  }
  function probe(name, length) {
    const n = length == null ? 1 : Math.max(1, Math.floor(length));
    if (probeCount + n > MAX_PROBES) throw new Error('probe(): too many probe slots (max ' + MAX_PROBES + ')');
    const p = new Probe(probeCount, String(name), n);
    probeCount += n;
    return p;
  }

  // ─── media: audio files in ~/Music/Universal Plug-In/media/ ─────────────
  //   const table = media("basic-shapes.wav");         // asks the host to decode it
  //   ... if (table.ready) table.channels[0][i]          // Float32Array per channel
  //   table.onLoad(fn)      fn(table) once it is there (and again if the file changes)
  //   media.files           the folder's file names, kept current; media.onChange(fn)
  //   media.write("take.wav", [left, right], { sampleRate })   a 32-bit float WAV
  // Handles are kept by name across saves (a save never re-reads a file); a missing
  // or undecodable file leaves .ready false with .error set and logs the error.
  // The same calls work in the UI realm, which gets its own copy of the data.
  const mediaHandles = new Map();
  const mediaListeners = [];
  // What media(name) returns: .ready, .channels (Float32Arrays), .sampleRate, .frames, .error,
  // .onLoad(fn).
  class Media {
    constructor(name) {
      this.name = name; this.ready = false; this.channels = []; this.frames = 0; this.sampleRate = 0; this.error = '';
      this._onLoad = [];
    }
    onLoad(fn) { this._onLoad.push(fn); if (this.ready) fn(this); return this; }
  }
  function media(name) {
    if (typeof name !== 'string' || !name || name.indexOf('/') >= 0 || name.indexOf('..') >= 0) throw new Error('media(): pass a file name in media/, like "table.wav"');
    let h = mediaHandles.get(name);
    if (!h) { h = new Media(name); mediaHandles.set(name, h); h._refusedIn = -1; ask(h); }
    // Refused (the host had too many names waiting): asked again by the next compile that wants it.
    else if (h._refusedIn >= 0 && h._refusedIn !== rt.compileCount) ask(h);
    return h;
  }
  // A host whose __mediaRequest returns false didn't take the name (the Windows engine, at 1024 waiting).
  function ask(h) {
    if (typeof g.__mediaRequest !== 'function') return;
    if (g.__mediaRequest(h.name) !== false) {
      if (h._refusedIn >= 0) h.error = '';
      h._refusedIn = -1;
      return;
    }
    if (h._refusedIn < 0) {
      h.error = 'too many files asked for at once: asked again at the next save';
      g.log('media/' + h.name + ': ' + h.error);
    }
    h._refusedIn = rt.compileCount;
  }
  media.files = [];
  media.onChange = function (fn) { mediaListeners.push(fn); };
  media.write = function (name, channels, opts) {
    if (typeof name !== 'string' || !name || name.indexOf('/') >= 0 || name.indexOf('..') >= 0) throw new Error('media.write(): pass a file name, like "take.wav"');
    if (!Array.isArray(channels) || !channels.length) throw new Error('media.write(): pass an array of Float32Arrays, one per channel');
    const sr = opts && opts.sampleRate > 0 ? opts.sampleRate : g.sampleRate;
    if (typeof g.__mediaWrite === 'function') g.__mediaWrite(name, channels, sr);
  };
  rt.deliverMedia = function (name, channels, sampleRate, frames, error) {
    let h = mediaHandles.get(name);
    if (!h) { h = new Media(name); mediaHandles.set(name, h); }
    h.error = error || '';
    h.channels = h.error ? [] : channels; h.sampleRate = sampleRate; h.frames = h.error ? 0 : frames;
    h.ready = !h.error && frames > 0 && channels.length > 0;
    if (h.error) g.log('media/' + name + ': ' + h.error);
    if (h.ready) for (let i = 0; i < h._onLoad.length; i++) h._onLoad[i](h);
  };
  rt.setMediaFiles = function (json) {
    let names = [];
    try { names = JSON.parse(json); } catch (e) { names = []; }
    if (!Array.isArray(names)) names = [];
    const same = names.length === media.files.length && names.every((n, i) => n === media.files[i]);
    media.files = names;
    if (!same) for (let i = 0; i < mediaListeners.length; i++) mediaListeners[i](names);
  };
  // A file changed on disk: the host tells us; a handle we hold is asked for again.
  rt.mediaChanged = function (name) {
    if (mediaHandles.has(name) && typeof g.__mediaRequest === 'function') g.__mediaRequest(name);
  };

  // ─── math ────────────────────────────────────────────────────────────────
  const TWO_PI = 2 * Math.PI;   // 2π
  function mtof(note) { return 440 * Math.pow(2, (note - 69) / 12); }   // MIDI note → Hz (69 = 440)
  function ftom(freq) { return 69 + 12 * Math.log2(freq / 440); }   // Hz → MIDI note (fractional)
  function dbToGain(db) { return Math.pow(10, db / 20); }   // dB → gain (-6 → ~0.5)
  function gainToDb(gain) { return 20 * Math.log10(gain); }   // gain → dB
  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }   // x kept within lo..hi
  function lerp(a, b, t) { return a + (b - a) * t; }   // a to b by t (0..1)

  // ─── MIDI messages ───────────────────────────────────────────────────────
  // What onMidi(m) receives: the message, parsed. m.type is 'noteOn', 'noteOff',
  // 'polyAftertouch', 'cc', 'programChange', 'channelAftertouch', 'pitchBend' or 'system';
  // m.channel is 1..16; then the fields that type has — note and velocity (0..127), note and
  // pressure, cc and value, program, pressure, bend (-8192..8191) — and the bytes as they
  // came: m.status (type with the channel nibble), m.d1, m.d2. A note-on with velocity 0 is
  // a noteOff. midiMessage(status, d1, d2, channel) builds one; the channel is optional
  // (taken from the status byte), so a patch can forge or re-channel a message.
  const MIDI_TYPES = { 0x80: 'noteOff', 0x90: 'noteOn', 0xA0: 'polyAftertouch', 0xB0: 'cc', 0xC0: 'programChange', 0xD0: 'channelAftertouch', 0xE0: 'pitchBend' };
  function midiMessage(status, d1, d2, channel) {
    const t = status & 0xf0, ch = channel == null ? (status & 0x0f) + 1 : channel;
    const m = { type: MIDI_TYPES[t] || 'system', channel: ch, status: t < 0xf0 ? t | (ch - 1) : status, d1, d2 };
    switch (t) {
      case 0x90: if (d2 === 0) m.type = 'noteOff';   // fall through
      case 0x80: m.note = d1; m.velocity = d2; break;
      case 0xA0: m.note = d1; m.pressure = d2; break;
      case 0xB0: m.cc = d1; m.value = d2; break;
      case 0xC0: m.program = d1; break;
      case 0xD0: m.pressure = d1; break;
      case 0xE0: m.bend = ((d2 << 7) | d1) - 8192; break;
    }
    return m;
  }

  // midiTransform(fn): fn(m) runs on every incoming message before anything else sees it —
  // the patch's onMidi, a synth, the keyboard. Return the message (edited in place, or a new
  // one from midiMessage) or null to drop it. Registered for this compile: a save starts over.
  function midiTransform(fn) {
    if (typeof fn !== 'function') throw new Error('midiTransform(fn): pass a function of the message');
    rt.midiTransforms.push(fn);
    return fn;
  }

  // ─── status ──────────────────────────────────────────────────────────────
  // setStatus(text): a short message shown in the plug-in window for a couple
  // of seconds, then gone (unlike log(), which is kept). Same cost as log().
  function setStatus() {
    let s = '';
    for (let i = 0; i < arguments.length; i++) s += (i ? ' ' : '') + String(arguments[i]);   // String(): a signal's name, not an arithmetic error
    g.log('\u0007' + s);
  }

  // ─── install ─────────────────────────────────────────────────────────────
  const exports = {
    state, __rt: rt, param, Param, probe, Probe, input, Input, media, Media, setStatus,
    TWO_PI, mtof, ftom, dbToGain, gainToDb, clamp, lerp, midiMessage, midiTransform
  };
  for (const k in exports) g[k] = exports[k];
})(globalThis);
