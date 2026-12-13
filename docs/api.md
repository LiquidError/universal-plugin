# Writing patches

A patch is one JavaScript file. The plug-in evaluates it after the runtime ([runtime.js](../Extension/Resources/runtime.js)) and the patch's library, so everything below is in scope without imports. The library is the built-in default ([default-library/library.js](../Extension/Resources/default-library/library.js)) unless the patch names another. Start with the Examples in the patch menu. This page is the reference.

## The basics

Your code is called once per frame of audio:

```js
function process(inputs, outputs) {
  outputs[0] = outputs[1] = Math.sin(phase) * 0.15;   // one number per output channel
  phase += 2 * Math.PI * 220 / sampleRate;
}
```

- **`process(inputs, outputs)`** runs on the audio thread, once per frame (48,000 times a second at 48 kHz). `inputs` holds one number per input channel (empty for the instrument variant). `outputs` has one slot per output channel and is zeroed before each call. Both are `Float32Array`s reused every frame, so nothing allocates.
- **`onMidi(m)`** is called for each MIDI event at the exact frame it happens, just before `process()` for that frame. The message comes parsed. `m.type` is `'noteOn'`, `'noteOff'`, `'cc'`, `'pitchBend'`, `'channelAftertouch'`, `'polyAftertouch'`, `'programChange'` or `'system'`, and `m.channel` is 1..16. The other fields depend on the type: `m.note` and `m.velocity` (0..127), `m.cc` and `m.value`, `m.pressure`, `m.program`, `m.bend` (−8192..8191). A note-on at velocity 0 arrives as a `noteOff`.

  The bytes are there too, for those who think in them: `m.status` (with the channel nibble), `m.d1`, `m.d2`. `midiMessage(status, d1, d2, channel)` builds one, to forge or re-channel a message.
- **`midiTransform(fn)`** at the top of a patch runs `fn(m)` on every message before anything sees it: the patch's `onMidi`, a synth, the keyboard. Return the message (edited, or a new one), or `null` to drop it: `midiTransform((m) => m.channel === 10 ? null : m)`. It's registered per compile, like signals.
- **`init(sampleRate)`** runs once per compile: every ⌘S, and whenever the host reallocates. Create buffers here, guarded with `??=` if they should survive saves (see *State across saves*).
- **`reset()`**, optional, is called when the host resets the plug-in (transport stop).
- Globals: `sampleRate`, `numInputs`, `numOutputs`, `log(...)`, `setStatus(...)`, `state`, the runtime and the default library (below).

## The block API

If you'd rather run the loop yourself (FFTs, block-based algorithms), define `processBlock` instead of `process`:

```js
function processBlock(inputs, outputs, frames, midi, midiCount) { /* inputs[c][i] … */ }
```

`inputs`/`outputs` are arrays of `Float32Array`, one per channel: zero-copy views over the plug-in's buffers. Only the first `frames` samples are valid.

`midi` is a `Uint8Array` of 8-byte records, `midiCount` of them per block. Bytes 0–1 are the frame offset (uint16 LE), byte 2 the length, bytes 3–5 the MIDI bytes. `midiForEach(midi, midiCount, fn)` decodes them.

There's no `onMidi` in this mode, and parameter `.value`s are unsmoothed. SysEx is ignored. (`process()` is exactly this loop, written for you.)

## State across saves

Your code runs in **one JavaScript context that lives as long as the plug-in is allocated.** ⌘S re-evaluates your source inside that context and swaps the new `process()` in between two audio blocks. (The source is wrapped in a function, so top-level `let`/`const`/`class` are fine every time.)

- **`state`** is a plain object the runtime owns. Anything you put there survives ⌘S: `state.line ??= new Float32Array(len)`. Use it for *data* (buffers, a recording, note bookkeeping), not for signals. The graph of signals is rebuilt on every save, so the code you just saved is the code that runs. A buffer in `state` is what lets an echo or a sample ring through the rebuild (`input(0).delay(time, state.line)`).
- **`init(sampleRate)`** runs again on every save. Use it to recompute coefficients and (re)create scratch. Guard persistent data with `??=`.
- **A save that fails** (a syntax error, or `init()` throws) leaves the previous version running. The status turns red, and the error shows at its line with its `dsp.js:<line>`. Fix it and save again.
- **An exception in `process()`** mutes the plug-in until your next save (state is kept).
- **An infinite loop** is caught by a watchdog. A `process()` block that runs more than 250 ms is stopped, and so is a compile/`init()` that runs more than 5 s. The status says so, and the plug-in is muted until your next save. Nothing else is harmed: fix the loop and save. Click the status (or hover it) for the DSP load (time spent in `process()` as a share of the audio time budget) to tell a patch that's merely too heavy from one that's stuck.
- **Too much memory**, on Windows: a patch can keep 1 GB in typed arrays (about 45 minutes of stereo at 48 kHz). Past that `new Float32Array(…)` throws, and Restart empties `state`. A patch that fills 256 MB with other objects and plain arrays is stopped like an endless loop.
- **⇧⌘S (*Save and restart*, under Save ▾)** saves and throws everything away: fresh context, empty `state`, `init()` from scratch. Knobs keep their positions. Use it after changing a buffer's length or type. It never changes your code.
- **⌥⇧⌘S (or *Restart with default knobs* in the status menu)** does the same and also puts every knob back at its default, as if you had just loaded the patch.

  | | code | `state` | knobs |
  |---|---|---|---|
  | Save (⌘S) | saved | kept | kept |
  | Restart (⇧⌘S) | saved | fresh | kept |
  | Restart with default knobs (⌥⇧⌘S) | saved | fresh | defaults |
  | switching patches (link a file, load an example) | replaced | fresh | defaults |
- **`reset()`**, if you define it, is called when the host resets the plug-in (transport stop). Silence tails there. Don't touch `state`'s structure.
- Sample-rate or buffer-size changes, and reopening the project, always start from a fresh context.

## Parameters

Declare a parameter in code and it becomes a knob above the editor **and** an automatable parameter in the host:

```js
const cutoff = param("Cutoff", { min: 100, max: 12000, default: 1500, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 12, default: 2 });
const release = param("Release", { min: 0.02, max: 3, default: 0.3, unit: "s" });

let note = 60, held = 0;   // the latest note wins; the sound stops when every key is up
const pitch = signal(() => mtof(note));
const env = new ADSR(0.01, 0.2, 0.6, release);   // the release time follows the knob
const out = pitch.saw().lpf(cutoff, reso).mul(env).mul(0.25);

function onMidi(m) {
  if (m.type === 'noteOn') { note = m.note; held++; env.onMidi(m); }
  else if (m.type === 'noteOff') { held = Math.max(0, held - 1); if (held === 0) env.onMidi(m); }
}

function process(inputs, outputs) {
  outputs[0] = outputs[1] = out.value;
}
```

- Call `param()` at top level or in `init()`, not in `process()`.
- **Declaration order is what matters**: the plug-in exposes 64 fixed parameter slots to the host. The first `param()` is slot 1, the second slot 2, and so on. Automation you record in Logic stays attached to the slot. So does a hardware controller's knob: the first knob of a control surface in its plug-in mode is the first `param()`.
- The host knows the slots as *Knob 1*, *Knob 2*…, not by your names. It reads a name once and keeps it, so yours would be wrong after the next patch change. Your names are in the plug-in's window, where each `Knob` shows its slot's number in the corner. (A widget of your own can show `param.index + 1`.) A slot no `param()` uses reads 0 in the host, so a controller's LED rings show which knobs do something.
- **The host sees every parameter as a knob position, 0 to 1**, with your text for the value ("600 Hz", "Square"). The whole travel of a hardware knob, or of the host's slider, is the whole range you declared, on a log scale for `curve: "log"` and in steps for `step` and `choices`, exactly like the knob in the plug-in's window. So the host draws an automation lane 0 to 1, but the value next to it is still in your units.

  That's also what lets a controller knob bound to slot 2 work as the second parameter of any patch. Change the patch, and the same knob sweeps the new parameter's range.
- Options: `min` (0), `max` (1), `default` (min), `unit` (`"Hz"`, `"dB"`, `"%"`, `"s"`, `"ms"`, `"st"`, `"cents"`, or any string), `curve: "log"` for frequency-like ranges (needs `min > 0`), `step` (snap; `1` for integers), `choices` (array of labels; the value is the index, `.label` the text), `smooth` (ms, default 10; `0` = none).
- Reads are allocation-free. **`.value`** is the number to use. It glides toward the host's value with the `smooth` time constant, so knob turns and automation don't click. The runtime advances it once per frame whether or not you read it, so nothing falls out of step. **`.target`** is the host's value, unsmoothed. Stepped and choice parameters never smooth. There's also `.normalized` (0..1, log-aware) and `.label`.
- **What happens to values.** They follow *names*:

  | You… | The parameter… |
  |---|---|
  | save the same declarations | keeps its value. The handle object is the same one too, so a signal in `state` holding it keeps following the knob |
  | change a range or unit | keeps its value, clamped into the new range |
  | insert, remove or reorder `param()` calls | keeps its value and moves with its name to the new slot. Host automation stays with the old slot. A slot left without a parameter reads 0 |
  | rename a parameter, or declare a new one | takes the declared default |
  | remove a parameter | its slot reads 0, and it disappears from the knob strip |
  | switch to a different patch (link a file, load an example) | takes the new patch's default, even if the name matches |
  | Restart (⇧⌘S) | keeps its value. Parameter values belong to the host, not to `state` |
  | Restart with default knobs (⌥⇧⌘S) | takes its default |
  | reopen the project | gets its saved value and name back |

- Knobs: drag vertically, hold Shift for fine control, double-click for the default. The scroll wheel works too. From the keyboard, Tab to a knob, then the arrows (Shift: finer), Page Up/Down or Home/End. Click its value (or press Return) to type one. A section's title folds it with Return or Space. Turning a knob goes through the host, so Logic records it as automation in Touch/Latch modes.

## Synths: write one voice

Effects are simple: signals in, signals out. Instruments are *per voice*: whatever you write has to happen once for every key that's down. So you write one `Voice` class, and a `Synth` (from the default library) plays it for every key. Voice allocation, stealing, sustain pedal and pitch bend are handled in code you can read. You wire the synth to the hooks yourself, so nothing happens behind your back:

```js
const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2500, unit: "Hz", curve: "log" });

class SawVoice extends Voice {
  constructor() {
    super();                                        // a voice is a small graph of signals:
    this.env = new ADSR(0.005, 0.15, 0.6, 0.5);    // it gets the note's MIDI: triggered at the noteOn, released at the noteOff
    const open = cutoff.map((c) => c * (0.3 + 0.7 * this.env.value));   // the envelope opens the filter
    this.outL = this.pitch.saw().lpf(open, 1.2).mul(this.env).mul(() => 0.15 * this.velocity);   // this.pitch: the note's Hz, bend included
  }
}

const synth = new Synth({ voice: SawVoice, maxVoices: 8, steal: 'oldest', bendRange: 2 });
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }
```

- **The contract.** The synth sets `note`, `velocity` (0..1), `gate`, `active`, `sustained`, `serial` and `synth` on each voice. It also keeps the voice's expression current. `channel` and `releaseVelocity` are numbers. `bend` (semitones), `pressure` (0..1) and `slide` (0..1, CC 74) are signals: they chain (`this.slide.smooth(20)`), you read them as `.value`, and you may replace them with your own.

  Then it calls `voice.onMidi(m)` with the message: the `noteOn` (with `m.legato` true when it continues a held note in legato mode), the `noteOff`, and every `cc`, `pitchBend` and aftertouch on the note's channel. **Every signal has `onMidi(m)`**, and a voice's default hands each message to the signals its constructor made. So an `ADSR` triggers at the noteOn (unless legato) and releases at the noteOff on its own, and most voices are just a constructor. A voice that needs more (a value fixed at the note, an oscillator reset) overrides `onMidi(m)`, checks `m.type`, and calls `super.onMidi(m)`.

  A voice is a signal. Its sound is `this.outL`, built in the constructor. A stereo voice builds `this.outR` too. Otherwise it reads as `outL`. `this.pitch` is the voice's frequency in Hz as a signal (note + detune + bend), and `this.freq(offsetSemitones)` computes it directly. The signals a voice creates in its constructor are its own (`voice.signals`). The synth computes them for each sounding voice every frame, so a voice can't forget one.

  `done()` says the voice has finished sounding, so the synth can reuse it. By default that's once the note is off and every signal the voice made is `done()`. An envelope is done once its release ends. A signal that doesn't track notes is always done, so a voice with no envelope is simply gated. Override it for another rule (the sampler's "playback ran out"). `level()` is optional (for `steal: 'quietest'`).

  The synth is a signal too. `synth.value` is the mix of the sounding voices' left channels and `synth.outR.value` the right, so `synth.oscilloscope()` and `synth.lpf(cutoff)` work.
- **Options.** `voice` (required), `maxVoices` (8, up to 64), `steal` (`'oldest'` | `'quietest'` | `'none'`), `preferReleasing` (steal a releasing voice first, default true), `retrigger` (`'same'` reuses the voice already playing that note on that channel, `'new'` doesn't), `mode` (`'poly'` | `'mono'` | `'legato'`, with a held-note stack), `bendRange` (the wheel's range in semitones, default 2; `{ down: 24, up: 3 }` bends further one way than the other, here a two-octave dive down and a minor third up; each can be a param, so the range is a knob), `sustain` (honor CC 64), `channel` (`'omni'` or 1..16), `mpe` (below).
- **MPE, and why it needs no special mode.** Expression is tracked per MIDI channel, and each voice remembers the channel its note came on. So a controller that gives every note its own channel (MPE) gets per-note bend, pressure and slide. A plain keyboard, with everything on one channel, behaves as it always did. Same voice code, same patch.

  Note-off matches note *and* channel. Values sent just before a note (as MPE controllers do) are in the voice when its `noteOn` arrives. The sustain pedal holds everything, whatever channel it arrives on. A zone *master* channel, whose messages reach every voice, exists only if the controller announces one (the MPE configuration message, RPN 6) or you set `mpe: { master: 1 }`.

  The bend range is per channel. The value the controller announces (RPN 0) wins. Otherwise a note on a channel of its own (MPE) uses `mpe.bendRange`, or the MPE default of ±48. The synth assumes MPE once notes have arrived on several channels (it logs that) or, when you give `mpe.bendRange`, for any channel but 1. A plain keyboard's wheel and the master channel use `bendRange`.

  Controllers and hosts don't always pass the announcements on (a LinnStrument through Logic sent none). If bends come out wrong, say so: `new Synth({ voice, mpe: { bendRange: 24 } })`. `mpe: 'off'` disables the assumption. The *MIDI in* panel, in the + menu of any patch, shows exactly what arrives. The *MIDI monitor* example shows it.

  Some controllers start a note's slide (CC 74) at a coarse value and jump once the finger moves (the K-Board-C does). `slideFix()` at the top of the patch tames that (`slideFix({ jump, gain })` to tune it). It's a MIDI transform, so the slide everyone sees (the patch, the synth, the keyboard) is continuous and follows the finger from wherever the note started.
- **MIDI is sample-accurate:** each event is applied at its frame, before that frame renders.
- **Effects after the synth:** chain them (`synth.lpf(cutoff)`) or read `synth.value` and go on in `process()`. In a `processBlock()` patch, call `synth.processBlock(inputs, outputs, frames, midi, midiCount)`, which dispatches the block's MIDI itself. Voices are constructed with the synth, at the top level. That's your allocation moment: nothing per frame may allocate.
- **Saving while playing.** The top level runs on every ⌘S, so `const synth = new Synth(…)` rebuilds the synth and its voices. Held notes stop, and you play again with the new code. We deliberately don't migrate live voices to an edited class: a rule you can state in one sentence beats a heuristic. (Data next to the synth, like a delay buffer in `state`, still survives.)
- `synth.bend`, `synth.modWheel`, `synth.pressure` (signals: the zone master's bend, CC 1, pressure), `synth.cc[n]`, `synth.activeVoices()`, `synth.allNotesOff()`, `synth.panic()` are there if you need them. The synth handles CC 64 (sustain) and CC 120/123 (all notes off), which Logic sends on stop. A `reset()` hook that calls `synth.allNotesOff()` is belt and braces.

The Examples menu has a complete poly synth (two detuned saws, filter, envelope, four knobs). FM is a chain too: `this.pitch.sine().pm(() => index * env.value * mod.value)` with `mod = this.pitch.mul(ratio).sine()`. A DX7-style multi-rate envelope is a small `Signal` subclass with its own `compute()`.

## The runtime

`runtime.js` is evaluated into every context before your code. It's plain, readable, overridable JavaScript: [read it](../Extension/Resources/runtime.js). It provides the parts the plug-in itself relies on:

| | |
|---|---|
| `param(name, opts)` → `.value` (smoothed), `.target`, `.normalized`, `.label` | host-visible parameters (above) |
| `input(c)` | this frame's input sample on channel `c`, chainable like a signal |
| `probe(name)`, `probe(name, n)` | numbers shared with the patch's UI (below) |
| `media(name)`, `media.files`, `media.write(…)` | audio files (below) |
| `midiMessage(status, d1, d2, channel)`, `midiTransform(fn)` | build a MIDI message; rewrite or drop incoming ones (above) |
| `log(...)`, `setStatus(...)` | a two-second message |
| `mtof(n)`, `ftom(f)`, `dbToGain`, `gainToDb`, `clamp`, `lerp`, `TWO_PI` | math |

## The default library: signals

(Whatever library you run, the editor's autocomplete knows it. It reads the names, classes and methods from the library as it runs. For documentation it shows the comment written just above a definition, or at the end of its line. A class without a comment shows its base class's, and a method without one shows that of the class it returns. So you document a library for the editor by commenting it.)

The DSP building blocks and the synth framework are *not* in the runtime. They live in the default library ([default-library/library.js](../Extension/Resources/default-library/library.js)), which the plug-in installs in `~/Music/Universal Plug-In/library-versions/default/`. You can't change it in place (patches made with it rely on it), but *Make my own copy* in the library tab gives you one of your own to read, change and add to.

They're all **signals**: time-varying values. A signal's `compute()` runs at most once per frame, the first time `.value` is read. Later reads in the same frame get the same number.

Suppose you forget to read an envelope or an LFO. It never falls out of step: right after your `process()`, every top-level signal you did *not* read is computed too. (A `Synth` does the same for each sounding voice.)

A signal that reads itself, directly or around a loop, gets last frame's value. That's a one-sample feedback path, and it just works.

The one rule: **a signal computes at most once per frame, the first time it is read; at the end of the frame everything you didn't read is read for you.**

An input to a signal is anything with a value: a number, a `param()`, a `probe()`, another signal, or a function (computed when read). Create signals at top level, in `init()`, or in a Voice's constructor, never in `process()`. None of this runs in `ui()`, where probes are the way to show a signal.

| | |
|---|---|
| `signal(x)` (a function, a number, a param…), `class MySig extends Signal { compute() { … } }`, `val(x)` | your own signals; `val` reads any input |
| `NOTE_ON`, `NOTE_OFF`, `CC`, `PITCH_BEND`, …; `midiForEach(midi, midiCount, fn)` | status constants and record decoding for `processBlock` (`onMidi` gets message objects) |
| `add(a, b, …)`, `mul(a, b, …)` | the chains as calls: `a.add(b).add(…)`; `add()` is 0, `mul()` is 1 |
| **chaining:** `freq.sine()`, `.saw()`, `.tri()`, `.pulse(width, sync)`, `.phasor()` (sync is hard sync: the phase restarts at each rising zero crossing of that signal, any waveform); `osc.lpf(cutoff, q)`, `.hpf()`, `.bpf()`, `.notch()`, `.biquad(type, …)`, `.onepole()`, `.dcblock()`, `.delay(time, max)`, `.smooth(ms)`, `.compress(opts)`, `.limit(opts)`; `.add(x)`, `.mul(x)`, `.map(fn)`, `.scale(lo, hi)` | the same classes as methods on every signal, param and probe. The receiver is the first input. `Signal.define(name, fn)` adds your own |
| `new Saw(freq, phase, sync)`, `new Pulse(freq, width, sync, phase)`, `new Tri(freq)`, `new Sine(freq)`, `new Phasor(freq)` | oscillators (polyBLEP saw/pulse). `freq` and `width` are inputs (`.freq = …` to change). `sine.pm(x)` adds a phase offset in radians (FM the DX7 way: `pitch.sine().pm(() => index * mod.value)`) |
| `new ADSR(a, d, s, r)` → `.onMidi(m)`, `.value`, `.done()`, `.idle`, `.stage`, `.stageTime`; `.trigger()`, `.release()` by hand | envelope. A noteOn triggers it (not a legato one) and a noteOff releases it. Times and level are inputs too (knobs work directly). `trigger()` starts from the current value, so no clicks |
| `new SVF(input, cutoff, q, output)` → `.value` (`output`: `'low'` by default, `'high'`, `'band'`, `'notch'`); `.low`, `.high`, `.band`, `.notch` are the other responses of the same step | state-variable filter |
| `new Biquad(input, 'lowpass', cutoff, q, gainDb)` | RBJ biquads: lowpass, highpass, bandpass, notch, allpass, peak, lowshelf, highshelf |
| `new Delay(input, time, maxSeconds | buffer)` | a delay line. Feedback is an input that reads the delay's own `.value`. Pass a `Float32Array` kept in `state` and the echoes ring through a save |
| `input(c)` (runtime) | this frame's input sample on channel `c`, chainable like a signal |
| `new OnePole(input, cutoff)`, `new DCBlocker(input)`, `new Smoother(target, ms)`, `new Noise()` | utilities |
| `out.limit()`, `out.compress({ threshold, ratio, knee, attack, release, makeup, right })` (= `new Limiter(…)`, `new Compressor(…)`) → `.value`, `.outR`, `.reduction`; `softClip(x, ceiling)` | dynamics. A limiter last in the chain keeps a patch out of clipping (nothing past -1 dBFS). For stereo: `synth.limit({ right: synth.outR })`, then `out.value` / `out.outR.value`, both sides turned down together. `.reduction` is the dB it's turning down now. `softClip` bends a sample smoothly under the ceiling (1) instead of cutting it |
| `class MyVoice extends Voice` (`this.outL`; `onMidi(m)`, `done()` to override), `new Synth({ voice, maxVoices, … })` → `.onMidi(m)`, `.value`, `.outR.value`, `.noteOn(note, velocity, channel)`, `.noteOff(note, channel)` | per-voice synths (above). Both are signals, and every signal has `onMidi(m)` and `done()` |


In a `processBlock()` patch there's no per-frame loop in the runtime. Signals only move if you advance `__rt.frame` yourself once per frame and call `Signal.sweep()`. `Synth.processBlock` does both.

## The shape of a patch

The examples all follow a few idioms, and so does Claude when it writes for you. None is enforced. They're just what reads well.

- **Build the sound as a graph, read it in `process()`.** Create signals at top level (or in a Voice's constructor), wire them by chaining, and let `process()` read one output: `outputs[0] = outputs[1] = out.value`. A voice builds `this.outL` in its constructor and the synth reads it.
- **Chain from the thing you have.** A param, a probe, an input or a signal starts a chain: `freq.saw()`, `input(0).delay(time, line)`, `lfo.scale(0.2, 0.8)`. A number starts one with `signal(440).saw()`. The chains are made of `new Saw(freq)` and friends, but you rarely write those.
- **`map` for the arithmetic, a function for the rest.** `cutoff.map((c) => Math.min(c * 2, 0.45 * sampleRate))` keeps the math next to its input. A plain function (`() => this.gain`) is a value computed when read, for things that aren't signals.
- **Audio in is a signal.** `input(0)` is this frame's sample on channel 0. An effect is a graph from inputs to outputs, as a voice is one from pitch to out.
- **`state` holds data, never the graph.** Data is a delay line, a sample buffer, the note you're playing. The graph is rebuilt on every save, so what you saved is what runs, and what you keep in `state` is what rings through. To hear a change while notes play, loop a few bars in the host and edit.
- **Envelopes are signals you keep a name for** (`const env = new ADSR(0.01, 0.2, 0.6, release)`). Something has to hand them the MIDI (`env.onMidi(m)` in a by-hand patch, the voice in a synth), and everything downstream chains from them.
- **End with a limiter when it can get loud.** A synth played hard, or a few voices together, adds up past full scale and clips. `synth.limit()` as the last step turns it down only while it's too loud.
- **No allocation in `process()` or `compute()`.** Create signals, arrays and closures up front. The 65536-signal guard turns a graph built per frame into an error.

## Rules of the road

- Allocate at top level, in `init()` or in a Voice's constructor, not in `process()`. Steady-state then runs allocation-free and the GC stays quiet.
- `outputs` is zeroed before every `process()` call, so a channel you don't write stays silent.

## A UI of your own

A patch can define `ui(root)`. It runs in the plug-in window: a separate realm from the audio engine, evaluated from the same source. `root` is an element at the top of the window, above the code, and everything the patch declared is in scope. Two things cross between the realms:

- **`param()` handles**. In the UI, `.value` reads the host's value, and assigning `.value` writes it through the host, so Logic records the change as automation. The knobs you see by default are `addKnobStrip(root, params)` from the library, so a custom UI can keep some of them: `addKnobStrip(root, [cutoff, reso])`.
- **`probe("name")`** is declared at top level like a param. In `process()` you write `env.value = …` (a float store), and in `ui()` you read `.value`, fresh up to 60 times a second. Good for envelope positions, meters, "which note is playing".

There's also `onFrame(fn)` (runs before every repaint while the UI is showing), `log()`, and a `state` of the UI's own that survives saves. The UI is rebuilt on every save, like the synth.

Building blocks live in the library's UI section: plain DOM and SVG, no framework, so Claude can write one from a description. There's `Knob`, `addKnobStrip`, and `EnvelopeEditor` (an ADSR as a curve with draggable points bound to four params) with `EnvelopeProbe` (three probes that carry where a note is on the envelope). `editor.follow(probe)` in `onFrame` draws the dot riding the curve.

The *monosynth v2: fancy envelope UI* example is all of that in forty lines. *polysynth v2: fancy envelope UI* is the same two editors with a dot per sounding note: `EnvelopeProbe("filter", 8)` reserves three numbers per voice. (In general, `probe(name, n)` is a named shared array of `n` numbers, `.values`, in both realms.)

For the mechanism laid bare, *sine wave v4: custom UI* keeps all of its UI code in the patch: an SVG pad that writes two params, with a ring that grows with the gain. (*sine wave v3* is the same sound without it.) *Sampler* pushes it further. `WaveformView` is a canvas overview of the recording, from a `probe("waveform", 2 × 6000)` of peak bins, with in/out triangles bound to two params and a cursor per voice. `holdButton` is a param at its max while pressed (the ● rec button).

`addKeyboardWidget(root, { low, high, channel, drag: 'bend', bendRange: 48 })` plays through `sendMidi`. A click plays a note (lower on the key is harder). Up and down sends CC 74, and dragging across plays the keys you cross.

With `drag: 'bend'`, dragging sideways bends the note you pressed instead, to the key under the mouse: press C and drag to G for a fifth. Pitch runs along the keys as a continuous line, so halfway between C and D is C♯. The bend goes up to `bendRange` semitones (MPE's 48 by default) and springs back when you let go. ⌥ while you press does the other one.

The keyboard plays on a channel of its own, 2 by default, and tells the synth that channel's range at every press (RPN 0). So its bends land on the keys whatever the synth's `bendRange`, and a controller's wheel on channel 1 keeps its own.

A *drag: retrigger / bend* switch under the keys lets whoever plays it choose (remembered per patch). `drag` is where it starts, and `switch: false` hides it.

The default sections, `addKnobStrip(root)`, `addScopes(root)`, `addKeyboardWidget(root)` and `addOutputMeter(root)`, each collapse by their title row. Knobs and scopes start open. The keyboard starts open in a patch that plays MIDI (an `onMidi`, or a `processBlock` that takes MIDI) and closed otherwise. `{ collapsed }` in the call says otherwise.

When the window is short (Logic's 4:3 sizes), sections that don't fit fold, for that layout only. That's decided when the window or the set of sections changes, never while you play. The least important fold first: the knobs stay open longest, then the patch's own sections, then the scopes, the keyboard, the MIDI monitor and the output meter. Open one by hand and it stays open. Envelope points, like knobs, take the keyboard: Tab to one, arrows move it.

Sections pack. Each open one, in order, goes to the highest place it fits, then the leftmost. The scopes take what's left of their band. Folded ones go last, wherever they are in the order, into the room the open ones left: the end of the top row, stacked in a column there when there are several. So a folded section never leaves a hole in the middle. Opened again, it goes back to its place. Drag a section by its title to move it.

A panel drawn at one fixed size (a hardware front panel, say) can't reflow like that. `fitWidth(el)` scales it all down to the window's width instead of letting it wrap or be cut off, and `{ max: 1.5 }` lets it grow too. Inside it, measure with `getBoundingClientRect()`, which reports sizes as they are on screen.

`addSection(root, key, title, collapsed)` makes a section of your own and returns the element to fill. The plug-in remembers folds and order per patch (`uiFold(key)`, `uiOrder()` in the UI realm).

**Panels.** The + in the bottom right corner of the patch's UI adds or takes away *panels*: parts of the window the library (or the patch) registers. The library's are `knobs`, `scopes`, `keyboard`, `output` and `midi`.

The output panel is `addOutputMeter(root)`: a level bar per channel, the peak in dB, and a light when the output goes past ±1.

The last, *MIDI in* (`addMidiMonitor(root)`), has a line per MIDI channel, with the notes held and their velocities, pitch bend, pressure, every controller sent, and what the channel announced (bend range, an MPE zone). What just moved lights up. Under each channel is a row of sparklines per held note: the last two seconds of its bend, pressure and slide, each right under the channel's matching bar, as wide as it (`{ sparklines: false }` leaves them out). A channel with nothing held fades and goes about 2 s after it falls quiet, so the panel only grows with what's being played. Under the channels comes every message as text, with a stream of one controller counted on one line, and MIDI clock's tempo. Under MPE each line is one finger. The panel shows what the patch gets, after any `midiTransform`. It's offered in every patch, shown in none by default.

A patch without `ui()` shows each panel that applies: knobs if it declares params, scopes if it has any, the keyboard if it plays MIDI, and the output. A patch whose `ui()` draws its own panel gets none of them until the user adds one, and nothing in the code changes. The choice is remembered per patch (`uiPanelChoice()` in the UI realm). *Reset layout* in the + menu forgets it, with the folds and the order.

Register your own at the top level, per compile like scopes:

```js
uiPanel('voices', { title: 'Voices', about: 'which voice plays which note', show(root) {
  const body = addSection(root, 'voices', 'voices');
  // … fill body, onFrame(…) to keep it current
} });
```

`byDefault: true` puts it in the window of a patch without `ui()`. It can also be a function of what the patch is: `({ midi }) => midi` shows it when the patch plays MIDI. `available: () => …` and `unavailable: '…'` grey it out, with a reason, when it has nothing to show.

The keyboard needs no declaring. A tracker in the library watches every MIDI message, after the transforms, so lit keys are the notes the synth actually gets. Each note has a dot for slide (height), pressure (size) and bend (sideways). `sendMidi(status, d1, d2, channel)` is the UI realm's way into the patch's `onMidi`, and what you play comes back through the engine to light the keys.

To watch any signal, append `.scope()` to it. `const lfo = signal(0.5).sine().scope();` keeps the lfo and graphs its last two seconds in the UI, as an auto-ranged min/max envelope. `addScopes(root)` draws every scoped signal, and the default UI shows them under the knobs, so a `.scope()` is a one-word debugger. For a periodic signal, `.oscilloscope()` shows a steady waveform instead: 1024 samples captured from a rising crossing of the signal's running mean, like a scope's trigger, so a tone stands still on screen.

Probes are 65536 floats in all. Only the changed runs travel to the UI, so a waveform being recorded costs a few bins per tick.

Every time a patch is loaded, the panel sizes itself to its content: nothing, the knob strip, or the whole UI, up to 60% of the window (45% in a window under 720 px tall, so Logic's 4:3 sizes keep room for code). Meanwhile, drag the handle at the top of the code to make room for code (down to nothing; double-click to fit again), or hide the code altogether with the chevron at the end of its bar.

A `ui()` that throws shows `ui error — see line N`. One that loops forever hangs the window, which the plug-in notices and reloads after a few seconds. The sound is unaffected.

### Colours

The window has a dark and a light theme. Auto follows the host's appearance, and Theme in the ⓘ sheet picks one. A `ui()` that styles itself with the window's colour names follows both:

| name | for |
|---|---|
| `--ground` | the floor the patch's UI sits on |
| `--panel` | a raised surface: a section, a card, the code sheet |
| `--raised`, `--well` | a control's fill; a recessed field |
| `--line`, `--line-2` | hairlines; a control's edge |
| `--ink`, `--ink-2`, `--ink-3` | text and marks: primary, secondary, quiet |
| `--accent` | anything live: a knob's arc, a trace, a lit key, a value being dragged |
| `--ok`, `--warn`, `--err` | state: running, edited or busy, an error |
| `--mark` | where a note is: an envelope's playhead, a dot on a key |
| `--font`, `--mono` | the interface's face; code and numbers |

Use `fill: var(--accent)` in SVG, `getComputedStyle(el).getPropertyValue('--accent')` for a canvas. `document.documentElement.dataset.theme` is `"dark"` or `"light"`. A `themechange` event fires on `window` when it changes, so a canvas can redraw. Sections are panels on the ground, so put your own controls in one to sit among them. (A section is `addSection(root, key, title)`, which `addKnobStrip`, `addScopes`, `addKeyboardWidget` and a titled `EnvelopeEditor` or `WaveformView` use.) The older names (`--bg`, `--edge`, `--dim`, `--run`, `--busy`) still work.

## Audio files

Audio files live in `~/Music/Universal Plug-In/media/`. A patch reads one with `const table = media("basic-shapes.wav")`, declared like a param. The handle has `.ready`, `.channels[]` as Float32Arrays, `.frames`, `.sampleRate`, `.error`, and `.onLoad(fn)`. The plug-in decodes the file off the audio thread (WAV, AIFF, CAF, MP3, M4A: whatever the system decodes) and hands it over at a block boundary. A file that changes on disk is reloaded, and `onLoad` fires again. Handles are kept by name across saves, so a save never re-reads a file. On Windows the engine takes at most 1024 file names at once: past that, `.error` says so and the file is asked for again at the next save that calls `media()` with its name.

`media.files` is the folder's listing, kept current (`media.onChange(fn)`). So `param("Wavetable", { choices: media.files })` is a Logic menu of your files. It's fixed at compile, so ⌘S after dropping in a new one.

`media.write("take.wav", [left, right], { sampleRate })` writes a 32-bit float WAV there. The sampler's *save .wav* button does that. The same calls work in `ui()`, which gets its own copy of the data.

## Two examples, explained

### sampler (use the aumf variant: MIDI in, audio through the side chain)

Hold ● rec to record up to a minute of whatever the plug-in hears. The waveform draws as it comes in. *save .wav* writes the take to `~/Music/Universal Plug-In/media/sampler-N.wav`, where any patch can read it back with `media()`.

Play it on the keyboard, with eight voices and a cursor per note. Middle C is the recorded speed, other keys are faster or slower, pitch bend included. The triangles under the waveform are the in and out points (Logic parameters, so they automate). Put out before in and it plays backwards.

The recording lives in `state`, so it survives saves, but not closing the project. To hear a microphone: Instrument slot → AU MIDI-controlled Effects → Universal Plug-In, then pick the input in the Side Chain menu of the plug-in header. An audio track works too.

### simple delay effect (use the aufx variant on an audio track)

The effect is a graph from `input(0)` and `input(1)` to two outputs. `channel(c)` builds one channel and is called twice. Each echo's input adds the echo's own output back in. A signal reading itself gets last frame's value, and that's the whole feedback path. The delay lines are arrays kept in `state`, so the echoes ring on while you change the code and ⌘S rebuilds the graph around them.

```js
const time = param("Time", { min: 0.02, max: 1.5, default: 0.35, unit: "s" });
const feedback = param("Feedback", { min: 0, max: 0.95, default: 0.45 });
const mix = param("Mix", { min: 0, max: 100, default: 40, unit: "%" });

const wet = mix.map((m) => m / 100), dry = wet.map((w) => 1 - w);

state.lines ??= [0, 1].map(() => new Float32Array(Math.ceil(1.5 * sampleRate) + 2));   // one per channel, room for the longest time

function channel(c) {
  const inp = input(c);
  const echo = inp.add(() => echo.value * feedback.value).delay(time, state.lines[c]);
  return inp.mul(dry).add(echo.mul(wet));
}

const out = [channel(0), channel(1)];   // left and right

function process(inputs, outputs) {
  outputs[0] = out[0].value;
  outputs[1] = out[1].value;
}
```
