# The Sound Canvas

The canvas is the first thing you see in Universal Studio: blocks you drop, cables you drag, and a song made of sections. Everything on it compiles to the same JavaScript you could have written by hand, and it recompiles while the music plays.

![The canvas playing a groove: a beat grid sends drums to a filter, a bass and an arp meet in a morph block, and the step marker runs across the grid](images/canvas.gif)

## The idea

A code editor inside a plug-in means you can make any sound without leaving the DAW. It also means you start with an empty page. The canvas is another way into the same engine, for when you have a feeling for a groove and not yet a line of code.

- **Start from music, not from parts.** A block is a musical role, such as a beat, a bass, an arp or a riser. You don't have to build an oscillator before you can hear something.
- **Count in cycles.** One cycle is one bar of sixteen steps. Section lengths, filter rises, fills and A/B swaps are all measured in cycles, so a change lands on the bar.
- **Stay in key.** A section has a scale. The bass, arp and pad take their notes from it.
- **See the whole song.** Sections sit side by side on a map, so an arrangement is something you look at and move around.
- **Nothing is hidden.** The canvas writes a patch. Open the **Code** tab and read it.
- **You and the agent use the same canvas.** It adds blocks, turns knobs and connects cables on the canvas in front of you. You can change anything it made.

## Make something in a minute

1. Add **Universal Plug-In** to a MIDI track and press **Studio**, next to Save. The canvas opens with a three-section starter and stays silent.
2. Press **Space**. The main groove loops.
3. Click steps in the **Beat Grid** to change the drums. Pick another kit.
4. Turn **Cutoff** on the Filter block, then choose **Rise** and tick **Auto-sweep**. The filter now opens across the section.
5. Select the **Intro** tab and press **Play All** in the bottom strip to hear intro, groove and drop in order.

For an empty canvas, open **Library** and choose **Blank Sandbox**. If you have changed the canvas you have open, Studio asks first and keeps it in a file. With **Hints** on, it shows where to drop the first block.

## Blocks

![The Cycle Kick Lab section with the block palette open: a kick and a percussion voice alternate through a Cycle Merger into Drive](images/canvas-blocks.png)

| Block | What it does |
|---|---|
| **Beat Grid** | Kick, snare and hat with four kits: 808, Punch, Crisp, Lo-Fi. 16 steps, or 32 for a pattern two cycles long. *Density* thins it out without erasing your steps. *Swing* delays every other step. |
| **Kick Lab** | A tunable kick: 808, Punch, Zap or Sub. |
| **Perc / Snare** | Snare, Clap, Rim or Zap. |
| **Cycle Merger** | Takes two sounds and alternates them every cycle, every eighth note, or on every fourth bar, or fuses them. |
| **Splice / Fill** | Stutters what goes into it at the end of a cycle. A Beat Grid wired through it also plays a fill every few cycles. |
| **Fuse / Morph** | Balances its two inputs, by knob or automatically over the section. |
| **Sub Bass**, **Synth Arp**, **Mood Pad** | Scale-locked low end, melody and chords. |
| **Sample Drop** | Loops a sample, retriggers it on the beat, or chops it into slices. |
| **Filter Build** | A resonant low-pass. With *Auto-sweep* on, it rises, falls, or builds and drops over the section. |
| **Drive / Dirt** | Overdrive and lo-fi crush. |
| **Space & Echo** | A stereo delay in time with the tempo. |
| **Live Out** | The section's output and level. Every section has one. |

## Cables

**Cyan is sound.** It runs from block to block in the order you connect them, and ends in Live Out. An effect changes what you wire into it and nothing else: put Drive on the bass and the drums stay clean. Several cables into one input are mixed, and you can use as many blocks of a kind as you like.

**Orange is rhythm.** A Beat Grid sends out its steps, with their density and swing. A block follows one grid: a second orange cable into it replaces the first. Without an orange cable a block keeps a steady rhythm of its own:

| Block | With an orange cable | Without |
|---|---|---|
| Kick Lab | The grid's kick steps | Four to the floor |
| Perc / Snare | The grid's snare steps | A backbeat |
| Sub Bass | Eighth notes, resting where the grid is empty | Steady eighth notes |
| Synth Arp | Its own speed, resting where the grid is empty | Steady, at its own speed |
| Sample Drop, *Beat* | The grid's kick steps | Four to the floor |
| Sample Drop, *Chop* | Eighth notes, resting where the grid is empty. A note stops where its slice ends | Steady eighth notes |

A Beat Grid can drive other blocks without being heard itself: leave its Drums output unconnected. A sound wired into its *Kick In* replaces the grid's own kick.

## Playing with Live

The canvas starts with its own tempo and its own Play button. Turn on **Sync**, next to the tempo, and it follows Live instead:

- It uses Live's tempo, and starts and stops with Live.
- It stays in place. Bar 1 in Live is the first cycle of the section, or of the whole song in **Full Song**. Jump in the arrangement and the canvas jumps too.
- While Live is stopped, **Play** runs the canvas at Live's tempo. When Live stops, the canvas always goes quiet.

Sync is saved with the canvas.

## Working on the canvas

| To | Do this |
|---|---|
| Add a block | Open **Blocks** and drag one in, or right-click the canvas for the most common ones |
| Connect | Drag from an output to an input. Cyan is audio, orange is rhythm, and each only connects to its own color |
| Insert into a cable | Drop an effect or a merger on the cable. Hold **Shift** to insert one that is already connected |
| Unplug | Double-click the cable, click a connected input, or select the cable and press **Delete** |
| Move freely | Hold **Alt** while dragging to skip the grid and alignment |
| Pan and zoom | Drag the background, use the mouse wheel |
| Clean up | **Tidy** lays the blocks out from left to right |
| Play or stop | **Space**. Play starts at the top of the selected section |

Deleting a block reconnects what went into it to whatever came after it.

## Sections and the map

![The map: Intro, Main Groove and Build & Drop as three connected cards, each with its cycles, scale, hits and filter](images/canvas-map.png)

Each section is its own canvas with its own blocks, length and scale. **+** adds an empty section or a template. **Extend & Vary** copies the current one with a busier or thinner beat.

The **Map** tab shows them in playing order. Rename them, change their length and play one on its own. The arrow buttons change the order. Dragging a card only moves it on the map. **Section** loops the section you're in. **Full Song** starts from the selected section, plays through the rest and starts over.

## Samples

**Library → Samples** browses folders on your disk and previews files before you use them. WAV, AIFF, FLAC, MP3 and M4A work. A sample you pick is copied into `Music\Universal Plug-In\media\`, so a project keeps working if the original moves. The project itself holds only the file name: take the `media` folder along to another computer, and give two different samples different names, because the second one replaces the first.

Some `.aif` files in Ableton's own Packs are protected and only open in Live. The library marks them and can hide them. To use one, export it from Live as WAV.

## Knobs, Ableton Move and automation

The eight main controls are the plug-in's first eight parameters, always in this order. On an Ableton Move in Control Live mode they are the eight encoders. Live calls them *Knob 1* to *Knob 8*, because it reads the names only once and the patch can change.

| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|
| Filter Open | Morph A-B | Beat Density | Echo Space | Tempo | Play | Full Song | Level |

Knobs 1 to 4 control the selected section, and the first block of each kind if it has several. Tempo does nothing while **Sync** is on. Level is the selected section's output level, and turning it on the hardware moves the other sections along. The canvas sends its knobs to these parameters, but it doesn't follow them: turn Filter Open on the hardware and you hear it, while the Cutoff knob on the canvas stays where it was. Filter Open does nothing while *Auto-sweep* is on with *Drop*, and Morph A-B does nothing while the block morphs by itself.

## The agent

Open **Agent Chat** at the bottom of the canvas and describe what you want: "a dub techno loop, slow filter rise, darker kick". It works on the canvas in steps you can watch. The **Agent** tab has the whole conversation. You need your own Anthropic or Google Gemini API key. Paste it in the settings menu next to the prompt. It is stored encrypted for your Windows user. Your prompts and the parts of the patch the agent reads are sent to the provider you choose.

An MCP client such as Claude Code can do the same from outside the plug-in. See [Windows/README.md](../Windows/README.md#mcp-server).

## Saving

The canvas is saved in your DAW project, inside the patch. To reuse one in another project, name it under **Library → Canvases** and press **Save**. Saved canvases stay on this computer, in the plug-in's browser data and not in the Music folder.

## How it works

```mermaid
flowchart LR
  you[You] --> doc
  agent[Agent or MCP] --> doc
  doc["Canvas document<br/>sections, blocks, cables"] -->|compile| js["One JavaScript patch<br/>8 parameters"]
  js -->|hot swap| engine["V8 engine<br/>in the audio thread"]
  engine --> daw[DAW track]
  engine -->|"step, cycle, waveform"| view[Playhead and scope]
```

1. **The canvas is a document.** Sections, blocks, cables and knob positions are plain data ([`canvasModel.ts`](../Windows/ui/src/canvas/canvasModel.ts)). You, the agent and MCP all change it through the same store ([`canvasStore.ts`](../Windows/ui/src/canvas/canvasStore.ts)).
2. **Each change compiles to one patch.** [`dspCompiler.ts`](../Windows/ui/src/canvas/dspCompiler.ts) writes ordinary JavaScript with `param()`, `onMidi()` and `process()`. Each section becomes a list of blocks in signal order, and [`dspEngine.ts`](../Windows/ui/src/canvas/dspEngine.ts) holds the code that plays them. The document is embedded in a comment at the end of the patch, which is how a project opens with its canvas.
3. **The engine swaps it in while playing.** The patch keeps its position, envelopes and echo in `state`, which survives a save, so the beat carries on.
4. **The engine reports back.** The patch publishes its step, cycle and waveform. The playhead and scopes show what the audio thread is doing.

A canvas edit writes the patch again, so changes you make by hand to a canvas's code last until the next edit. To continue in code, switch to **Classic**, choose *Save to a file…* in the patch menu, and leave the canvas alone from then on.

If the loaded patch isn't a canvas, the canvas doesn't show it. The first change you make there, or Play, asks before it replaces the patch. A patch that is linked to a file stays in that file. Any other is saved to `Music\Universal Plug-In\patches` first, and you open it again under *Your Saved Patches* in **Inspire**. The file holds the code, not the knob positions. The agent has to ask you too, both the built-in one and one connected over MCP, before it changes the canvas.

**Inspire** asks the same question before a preset, an example or a saved patch replaces a patch or canvas of your own, and so does **Library → Canvases** before another canvas does. It doesn't ask when there is nothing of yours to lose: an untouched starter, preset, example or canvas from the Library, or a saved patch without unsaved edits when you open another saved patch. Otherwise a patch linked to a file always counts as yours.

Edits you haven't saved in **Code** or in **Classic** stay when you switch between the two or close the plug-in window, and the agent starts from them. They aren't part of your DAW project, so press Ctrl+S before you close the project or the DAW.

## Current limits

- **It generates sound and ignores incoming audio.** On an audio effect track, use an effect patch instead.
- **MIDI notes** play a simple extra synth on top of the canvas.
- **No feedback cables.** A cable that would send a sound back into itself is refused.
- **4/4 only.** A cycle is sixteen steps, whatever time signature Live is in.
