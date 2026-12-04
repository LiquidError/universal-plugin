# Development

Everything builds from the command line: no Xcode UI, no third-party frameworks. You need Xcode (14 or later) and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`). Node is optional, for the runtime tests.

## Layout

    project.yml                  XcodeGen spec (app, extension, uprender)
    build.sh                     generate + build + register + auval
    test.sh                      headless tests (no host needed)
    release.sh                   signed, notarized, distributable build
    App/                         container app; its only job is registering the extension
    Extension/Sources/
      JSEngine.h/.c              the JavaScriptCore host, plain C (the interesting part)
      UPAudioUnit.h/.m           AUAudioUnit subclass: buses, parameters, state, render block
      UPAudioUnitViewController.*  the WKWebView editor
      UPFileSync.h/.m            ~/Music/Universal Plug-In/: patches/, media/, history/, the library in use; watched
      UPLibraries.h/.m           library folders: libraries/ (yours), library-versions/ (frozen), the @library line
      UPLibraryMigration.h/.m    library/ and examples/ (before library folders) → library folders, once
      UPFingerprint.h/.c         a library folder's fingerprint, plain C (shared with uprender)
      UPClaudeSession.h/.m       the Anthropic API: streaming, the tool loop, the conversation
    Extension/Resources/
      index.html + CodeMirror    the editor page
      runtime.js                 the JS runtime: state, param(), probe(), input(), media(), the per-frame loop, MIDI, math
      default-library/           the default library: library.js (signals and the DSP classes, Voice/Synth,
                                 the UI building blocks), new-{sound,synth,effect}.js, examples/NN-*.js
                                 (01-sine-v1.js is also the starter patch) → library-versions/default/<fp>/
      empty-library/             what New library… copies: starters that use only what's built in
      knobs.js                   the fallback parameter strip
      chat.js                    the help tab (Claude): transcript, composer, the page side of edits
      claude-guide.md            Claude's system prompt (what the plug-in is, the contract, how to edit)
      ui-host.js, ui-runtime.js  the sandboxed iframe a patch's ui() runs in
      dev-mock.js                a fake native bridge for working on the page in a browser
    Tools/uprender/              headless renderer used by the tests
    Tools/uphost/                a minimal AUv3 host for checking the view's lifecycle
    Tools/auparams/              a minimal AUv2-API host for checking that parameter changes reach a host
    Tools/docs-preview/          a local preview of the Markdown docs, styled like GitHub's
    Tools/default-library.sh     moves edits of the default library between your folder and the repo
    Tools/migrate/               runs the library-folder migration on a copy of your folder
    Tools/icon/                  the app icon: icon.svg, and make.sh → App/AppIcon.icns
    tests/dsp/*.js               engine tests, each with a `// @uprender:` directive
    tests/js/*.test.js           runtime tests (node --test) through a vm host that mirrors the engine
    docs/                        this page and the patch reference

[CLAUDE.md](../CLAUDE.md) describes the architecture: the threading rules, the per-frame model, how state and parameters survive a save, the bridge between the page and native code.

## Build

    ./build.sh

This generates the Xcode project, builds Debug (ad-hoc signed), launches the container app once to register the Audio Unit with macOS, and runs `auval` on all three components. Restart the host to pick up a rebuilt plug-in. If it still shows the old one, run `killall -9 AudioComponentRegistrar`.

A copy in `/Applications` (the download, say) and a Debug build register the same plug-in. While they carry the same version, macOS keeps whichever it registered first, even after `build.sh` opens the Debug app. `pluginkit -mv | grep -i universalplugin` shows which one hosts will load. To switch, unregister one and register the other, then restart the host:

    pluginkit -r /Applications/UniversalPlugin.app/Contents/PlugIns/UniversalPluginExtension.appex
    pluginkit -a "$PWD/build/Debug/UniversalPlugin.app/Contents/PlugIns/UniversalPluginExtension.appex"
    killall -9 AudioComponentRegistrar

Do the reverse to go back.

If a host or `auval` still won't find the component, ad-hoc signing may be the problem on your machine. Set `DEVELOPMENT_TEAM` to your team ID, `CODE_SIGN_STYLE: Automatic` and `CODE_SIGN_IDENTITY: "Apple Development"` in `project.yml`, and build again.

Hosts cache what they learn about a plug-in per version. When you change something they cache (channel capabilities, bus layout, component names), bump the AudioComponent `version` integers in `Extension/Info.plist`, all three entries. Keep `CFBundleShortVersionString`/`CFBundleVersion` in both Info.plists in step.

## Test

    ./test.sh

This builds `uprender` and runs every file in `tests/dsp/`. Then it runs the library-folder test (`tests/native/libraries.m`) and the runtime tests with `node --test`. `./test.sh --au` also runs `auval` on the three components. The build is one `clang` line that links `JSEngine.c` directly, signed with the `allow-jit` entitlement.

Each engine test's first line tells the runner how to drive it and what to expect:

```js
// @uprender: --midi 0:903C64 --blocks 200 --expect-rms 0:0.06:0.13
```

`uprender` is handy on its own:

    build/uprender my-patch.js --midi 0:903C64 --blocks 400 --wav tests/out/take.wav && afplay tests/out/take.wav

It can hot-swap a second file at a given block (`--swap-at 200:v2.js`), reset (`--reset-at 200`), load a `--library file.js` (and swap it with `--swap-library-at`), or set parameters (`--param-at 1:0=0.5`) to check what survives.

## The editor page in a browser

    python3 -m http.server 8765 -d Extension/Resources

Then open http://localhost:8765/. `dev-mock.js` fakes the native bridge (files, libraries, statuses). Inside a host, you can inspect a Debug build's web view from Safari (Develop menu → UniversalPluginExtension).

## Developing the default library

The plug-in installs `Extension/Resources/default-library/` as `~/Music/Universal Plug-In/library-versions/default/<fingerprint>/`. In a **Debug** build that version stays writable, so you can develop the default without rebuilding. The library tab saves `library.js`. Picking an example *links* it like a patch file: Save writes the example, and an edit in another editor reloads it.

`Tools/default-library.sh` moves the files between the newest installed version and the repo:

    Tools/default-library.sh            what differs (status)
    Tools/default-library.sh diff       the differences
    Tools/default-library.sh pull       folder → repo
    Tools/default-library.sh push       repo → folder

`./test.sh` mentions it when the two differ. (The tests read the repo's copies.) The next build installs the result as a new version, since its fingerprint changed. Old versions stay (patches may name them).

File names set the Examples menu order. The title is the first comment line, up to " — ".

To try the migration from library files (before library folders) without touching your folder, run it on a copy: `cp -R ~/Music/Universal\ Plug-In /tmp/up && Tools/migrate/migrate.sh /tmp/up`.

## Debugging inside a host

- **The unified log.** The extension logs files, focus and UI events under one subsystem:

      /usr/bin/log show --last 1h --predicate 'subsystem == "com.inkandswitch.UniversalPlugin"'

- **`Tools/uphost/uphost.sh [aumu|aumf|aufx] [hideview|removeview|orderout|restore …]`** is a minimal host. It shows the plug-in's view, hides it the way Ableton Live does (the view goes, the window stays) or the way Logic does (the window is ordered out), and shows it again. Then it reads the verdict from the log. Run it after touching focus or the view's lifecycle. A fifth mode, `hold`, just keeps the view up so you can poke at the running instance (`UPHOST_SECONDS=120` for longer). While it runs, `lldb -p $(pgrep -n UniversalPluginExtension)` attaches to the extension.
- **`Tools/auparams/auparams.sh [aumu|aumf|aufx] [deaf]`** hosts the plug-in the way Ableton Live and Logic do for parameters. That's the AUv2 API: it reads the parameter list once, listens, and reads it again when the plug-in says its preset changed. It loads two patches with different parameters whose `ui()` moves a knob, and counts what arrives. Run it after touching the parameter tree or how the window's knobs reach the host.

  - At load it counts the parameters Live would list in its device without Configure. Live's rule, read from its binary: readable, writable, min < max, neither `ExpertMode` nor `NonRealTime`, and 1 to 64 of them in all. The count must be the plug-in's *Parameters exported to the DAW* setting (16 unless changed) and stay there when the patch changes. That's why `ExpertMode` marks the slots past that count and never "the slots this patch doesn't use".
  - `deaf` ignores the announcement, which shows what Apple's bridge does by itself: nothing arrives once the parameters were replaced.
  - It ends by setting a parameter the way Live does for a knob at its middle, and checks the value and its text. Live calls `AUParameterValueFromLinear`, which uses the ranges AudioToolbox read when the instance was new. That's why every parameter is shown to hosts as a position, 0..1.
  - `AUPARAMS_VERBOSE=1` prints each event as it arrives. A page in a covered window ticks once a second, so the counts drop when the test window is behind another.

- **The audio engine in the real sandbox, without a host.** Set the extension's `UniversalPlugin.lastDSPSource` default to a test patch. (That's the instrument's key. The effects keep theirs under `.aufx` / `.aumf` suffixes.) Then run `auval -v aumu Unpi InSw`, which renders inside the sandboxed extension process.

### Is the JIT on?

JavaScriptCore on Apple Silicon only JITs in a process with the `com.apple.security.cs.allow-jit` entitlement. Without it you silently get the interpreter, about 6× slower. The extension has the entitlement (and the hardened runtime it requires). To measure:

```js
function init() {
  const t = Date.now();
  let acc = 0;
  for (let i = 0; i < 3e6; i++) acc += Math.sin(i * 1e-4);
  log("bench: " + (Date.now() - t) + " ms");   // JIT ≈ 10–20 ms on an M-series Mac; interpreter ≈ 100 ms
}
function process(inputs, outputs) {}
```

## Release

A downloaded app opens on someone else's Mac only if it's signed with a **Developer ID** certificate and **notarized** by Apple. Gatekeeper refuses the ad-hoc build `build.sh` makes. `release.sh` does it all:

    ./release.sh             # Release, universal, Developer ID signed, notarized, stapled → dist/UniversalPlugin-<version>.zip
    ./release.sh --ad-hoc    # a dry run of the build and its checks, no certificate needed
    ./release.sh --skip-notarize   # signed for real, but stops before notarization (to inspect the app)

The one-time setup (the certificate, `xcrun notarytool store-credentials`) is at the top of the script, and `./release.sh --help` prints it.

Before shipping, the script checks that both binaries are arm64 + x86_64, there's no Debug-only `get-task-allow` entitlement, the signature verifies, the notary service says *Accepted* and the stapled app passes `spctl`.

Users unzip, move `UniversalPlugin.app` to `/Applications` and open it once. The host shows the plug-in after a restart. Bump the version (see *Build*) before a release.
