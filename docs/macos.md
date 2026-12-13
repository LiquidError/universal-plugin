# Universal Plug-In for macOS

> This is the original [Ink & Switch README](https://github.com/inkandswitch/universal-plugin), unchanged apart from the title, this note and the links. It covers the macOS Audio Unit and the code editor in detail. On Windows the same editor is what opens first, and the **Classic** button in Universal Studio brings it back. Use Ctrl where this page says ⌘. For the Windows version and Universal Studio, start with the [main README](../README.md).

Universal Plug-In is a macOS Audio Unit (AUv3) whose window is a code editor. Write a little JavaScript, press ⌘S, and the sound changes while it plays. That JavaScript could be an oscillator, a synth, a strange chorus or a sampler with a UI of its own. It runs inside Logic Pro and Ableton Live, next to the plug-ins you already own.

Plug-in systems make it *possible* to extend a music tool. But writing a plug-in still means leaving the tool to write, compile, load and listen, over and over. Universal Plug-In is an ordinary plug-in with a whole dynamic language and an editor inside. So the loop is type, save, hear.

```js
const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2500, unit: "Hz", curve: "log" });

class SawVoice extends Voice {
  constructor() {
    super();
    this.env = new ADSR(0.005, 0.15, 0.6, 0.5);
    this.outL = this.pitch.saw().lpf(cutoff, 1.2).mul(this.env).mul(() => 0.15 * this.velocity);
  }
}

const synth = new Synth({ voice: SawVoice, maxVoices: 8 });
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = synth.value; }
```

That's a complete eight-voice synth with a knob Logic can automate. Change `saw()` to `pulse(0.3)` and press ⌘S. The next note you play has the new sound.

- **Live programming, safely.** A save that doesn't compile leaves the previous version playing and marks the line. A watchdog catches an infinite loop, so it can't freeze the host.
- **Knobs from code.** `param()` declares a parameter: a knob in the window and an automatable parameter in the host.
- **Readable building blocks.** Oscillators, filters, envelopes, delays and a polyphonic synth framework (with MPE) live in an ordinary JavaScript library file you can read and change.
- **Your own UI.** A patch can draw its own interface with SVG, canvas or plain DOM. Scopes, an on-screen keyboard and envelope editors are included.
- **Your files, your editor.** Patches and libraries are plain `.js` files in `~/Music/Universal Plug-In/`. Edit them in any editor and the running plug-in reloads them.
- **Claude, inside the plug-in.** Describe the sound you want. Claude edits the code, the plug-in compiles it, and Claude fixes its own errors. You need your own Anthropic API key.

This is a project by [Alex Warth](https://alexwarth.github.io/) at [Ink & Switch](https://www.inkandswitch.com), MIT licensed. It uses no JUCE and no third-party frameworks, only Objective-C, JavaScriptCore and a web view. (The editor in that web view is CodeMirror, included in the repository.)

## Install

You need macOS 12 or later (Apple silicon or Intel).

### Download

1. Download `UniversalPlugin.zip` from the [latest release](https://github.com/inkandswitch/universal-plugin/releases/latest) and unzip it.
2. Move `UniversalPlugin.app` to `/Applications`.
3. Open `UniversalPlugin.app` once. When macOS asks whether to open an app from the internet, click **Open**. The app registers the plug-in with macOS. You can quit it right away.
4. Restart Logic or Live so it rescans its plug-ins.

The app is signed with Ink & Switch's Developer ID and notarized by Apple, so macOS knows who made it and that Apple has checked it for malware.

**Uninstall:** delete `/Applications/UniversalPlugin.app`. Your patches, libraries and recordings stay in `~/Music/Universal Plug-In/`. Delete that folder too if you don't want them.

### Build from source

1. Install Xcode (14 or later) and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).
2. Clone this repository and run `./build.sh`. It builds the plug-in, launches the small container app once to register the Audio Unit with macOS, and validates it with `auval`.
3. Restart Logic or Live so it rescans its plug-ins.

[docs/development.md](development.md) has more on building, testing and releasing.

## Where to find it

The plug-in comes as three Audio Units that share the same code. Whether one is an instrument or an effect is entirely up to the JavaScript. The three differ in what the host sends them.

| | Logic Pro | Use it for |
|---|---|---|
| **Universal Plug-In** (instrument) | Instrument slot → AU Instruments → Ink & Switch | synths: MIDI in, no audio in |
| **Universal Plug-In (MIDI + audio)** | Instrument slot → AU MIDI-controlled Effects → Ink & Switch | things that need both, like a sampler or a MIDI-triggered gate: MIDI in, audio in through the Side Chain menu in the plug-in's header |
| **Universal Plug-In (audio effect)** | any Audio FX slot → Ink & Switch | effects: audio in, no MIDI |

In Ableton Live all three are under Plug-Ins → Audio Units → Ink & Switch. The instrument has a keyboard on its icon. Live lists both effects as audio effects, so the suffixes tell them apart. If they aren't there, turn on Audio Units in Live's Settings → Plug-Ins and click Rescan. The app you launched to install the plug-in says the same for both hosts. Both effects start from a patch that passes its input through, so dropping one on a track never replaces the track with a tone.

## A first patch

A new instance starts with a sine wave written by hand:

```js
let phase = 0;
const freq = 220;
const gain = 0.15;

function process(inputs, outputs) {
  const s = Math.sin(phase) * gain;
  phase += 2 * Math.PI * freq / sampleRate;
  if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  outputs[0] = outputs[1] = s;   // one number per output channel
}
```

`process()` runs once per frame of audio. Change `freq` to `330` and press ⌘S. The pitch changes without a click and `phase` carries on, because the plug-in keeps one JavaScript context alive across saves.

The **patch menu** has more examples: knobs, an XY pad, a delay, mono and poly synths, envelope editors, a sampler and a MIDI monitor. Each is a short file you can read, change and save as your own.

[docs/api.md](api.md) explains how to write patches: `process()`, MIDI, parameters, the signal library, synths, custom UIs and audio files.

## The window

![The plug-in's window with the TB-303 example: its knobs, a scope showing the filter ringing, the keyboard with a held note, and the patch's code below](images/window.png)

Top to bottom:

- **The patch's UI.** You get knobs for the patch's parameters, scopes for any signal you append `.scope()` to and a keyboard to play, or whatever the patch's own `ui()` draws. Click a key to play it. A sideways drag is a glissando across the keys or a pitch bend of the note you pressed. The *drag: retrigger / bend* switch under the keys says which, and ⌥ while you press does the other one. These are all panels, which you can fold by their titles. They pack themselves into as little room as they fit in, and folded ones tuck in beside a tall open one. Drag a panel by its title to put it somewhere else. A patch that draws no UI of its own shows everything that applies to it: its knobs, its scopes, a keyboard if it plays MIDI, and the output level. The **+** in the bottom right corner of the patch's UI adds or takes away panels, even in a patch that draws its own UI. Folds, order and added panels are remembered per patch, on this Mac. *Reset layout* in the same menu puts the patch back the way it comes.
- **The code** sits on a sheet laid over the UI. Drag the handle at its top to make room, or double-click it to fit the UI again. To hide the code entirely and play the instrument, click the chevron at the end of its bar or press ⌘\\. The instrument stays where it is. The tab at the bottom edge, or ⌘\ again, brings the code back. In a short window, "more below" at the bottom of the instrument means some panels are below. Click it to scroll to them. A patch that isn't in a file (an example you loaded, a project's own code) is named in the bar by its first comment line and marked *in this project only*. *Save to a file…*, first in its menu, asks for a name and keeps it in `patches/`, linked from then on. The **help** tab is Claude. Before the first message it also explains how a patch works in three lines and links the API reference, the examples and the keyboard shortcuts, which need no API key.
- **Autocomplete** works in both editors, as you type. It offers the names your library and the runtime define, and the patch's own. After a dot it offers what that thing has: `cutoff.` offers `lpf`, `saw`, `scope`…, and inside `class MyVoice extends Voice`, `this.` offers `pitch`, `velocity`… Each comes with its arguments, what it returns and the comment written above it in the library. Inside a call's parentheses a hint shows the arguments, with the one you're typing in bold. It reads the library as it runs, so a library of your own gets the same, and your patch's new names work before you save. Pick with ↑/↓ and Return or Tab, dismiss with Esc, and ask with ⌃Space (or ⌘I). If it gets in the way, *Suggestions* in the ⓘ sheet makes it wait to be asked (*When asked*) or turns it *Off*, and *Argument hints* turns the hint off. Both are remembered for every instance on this Mac.
- **The bar** at the top of the code starts with the tabs: **patch**, **library** and **help** (Claude). Each code tab has a dot in its file's state: green for running, amber for edited, red for an error. Then come the file menu, the file's status right after it, and **Save ▾**. The status is a button. Click it for the details: the whole error, the sample rate, the load. The ▾ beside Save and the status menu both hold **Save and restart** and **Save, restart with default knobs**. A built-in library is marked *read-only* next to its name, and its status says whether it loaded.

The window is dark or light. *Theme* in the ⓘ sheet is Auto, Dark or Light, remembered for every instance on the Mac. Auto follows the host's appearance, which usually follows macOS. The same sheet lists the keyboard shortcuts.

| | code | `state` (data your patch keeps) | knobs |
|---|---|---|---|
| **Save** (⌘S) | saved and running | kept | kept |
| **Save and restart** (⇧⌘S, Save ▾ or the status menu) | saved and running | fresh | kept |
| **Save, restart with default knobs** (⌥⇧⌘S, Save ▾ or the status menu) | saved and running | fresh | back to defaults |

An error shows at its line: a red dot, and the message under the line. The previous version keeps playing. Messages from `log()` appear over the editor for two seconds.

The editor has VS Code's habits. ⌘D adds the next occurrence as another cursor, ⇧⌘L all of them, and ⌥-click one anywhere. ⌥↑/↓ move lines and ⇧⌥↑/↓ copy them. ⇧⌘K deletes a line and ⌘/ comments. ⌘F / ⌘G / ⌥⌘F find, find next and replace.

**Window size.** Logic offers AUv3 views a fixed set of 4:3 shapes, so its window keeps that shape when you resize it. For any other shape, pop the editor out into a window of its own with ⇧⌘J or the pop-out button in the code's bar. The plug-in window keeps a small button to bring it back. macOS keeps the popped-out window under Logic's plug-in window, so move the plug-in window aside. Or hide the code with the chevron at the end of its bar and let the instrument have the whole window.

## Hardware knobs and automation

To the host, every `param()` in a patch is a parameter of the plug-in, in the order the patch declares them. The first `param()` is the host's parameter 1, and so on up to 64. The host sees each one as a knob that goes from 0 to 1 and shows the patch's own text for where it is ("600 Hz", "Square"). So the full travel of a hardware knob or a host slider is the full range the patch declared.

**Ableton Live.** There's nothing to set up. When you add the plug-in to a track, Live lists the first sixteen parameters as sliders in the device (unfold it with the triangle in its title bar). You can automate them, map them to MIDI and turn them from a control surface in its device mode, such as a Behringer X-Touch Mini in Mackie mode. They come eight to a bank, so the first eight knobs are the patch's first eight parameters, whichever patch is loaded. A parameter beyond the sixteen is added the usual way: click **Configure** in the device, move the knob in the plug-in's window, click Configure again.

**How many, and what they are called.** The plug-in's ⓘ sheet has **Parameters exported to the DAW**: None, 8, 16, 32 or 64. A DAW reads this once, when it creates the plug-in, so the choice is for plug-ins you add afterwards. The DAW knows the parameters as *Knob 1*, *Knob 2* and so on, not by the patch's names. Live reads a name once and keeps it, so a patch's names would be wrong as soon as you switched to another patch or reordered its `param()` calls. The value the DAW shows for a knob is the patch's ("1500 Hz"). The names are in the plug-in's own window, where each knob carries its number in the corner. So *Knob 3* in the DAW is the knob marked 3.

**Logic Pro.** Turning a knob in the plug-in's window is recorded as automation in Touch and Latch modes.

The host's numbers are knob positions, so an automation lane is drawn from 0 to 1. The value the host shows beside it is in the patch's units.

## Your folder

On first run the plug-in creates **`~/Music/Universal Plug-In/`**:

    libraries/          your libraries, one folder each (code your patches share)
    library-versions/   libraries you can't change: the built-in default (every version the
                        plug-in has shipped) and, later, libraries you receive
    patches/            patch files an instance can be linked to
    media/              audio files for media() to read and media.write() to write
    history/            a copy of a file before Claude changes it, and of a patch you delete
    backups/            what the plug-in moved aside (a deleted library, an upgrade)

- **Start a new patch** with *New*, at the top of the patch menu. **Sound** is a slowly moving drone that plays by itself, no MIDI. **Synth** is a small polysynth that plays notes from MIDI. **Effect** is a filter that changes the audio coming in. Name the patch and it's created in `patches/`, linked and running. The instrument has no audio input, so it can't make an Effect. The audio-effect version gets no MIDI, so it can't make a Synth. The menu says so. **Link an instance to a file** by picking one from `patches/` in the same menu. Once it's linked, Save writes the file. Editing the file in any other editor reloads it into the running plug-in, window open or not, just like ⌘S. The link is saved with the project. To delete a patch, hover it and click its ×. The plug-in asks first, then moves it into `history/`, so a new patch with the same name finds it under *Versions…*.
- **Examples** come with libraries. The menu lists the `examples/` of the library the patch uses, then every other library's, a row per library that opens in place. An example runs the moment you pick it, unlinked, so Save can't overwrite it by accident. ⌘Z brings back the code you had. An example from another library runs with that library, so the patch switches to it. Each shows what kind it is with the icons of *New*. One that this version of the plug-in can't play says which version does. (The Sampler can't play in the instrument, which gets no audio.) In the library menu, a library that lacks names your patch uses says so ("this patch uses EnvelopeProbe, Synth and 3 more, not in it"). You can still switch. If the patch then breaks, its error says which library the missing name came from and offers *Switch back*.
- **A library** is code your patches share. It's a folder with `library.js`, the starters *New* makes (`new-sound.js`, `new-synth.js`, `new-effect.js`), its `examples/`, and its name in `name.txt`. The built-in **Default** library has oscillators, filters, envelopes, a synth framework and UI building blocks. It's one way to write patches, not the only one. It also can't be changed, because patches made with it rely on it staying the same. So a new version of the plug-in adds a new version of it rather than replacing it. *Make my own copy* (the library tab's button, or the library menu) gives you one of your own with the same files. *New library…* starts an empty one, whose starters use only what's built in. You can rename your libraries, show them in Finder and delete them (into `backups/`).
- **Every patch names its library** on its first line, written by the plug-in. The editor shows that line as a small button that opens the library menu. For a library of yours it reads `// @library: <id> (My library)`, and the patch follows the library as you change it. For a library that can't change it reads `// @library: default 3d2199d3b1d6 (Default)`, which pins the patch to that exact version. Pick another library from the menu and the line follows. Load the patch and the plug-in switches to its library. Saving a library restarts the instance and keeps knob values.
- **From an older version:** the first launch moves `library/` and `examples/` into library folders. An edited `default.js` becomes a library of yours, "My library". Every patch is given the line for the library it ran with. An example you changed becomes a patch ("… edited.js"). Everything it touches is first copied to `backups/<date> before library folders/`.
- Your code is also saved with the project, so a project opens with what it had even without the folder.

## Claude

The **help** tab is a conversation with Claude about the plug-in in front of you. ⌘J opens it, and ⌘J again goes back to the code. Ask in plain words for a new patch, a change to this one or a change to the library. Claude sees the library, the patch, the knobs and the last error, and it edits the code directly. Each edit is one undoable step in the editor and a card in the conversation. Click the card for the diff, or **Revert** to undo it. The plug-in saves and compiles every edit and tells Claude the result, so Claude fixes its own errors before answering. **Stop** (Esc) cancels.

Claude needs an Anthropic API key. The gear in the tab's header opens Claude's settings, where the key goes. It's stored in the plug-in's own sandbox container, readable only by you. There are four models, quickest first: Haiku 5.5, Sonnet 5.5, Opus 5.5 (the default) and Fable 5.2, the most capable. The menu under the prompt switches between them, and the settings say a few words about each. The conversation is saved with the project.

## Troubleshooting

- **The plug-in doesn't show up.** Hosts cache their plug-in scans, so quit and reopen Logic or Live. If that's not enough, run `killall -9 AudioComponentRegistrar` and open `UniversalPlugin.app` once more. `pluginkit -mv | grep -i universalplugin` shows whether macOS knows about it.
- **No sound.** Look at the status next to Save, and click it for the whole message. An exception in `process()` mutes the plug-in until the next save. If the host has switched the plug-in off or the track isn't playing, the status says the audio engine is off.
- **It distorts when you play hard.** The output is clipping, because several voices or a hard hit add up past full scale. End the patch with the library's limiter, `const out = synth.limit();` and `out.value` in `process()`, or turn the level down.
- **⌘S or ⌘F goes to the host.** The editor takes command keys only while it has the keyboard, so click in the code first. The Save button always works.
- **Typing does nothing** (the mouse still works). The keyboard is stuck between the host and the plug-in's window, and after a click in the window the bar shows "⌨ no focus". Click in the code. If that doesn't help, close and reopen the plug-in window.
- **Something's stuck after an edit.** **Save and restart** (⇧⌘S) starts the patch from scratch and keeps your knobs.

## License

MIT. See [LICENSE](../LICENSE). CodeMirror is included under its own MIT license ([THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)).
