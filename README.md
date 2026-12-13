# Universal Plug-In for Windows, with Universal Studio

Make beats, synths and effects inside Ableton Live by connecting blocks, writing JavaScript, or asking an agent. The sound changes while it plays.

![The Sound Canvas playing a groove: drums, bass and arp connected through a morph and a filter to Live Out, with the step marker running across the beat grid](docs/images/canvas.gif)

[Ink & Switch's Universal Plug-In](https://github.com/inkandswitch/universal-plugin), by [Alex Warth](https://alexwarth.github.io/), is a macOS plug-in whose window is a live programming environment. This fork brings it to **Windows as a VST3** and adds **Universal Studio**, a visual way into the same engine. It is an independent fork and not an Ink & Switch release.

## What you can do with it

- **Canvas.** Drop in a beat, a bass and a filter, connect them, and arrange sections into a song. [How the canvas works](docs/canvas.md)
- **Console.** Knobs, a scope, meters, and pads and keys to play.
- **Inspire.** Ready-made synths and effects to start from. Your own patch is kept in a file before one replaces it.
- **Code.** The JavaScript behind the sound. Press Ctrl+S and you hear the change. A save that doesn't compile leaves the previous version playing.
- **Agent.** Describe a sound and watch Claude or Gemini build it step by step. You need your own API key.
- **Classic.** The original Universal Plug-In editor. The window opens here the first time. Press **Studio** for everything above and **Classic** to come back. It remembers which one you used last.

The first parameters of any patch are on the encoders of an **Ableton Move** in Control Live mode. A local **MCP server** lets tools such as Claude Code work with the plug-in while Live is running.

## Install

You need 64-bit Windows 10 or 11, the Microsoft Edge WebView2 Runtime (part of Windows 11) and a 64-bit VST3 host. It is tested in Ableton Live 12.

1. Download `UniversalPlugin-Windows-x64-*.zip` from the [latest release](https://github.com/LiquidError/universal-plugin/releases/latest). Right-click it, choose **Properties → Unblock**, and unzip it.
2. Close Live.
3. Open PowerShell **as Administrator** in the unzipped folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

   Or copy the `UniversalPlugin.vst3` folder to `C:\Program Files\Common Files\VST3\` yourself.
4. Open Live. The plug-ins are under **Plug-Ins → VST3 → Ink & Switch (unofficial Windows port)**. If they aren't, rescan in Live's **Settings → Plug-Ins**.
5. If Windows scales your screen above 100 %, the window looks blurry at first. Right-click the plug-in in Live's browser, turn off **Auto-Scale Plug-in Window** and open the plug-in again. Live 12 has it on for every plug-in, so do it for each of the three you use. [Ableton's advice](https://help.ableton.com/hc/articles/4405388230674) is to turn it off only for VST3 plug-ins with a freely resizable window, which these have.

The download is not code-signed yet, so Windows may warn you about it.

| Plug-in | Use it for |
|---|---|
| **Universal Plug-In** | instruments and the canvas |
| **Universal Plug-In (MIDI + audio)** | effects that also take MIDI |
| **Universal Plug-In (audio effect)** | effects on a track's audio |

To uninstall, delete `C:\Program Files\Common Files\VST3\UniversalPlugin.vst3`. Your patches, libraries and samples stay in `Music\Universal Plug-In\`.

The plug-in also keeps a few files of its own in `%LOCALAPPDATA%\UniversalPlugin\`: the editor's browser data (`WebView2\`), your settings (`prefs.json`, `ui-mode.txt`), your agent API keys (`anthropic-api-key`, `gemini-api-key`, encrypted for your Windows account), and a `server-<number>.json` for each DAW that has the plug-in open, which the MCP server reads to find it. Delete that folder too to remove everything, your API keys included.

To build it yourself, see [Windows/README.md](Windows/README.md).

## A first minute

Add **Universal Plug-In** to a MIDI track. It opens in Classic with a small synth you can play. Press **Studio**, next to Save, and then **Space**. The starter groove plays. Click a few steps in the Beat Grid, turn Cutoff on the Filter, then select the **Intro** tab and press **Play All** to hear the whole song.

Then open **Code**. What you built is a patch, and you can also write one from nothing:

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

That is an eight-voice synth with a knob. Change `saw()` to `pulse(0.3)`, press Ctrl+S, and the next note has the new sound.

## Known issues

- The canvas has limits of its own: it ignores incoming audio, plays 4/4 only and refuses feedback cables. See [its current limits](docs/canvas.md#current-limits).
- Loading an example or a saved patch over MCP replaces the current patch without keeping a copy.
- The latest fixes haven't been tried in a DAW yet. That includes reopening a set with a sample while the plug-in window is closed, turning knobs while notes play, and Stop while the agent works.
- One very large single operation can still close the DAW.
- A save from the editor at the exact moment of a library switch from the library menu can write the previous library's `@library` line.
- The agent's effort setting is now sent to the Anthropic API with every request (and dropped if the API refuses it). This hasn't been checked against the live API.
- Building: `Windows\fetch-deps.ps1` downloads the WebView2 SDK without checking its hash.
- macOS: the sources haven't been rebuilt or tested with this fork's changes, and they drop sample requests past 32 waiting.

## Documentation

- [The Sound Canvas](docs/canvas.md): the idea, the blocks, how it compiles, and its current limits
- [Writing patches](docs/api.md): `process()`, MIDI, parameters, synths and custom interfaces
- [Windows](Windows/README.md): building, testing, releases and the MCP server
- [macOS and the Classic editor](docs/macos.md): the original README
- [macOS development](docs/development.md)

## macOS

The macOS sources are still here, but this fork doesn't publish a macOS build and Universal Studio is Windows only. For the Audio Unit, use the [original project](https://github.com/inkandswitch/universal-plugin).

## Contributing

Report bugs and suggest ideas in [Issues](https://github.com/LiquidError/universal-plugin/issues). Ask there before you build something: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License and credits

MIT. See [LICENSE](LICENSE) for the copyright holders and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for the open-source components.

The engine's design, the patch language, the default library and the Classic editor are the work of Alex Warth and Ink & Switch.
