export type SocketKind = "pulse" | "audio";

export type NodeType =
  | "beat"
  | "kick"
  | "snare"
  | "cycle-merge"
  | "splice"
  | "bass"
  | "lead"
  | "pad"
  | "sample"
  | "morph"
  | "drive"
  | "filter"
  | "echo"
  | "out";

export type DrumKitStyle = "808" | "punch" | "crisp" | "lofi";
export type KickStyle = "808" | "punch" | "zap" | "sub";
export type SnareStyle = "snare" | "clap" | "rim" | "zap";
export type CycleMergeMode = "alt-cyc" | "alt-hit" | "bar4-b" | "fuse";
export type VibeScale = "Dark Minor" | "Warm Dorian" | "Bright Major" | "Tense Phrygian";
export type FilterCurve = "steady" | "rise" | "fall" | "rise-drop";
export type PlayMode = "section" | "song";
export type SampleMode = "loop" | "beat" | "chop";

export interface SocketDef {
  id: string;
  label: string;
  kind: SocketKind;
  hint?: string;
}

export interface CanvasNode {
  id: string;
  type: NodeType;
  title: string;
  x: number;
  y: number;
  w: number;
  params: Record<string, unknown>;
}

export interface CanvasWire {
  id: string;
  fromNode: string;
  fromPort: string;
  toNode: string;
  toPort: string;
  kind: SocketKind;
}

export interface CanvasSection {
  id: string;
  name: string;
  cycles: number; // 1 cycle = 1 bar (16 steps)
  vibe: VibeScale;
  mapX: number; // position on Map overview canvas
  mapY: number;
  nodes: CanvasNode[];
  wires: CanvasWire[];
}

export interface CanvasDoc {
  version: 1;
  wiring: 2; // the cables decide what is heard. Documents without it are from before (normalizeDoc).
  bpm: number;
  playing: boolean;
  playMode: PlayMode;
  followHost?: boolean; // take tempo, position and play/stop from the DAW
  activeTabId: string; // "song-map" or section.id
  selectedSectionId: string;
  sections: CanvasSection[];
}

export interface SavedCanvasPreset {
  id: string;
  name: string;
  desc: string;
  builtIn?: boolean;
  createdAt: number;
  doc: CanvasDoc;
}

export const SONG_MAP_TAB_ID = "song-map";

export const SOCKET_META: Record<SocketKind, { label: string; color: string; hint: string }> = {
  pulse: {
    label: "Pulse",
    color: "#f97316",
    hint: "Orange connects to Orange — plays a block on the Beat Grid's steps, with its density and swing",
  },
  audio: {
    label: "Audio",
    color: "#38bdf8",
    hint: "Cyan connects to Cyan — carries sound into mergers, FX, or Live Out. An effect changes what you wire into it",
  },
};

export const SCALE_INTERVALS: Record<VibeScale, number[]> = {
  "Dark Minor": [0, 3, 5, 7, 10, 12, 15],
  "Warm Dorian": [0, 2, 3, 5, 7, 9, 10],
  "Bright Major": [0, 2, 4, 7, 9, 12, 14],
  "Tense Phrygian": [0, 1, 3, 5, 7, 8, 10],
};

export interface PaletteItem {
  type: Exclude<NodeType, "out">;
  label: string;
  desc: string;
  tip: string;
}

export const NODE_PALETTE: { group: string; items: PaletteItem[] }[] = [
  {
    group: "Rhythm & Drum Voices",
    items: [
      {
        type: "beat",
        label: "Beat Grid",
        desc: "16 or 32 steps + 4 drum kits",
        tip: "Plays Kick/Snare/Hat, and sends its steps down the Orange cable. Plug a sound into Kick In to replace its kick!",
      },
      {
        type: "kick",
        label: "Kick Lab",
        desc: "Swappable 808 / Punch / Zap kick",
        tip: "Plays four to the floor, or the Beat Grid's kick steps with an Orange cable. Wire Cyan Audio to Live Out, Kick In, or a Cycle Merger!",
      },
      {
        type: "snare",
        label: "Perc / Snare",
        desc: "Snare, Clap, Rim & Cyber Zap",
        tip: "Keeps a steady backbeat, or plays the Beat Grid's snare steps with an Orange cable.",
      },
    ],
  },
  {
    group: "Cycles & Combine",
    items: [
      {
        type: "cycle-merge",
        label: "Cycle Merger",
        desc: "Alternate or fuse A & B by Cycles",
        tip: "Plug two Cyan sounds (e.g. Kick Lab + Sample/Perc) into A & B to alternate every cycle or hit!",
      },
      {
        type: "splice",
        label: "Splice / Fill",
        desc: "Stutter chops & cycle fills",
        tip: "Adds rhythmic stutter chops & extra end-of-cycle fills every 2, 4, or 8 cycles.",
      },
      {
        type: "morph",
        label: "Fuse / Morph",
        desc: "Crossfade or cycle-sweep A ↔ B",
        tip: "Smoothly blends Sound A and Sound B with a manual knob or automatic cycle LFO.",
      },
    ],
  },
  {
    group: "Sounds & Samples",
    items: [
      {
        type: "bass",
        label: "Sub Bass",
        desc: "Scale-locked low end + grit",
        tip: "Locked to your section's Scale. An Orange cable makes it play with the Beat Grid's steps.",
      },
      {
        type: "lead",
        label: "Synth Arp",
        desc: "Melodic pulse that never clashes",
        tip: "Arpeggios locked to your section's Scale. An Orange cable makes it play with the Beat Grid's steps.",
      },
      {
        type: "pad",
        label: "Mood Pad",
        desc: "Wide atmospheric chord bed",
        tip: "Sustained stereo chord texture — great into Filter Build for intros & drops.",
      },
      {
        type: "sample",
        label: "Sample Drop",
        desc: "Import Ableton WAV/AIFF/FLAC/MP3",
        tip: "Loop a sample, retrigger it on the kick, or chop it in 4 slices. An Orange cable makes Beat and Chop follow the Beat Grid.",
      },
    ],
  },
  {
    group: "Shape & FX",
    items: [
      {
        type: "filter",
        label: "Filter Build",
        desc: "Resonant sweep, rise, or drop",
        tip: "Creates tension rises and drops synced automatically across your section's Cycles.",
      },
      {
        type: "drive",
        label: "Drive / Dirt",
        desc: "Warm overdrive + lo-fi bit-crush",
        tip: "Grit and crunch for whatever you wire into it. Drop it on a cable to insert it.",
      },
      {
        type: "echo",
        label: "Space & Echo",
        desc: "Tempo-synced stereo feedback delay",
        tip: "Adds rhythmic dotted-8th or 1/4 echoes that bounce across stereo.",
      },
    ],
  },
];

export function uid(prefix = "n"): string {
  return `${prefix}${Math.random().toString(36).slice(2, 7)}`;
}

// Strict, consistent 2-color socket system:
// - ORANGE ("pulse") = a Beat Grid's steps, into the blocks that play hits. Orange ONLY connects to Orange.
// - CYAN ("audio")   = sound audio signal. Cyan ONLY connects to Cyan.
export function socketsForNode(type: NodeType): { in: SocketDef[]; out: SocketDef[] } {
  switch (type) {
    case "beat":
      return {
        in: [
          {
            id: "kickIn",
            label: "Kick In",
            kind: "audio",
            hint: "Optional: plug Kick Lab, Sample Drop, or Cycle Merger here to replace the grid's own kick.",
          },
        ],
        out: [
          { id: "pulse", label: "Pulse", kind: "pulse", hint: "Sends this grid's steps, density and swing to the blocks it plays." },
          { id: "audio", label: "Drums", kind: "audio", hint: "Sends the drum kit mix to FX, mergers, or Live Out." },
        ],
      };
    case "kick":
    case "snare":
      return {
        in: [{ id: "pulse", label: "Trig In", kind: "pulse", hint: "Connect from Beat Grid Pulse to play its steps. Without a cable it keeps a steady beat." }],
        out: [{ id: "audio", label: "Audio", kind: "audio", hint: "Wire to Cycle Merger, Beat Grid Kick In, Drive, or Live Out." }],
      };
    case "cycle-merge":
      return {
        in: [
          { id: "inA", label: "Sound A", kind: "audio", hint: "First sound source (plays on Cycle 1 / odd hits)." },
          { id: "inB", label: "Sound B", kind: "audio", hint: "Second sound source (plays on Cycle 2 / even hits / Bar 4)." },
        ],
        out: [
          { id: "out", label: "Merged", kind: "audio", hint: "Wire to Beat Grid Kick In, Filter Build, Drive, or Live Out." },
        ],
      };
    case "splice":
      return {
        in: [
          { id: "inA", label: "Audio In", kind: "audio", hint: "Audio to chop & add cycle fills to." },
        ],
        out: [{ id: "out", label: "Spliced", kind: "audio", hint: "Chopped/filled audio output." }],
      };
    case "pad":
      return {
        in: [],
        out: [{ id: "audio", label: "Audio", kind: "audio", hint: "Wire to Cycle Merger, Morph, Filter Build, or Live Out." }],
      };
    case "bass":
    case "lead":
    case "sample":
      return {
        in: [{ id: "pulse", label: "Pulse", kind: "pulse", hint: "Connect from Beat Grid Pulse to play with its steps. Without a cable it keeps a steady rhythm." }],
        out: [{ id: "audio", label: "Audio", kind: "audio", hint: "Wire to Cycle Merger, Morph, Filter Build, or Live Out." }],
      };
    case "morph":
      return {
        in: [
          { id: "inA", label: "Audio A", kind: "audio", hint: "Sound A into crossfade." },
          { id: "inB", label: "Audio B", kind: "audio", hint: "Sound B into crossfade." },
        ],
        out: [{ id: "out", label: "Mix Out", kind: "audio", hint: "Blended audio output." }],
      };
    case "drive":
      return {
        in: [{ id: "inA", label: "Audio In", kind: "audio", hint: "Audio to saturate or bit-crush." }],
        out: [{ id: "out", label: "Driven", kind: "audio", hint: "Gritty audio output." }],
      };
    case "filter":
      return {
        in: [
          { id: "inA", label: "Audio 1", kind: "audio", hint: "First audio layer into filter." },
          { id: "inB", label: "Audio 2", kind: "audio", hint: "Second audio layer into filter." },
        ],
        out: [{ id: "out", label: "Audio Out", kind: "audio", hint: "Filtered audio output." }],
      };
    case "echo":
      return {
        in: [{ id: "inA", label: "Audio In", kind: "audio", hint: "Audio into stereo delay." }],
        out: [{ id: "out", label: "Audio Out", kind: "audio", hint: "Delayed audio output." }],
      };
    case "out":
      return {
        in: [
          { id: "main1", label: "Audio 1", kind: "audio", hint: "Main audio input to Ableton." },
          { id: "main2", label: "Audio 2", kind: "audio", hint: "Second audio input to mix directly into Ableton." },
        ],
        out: [],
      };
  }
}

export function createNodeTemplate(type: Exclude<NodeType, "out">, x: number, y: number): CanvasNode {
  const id = uid("n");
  switch (type) {
    case "beat":
      return {
        id,
        type,
        title: "Beat Grid",
        x,
        y,
        w: 312,
        params: {
          kit: "808" as DrumKitStyle,
          density: 92,
          length: 16,
          swing: 12,
          kick: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0],
          snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
          hat: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1],
        },
      };
    case "kick":
      return {
        id,
        type,
        title: "Kick Lab",
        x,
        y,
        w: 240,
        params: { style: "808" as KickStyle, pitch: 52, decay: 62, punch: 68 },
      };
    case "snare":
      return {
        id,
        type,
        title: "Perc / Snare",
        x,
        y,
        w: 240,
        params: { style: "clap" as SnareStyle, snap: 70, tone: 55, decay: 45 },
      };
    case "cycle-merge":
      return {
        id,
        type,
        title: "Cycle Merger",
        x,
        y,
        w: 244,
        params: { mode: "alt-cyc" as CycleMergeMode, balance: 50 },
      };
    case "splice":
      return {
        id,
        type,
        title: "Splice / Fill",
        x,
        y,
        w: 228,
        params: { everyCycles: 2, glitch: 52 },
      };
    case "bass":
      return {
        id,
        type,
        title: "Sub Bass",
        x,
        y,
        w: 216,
        params: { grit: 42, octave: "Low" },
      };
    case "lead":
      return {
        id,
        type,
        title: "Synth Arp",
        x,
        y,
        w: 216,
        params: { motion: 68, bite: 52 },
      };
    case "pad":
      return {
        id,
        type,
        title: "Mood Pad",
        x,
        y,
        w: 216,
        params: { warmth: 52, shimmer: 58 },
      };
    case "sample":
      return {
        id,
        type,
        title: "Sample Drop",
        x,
        y,
        w: 256,
        params: { file: "", mode: "loop" as SampleMode, pitch: 0, start: 0, gain: 85 },
      };
    case "morph":
      return {
        id,
        type,
        title: "Fuse / Morph",
        x,
        y,
        w: 228,
        params: { blend: 50, cycleAuto: false },
      };
    case "drive":
      return {
        id,
        type,
        title: "Drive / Dirt",
        x,
        y,
        w: 220,
        params: { drive: 58, crush: 22 },
      };
    case "filter":
      return {
        id,
        type,
        title: "Filter Build",
        x,
        y,
        w: 244,
        params: { openness: 72, resonance: 35, curve: "rise" as FilterCurve, autoSweep: true },
      };
    case "echo":
      return {
        id,
        type,
        title: "Space & Echo",
        x,
        y,
        w: 220,
        params: { space: 48, division: "1/8d" },
      };
  }
}

export type SectionTemplateKind = "empty" | "intro" | "groove" | "drop" | "kick-lab";

export function createSectionFromTemplate(
  kind: SectionTemplateKind,
  indexNum: number
): CanvasSection {
  const mapX = 48 + ((indexNum - 1) % 3) * 318;
  const mapY = 74 + Math.floor((indexNum - 1) / 3) * 260;

  if (kind === "intro") {
    const beat = uid("n");
    const pad = uid("n");
    const flt = uid("n");
    const out = uid("n");
    return {
      id: uid("sec"),
      name: `${indexNum}. Intro`,
      cycles: 4,
      vibe: "Dark Minor",
      mapX,
      mapY,
      nodes: [
        {
          id: beat,
          type: "beat",
          title: "Intro Beat",
          x: 24,
          y: 48,
          w: 312,
          params: {
            kit: "808",
            density: 46,
            length: 16,
            swing: 10,
            kick: [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0],
            snare: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            hat: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1],
          },
        },
        { id: pad, type: "pad", title: "Mood Pad", x: 24, y: 432, w: 216, params: { warmth: 42, shimmer: 64 } },
        { id: flt, type: "filter", title: "Filter Build", x: 408, y: 168, w: 244, params: { openness: 34, resonance: 44, curve: "rise", autoSweep: true } },
        { id: out, type: "out", title: "Live Out", x: 720, y: 168, w: 240, params: { volume: 82 } },
      ],
      wires: [
        { id: uid("w"), fromNode: beat, fromPort: "audio", toNode: flt, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: pad, fromPort: "audio", toNode: flt, toPort: "inB", kind: "audio" },
        { id: uid("w"), fromNode: flt, fromPort: "out", toNode: out, toPort: "main1", kind: "audio" },
      ],
    };
  }

  if (kind === "groove") {
    const beat = uid("n");
    const bass = uid("n");
    const lead = uid("n");
    const morph = uid("n");
    const flt = uid("n");
    const out = uid("n");
    return {
      id: uid("sec"),
      name: `${indexNum}. Main Groove`,
      cycles: 8,
      vibe: "Dark Minor",
      mapX,
      mapY,
      nodes: [
        {
          id: beat,
          type: "beat",
          title: "Core Beat",
          x: 24,
          y: 120,
          w: 312,
          params: {
            kit: "punch",
            density: 100,
            length: 16,
            swing: 16,
            kick: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1],
            hat: [1, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1],
          },
        },
        { id: bass, type: "bass", title: "Sub Bass", x: 408, y: 48, w: 216, params: { grit: 44, octave: "Low" } },
        { id: lead, type: "lead", title: "Synth Arp", x: 408, y: 312, w: 216, params: { motion: 70, bite: 56 } },
        { id: morph, type: "morph", title: "Fuse / Morph", x: 696, y: 168, w: 228, params: { blend: 52, cycleAuto: false } },
        { id: flt, type: "filter", title: "Filter Sweep", x: 996, y: 144, w: 244, params: { openness: 84, resonance: 28, curve: "steady", autoSweep: false } },
        { id: out, type: "out", title: "Live Out", x: 1312, y: 144, w: 240, params: { volume: 85 } },
      ],
      wires: [
        { id: uid("w"), fromNode: beat, fromPort: "pulse", toNode: bass, toPort: "pulse", kind: "pulse" },
        { id: uid("w"), fromNode: beat, fromPort: "pulse", toNode: lead, toPort: "pulse", kind: "pulse" },
        { id: uid("w"), fromNode: bass, fromPort: "audio", toNode: morph, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: lead, fromPort: "audio", toNode: morph, toPort: "inB", kind: "audio" },
        { id: uid("w"), fromNode: beat, fromPort: "audio", toNode: flt, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: morph, fromPort: "out", toNode: flt, toPort: "inB", kind: "audio" },
        { id: uid("w"), fromNode: flt, fromPort: "out", toNode: out, toPort: "main1", kind: "audio" },
      ],
    };
  }

  if (kind === "drop") {
    const beat = uid("n");
    const splice = uid("n");
    const echo = uid("n");
    const flt = uid("n");
    const out = uid("n");
    return {
      id: uid("sec"),
      name: `${indexNum}. Build & Drop`,
      cycles: 4,
      vibe: "Tense Phrygian",
      mapX,
      mapY,
      nodes: [
        {
          id: beat,
          type: "beat",
          title: "Build Snare Roll",
          x: 24,
          y: 96,
          w: 312,
          params: {
            kit: "crisp",
            density: 94,
            length: 16,
            swing: 6,
            kick: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1, 1, 1, 1],
            snare: [0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1, 0, 1, 1, 1, 1],
            hat: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
          },
        },
        { id: splice, type: "splice", title: "Splice / Fill", x: 408, y: 144, w: 228, params: { everyCycles: 2, glitch: 52 } },
        { id: echo, type: "echo", title: "Space & Echo", x: 696, y: 144, w: 220, params: { space: 56, division: "1/8d" } },
        { id: flt, type: "filter", title: "Filter Rise → Drop", x: 984, y: 144, w: 244, params: { openness: 74, resonance: 62, curve: "rise-drop", autoSweep: true } },
        { id: out, type: "out", title: "Live Out", x: 1296, y: 144, w: 240, params: { volume: 86 } },
      ],
      wires: [
        { id: uid("w"), fromNode: beat, fromPort: "audio", toNode: splice, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: splice, fromPort: "out", toNode: echo, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: echo, fromPort: "out", toNode: flt, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: flt, fromPort: "out", toNode: out, toPort: "main1", kind: "audio" },
      ],
    };
  }

  if (kind === "kick-lab") {
    const beat = uid("n");
    const kick = uid("n");
    const perc = uid("n");
    const merge = uid("n");
    const drive = uid("n");
    const out = uid("n");
    return {
      id: uid("sec"),
      name: `${indexNum}. Cycle Kick Lab`,
      cycles: 4,
      vibe: "Dark Minor",
      mapX,
      mapY,
      nodes: [
        {
          id: beat,
          type: "beat",
          title: "Beat Grid",
          x: 24,
          y: 72,
          w: 312,
          params: {
            kit: "808",
            density: 92,
            length: 16,
            swing: 12,
            kick: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            hat: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1],
          },
        },
        { id: kick, type: "kick", title: "Kick Lab (808)", x: 384, y: 24, w: 240, params: { style: "808", pitch: 48, decay: 72, punch: 76 } },
        { id: perc, type: "snare", title: "Perc / Zap", x: 384, y: 288, w: 240, params: { style: "zap", snap: 74, tone: 62, decay: 44 } },
        { id: merge, type: "cycle-merge", title: "Cycle Merger", x: 672, y: 120, w: 244, params: { mode: "alt-cyc", balance: 50 } },
        { id: drive, type: "drive", title: "Drive / Dirt", x: 960, y: 120, w: 220, params: { drive: 48, crush: 18 } },
        { id: out, type: "out", title: "Live Out", x: 1224, y: 120, w: 240, params: { volume: 84 } },
      ],
      wires: [
        { id: uid("w"), fromNode: beat, fromPort: "pulse", toNode: kick, toPort: "pulse", kind: "pulse" },
        { id: uid("w"), fromNode: beat, fromPort: "pulse", toNode: perc, toPort: "pulse", kind: "pulse" },
        { id: uid("w"), fromNode: kick, fromPort: "audio", toNode: merge, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: perc, fromPort: "audio", toNode: merge, toPort: "inB", kind: "audio" },
        { id: uid("w"), fromNode: merge, fromPort: "out", toNode: drive, toPort: "inA", kind: "audio" },
        { id: uid("w"), fromNode: drive, fromPort: "out", toNode: out, toPort: "main1", kind: "audio" },
        { id: uid("w"), fromNode: beat, fromPort: "audio", toNode: out, toPort: "main2", kind: "audio" },
      ],
    };
  }

  // Empty sandbox section (just Live Out ready for guided dropping!)
  return {
    id: uid("sec"),
    name: `${indexNum}. Sketch`,
    cycles: 4,
    vibe: "Dark Minor",
    mapX,
    mapY,
    nodes: [
      { id: uid("n"), type: "out", title: "Live Out", x: 696, y: 120, w: 240, params: { volume: 85 } },
    ],
    wires: [],
  };
}

export function createStarterShowcaseDoc(): CanvasDoc {
  const intro = createSectionFromTemplate("intro", 1);
  intro.id = "sec-intro";
  const main = createSectionFromTemplate("groove", 2);
  main.id = "sec-main";
  const drop = createSectionFromTemplate("drop", 3);
  drop.id = "sec-drop";
  return {
    version: 1,
    wiring: 2,
    bpm: 124,
    playing: false,
    playMode: "section",
    activeTabId: "sec-main",
    selectedSectionId: "sec-main",
    sections: [intro, main, drop],
  };
}

export function createBlankCanvasDoc(): CanvasDoc {
  const sec = createSectionFromTemplate("empty", 1);
  sec.id = "sec-sketch";
  return {
    version: 1,
    wiring: 2,
    bpm: 124,
    playing: false,
    playMode: "section",
    activeTabId: sec.id,
    selectedSectionId: sec.id,
    sections: [sec],
  };
}

export function createKickMergerDemoDoc(): CanvasDoc {
  const lab = createSectionFromTemplate("kick-lab", 1);
  lab.id = "sec-kick-lab";
  return {
    version: 1,
    wiring: 2,
    bpm: 128,
    playing: false,
    playMode: "section",
    activeTabId: lab.id,
    selectedSectionId: lab.id,
    sections: [lab],
  };
}

// Default starter remains the showcase preset (also accessible anytime from Library!)
export function createDefaultCanvasDoc(): CanvasDoc {
  return createStarterShowcaseDoc();
}

export const BUILTIN_LIBRARY_PRESETS: SavedCanvasPreset[] = [
  {
    id: "preset-showcase",
    name: "Starter: Intro / Groove / Drop",
    desc: "3 connected sections with Beat Grid, Bass, Arp, Morph, Filter Rise & Echo.",
    builtIn: true,
    createdAt: 1,
    doc: createStarterShowcaseDoc(),
  },
  {
    id: "preset-kick-merger",
    name: "Cycle Kick & Perc Merger",
    desc: "Swap & alternate Kick Lab + Perc Zap across Cycles through Drive.",
    builtIn: true,
    createdAt: 2,
    doc: createKickMergerDemoDoc(),
  },
  {
    id: "preset-blank",
    name: "Blank Sandbox (Guided)",
    desc: "Empty canvas with just Live Out — pair with Hints to explore step by step.",
    builtIn: true,
    createdAt: 3,
    doc: createBlankCanvasDoc(),
  },
];

export function sectionEnergy(sec: CanvasSection): number {
  const beat = sec.nodes.find((n) => n.type === "beat");
  const flt = sec.nodes.find((n) => n.type === "filter");
  const d = beat ? Number(beat.params.density ?? 70) : 35;
  const o = flt ? Number(flt.params.openness ?? 80) : 75;
  return Math.max(15, Math.min(100, Math.round(d * 0.55 + o * 0.45)));
}

const CANVAS_START = "/*__UP_CANVAS_JSON_START__";
const CANVAS_END = "__UP_CANVAS_JSON_END__*/";

export function embedCanvasDoc(code: string, doc: CanvasDoc): string {
  const serialized = JSON.stringify(doc).replace(/\*\//g, "*\\/");
  return `${code.trimEnd()}\n\n${CANVAS_START}\n${serialized}\n${CANVAS_END}\n`;
}

/** The steps of a Beat Grid lane. A 32-step grid that only has 16 written plays them twice. */
export function laneSteps(v: unknown, steps: number): number[] {
  const src = Array.isArray(v) ? v : [];
  return Array.from({ length: steps }, (_, i) => ((i < src.length ? src[i] : src[i - 16]) ? 1 : 0));
}

export type BeatLane = "kick" | "snare" | "hat";
const LANE_OFFSET: Record<BeatLane, number> = { kick: 0, snare: 2, hat: 5 };

/**
 * Whether a written step still plays at a Density of 0..1. The canvas dims the others. The engine
 * decides with the same rule (keeps() in dspEngine.ts), and a test compares the two.
 */
export function densityKeeps(lane: BeatLane, step: number, density: number): boolean {
  if (lane === "kick" && step % 16 === 0) return true;
  return (((step + LANE_OFFSET[lane]) * 7 + 3) % 16) / 16 < density;
}

const NODE_TYPES = new Set<string>(["out", ...NODE_PALETTE.flatMap((g) => g.items.map((i) => i.type))]);

/**
 * Cables for a section from before they decided the sound. Then an effect with a path to Live Out
 * worked on the whole section, also with nothing wired into it, and a drum followed the grid
 * without an orange cable. Draws the cables that keep those sounding as they did.
 */
function wireOldSection(sec: CanvasSection, input: CanvasWire[]): CanvasWire[] {
  let wires = input;
  const typeOf = new Map(sec.nodes.map((n) => [n.id, n.type]));
  const audio = (w: CanvasWire) => w.kind === "audio";
  const takes: [NodeType, Partial<Record<NodeType, string>> | null][] = [
    ["splice", { beat: "inA", kick: "inA", snare: "inA" }],
    ["morph", { bass: "inA", pad: "inA", lead: "inB", sample: "inB" }],
    ["drive", null], // everything
    ["filter", null],
    ["echo", null],
  ];
  const loose = (id: string) =>
    takes.some(([type]) => type === typeOf.get(id)) && !wires.some((w) => audio(w) && w.toNode === id);
  for (const [type, only] of takes) {
    const fx = sec.nodes.find((n) => n.type === type);
    const sink = fx && wires.find((w) => audio(w) && w.fromNode === fx.id)?.toNode;
    if (!fx || !sink || !loose(fx.id)) continue;
    const others = new Set(wires.filter((w) => audio(w) && w.toNode === sink && !loose(w.fromNode)));
    wires = wires.map((w) => {
      if (!others.has(w)) return w;
      const toPort = only ? only[typeOf.get(w.fromNode)!] : "inA";
      return toPort ? { ...w, toNode: fx.id, toPort } : w;
    });
  }
  const grid = sec.nodes.find((n) => n.type === "beat" && wires.some((w) => audio(w) && w.fromNode === n.id));
  if (!grid) return wires;
  for (const n of sec.nodes) {
    const follows = n.type === "kick" || n.type === "snare" || (n.type === "sample" && n.params.mode === "beat");
    if (!follows || wires.some((w) => w.kind === "pulse" && w.toNode === n.id)) continue;
    wires = [...wires, { id: uid("w"), fromNode: grid.id, fromPort: "pulse", toNode: n.id, toPort: "pulse", kind: "pulse" }];
  }
  return wires;
}

/** Brings a saved canvas up to date. Run it on every document that comes from storage. */
export function normalizeDoc(raw: CanvasDoc): CanvasDoc {
  return {
    ...raw,
    wiring: 2,
    sections: raw.sections.map((saved) => {
      // A block from a later version: leave it out, so the rest still opens.
      const sec = { ...saved, nodes: saved.nodes.filter((n) => NODE_TYPES.has(n.type)) };
      const typeOf = new Map(sec.nodes.map((n) => [n.id, n.type]));
      const isPulse = (w: CanvasWire) => (w.kind as string) === "pulse";
      const wires: CanvasWire[] = [];
      for (const w of sec.wires) {
        if (!isPulse(w)) {
          wires.push({ ...w, toPort: w.toPort === "main" ? "main1" : w.toPort, kind: "audio" });
          continue;
        }
        // Effects and pads used to have an orange input that did nothing, and Splice passed the
        // pulse on. Keep only cables from a grid into a block that plays its steps.
        const to = typeOf.get(w.toNode);
        if (!to || !socketsForNode(to).in.some((s) => s.kind === "pulse")) continue;
        const from =
          typeOf.get(w.fromNode) === "splice"
            ? sec.wires.find((x) => isPulse(x) && x.toNode === w.fromNode && typeOf.get(x.fromNode) === "beat")?.fromNode
            : w.fromNode;
        if (!from || typeOf.get(from) !== "beat") continue;
        if (wires.some((x) => x.kind === "pulse" && x.fromNode === from && x.toNode === w.toNode)) continue;
        wires.push({ ...w, fromNode: from, fromPort: "pulse", toPort: "pulse", kind: "pulse" });
      }
      return { ...sec, wires: raw.wiring === 2 ? wires : wireOldSection(sec, wires) };
    }),
  };
}

/** The code without the plug-in's own @library line, so a loaded preset still equals its source. */
export const bareCode = (code: string) => code.replace(/\r\n/g, "\n").replace(/^\/\/ @library:.*\n/m, "").trim();

export function extractCanvasDoc(code: string): CanvasDoc | null {
  // At the start of a line: the text can also be in a name inside the document.
  const lineIdx = code.lastIndexOf(`\n${CANVAS_START}`);
  if (lineIdx < 0) return null;
  const startIdx = lineIdx + 1;
  const endIdx = code.indexOf(CANVAS_END, startIdx);
  if (endIdx < 0) return null;
  const raw = code
    .slice(startIdx + CANVAS_START.length, endIdx)
    .trim()
    .replace(/\*\\\//g, "*/");
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.sections) && parsed.sections.length > 0) {
      return normalizeDoc(parsed as CanvasDoc);
    }
  } catch {
    // ignore malformed embedded doc
  }
  return null;
}
