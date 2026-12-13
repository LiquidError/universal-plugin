# Universal Plug-In

A macOS AUv3 plug-in that hosts JavaScriptCore so users program DSP live inside their DAW
(Logic Pro and Ableton Live). Objective-C shell + a plain-C JavaScriptCore host + a WKWebView
editor page (vendored CodeMirror 5, vanilla JS, no build step). No JUCE, no third-party
frameworks. User docs: `README.md`, `docs/api.md` (writing patches), `docs/development.md`.

## Commands

- `./build.sh` — xcodegen → xcodebuild (Debug, ad-hoc signed) → launch the container app once
  to register the AU → `auval` on all three components (fatal on failure).
- `./test.sh` — builds `uprender` with one clang line, ad-hoc signs it with `allow-jit`
  (`tests/uprender.entitlements`; without the entitlement JSC runs the interpreter, ~6× slower —
  measured 95 vs 15 ms), runs `tests/dsp/*.js` headlessly (no host, no Xcode project), `tests/native/libraries.m`
  (library folders, one clang line), then `node --test 'tests/js/*.test.js'`. Run this before claiming any engine/runtime/JS-API change
  works.
- `./release.sh` — the distributable: Release, universal, Developer ID signed (identity found in
  the keychain or `SIGN_IDENTITY`), notarized (`notarytool`, keychain profile `NOTARY_PROFILE`,
  default `universal-plugin`), stapled, zipped to `dist/`. `--ad-hoc` = dry run of the build and
  checks without a certificate (ad-hoc signatures carry `get-task-allow`, which Xcode adds for
  non-distribution identities; the real build must not). Setup for the certificate and
  credentials is in the script's header (`--help`).
- `auval -v aumu Unpi InSw` / `auval -v aumf Unpi InSw` / `auval -v aufx Unpi InSw` — validate a
  registered component.
- `Tools/uphost/uphost.sh [aumu|aumf|aufx] [hideview|removeview|orderout|restore …]` — a small AUv3
  host (`Tools/uphost/main.m`, built into `build/uphost/`) that shows the registered plug-in's
  view, hides it the way Ableton Live does (`hideview`/`removeview`: the remote view goes while
  the window stays) or Logic does (`orderout`), re-shows it, and reads the verdict from the
  unified log (bridge assertion, host "catastrophic error", page visible again). A window
  appears for ~12 s per mode. Run it after touching anything about focus, key views or the
  view's lifecycle; `lldb -p $(pgrep -n UniversalPluginExtension)` while it runs gives
  backtraces inside the extension (Debug builds are ad-hoc signed with get-task-allow).
- `Tools/auparams/auparams.sh [aumu|aumf|aufx] [deaf]` — an AUv2-API host (`Tools/auparams/main.m`,
  built into `build/auparams/`) that treats parameters as Live does: reads the list once,
  listens, reads it again on "preset changed". It loads two patches whose `ui()` moves a knob
  and counts the touches/values/releases that arrive (a window for ~14 s; `deaf` ignores the
  announcement: 0 arrive after a replacement — Apple's bridge by itself); last, it sets a
  parameter as Live does for a knob at its middle and checks value and text. At load it
  also counts the parameters Live would list in its device by itself (`listedByLive`, Live's
  rule): the setting's count (16 unless changed), the same after a patch change, and that
  the names are "Knob 1, Knob 2…". Run it after touching the parameter tree or `setParamValue:`. `AUPARAMS_VERBOSE=1` prints each event (a
  covered window's page ticks once a second: lower counts, nothing lost).
- `UPHOST_SECONDS=120 Tools/uphost/uphost.sh aumu hold` — just keeps the view up (for poking at the
  running instance: logs, lldb).
- `Tools/default-library.sh status|diff|pull|push` — moves edits of the default library (code,
  starters, examples) between the newest `~/Music/Universal Plug-In/library-versions/default/<fp>/`
  (writable in Debug builds) and `Extension/Resources/default-library/`.
- `Tools/migrate/migrate.sh <copy of the folder>` — runs the library-folder migration
  (`UPLibraryMigration`) on a copy of `~/Music/Universal Plug-In` (refuses the real one).
- `python3 Tools/docs-preview/server.py . 8766` — README and `docs/` rendered like GitHub does
  (pandoc, nothing leaves the Mac; `?rev=HEAD` = the committed version); `docs-preview` in
  `.claude/launch.json`.
- `Tools/icon/make.sh` — `App/AppIcon.icns` from `Tools/icon/icon.svg` (AppKit renders the SVG;
  run it after editing the SVG, commit both).
- `pluginkit -mv | grep -i universalplugin` — is the extension registered?
- `killall -9 AudioComponentRegistrar` and restart the host when a rebuilt plug-in doesn't show up.
- UI iteration without a host: `python3 -m http.server 8765 -d Extension/Resources` and open
  http://localhost:8765/ — `dev-mock.js` fakes the native bridge. Inside a host, Debug builds
  are Safari-inspectable (Develop menu → UniversalPluginExtension).
- Logs: `/usr/bin/log show --last 1h --predicate 'subsystem == "com.inkandswitch.UniversalPlugin"'`
  (zsh has a `log` builtin; categories `files`, `keys`, `ui`).

## Layout

- `Extension/Sources/JSEngine.h/.c` — the JSC host. **Plain C, no Objective-C** (it links into
  `uprender` too). Owns stable float buffers wrapped as zero-copy `Float32Array`s. One context per
  allocation: `runtime.js` is evaluated into it once, then each save evaluates the patch source
  wrapped in `JSE_WRAP_PREFIX … JSE_WRAP_SUFFIX` (a function expression) so top-level `let` works
  and `state` persists. A failed compile keeps the previous hooks. `JSEngineRequestReset` = ⇧⌘S.
- `Extension/Resources/runtime.js` — `state`, `__rt.begin/collect/onHostReset`, `param()`,
  `probe()`, `input(c)` (this frame's input sample as a `.value`, chainable; one handle per
  channel), `media()`, `midiMessage()`, `midiTransform()` and the math helpers. Plain globals; no
  per-sample allocation. Two hooks for the library's signals: `__rt.frame` (+1 per frame in the
  loop) and `__rt.afterProcess(outFrame)` (called once per frame right after `process()`, with the frame it wrote). **Same param
  name ⇒ the same `Param` object across saves** (re-initialized; `begin()` rotates a by-name
  map), so a signal kept in `state` with a knob as input keeps following it. **`Signal` and the
  DSP classes built on it (Saw, Pulse, Tri, Sine, Phasor, Noise, ADSR, Smoother, OnePole, SVF,
  Biquad, DCBlocker, Delay, Compressor, Limiter, `softClip`), the MIDI status constants and record helpers, and the synth
  framework (`Voice`, `Synth`) live in `default-library/library.js`** (the frozen default
  library), on purpose: nothing native or in runtime.js depends on them (two exceptions, by
  name and guarded so a library without them works: `keep()` puts back the library's `scopes()`
  list after a failed compile, and `begin()` clears its `signalCollector`, which a compile
  stopped by the time limit inside `Signal.collect()` leaves set). `uprender`
  and `tests/js/host.js` load the template as the default library (`--library none` /
  `new Host({ library: null })` to opt out), so tests match a fresh install.
- **Per-frame model:** the native boundary is per block; `__rt.collect({init, process,
  processBlock, onMidi, reset})` builds the block function the engine calls. User `process(
  inputs, outputs)` is per frame (Float32Array scratch per channel, outputs zeroed each frame);
  `onMidi(m)` fires at the event's frame (after `__rt.midiIn`: the compile's `midiTransforms`
  in order, null drops, then `__rt.midiObserver`, the library's keyboard tracker) with a parsed
  message object (`midiMessage()` in runtime.js: `type` as a string, `channel`, per-type
  fields, raw `status/d1/d2`; velocity-0 note-on = `noteOff`; a 4-argument `onMidi` is refused at
  compile); `advanceParams()` smooths every `param()` handle once per frame (`.value` smoothed,
  `.target` raw); then `__rt.frame++`, the user's `process`, then `__rt.afterProcess()`;
  `__rt.signals` is the compile's top-level signal list. `processBlock(...)` is the raw API (no
  onMidi, `.value` unsmoothed, no frame advance: `Synth.processBlock` does it, a bare block patch
  must). The hooks are the whole contract: the runtime knows nothing about synths. Tested by
  `tests/js/*.test.js` through `tests/js/host.js`, a Node `vm` host that mirrors the engine
  (wrapper strings are cross-checked against JSEngine.h by `parity.test.js`).
- **Signals** (library code): `class Signal` with `compute()` and a memoizing `value` getter
  keyed on `__rt.frame` (the mark is set *before* compute, so a cyclic read returns last frame's
  value = one-sample feedback). Lazy + sweep: `Signal.sweep()` (= `__rt.afterProcess`) reads
  every top-level signal after `process()` so unread stateful ones keep moving;
  `Signal.collect(fn)` gathers the signals a Voice's constructor creates into `voice.signals`,
  swept by the synth for sounding voices. Inputs are number | function | anything with `.value`
  (`val(x)`). Everything is a Signal; filters take the input first (`new SVF(input, cutoff, q,
  output)`; `.high/.band/.notch` are plain getters forcing the step). **Chaining:** `SIGNAL_OPS`
  (sine/saw/tri/pulse/phasor, lpf/hpf/bpf/notch/biquad/onepole/dcblock/delay/smooth,
  add/mul/map/scale) is installed on `Signal`, `Param` and `Probe` prototypes by `Signal.define`
  (the library reaching into runtime classes, on purpose); the receiver is the first input.
  `signal(x)` wraps a function (`Fn`), a number (`Const`) or a valued thing (`Of`);
  `add(...xs)`/`mul(...xs)` are the chains as calls (reduce; empty = 0 / 1). **Hard sync:**
  `Phasor(freq, phase, sync)` / `.pulse(width, sync, phase)` / `.saw(phase, sync)`: the slave
  restarts at each rising zero crossing of the sync signal (any waveform; a phasor never
  crosses), at the interpolated fraction of the sample; Saw/Pulse smooth the restart edge
  one-sidedly (`syncFrom`). `Sine.pm(x)` is phase modulation in radians (FM/feedback the DX7
  way; frequency-input FM of a self-modulated operator leaks DC into pitch). `this.pitch` is a
  voice's Hz signal. Nothing runs in the UI realm. No allocation in `compute()`. The top-level
  list is `__rt.signals`, emptied by `begin()` like the param handles. **Idioms** (`docs/api.md`,
  "The shape of a patch"): graphs built at top level / in a Voice ctor by chaining from params,
  `input(c)`, probes or `signal(n)`; `process()` reads one `out.value`, a voice builds
  `this.outL`; `map` for arithmetic, a plain function for a non-signal value; no `??=` around
  signals — `state` holds data only (a `Delay` takes a `Float32Array` kept in `state` so echoes
  ring through a save). Examples follow these; the Claude guide teaches them.
- **Synth framework** (library code, `Voice` + `Synth` in default-library/library.js, both Signals):
  the patch does `const synth = new Synth({voice, …})` at top level (not in `init()`: a scope's
  probe declared there would be invisible to the UI realm), forwards `onMidi(m)` →
  `synth.onMidi(m)` and reads `synth.value` (left mix) / `synth.outR.value` (right;
  `synth.outL` = the synth) in `process` (block patches: `synth.processBlock(inputs, outputs,
  frames, midi, midiCount)`). A voice's sound is `this.outL` (+ `this.outR`, defaulting to
  `outL`), built in its constructor. **One MIDI protocol: every `Signal` has `onMidi(m)` (no-op)
  and `done()` (true).** `ADSR.onMidi`: noteOn → `trigger()` unless `m.legato`, noteOff →
  `release()`; `done()` = idle. `Voice.onMidi(m)` hands the message to `this.signals`;
  `Voice.done()` = gate off and every signal done (so a voice with no envelope is gated). The
  synth sets the voice's facts (`_start`), marks `m.legato`, and calls `v.onMidi(m)` for note
  on/off and the channel's cc/bend/aftertouch; the messages it makes itself (`_on` for the mono
  stack's fall-back, `_off` for pedal-up/all-notes-off/resize) come from `midiMessage`.
  `synth.noteOn(note, velocity01, channel)`/`noteOff(note, channel, rel01)` build messages the
  same way (for arpeggiators). No per-type voice hooks (`noteOn`/`noteOff`/`pitchBend`/…):
  override `onMidi(m)` and call `super.onMidi(m)`. `Synth.compute()` sums active voices, sweeps
  `v.signals` (the voice itself filtered out) and frees done ones. No `render`/`process`.
  `EnvelopeProbe.watch(env, voice)` in a constructor keeps a probe written. **Expression is
  signals:** `voice.bend/pressure/slide` and `synth.bend/pressure/modWheel` are `Hold` signals
  (no memo: `.value` is the latest `set()`, so a read in the voice's `onMidi` at the noteOn sees
  the CC that preceded the note); the synth writes them through `Synth._set`, which skips
  anything that isn't a `Hold`, so a voice may assign its own signal. The top level runs every
  save, so the synth is rebuilt and held notes stop — **no voice migration, by design**: "a rule
  you can state in one sentence beats a heuristic". Dispatch is sample-accurate. No
  auto-wiring: the patch connects the synth to its hooks itself. **MPE** = per-channel
  expression (`synth.channels[1..16]`: bendRaw, pressure, slide, announced bendRange) + each
  voice's `channel`; a message on a channel reaches that channel's voices, or every voice if
  the channel is the zone master (only from RPN 6 or `mpe.master` — a LinnStrument uses all 16
  channels with no master). Bend range (`bendRangeOf(ch, dir)`): RPN 0 for its channel; else
  an MPE member (notes seen on ≥2 channels, logged, or a zone announced — or, with
  `mpe.bendRange` given, any channel but 1) → `mpe.bendRange` > ±48; else (a plain keyboard's
  wheel, the master) `bendRange` (2), which may be `{down, up}` (each a number or a param; a
  param's change re-bends held notes, checked per frame in `compute`). `SlideFix` (library): per-channel CC 74 conditioner for
  controllers like the K-Board-C (coarse strike value, then a jump): a delta beyond `jump` (24)
  is absorbed so the delivered value stays continuous; note-off resets the channel.
  `slideFix(opts)` registers it as a `midiTransform` (per compile); `SlideFix.transform(m)` is
  the class behind it. `Synth.processBlock` dispatches through `RT.midiIn` too.
  `UPAudioUnit.supportsMPE` returns YES (Logic passes per-channel MIDI through; no RPNs seen from
  it). Sustain/all-notes-off are always global.
- **Components:** `aumu` (instrument), `aumf` (MIDI + sidechain audio), `aufx` (effect), same
  subtype/manufacturer; build.sh runs auval on all three. Hosts match by those 4CCs; the names
  are display only. The two effects carry suffixes (`(MIDI + audio)`, `(audio effect)`) because
  Live shows all three under one icon and one name.
- **Files:** `UPFileSync` owns `~/Music/Universal Plug-In/` (real home via `getpwuid`; sandbox
  entitlement `temporary-exception.files.home-relative-path.read-write`): `libraries/`,
  `library-versions/` (through `UPLibraries`), `patches/*.js`, `media/`, `history/`, `backups/`.
  It watches the directories with vnode dispatch sources (one per directory: they don't see
  into subdirectories — so also the folder of the library in use and its `examples/`, re-aimed
  when it changes) plus a 2 s poll and compares contents (editors rename over files). Our own writes are remembered so they don't
  echo. `UPAudioUnit` owns the sync so external edits work with the window closed; the VC only
  mirrors.
- **Libraries are folders** (`UPLibraries`):
  `libraries/<uuid>/` = yours (live, editable, followed), `library-versions/<id>/<fp>/` =
  frozen (read-only files, pinned; id `default` or a uuid). A folder: `name.txt`, `library.js`,
  `new-{sound,synth,effect}.js` (starters, `{{name}}`), `examples/`, `README.md`?, and on a
  frozen one `origin.txt`. **Fingerprint** = `UPFingerprint.c` (plain C, CommonCrypto; shared
  with uprender `--fingerprint`, checked against `tests/js/fingerprint.js`): SHA-256 over
  sorted relative paths + lengths + contents, line endings normalized in .js/.md/.txt, skipping
  top-level name.txt/origin.txt and hidden files; 12 hex digits name folders. The bundle's
  `default-library/` (folder reference) is installed on launch as
  `library-versions/default/<fp>/` if absent (never removed: projects we can't see may name
  any version); a Debug build leaves the current one writable (`editable`), Release chmods
  frozen files read-only. **The @library line** (`+[UPLibraries refInSource:legacyName:]`,
  `+stampLineFor:`): `// @library: <id> [<fp>] (<name>)`, name ignored when read; yours
  without fp (followed), frozen with it (pinned). `-resolve:` rules: nothing/`default` → the
  current default; `default <fp>` → that version, else current + `note`; `<uuid>` yours →
  live; `<uuid> <fp>` → live if its fingerprint is `<fp>` now, else that version, else yours
  (note), else the id's newest version (note); missing → default + note. Native writes the
  line into a new patch (`newPatchSourceNamed:kind:` from the library's starter) and a loaded
  example (`sourceByStamping:`), so neither switches the instance; the page writes it before
  every save of the patch (`stampLibrary` replaces any `// @library:` line in the leading
  comments with native's `libFiles.stamp`; the line is always the file's first line (the user,
  2026-12-03: at the end of the opening comment, where it sat from 2026-11-25, it was in the
  middle of the editor's first screen; under the title, before that, it split the title's
  sentence) and one found elsewhere among the leading lines moves there, as one undoable edit;
  whatever reads a title skips it (`patchTitle()`, `+titleOfExample:`, ui-host's `patchKey`); `+[UPLibraries
  source:withStampLine:]` does the same natively; skipped for a linked example — Debug) and
  when the menu is used (`stampOnLibraryChange`). In the patch editor the line shows as a chip
  (`markStamp`: an atomic `markText` with `replacedWith` — "library **Default** this version ▾";
  the text stays in the file and in line numbers; a click opens the library tab's file menu). A
  stamp added to a patch that had none says so in a toast (the lines below it moved down one);
  dev-mock stamps a loaded example the way native does. A switch from the library menu (pick, copy,
  new) shows `#notice` afterwards ("Now on X: restarted, knobs kept", *Switch back*, 6 s); the
  menu's Libraries heading says beforehand what a switch resets. Native reads it
  (`adoptLibraryStampIn:` → `useLibraryRef:why:`) on link, on an external edit of the linked
  file, and in `setFullState`. One library per instance: `UPFileSync.libraryRef` (what's asked)
  → `.library` (`UPResolvedLibrary`: folder, name, yours, editable, origin, note).
  `JSEngineSetLibrarySource(src, "library.js")` — every library's errors read `library.js:N`
  → context restart at the next render (it defines globals; can't be hot-swapped);
  **parameter values are kept by name** (not a patch switch). A library that doesn't parse is
  refused on the render thread (`JSCheckScriptSyntax` in the live context) and the previous
  one keeps running; one that throws when evaluated leaves the patch running without it.
  Either way the error is on the engine's separate library channel (`JSEngineCopyStatus`'s
  `library` buffer; "" = fine, persists until the next library change) — the patch's
  status/isError never mention it. A frozen library's save is refused natively and in the page
  (Save → *Make my own copy*, chip `frozen`, CodeMirror read-only). Make my own copy /
  New library… (from `empty-library/`: starters that use only what's built in) / rename
  (`name.txt`) / delete (yours only → `backups/deleted libraries/`). **Projects:**
  `fullState.library` = `{id, fp?, name}`; on restore the patch's line wins, else `library`,
  else (a project from before library folders) `libraryFile` or `default.js` through
  `libraries/.migration.json`. `libraryFile` is never written. **Migration**
  (`UPLibraryMigration`, once, at `UPFileSync` init after the default is installed, when
  `library/` or `examples/` exists and `.migration.json` doesn't): copies library/,
  examples/, patches/ to `backups/<date> before library folders/` first (no copy → no change);
  default.js identical to the shipped `library.js` → the default, else "My library"; other
  `library/x.js` → libraries named x (with the default's starters); every patch gets its line
  (history snapshot first); an edited example → `patches/<name> edited.js`; then library/ and
  examples/ are removed. Linked patch (`fullState.patchFile`) → `sourceCode` → hot swap.
  `ui-host.js`'s fold key skips the line.
- **Media** (`media/`, same folder, no extra entitlement): `media(name)` in runtime.js keeps
  handles by name in the runtime (so a save never re-reads) and calls native `__mediaRequest`;
  the engine queues names under `statusLock` (`JSEngineCopyMediaRequests`), `UPAudioUnit`
  decodes on a serial queue with `AVAudioFile` (cached per name) and `JSEngineDeliverMedia`
  pushes a copy onto an atomic list that the render thread drains at the block boundary
  (`jse_drain_media`): each channel becomes a Float32Array that *owns* its bytes (JSC frees
  them) and `__rt.deliverMedia(name, channels, sr, frames, error)` fills the handle and runs
  `onLoad`. `media.files` = `JSEngineSetMediaFiles(json)` (atomic string, also given to new
  contexts); `media.write` = `__mediaWrite` copies the samples on the render thread (an
  accepted hiccup) onto an atomic list `JSEngineTakeMediaWrites` → 32-bit float WAV via
  `AVAudioFile`. `UPFileSync` watches `media/` with size+mtime stamps; a changed file is
  re-delivered to handles that asked for it. The UI realm asks through the page (`mediaGet`
  → `__setMedia` base64 → transferred ArrayBuffers; `mediaWrite` base64 the other way).
  uprender: `--media <dir>` plays the host's part (a tiny WAV reader/writer).
- **Examples** are the library's `examples/` (`__setPatchFiles`'s `examples: [{name, title,
  needs}]`, file name order, title = first `//` line cut at " — ", `+titleOfExample:`; `needs`
  = `+needsOfSource:`, "midi" / "audio" / "midi audio" / "" read from the code by regex: the
  menu draws the kind's + New icon, checks the example the editor holds (unlinked: by title),
  and on one this component can't feed says which version plays it — it still opens), watched like the
  others; `starters: {sound, synth, effect}` says which starters the library has (+ New greys
  out the others). **Debug builds link examples** (`examplesLinked`, `#if DEBUG` in
  `pushPatchFiles`): the page posts `linkPatch` with `examples/<name>`, which
  `urlForPatch:`/`isValidPatchPath:` map into the library's `examples/`, so Save writes the
  example and an external edit hot-swaps — the default library is developed without
  rebuilding. Release loads them unlinked (`loadExample`, stamped). **Every library's examples
  are listed** (`otherExamples: [{id, name, examples}]`, UPFileSync's `otherExamples`, in
  listing order, empty ones left out): the page shows the current library's, then a row per
  other library that opens in place (open by default when the current one has none); picking
  one posts `loadExample {name, library}` and native switches the instance to that library
  (`exampleSourceNamed:inLibrary:` → `useLibraryRef:`) before loading it — always unlinked.
  A library with no examples must never leave the menu empty. `Tools/default-library.sh`
  moves edits between the installed default and the repo; `test.sh` notes drift (tests read
  the repo's).
- **Parameters:** 64 fixed slots (`JSE_MAX_PARAMS`; a 32-entry `paramDecls` from an older state
  restores into the first 32), addresses 0..63, identifiers `p0..p63`. `_Atomic float
  paramValues[64]` lives in the engine (survives saves/reset/realloc; the host owns values).
  `runtime.js`'s `param()` calls native `__declareParam` during compile+`init()` only;
  declaration order = slot. Rule at declaration: values follow names (a name from the previous
  compile, any slot, carries its value, clamped); new name → default; a slot no longer declared
  → 0 once the compile succeeds (`jse_commit_param_decls`: the host is told all 64 exist, so a
  controller's LED ring or the host's slider shows which are in use; `syncTreeFromEngine`
  copies unused slots too); a patch switch (`switchToSourceCode:` = `JSEngineRequestReset` +
  `JSEngineSetPendingSourceResettingParams`, used by link/example) → fresh `state` and all
  defaults, so nothing leaks from the previous patch into a `??=`. Decls are published under
  `statusLock`; `UPAudioUnit` polls them at 10 Hz on the main queue and **rebuilds the
  `AUParameterTree`** (names/ranges are read-only on `AUParameter`). Host automation arrives as
  `AURenderEventParameter` in the render block. `fullState` stores `paramDecls` JSON and
  restores the tree *before* `super setFullState`. **The tree's values are copied from the
  engine** (`syncTreeFromEngine`: after every decls poll that saw a change, and at the top of
  `fullState`): a rebuilt tree's parameters start at 0 and `super fullState` saves what the tree
  holds, so without the copy a project would save 0 for every untouched knob. `stateVersion` 2
  marks states saved with the copy; restoring a version 1 state puts a knob sitting exactly
  where 0 clamps back at its default.
  **Hosts see positions, not values: every one of the 64 parameters is 0..1, generic unit, the
  same flags in every slot** (`buildTreeFromDecls:`), with the patch's text through the tree's
  string callbacks (`UPValueText`, the library's `Knob.fmt` in C: "600 Hz", "Square").
  `JSEParamFromPosition` / `JSEParamToPosition` (JSEngine.h, inline: log scale for `curve`,
  snapping for `step`, the library's `Knob.fromNorm`/`norm`) convert at the four places a value
  crosses: the tree's observer and provider, `syncTreeFromEngine`, `setParamValue:`, and the
  render block's parameter events (from `RenderState.scales`, a double-buffered atomic copy of
  the published tree's ranges, written in `publishTree:`). The engine, the page and
  `paramDecls` keep the patch's units. Why: AudioToolbox keeps a v2 host's view of each
  parameter's range for the life of the instance (`AUParameterCache`, created at the first
  parameter call, dropped only on "parameter list changed", which the bridge never sends), and
  Live maps a controller's knob and its own slider through it (`AUParameterValueFromLinear` /
  `ToLinear`): with real ranges, after a patch change it sent the previous patch's numbers (a
  300..2400 Hz cutoff driven with 0.3..12 — the knob in our window jumped to its minimum).
  With one range for everything nothing can go stale, and a controller knob bound to slot N
  works for the Nth parameter of any patch. `stateVersion` 3 marks states whose values are
  positions; an older state (values in the patch's units, which the base class clamps to the
  tree's ranges) is read through `buildLegacyTreeFromDecls:`, a tree with the real ranges put
  in place just for `super setFullState:`. Host automation recorded before version 3 was in
  the patch's units and is not converted (a lane written for 300..2400 now reads as 0..1).
  Never give a slot a range, unit or display flag of its own again.
  **Live and Logic host us through the AUv2 API** (`AudioComponentInstantiate`,
  `kAudioUnitProperty_ParameterList`, `AUEventListener`; v2 parameter IDs are djb2 hashes of the
  identifiers `p0..p63`, not the addresses), and Apple's AUv3→v2 bridge treats a replaced tree
  badly: it forwards no "parameter list changed" (it does forward `currentPreset` → 36,
  `latency` → 12, `fullState` → 0, `factoryPresets`, `channelCapabilities`, `MIDIOutputNames`),
  and the host's side drops every parameter change we send from the replacement until the host
  next asks for the list — a knob moved in our window was not recorded as automation, not
  learned by Live's Configure, not fed back to a control surface. Nothing we send repairs it,
  nor does keeping the old trees alive (tried). So `publishTree:` follows every replacement
  with a `currentPreset` KVO ("the preset changed", the v2 way to say every parameter may
  have changed): Live's handler for it reads the parameter list again (read from Live 12's
  binary: it listens to properties 36/28, 3, 30, 12; a parameter is usable to it when
  readable, writable and min < max; it reads a parameter's name and
  range when the parameter enters its device panel, never again). **Live lists parameters by
  itself only when it creates the device** (no Configure): those that are usable and carry
  neither `ExpertMode` nor `NonRealTime`, if there are 1 to 64 of them
  (`-_PluginAutoPopulateThreshold` in its Options.txt, default 64, at most 128; the count is
  at 0x103056274 in Live 12 Lite 12.4.16, the decision at 0x103178768; a device restored from
  a set takes the set's list instead). It never adds one later. So **ExpertMode marks slot N
  and up, whatever the patch** (`buildTreeFromDecls:`; never "the slots this patch doesn't
  use", as it was until 2026-12-03: Live then listed only what the first tree used, nothing
  for an instance that began without declarations): Live lists the first N at insert and a
  controller's first bank is the first eight parameters of whatever patch is loaded. N is
  `UPAudioUnit.listedParameterCount` (default `UniversalPlugin.listedParameters`: 0, 8, 16 —
  the default; the user found 64 sliders too many —, 32 or 64), read once in init
  (`_listed`): a host reads the flags when it creates the device, so the choice is for
  instances made from now on. The ⓘ sheet's *Parameters exported to the DAW* (`#listedseg`;
  the wording names no host on purpose; bridge `{type:'setListedParameters', count}`, native
  → page `__setListedParameters(chosen, thisInstance)`, which shows `#listednote`, "This
  plug-in was added with N. Add it again for M.", when they differ: the user changed 8 to 16
  and looked at the same device) sets it. A slot
  past N is still added by Configure (ExpertMode doesn't stop that). **Never offer more than
  64** (65 and Live lists none). **The host's name for slot i is "Knob i+1", never the patch's name** (the user's choice,
  2026-12-03; the patch's names are in our window and in `paramDecls`): **Live's names are
  those of the tree at insert, for good** — with the patch's names the user took it for an
  off-by-one (the 303's "Wave, Cutoff, Resonance" over a patch
  whose knobs are Cutoff, Resonance, Release): its handler for "preset changed"
  (0x10305d7b0) only re-notifies every parameter and re-reads values; names are read again
  only on "parameter list changed" (0x10305d4d4), which the bridge never sends — a KVO on
  `allParameterValues`, `parameterTree`, `parameterList`, `factoryPresets` or
  `channelCapabilities` doesn't arrive as one either, nor does a list that really changes (a
  65th parameter with a new identifier in every tree; both tried with auparams). **Our window
  says which knob is the host's "Knob 3":** the library's `Knob` (and knobs.js) draws the
  slot's number in its cell's corner (`.kslot`, `param.index + 1`) and names it in the tooltip;
  a patch's own widgets (the user's Juno sliders) have none. The value text
  under each slider is ours and current, except for a slot whose position didn't change
  (Live asks for text when a value changes) — so after a replacement `nudgeSlots:` shows
  every slot whose declaration changed a hair (0.002) off its position for 0.3 s, then where
  it is: two value events. The hair is added in the tree's value provider (`RenderState.nudged`,
  a mask): a v2 host is given what the provider says, never the value that was set (seen with
  `AUPARAMS_VERBOSE=1`: 0.002 then 0). The engine never sees it and `fullState` clears the
  mask first. Live then shows the new text (the user, 2026-12-03). Replacements are kept rare:
  `seedDeclsForSource:` builds a new instance's first tree from the declarations kept with the
  last-saved patch (`<lastDSPSource key>.paramDecls` default: source fingerprint + decls JSON,
  written by `rememberDecls`), so the first compile changes nothing. `setParamValue:` writes
  the engine itself and tells the tree touch (old value) → value → release: a touch or release
  alone reaches a v2 host as a gesture with no value, so a click that set a value was never
  recorded. What Logic does with the announcement, with 64 parameters named "Knob N" and
  with ExpertMode on those past the setting's count can only be checked in Logic.
- `Extension/Sources/UPAudioUnit.h/.m` — `AUAudioUnit` subclass: buses, parameter tree,
  `fullState` (`dspSource`, `paramDecls`, `stateVersion`), view configurations, render block.
  The render block captures only a C struct.
- `Extension/Sources/UPAudioUnitViewController.h/.m` — hosts the WKWebView. `UPWebView` claims
  first responder on **every** click, cycling through nil when it already has it: the host's
  window can take the keyboard back without telling our hosting window, leaving a blinking
  caret that gets no keys — the cycle makes the remote-view bridge re-assert it; it also claims
  command-key shortcuts. **Typing dead with a blinking caret:** a key the page doesn't handle
  (⌃' held, say) is re-sent by WebKit through `[NSApp sendEvent:]`, the remote-view service
  passes it upstream to Logic, Logic hands it back as a new NSEvent, and it ping-pongs at
  ~60 Hz until the key is released — after which the bridge drops every key until Logic
  restarts. `UPWebView` swallows any second arrival of a key-down (same timestamp/key/mods) in
  `keyDown:` and `performKeyEquivalent:`, so the loop never starts. The page also disables
  text drag-and-drop (`dragstart` prevented, CodeMirror `dragDrop: false`). `UPWebView` logs
  mouseDown/keyDown/bounces/first-responder changes and the page's `keySeen` heartbeat to the
  unified log; the `ViewBridge`/`SkyLight:RemoteViewEvent` subsystems show the bounce itself.
  **White window in Ableton Live after closing and reopening it:** Live hides the plug-in
  window (`windowShouldClose: prevented close`) and hides/detaches the remote view while the
  window is up; CoreAudioKit then hides our view, AppKit repairs the key view path with
  `-[NSView nextValidKeyView]` on our web view, the walk crosses the bridge synchronously
  (`-[NSViewServiceMarshal orderedDrawerAndWindowKeyLoopGroupingViews:]`), ViewBridge asserts
  and cancels the XPC connection, and Live's `AUAudioUnitRemoteViewController` never recovers
  (the same bug blanks JUCE AUv3s in Live 12). Logic orders its window out instead. So
  `UPWebView` returns nil from `nextValidKeyView`/`previousValidKeyView` and
  `viewWillDisappear` resigns first responder and clears `initialFirstResponder` first.
  Reproduced and verified without Live by `Tools/uphost` with lldb on the extension. **Live
  restores the set's state after showing the view:** so `setFullState:` fires
  `sourceRestoredHandler` → the VC pushes `__setCode(code, YES)` to a ready page, or the editor
  and its `ui()` realm would keep the previous code (`uphost restore` reproduces the order and
  reads the `files` os_log line). 20 Hz poll; bridge messages page→native `{type:'ready'}`,
  `{type:'save', code, reset, reload}` (Save / Restart / Reload = restart + params to
  defaults), `{type:'saveLibrary', code, reload}`, `{type:'selectLibrary', id}`, `{type:'newLibrary',
  name}` / `{type:'copyLibrary', name}` / `{type:'renameLibrary', id, name}` /
  `{type:'deleteLibrary', id}` / `{type:'revealLibrary'}` (Finder), `{type:'savePatchToFile', name,
  code}` (the editor's code as a new linked `patches/<name>.js`), `{type:'deletePatch', name}`
  (a history snapshot, then remove — never an example; the linked patch is unlinked, its code
  stays), `{type:'newPatch', name, kind}` (native writes the library's `new-<kind>.js` — `sound`,
  `synth` or `effect`; anything else = what suits the component — with `{{name}}` filled in and
  the @library line, then
  links it like `linkPatch`; `pushPatchFiles` sends `component` (aumu/aumf/aufx) so the
  menu greys out an Effect in the instrument and a Synth in the audio effect), `linkPatch`/`unlinkPatch`/`loadExample`
  (link and example both switch the engine at once — `switchToSourceCode:` — and fill the
  editor; an example via `__replaceCode`, one undoable edit), `{type:'setParam', index, value,
  gesture}`, `{type:'midi', status, d1, d2}` (the UI realm's `sendMidi(status, d1, d2,
  channel)` → `queueMIDIStatus:` → `JSEngineQueueMIDI`, a 64-event single-producer ring the
  render block drains at frame 0 of the next block; uprender `--inject <block>:<hex>`),
  `{type:'openURL'}` (https only); native→page `__setCode(code, fromFile)`,
  `__setLibraryCode(code, fromFile)` (fromFile = undoable replace), `__setStatus(text, isError,
  libraryError)`, `__appendLog`, `__setParamDecls(json)`, `__setParamValues(json)`,
  `__setPatchFiles(json)`, `__setLibraryFiles(json)`, `__setLoad`, `__setEngineAlive(bool)`.
  `ready` asks the engine to republish its status (`JSEngineRepublishStatus`) so a fresh page
  isn't stuck "waiting".
  **`ready` is posted by the last `<script>` in index.html, after `knobs.js`, `chat.js` and
  `ui-host.js`:** native answers it at once with calls into them (`__setUISources`,
  `__setVersion`, `__chat`…); posted earlier, a fast answer hit undefined functions and the
  patch UI never got its sources (the fallback knob strip showed instead). A page call that
  throws is logged (`page call … failed:`, category `ui`), and so is any page script error
  (masked as "Script error." for file:// scripts). Every save is parsed on the main thread first (`JSEngineCheckSyntax`,
  a private context, same wrapper so lines match): a syntax error is pushed to the page
  instantly, engine running or not; the code is still written/queued and the engine reports
  the same error when it runs. `secondsSinceLastRender` (render-block heartbeat) →
  `__setEngineAlive`: the pill says the engine isn't running (power button, track not
  rendering) instead of "compiling…" forever.
- **Pop out** (`popOut`/`popIn` in the VC, bridge `{type:'popOut'}`, ⇧⌘J): moves the one
  WKWebView into an `NSWindow` the extension creates (floating level, frame autosaved,
  `UniversalPlugin.popOut` default remembers it) and leaves an NSButton placeholder in the
  host's view. Works in Logic: the window shows, resizes freely and takes keyboard input — the
  only way around Logic's 4:3 view configurations. Known limit: it orders *under* the host's
  plug-in window whatever level it asks for (the window server draws it but reports it not
  on-screen; the extension isn't an activatable app). While popped out, the host's view holds
  only a compact "Bring the editor back" button and asks for 320×240 (`preferredContentSize`;
  the previous size is asked for again on pop-in) — Live may honour it, Logic sizes AUv3
  views itself (drag it smaller). **Why it can't sit above the host (tried 2026-11-24):** the
  extension runs with `NSApplicationActivationPolicyProhibited` and `setActivationPolicy:`
  (Accessory or Regular) is refused, so it can never activate; Live and Logic cover our window
  with their own as soon as their plug-in window closes (the window is still visible and
  running, just occluded). So the editor still goes with the host's window
  (`viewWillDisappear` pops back in first), and none of: keeping it alive past
  `viewWillDisappear`, `orderFrontRegardless`, `unhideWithoutActivation`, floating levels,
  helps. Diagnosed in Live with occlusion-state logging.
- **Autocomplete** (`complete.js` in the page + `introspect.js` in the UI realm): after each
  load of a patch the realm runs `upIntrospect` (its source is given to the iframe by ui-host.js
  as `upIntrospect.toString()`; plain JS, no DOM, Node-testable) on the globals the runtime /
  ui-runtime / library added (`__baseGlobals` diff, taken first thing in the boot script) plus
  the library's top-level `class/const/let` names and the patch's declared names (`libNames` /
  `patchNames` in the `patch` message; the patch's are read with a `scope` eval closure the
  wrapper passes to `__uiCollect`), and posts `{t:'complete', data}` → `__completeData`. It only
  reads: classes (prototype members, so `Signal.define`'d methods are there; fields from
  `this.x =` in the constructor; statics), functions (params and `return` expressions as text;
  `return p` → p's assignments), and a pseudo-class `MIDI message` from `midiMessage()`.
  The page (`complete.js`) scans the editor's text on every change (declarations, classes,
  params; `onMidi`'s first param is a MIDI message) and infers types from how values are made:
  `new X` → X, a call → what its returns make (ternaries split, several classes → their common
  base, `return this` → the receiver), a field → its initializer; unknown receiver → every
  member of every class (marked a guess). Docs: the comment above a definition or at its line's
  end (`findDoc`), else a header listing line (`//   name(args)  …`), else the base class's /
  the returned class's (`docFor`). UI: `#cmpl` (list + doc pane) and `#cmhint` (the signature
  over a call's `(`), CodeMirror key map while open; ⌃Space / ⌘I force it. The ⓘ sheet's
  *Suggestions* (`#suggestseg`: as you type / when asked / off) and *Argument hints*
  (`#hintswitch`) live in localStorage `editorAssist` (`completeSettings`). Tested by
  `tests/js/complete.test.js` against the real runtime + template.
- `Extension/Resources/knobs.js` — the fallback knob strip; ignores echoed values while dragging.
- **Claude** (`Extension/Sources/UPClaudeSession.h/.m` + `Extension/Resources/chat.js` +
  `claude-guide.md`): native owns the Anthropic Messages API call (NSURLSession, SSE, delegate on
  the main queue), the tool loop and the canonical `messages`; the page renders, in the `help`
  tab (ids `tabchat`/`#chat`; `#chat` is a pane like the editors, `#root.tab-chat`; its `.head`
  holds the model and effort menus; the gear opens `#claudesheet`: the key, the four models
  with a few words each, the thinking switch; ⌘J = `toggleChat` in chat.js, to
  the tab and back to `lastCodeTab`; the tab's dot is `busy` during a turn, `error` after one;
  nothing in chat.js focuses while another tab shows). Prompt layout: `system` = guide +
  runtime.js (cached); each user turn starts with a hidden `<context>` block (library + patch
  verbatim, params, status) then the prompt, both with `cache_control` at request time (never
  stored). Tools: `write_patch`, `write_library`, `edit_file`, `read_patch`, `list_patches`; a write to a
  frozen library is refused before anything is applied (`claudeLibraryEditable`).
  **A write is applied in the page (`__chatApply`/`__chatEdit`, one undoable edit), saved
  through the same path as ⌘S (`savePatchFromPage:`/`saveLibraryFromPage:`), and the tool result
  waits for the engine's status (`noteStatus:` from `pollStatus`, 1.5 s timeout; engine-off and
  unchanged-library short-circuits)** — that loop is what lets Claude fix its own errors; keep
  it. Snapshots to `history/<stem>/<time>.js` before each write (`UPFileSync`); Versions… in the
  file menus lists/loads them. History = complete turns only: Stop/max_tokens/errors roll
  `messages` back to the turn's start. Models: Haiku 5.5, Sonnet 5.5, Opus 5.5 (default),
  Fable 5.2 (`MODELS` in chat.js and `UPCurrentModel` in UPClaudeSession.m change together: a
  saved older id moves to its successor). Effort is always sent (`output_config.effort`: the
  models' defaults differ); every model but Haiku asks for server-side refusal fallbacks
  (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`). Request fields the API
  rejects with a 400 (`thinking`, `output_config`, `eager_input_streaming`, `max_tokens`,
  `fallbacks`) are dropped and the request retried once — that is how API drift shows up; the
  message is shown verbatim. Persisted in
  `fullState.claudeChat` via `UPAudioUnit.chatStateJSON` (caps: 200 KB stored, 12 turns/150 KB
  sent; chat state `v` 2 — a v1 state's saved thinking "off" is ignored). API key: mode-600
  file in the extension container (`+storeAPIKey:`); never sent to the page. Page events:
  `__chat({ev: state|history|turnStart|request|connected|thinkingStart|thinkingEnd|text|
  thinking|toolStart|toolInputDelta|toolInput|toolStatus|toolDone|usage|retry|turnEnd|error|
  reverted|versions})`. The page fills every gap: a `.phase` line ("sending…", "waiting for
  Claude… 3 s · context cached", "reading the result… (round 2)"), the thinking block with a
  clock on every turn (Claude 5 models think whether or not `display: summarized` is requested;
  the toggle, on by default, only expands the summary), card states writing → saving →
  compiling… → verdict with a tail of the code arriving, and a strip of phases at the end. The
  transcript follows new output only while it is scrolled to the end (within 24 px); scrolled
  up, it stays put.
- **Custom UI:** a patch's `ui(root)` runs in a sandboxed iframe (`#uipanel`, at the top of the
  window; `ui-host.js` on the page, `ui-runtime.js` inside) that evaluates runtime.js +
  ui-runtime.js + the library + the same patch source (wrapped, `//# sourceURL=dsp.js`; only
  `ui` is called). Native pushes the two runtime sources on `ready` (`__setUISources`), param
  values (`__setParamValues`, forwarded) and **probes** (`__setProbes`; decls, values and probes
  go on the VC's own 60 Hz timer, `pushLiveState`, only when changed:
  `JSEngineCopyProbeValues`, 65536 `_Atomic float` slots exposed as `__probes`, pushed as
  changed runs `[[offset, [values…]], …]` — `ui-host.js` keeps the whole array and gives a
  rebuilt iframe all of it; `probe("name")` / `probe("name", n)` (`.values` = a subarray view)
  in runtime.js, declaration order = slot, same in both realms — so declare at top level, not
  in `init()`, which the UI realm never runs). In the UI realm `Param.value` reads the host and
  assignment posts `setParam` with begin/move/end gestures (200 ms idle = end); `onFrame(fn)`;
  `state` persists across saves inside the iframe (it is the UI realm's context: recreated only
  on a library change, patches re-evaluated per save, `root` emptied). No `ui()` → the library's
  `addKnobStrip(root)` (no list = every param, `__rt.params`, in declaration order); no
  `addKnobStrip` in the library → `knobs.js` fallback (`#params`). UI errors → `__uiError` →
  `patch.uiError` (pill + line mark; `ui error (dsp.js|library.js|…:N)`), cleared when a new
  patch is sent. The page watchdog (`pingPage`, 4 s) reloads the page if a `ui()` loops. The
  panel's height is its content's (the iframe reports `height` via a ResizeObserver; ≤45% of a window under 720 px tall, else ≤60% of
  the window); a drag on `#uisplit` overrides it until another patch is loaded (`__uiFit` from
  the example/link handlers) — never persisted. `Knob`/`addKnobStrip`, `EnvelopeEditor` and
  `EnvelopeProbe` live in the library's UI section; they only touch the DOM when constructed,
  so the engine can load them. `uiStyle(id, css)` installs a sheet once and **updates it when
  the css differs** (the iframe outlives patch loads, so a restyled `ui()` after an older one
  would otherwise keep the old sheet). `ADSR` has `time`/`stageTime` (seconds) for playheads.
  `EnvelopeProbe(name, voices)` = 3 slots per voice; `Voice.index` is the pool position;
  `follow()` draws a dot per voice. `WaveformView` (canvas overview from a bins probe + in/out
  params + a cursors probe) and `holdButton` (param at max while pressed) serve the Sampler
  example, which records the input into `state.buf` (60 s, survives saves) on the rising edge
  of its `Record` param. **Keyboard:** `KeyboardTracker`, always on as `__rt.midiObserver`, at
  the reserved last 512 probe slots (`KEYBOARD_OFFSET`, nothing declared), four per note
  (velocity, pressure, slide, bend in semitones; channel messages reach the channel's notes,
  ±48 under MPE unless RPN 0 says otherwise); `addKeyboardWidget(root, {low, high, channel,
  collapsed})` (`collapsed` defaults to whether the patch doesn't play MIDI: ui-runtime's
  `__uiBegin` sets `__uiPlaysMidi` before `ui()` runs) draws lit keys with a dot per note (height = slide, size = pressure, sideways =
  bend) and plays with the mouse through `sendMidi` (click = note, lower = harder; vertical
  drag = CC 74; across = glissando; `drag: 'bend'` makes across a pitch bend of the pressed note,
  to the pitch under the mouse (`pitchAt`: a line through each white key's middle, straight
  between neighbours, so a black key's pitch is halfway; the press's own offset from its key's
  pitch fades over the first white key of the drag, so no jump; `xAt` places the dot), capped
  by `bendRange` (default 48), reset on release; it plays on its own `channel` (default 2) and
  announces that channel's range at every press (RPN 0 + null RPN), so the synth applies ±48
  to it whatever its `bendRange`, a controller's wheel on 1 keeps its range, and the synth
  doesn't count an announced channel toward "notes on several channels → MPE"; ⌥ at the
  press swaps the two; a *drag: retrigger / bend* switch under the keys sets it too, remembered per
  patch through `uiFold('keyboard-bend')`; `switch: false` hides it). The mouse's notes show by coming back through the engine.
  Every MIDI example has one. Probe slots follow declaration order identically in both realms,
  so a patch may declare probes, `keys` and scopes in any order; only the verbatim test fixtures
  index slots. **Scopes:** `x.scope(label = '')` on any signal/param/probe/input returns `x` and
  registers a `Scope` (per compile, stamped by `compileCount` like the signal list): a
  601-slot probe (`[newest bin, min, max × 300]`, 2 s), filled in `Signal.sweep()` by reading
  `x.value` every frame (so a scoped signal always runs). `addScopes(root)` draws one
  auto-ranged canvas per scope; the default ui() is `addKnobStrip`, `addScopes`,
  `addKeyboardWidget`, each an `addSection` (collapsible; `{collapsed}` default). **Sections
  pack:** consecutive ones share a `.sections` box (the first puts it at the end of `root`,
  anything else appended to `root` starts a new one) whose children are absolutely placed by
  `packSections` — measured at their natural width (`max-content`, at most the box's; a `.grow`
  one, the scopes, at `min-content`, then widened to the rest of its band and placed again at
  its new height; a `.wide` one, a waveform, the full width), then `placeSections`, a skyline:
  each open one in DOM order at the highest y where it fits, then the leftmost x. Folded ones are
  placed after every open one, whatever their DOM position (which they keep: opened, a section
  returns to it), into the free room, holes included: the highest free place, then the
  leftmost — the end of the top row when it has room — and the next one under the one before
  while that adds no height, else at the next free place (a second column); a row of their own
  only when nothing is free (`tests/js/pack.test.js`). `fitWidth(el, {max})` is for a patch's
  fixed-layout panel (the user's Juno): it wraps el in a box, keeps it at `max-content` and
  scales it (transform) to the box's width, re-fitting from a ResizeObserver on a zero-height
  ruler through a timer — never inside the observer (changing the page's height there raises a
  "ResizeObserver loop" ui error) and never on rAF (no frames while hidden). **The frame always
  sets the scrollbar's 10 px aside** (`html{overflow-y:scroll}` in ui-host.js's frame CSS, the
  right padding 2 px instead of 12; macOS 12's WebKit has no `scrollbar-gutter`): a scrollbar
  that came and went changed the width, a panel scaled to the width then no longer needed it,
  and the UI flipped between two sizes every frame (the user's Juno in Logic, at window sizes
  where the panel is a hair taller than the frame's cap). A ResizeObserver on the box and on each section repacks (one rAF,
  `packLater`); moves glide once the box is `.ready`. Dragging a title (`dragSection`, pointer
  capture, 4 px before it counts; a click folds) shows a dashed `.sslot` where it would land
  — the insertion index whose placed centre is nearest the dragged one's, 14 px hysteresis —
  and reorders the DOM only on the drop (moving the captured element would end its capture).
  Never name an element property `slot` (it's the Shadow DOM attribute: assigning an element
  stores a string). The page remembers folds and order per patch in localStorage `uiFolds` /
  `uiOrders`, keyed by the patch's first line, via `uiFold(key[, folded])` / `uiOrder([keys])`
  in the UI realm and `{t:'fold'}` / `{t:'order'}` messages; `addSection` inserts a section
  before the first sibling the remembered order puts after it. **Panels:** the library keeps a
  registry (`uiPanel(key, {title, about, show, byDefault, available, unavailable})`,
  `uiPanels()`: `LIBRARY_PANELS` — knobs, scopes, keyboard, output — plus the
  patch's, per compile like scopes). `__uiCollect` (ui-runtime) runs the patch's `ui()`, then
  the library's `addPanels(root, custom, {midi})` (`midi`: the patch has `onMidi`, or a
  `processBlock` with ≥4 parameters; `byDefault` may be a function of it, so the keyboard
  shows by default only for MIDI patches; knobs/scopes need params/scopes; output always): without a ui() the defaults less what the user took
  away, plus what they added; with one, only what they added; a key the ui() already built as
  a section counts as the code's (listed, not offered). It returns the menu (`{t:'panels'}`).
  The menu (`#panelmenu`, ui-host.js) opens from the page's round + in the bottom-right corner
  of the patch's UI (`#uiplus` inside `#uipanel`, floating over the iframe: it can sit on the
  corner of a panel that reaches it), always — the user found a *+ Panels* tile among the
  panels too like a folded panel, and never aligned with them (2026-12-03), so the current
  library has none. Frozen library versions from before still draw their tile (`.sect.sadd`,
  `panels` message's `inline` true → the page hides its +; the tile's click calls the UI
  realm's `uiPanelMenu(el)` → `{t:'panelmenu', rect}`): keep that path in ui-runtime/ui-host. A choice toggles, remembered in localStorage `uiPanels` per patch key, sent with
  the patch (`panels`, read by `uiPanelChoice()`), and the UI is rebuilt; *Reset layout* at
  the menu's end forgets the patch's folds, order and choices; a registered panel's
  sections carry a × badge (`.sx`, `{t:'panel'}`). A library without `addPanels` gets the old
  hard-coded default. **Output meter:** `OutputTracker` (always on, `RT.afterProcess` =
  `afterFrame`: sweep, then the frame's output) keeps [peak L, peak R, clip count] in the 4
  probe slots below the keyboard's (`OUTPUT_OFFSET`); `addOutputMeter` draws them. **MIDI in:**
  `MidiTracker` (always on, the same `RT.midiObserver` as the keyboard, so after transforms)
  keeps 2632 slots below the output's (`MIDI_OFFSET`, layout `MIDI_AT`: header with message
  count / clock bpm / transport, per channel count/bend/pressure+1/program+1/RPN 0+1/RPN 6+1,
  16×128 controller values +1, note → channel and velocity, a 64-message ring); 0 = never
  seen, so the UI realm's copy needs no initializing; counters wrap at 2^23.
  `addMidiMonitor`/`MidiMonitor` (panel `midi`, not by default) draws a line per channel, with
  a sparkline per held note under it (`_drawSparks`: the last 2 s by the clock — frames may be
  throttled — of the keyboard tracker's bend/pressure/slide for that note, bend scaled to
  ±max(2, peak) semitones; each lane sits right under the channel's own bend / pressure / slide bar,
  as wide as it (`_placeLanes` measures the bars; no header, no number: the bar's is the latest;
  the note's name only when the channel holds several, `.several`); the panel is 338 px, to the end of the first controller (slide), so clear lines up with it and more controllers wrap; its channel lines sit in a fixed 204 px `.mmbody` (four lines; more fall off the bottom), so playing never resizes it; a released note's line stays
  faint 1.5 s), drops a channel's line 1.8 s after it falls quiet
  with nothing held (faint at 0.8 s) — so MPE's channel-per-note doesn't pile up — and a
  coalescing text log; `tests/js/midi-monitor.test.js` pins the layout. `x.oscilloscope(label = '')` registers in the same list: a 1026-slot
  probe (`[capture count, trigger level, 1024 samples]`) filled with a window starting at a
  rising crossing of the signal's slow running mean (≤60/s; free-runs after 100 ms without a
  crossing), drawn as a line by `OscilloscopeView`. Neither takes options, by design.
- **Page layout:** the patch's UI on the ground (`#params` fallback strip, `#uipanel`), then
  the code sheet (`#sheet`, laid over it: rounded top, `#uisplit` = its grab handle) with one
  bar (`#bar`): the segmented control (`#tabs`: `patch` / `library` / `help`, buttons; the code
  tabs carry a `.dot` mirroring their status chip's class via `setPill`, its text as tooltip —
  shaped by state as well as coloured: filled = running, ring = edited/busy, diamond = error;
  help shows ✦, or a dot while busy/after an error), then the showing tab's group (`#patchhead`
  / `#libhead`: file menu, its status chip right after it, then (spacer) *Save ▾* — `.split`:
  `#run`/`#libsave` + `#runmore`/`#libsavemore` opening `#savemenu` (`openSaveMenu`: Save, Save
  and restart, Save + restart with default knobs; the library's: Save, Save + default knobs); the help intro's
  Examples = `openExamples`, the file menu scrolled to its Examples heading; `#chathead`: hint, Clear, gear), ⌨ no-focus,
  a hairline, ⓘ, pop out, collapse; under the bar the picked file's editor (the other at `flex: 0 0 0px`,
  never `display:none` — CodeMirror can't measure in one; `showTab` refreshes both and scrolls
  the error mark into view). `#root.tab-patch` / `tab-lib` / `tab-chat`; always opens on the
  patch. The ⌨ no-focus chip shows only after a click in the page left it without the keyboard
  (15 s; a window that simply lost focus to the host says nothing). An unlinked patch's file
  button shows its title (first `//` line, cut at " — ", `patchTitle()`) with an `in this
  project only` tag; its menu then starts with *Save to a file…* (the name field, prefilled from
  the title; `{type:'savePatchToFile', name, code}` → native `createPatchNamed:` + the save
  path: the code lands in `patches/<name>.js`, linked, and runs as ⌘S would, state kept). The error line widget adds what still runs (native's " — previous version still
  running" suffix, rephrased) and, for parse errors, a hint at an unclosed bracket above
  (`unclosedBracket`, a rough scan) or the previous non-blank line, tinted `err-near`. The help
  tab's `#chatintro` (chat.js `refreshIntro`: `#chat.fresh` while the transcript is empty, which
  hides `#transcript`; `.nokey` without a key) has two equal halves, side by side when there's
  room: *How a patch works* (process / param / state in three lines, then API reference /
  Examples / Keyboard shortcuts, no key needed) and *Ask Claude* (prompts, Add a key…).
  Collapsed: `{t:'bench', on}` to the iframe → `<html class="bench">`; the panels stay exactly
  where they were (no centring: hiding the code must not move the instrument), and fitting
  (`__uiRoom`) is off, so folded-to-fit sections open again in the larger room.
  Narrow windows (Logic's 4:3 sizes are the common case): ≤900 px "no focus" is its icon and
  the file button drops its `in this project only` tag (the tooltip says it; the tag also
  shrinks first, `flex-shrink: 1000`); ≤760 px the chips show `shortStatus` ("error, line N")
  and keep it — never a dot alone; ≤680 px the help tab drops its ✦ (keeps the word); ≤560 px the group wraps to
  a second row. A click opens a file menu focused on itself (nothing looks pre-chosen; ↓ walks
  the items), the keyboard on its first item. `#srstatus` (`aria-live` polite) reads a file's
  state when its class changes; icon buttons carry `aria-label`s; Esc in the patch's UI posts
  `{t:'esc'}`, which closes the panel menu. Menus (`menuKeys`/`focusMenu`: the file, status and
  panel menus) take the keyboard — ↑/↓/Home/End, Esc gives it back — and their buttons carry
  `aria-expanded`; sheets are `aria-modal`, take focus on open and keep Tab inside; the editors
  are named ("Patch code", "Library code"), and only the showing one is in the Tab order
  (`showTab` sets the other's input `tabIndex = -1`); ←/→ move between tabs. On the help tab
  (`body.on-chat`) the notice and toasts sit above the composer. ⌘\ (`__toggleCollapsed`; the patch's UI forwards it as
  `{t:'collapse'}`) hides the code or brings it back. The patch's UI is fitted to at most 45% of a
  window under 720 px tall (60% otherwise), the same on every tab in a tall window (the bar
  stays put); in a short one the help tab takes 25% (the conversation needs the room, the
  panels fold to fit), and the intro then stacks with *Ask Claude* first. It
  sends that room to the iframe (`{t:'room', px}` → `__uiRoom`): the library's `packSections`
  folds the lowest-ranked open sections for that pass only — decided only when the layout
  changes (`fitKey`: room, width, which sections) and for 1 s after, never because content grew
  while playing (the keyboard folded and opened as the MIDI monitor moved); after that, what
  doesn't fit scrolls — (`PANEL_RANK`: knobs 0, the patch's
  own 1 — any section its `ui()` built counts as its own, `data-own`, set by `addPanels` —, scopes 2, keyboard 3, midi 4, output 5; among equals the last first; never the last
  one open; `autoFolded`, never remembered, undone when there's room; one opened by hand is
  `kept`). Each patch's fitted height is remembered (localStorage `uiHeights`, by patch key) and
  applied the moment the patch arrives, so the sheet doesn't drop once the UI reports; the
  height glides (160 ms) except while dragging; `#params` (knobs.js) stays hidden until the UI
  says whether it has panels (1.5 s fallback). When its content is still taller, `#uimore` (a fade with "more below") shows until the
  iframe reports `{t:'scrolled', atEnd}`, and a click posts `{t:'scrollBy'}`. `#uisplit` is a
  focusable separator (↑/↓, Return fits). Tabs carry `role=tab`/`aria-selected`; the page's own
  toasts and `setStatus()` lines go to `#srstatus` too (a patch's `log()` lines don't). Text
  fields' edges use `--field-edge` (3:1). Typing in a read-only library shows `#notice` (the
  same element as the switch notice, `showNotice`) with *Make my own copy*. Library rows carry
  `names` (native `libraryListing`: each library.js's top-level declarations); the menu marks a
  row whose library lacks names the patch uses from the current one (`namesLost`: comments and
  strings dropped, names after a dot and the patch's own skipped) — "this patch uses X, Y and N
  more, not in it" — and still allows it. After such a switch (`lastSwitch`, until the next
  save) a `ReferenceError` for one of those names says where it came from in the error widget,
  and the notice keeps *Switch back* up. The error widget's
  "may be just above" hint appears only when the error's column is within the line's first
  token (`atLineStart`); UI-realm errors drop the DOM's "Failed to execute … :" prefix, and an
  engine error keeps the line mark over a UI error. The file menus are buttons (`#file`, `#libfile`: the file's name,
  up to 440 px; they give way before the chip, which never shrinks) opening `#filemenu`
  (`fillFileMenu`): first *+ New* with three chips, Sound / Synth / Effect (`NEW_KINDS`;
  `newKindsRow`), or *New library…*; then the folder's files (a check on
  the current one, a × on hover → an inline confirm → delete), the examples, then Versions… and
  Unlink; ↑/↓ and Esc work; a list longer than the room fades at the bottom (`.more`). **Collapsed** (`body.collapsed`, the chevron): the sheet goes, the
  patch's UI fills the window, `#expand` (a tab at the bottom edge with the patch's dot)
  brings it back; `#emptyui` explains an empty window; not persisted. ⌘S/⇧⌘S/⌥⇧⌘S act on the
  showing tab (`activeCm`); nothing focuses the hidden editor. A library save that leaves the
  patch in error while the library tab shows → a toast naming the patch tab. **Sheets**
  (`.sheetwrap` > `.modal`, `openSheet(id)` / `closeSheet()`, `__openSheet` for chat.js): ⓘ →
  `#aboutsheet` (name, version, credits, Theme, Parameters exported to the DAW, the keyboard shortcuts), the help tab's gear →
  `#claudesheet`; over a `--scrim`, inside our own view (no window the host must allow); Esc,
  ×, a click on the scrim close one; their links (`a[data-url]`) post `openURL`. No
  `color-mix()` in the page or the library: macOS 12's WebKit (the deployment target) lacks it
  — tints are tokens (`--ok-tint`, `--warn-tint`, `--err-tint`).
- **Theme:** `theme.js` holds the colour tokens (Night default, Light under
  `<html data-theme="light">`) as `UP_TOKENS_CSS`, installed in the page and given verbatim to
  the patch's UI iframe (`ui-host.js`), so chrome and widgets share one set; old names (`--bg`,
  `--edge`, `--dim`, `--run`, `--busy`) are aliases for old libraries. The preference (`auto` /
  `dark` / `light`) lives in the `UniversalPlugin.theme` default (bridge `{type:'setTheme',
  theme}`, pushed on `ready` as `__setThemePref`); auto follows `prefers-color-scheme`, which
  the web view takes from the host's appearance. A change posts `{t:'theme'}` to the iframe
  (also on its `ready`): `data-theme` there plus a `themechange` event, on which canvases
  redraw. The editors use `.cm-s-up`, coloured from the tokens. Docs: api.md "Colours".
- **Status chips** (`.stat`, one per code tab, next to Save) are computed in the page and kept
  terse: a few words in the state's colour on its tint. A click opens `#statmenu`: the state, a
  sentence on what it means (or native's success text and the load), the whole error, "Show
  line N", and the actions about the engine's state — Restart and *Restart with default knobs* (once called Reload) for the patch, "Save,
  restart with default knobs" for the library (disabled while Claude works). Details also go in the tooltip
  and at the line. Patch: `running` / `edited` / `compiling…` / `saved (audio
  engine is off)` / `saved (no answer from audio engine)` / `audio engine is off` / `waiting for
  audio engine` / `error — see line N`. Library: `loaded` (green, frozen or not: read-only
  is a property, shown as a `read-only` `.ftag` on `#libfile`) / `edited` / `saving…` / `saved (audio
  engine is off)` / `none` / `error — see line N` (`libraryError` arg, persists until the library
  changes). Native's success text (rate, channels, params) and the full error text are the
  tooltips. `log()` lines starting with `\u0007` are `setStatus()` toasts, not log entries; log
  lines are toasts over the editors. Never use alert/confirm/prompt in the page (no dialogs in a
  WKWebView).
- **Errors at the line:** every engine error reads `<phase> error (<file>:<line>[:<col>]): …`
  (`jse_format_exception`); the page parses the parenthesis (`dsp.js` → patch editor,
  `library.js` → library editor) and marks the line: gutter dot (`errors` gutter), tinted line,
  a line widget with the message. Cleared when that file's status is no longer an error. Keep
  the format when adding error paths.
- `Extension/Resources/` — `index.html`, `default-library/` (`library.js`, the starters,
  `examples/`; `examples/01-sine-v1.js` is also the instrument's starter patch; both effects — the MIDI + audio one too, which Live lists as
  an audio effect — start from the library's `new-effect.js`, which passes audio through), `empty-library/`, CodeMirror,
  `dev-mock.js` (fakes files, libraries, statuses).
- `Tools/uprender/main.c` — headless renderer; `tests/dsp/*.js` carry `// @uprender: <args>`.
- `App/` — container app whose only job is registering the extension.

## Rules

- Render thread: no ObjC messaging, no allocation, no locks except the existing short
  `os_unfair_lock` around status/log. Cross-thread handoff is `atomic_exchange` of a pointer.
- Compiles (context creation, `init()`) run on the render thread on purpose; one hiccup per save.
- **Watchdog:** `JSContextGroupSetExecutionTimeLimit` (private JSC API, exported; prototype
  declared in JSEngine.c) is armed on every context: 5 s during compile+init, 250 ms per block.
  A runaway script returns with an uncatchable exception → `jse_report` names the loop → mute
  until the next save. Never remove it: without it `while(1){}` freezes the host's audio thread.
  **It only works because `jse_configure_jsc()` switches JSC to polling traps** via
  `JSC::Options::setOption("usePollingTraps=true")` (mangled symbols, called before the first
  VM): JSC's default interrupt uses Mach exception handlers, which it won't install in a
  sandboxed extension, and JSC ignores `JSC_*` env vars. The call order in that function is
  load-bearing (WTF::initialize → enableRestrictedOptions → options-only init → setOption;
  full JSC init freezes the option block read-only and later writes SIGBUS) — don't reorder
  without re-running the auval reproduction. `JSEngineWatchdogAvailable()` reports whether the
  option took; the compile status says so if not. To reproduce host behavior without a host:
  set the extension's `UniversalPlugin.lastDSPSource` default (the instrument's; `.aufx` / `.aumf`
  suffixed keys for the effects: one last-saved patch per kind of component) to a test patch and run
  `auval -v aumu Unpi InSw` (it renders inside the real sandboxed process); a file in
  `~/Music/Universal Plug-In/` is the only reliable way to get diagnostics out of it.
  DSP load (`JSEngineGetLoad`) is measured per block and shown in the status tooltip.
- Keep `JSEngine.c` compiling as C11 (`clang -std=gnu11`). Keep `index.html` dependency-free.
- ObjC class prefix `UP`. User-facing name "Universal Plug-In"; identifiers `UniversalPlugin`.
- **Never change** the 4CCs (`InSw`/`Unpi`), bundle IDs, or `fullState` keys without a migration:
  they orphan users' sessions.
- **Bump the AudioComponent `version` integers** in `Extension/Info.plist` (all three dicts, e.g.
  260 → 261) whenever anything the host caches changes: channel capabilities, bus layout,
  component names/tags. Logic caches scan results per version and will otherwise keep showing
  the old capabilities (an Audio FX slot offering "Mono" only, after stereo support was added).
  Keep `CFBundleShortVersionString`/`CFBundleVersion` in step.
- After a change to the engine or JS API: `./test.sh`. After a change to the AU shell:
  `./build.sh` (auval). Behavior inside Logic and Live can't be checked from here: say
  explicitly when something needs checking in a host.
- Docs follow the code: a change to the JS API updates `docs/api.md` (and `claude-guide.md`,
  which teaches Claude the same API); a change to how the plug-in is used updates `README.md`.
