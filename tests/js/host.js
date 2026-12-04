// tests/js/host.js — a Node `vm` host that mirrors JSEngine as closely as it
// can: same globals, same runtime.js, same wrapper strings, same 8-byte MIDI
// records, same "a failed compile keeps the previous hooks" rule.
//
// It is for testing the JavaScript side (runtime.js and example patches) fast,
// with `node --test tests/js/`. The C engine is exercised by tests/dsp via uprender.
'use strict';
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const RUNTIME_PATH = path.join(ROOT, 'Extension', 'Resources', 'runtime.js');
const LIBRARY_PATH = path.join(ROOT, 'Extension', 'Resources', 'default-library', 'library.js');   // the default library

// Must match JSE_WRAP_PREFIX / JSE_WRAP_SUFFIX in Extension/Sources/JSEngine.h
// (tests/js/parity.test.js checks that they do).
const WRAP_PREFIX = "(function(){__rt.begin();";
const WRAP_SUFFIX = "\n;return __rt.collect({init:typeof init==='function'?init:undefined,process:typeof process==='function'?process:undefined,processBlock:typeof processBlock==='function'?processBlock:undefined,onMidi:typeof onMidi==='function'?onMidi:undefined,reset:typeof reset==='function'?reset:undefined});})()";

const MIDI_MAX_EVENTS = 256;
const MAX_PARAMS = 64;

class Host {
  constructor(opts = {}) {
    this.sampleRate = opts.sampleRate || 48000;
    this.maxFrames = opts.maxFrames || 512;
    this.numInputs = opts.inputs == null ? 2 : opts.inputs;
    this.numOutputs = opts.outputs == null ? 2 : opts.outputs;
    this.logLines = [];
    this.inputs = Array.from({ length: this.numInputs }, () => new Float32Array(this.maxFrames));
    this.outputs = Array.from({ length: this.numOutputs }, () => new Float32Array(this.maxFrames));
    this.midi = new Uint8Array(MIDI_MAX_EVENTS * 8);
    this.midiCount = 0;
    // Parameters live in the host (engine), not the context: they survive reset().
    this.params = new Float32Array(MAX_PARAMS);
    this.probes = new Float32Array(65536);
    this.decls = [];                 // committed declarations, by slot
    this.prevNames = new Array(MAX_PARAMS).fill('');
    this._staging = [];
    this._declsOpen = false;
    // The library, as a fresh install has it (opts.library: a string, or null for none).
    this.library = opts.library === undefined ? fs.readFileSync(LIBRARY_PATH, 'utf8') : opts.library;
    this.reset();
  }

  // Fresh context (mirrors JSEngineRequestReset / allocation).
  reset() {
    const host = this;
    this.context = vm.createContext({
      sampleRate: this.sampleRate,
      maxFrames: this.maxFrames,
      numInputs: this.numInputs,
      numOutputs: this.numOutputs,
      log: (...args) => host.logLines.push(args.map(String).join(' ')),
      __params: this.params,
      __probes: this.probes,
      __mediaRequest: (name) => host.mediaRequests.push(name),
      __mediaWrite: (name, channels, sampleRate) => host.mediaWrites.push({ name, sampleRate, channels: channels.map((c) => Float32Array.from(c)) }),
      __declareParam: (index, name, min, max, def, unit, curve, step, choices) => {
        if (!host._declsOpen) throw new Error('param() must be called at top level or in init(), not in process()');
        if (!(index >= 0 && index < MAX_PARAMS)) throw new Error('param(): too many parameters (max ' + MAX_PARAMS + ')');
        host._staging[index] = { i: index, name, min, max, def, unit, curve: curve ? 'log' : 'linear', step,
                                 choices: choices ? choices.split('\u001f') : null };
        // Applied at declaration (as the engine does), so init() reads the right value.
        // Values follow names: a name seen in the previous compile (any slot) carries
        // its value over, clamped; a new name takes the default.
        const j = host.prevNames.indexOf(name);
        host.params[index] = j >= 0 ? Math.min(max, Math.max(min, host._prevValues[j])) : def;
      },
    });
    vm.runInContext(fs.readFileSync(RUNTIME_PATH, 'utf8'), this.context, { filename: 'runtime.js' });
    if (this.library) vm.runInContext(this.library, this.context, { filename: 'library/default.js' });
    this.hooks = null;
    this.compileCount = 0;
    this.mediaRequests = [];      // names media() asked for (the host would decode them)
    this.mediaWrites = [];        // what media.write() handed over
  }
  // Mirrors JSEngineDeliverMedia + the render thread's drain: the file lands in the runtime.
  deliverMedia(name, channels, sampleRate = this.sampleRate, error = '') {
    const frames = channels.length ? channels[0].length : 0;
    vm.runInContext('__rt', this.context).deliverMedia(name, channels.map((c) => Float32Array.from(c)), sampleRate, frames, error);
  }
  setMediaFiles(names) { vm.runInContext('__rt', this.context).setMediaFiles(JSON.stringify(names)); }

  // The library (library/<name>.js): evaluated after the runtime; a change restarts the context.
  setLibrary(source) { this.library = source; this.reset(); }

  // Mirrors jse_commit_param_decls: remember names for the next compile; a slot
  // that is not declared reads 0 (the host is told every slot exists).
  _commitDecls() {
    for (let i = 0; i < MAX_PARAMS; i++) {
      const d = this._staging[i];
      this.prevNames[i] = d ? d.name : '';
      if (!d) this.params[i] = 0;
    }
    this.decls = this._staging.slice();
  }

  get rt() { return vm.runInContext('__rt', this.context); }
  get state() { return vm.runInContext('state', this.context); }

  // Evaluate user source. Throws on compile/init error and leaves the
  // previous hooks in place, exactly like jse_compile.
  // opts.switchPatch: a different patch (link, example) — every parameter takes its default.
  compile(source, opts = {}) {
    this._staging = [];
    this._prevValues = Array.from(this.params);
    if (opts.switchPatch) this.prevNames.fill('');
    this._declsOpen = true;
    let hooks;
    try {
      hooks = vm.runInContext(WRAP_PREFIX + source + WRAP_SUFFIX, this.context, { filename: 'dsp.js' });
      if (hooks.init) hooks.init(this.sampleRate, this.maxFrames);
    } finally {
      this._declsOpen = false;
    }
    this.hooks = hooks;
    this.compileCount++;
    this._commitDecls();
    return hooks;
  }

  // As the host would: write a slot (automation, a knob, a restored project).
  setParam(index, value) { this.params[index] = value; }

  hostReset() { this.rt.onHostReset(); }

  pushMIDI(frameOffset, ...bytes) {
    if (this.midiCount >= MIDI_MAX_EVENTS || bytes.length === 0 || bytes.length > 3) return;
    const r = this.midiCount * 8;
    this.midi[r] = frameOffset & 0xff;
    this.midi[r + 1] = (frameOffset >> 8) & 0xff;
    this.midi[r + 2] = bytes.length;
    this.midi[r + 3] = bytes[0];
    this.midi[r + 4] = bytes[1] || 0;
    this.midi[r + 5] = bytes[2] || 0;
    this.midi[r + 6] = 0; this.midi[r + 7] = 0;
    this.midiCount++;
  }
  noteOn(note, vel = 100, offset = 0, ch = 0) { this.pushMIDI(offset, 0x90 | ch, note, vel); }
  noteOff(note, offset = 0, ch = 0, vel = 0) { this.pushMIDI(offset, 0x80 | ch, note, vel); }
  pressure(val, offset = 0, ch = 0) { this.pushMIDI(offset, 0xD0 | ch, val, 0); }
  cc(num, val, offset = 0, ch = 0) { this.pushMIDI(offset, 0xB0 | ch, num, val); }
  bend(value14, offset = 0, ch = 0) { this.pushMIDI(offset, 0xE0 | ch, value14 & 0x7f, (value14 >> 7) & 0x7f); }

  // One block. Outputs are zeroed first (as the AU does); MIDI is consumed.
  render(frames = this.maxFrames) {
    if (!this.hooks) throw new Error('nothing compiled');
    for (const o of this.outputs) o.fill(0, 0, frames);
    this.hooks.process(this.inputs, this.outputs, frames, this.midi, this.midiCount);
    this.midiCount = 0;
    return this.outputs;
  }

  renderBlocks(n, frames = this.maxFrames) {
    let sumsq = 0, count = 0;
    for (let b = 0; b < n; b++) {
      this.render(frames);
      const out = this.outputs[0];
      for (let i = 0; i < frames; i++) { sumsq += out[i] * out[i]; count++; }
    }
    return Math.sqrt(sumsq / count);
  }

  rms(ch = 0, frames = this.maxFrames) {
    const out = this.outputs[ch];
    let s = 0;
    for (let i = 0; i < frames; i++) s += out[i] * out[i];
    return Math.sqrt(s / frames);
  }
}

module.exports = { Host, WRAP_PREFIX, WRAP_SUFFIX, ROOT, RUNTIME_PATH };
