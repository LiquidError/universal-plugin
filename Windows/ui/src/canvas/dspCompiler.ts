import {
  CanvasDoc,
  CanvasNode,
  CanvasSection,
  NodeType,
  SCALE_INTERVALS,
  createSectionFromTemplate,
  embedCanvasDoc,
  laneSteps,
} from "./canvasModel";
import { CANVAS_ENGINE } from "./dspEngine";

/**
 * One sounding block. `a` and `b` are the blocks wired into its inputs (indices into the section's
 * `nodes`, which are in signal order). `key` names its memory: the Nth block of a type has the same
 * key in every section, so a drum tail or an echo rings on when Full Song moves to the next one. `id`
 * is the block on the canvas, which keeps its memory when an edit gives it another key.
 */
interface CompiledNode {
  type: NodeType;
  id: string;
  key: string;
  a: number[];
  b: number[];
  clock: number; // the rhythm it plays: 0 = its own steady one, else the Beat Grid wired to it
  live: boolean; // its main knob is a host parameter
  [param: string]: unknown;
}

/** A rhythm: the steady one, or a Beat Grid's pattern with its density and swing. */
interface CompiledClock {
  key: string;
  steady: boolean;
  steps: number; // 16, or 32 = a pattern two cycles long
  swing: number; // how late the off-beat sixteenths are, in steps
  density: number;
  live: boolean;
  fillEvery: number; // fills from a Splice further down its audio cable (0 = none)
  kick: number[];
  snare: number[];
  hat: number[];
}

interface CompiledSection {
  id: string;
  name: string;
  cycles: number;
  scale: number[];
  clocks: CompiledClock[];
  nodes: CompiledNode[];
  out: number[]; // the blocks wired into Live Out
  level: number;
}

/** A 0..100 knob as 0..1. */
const unit = (v: unknown, fallback: number, min = 0, max = 1): number => {
  const n = Number(v ?? fallback);
  return Math.max(min, Math.min(max, (Number.isFinite(n) ? n : fallback) / 100));
};

const STEADY: CompiledClock = {
  key: "steady",
  steady: true,
  steps: 16,
  swing: 0,
  density: 1,
  live: false,
  fillEvery: 0,
  kick: [],
  snare: [],
  hat: [],
};

function blockParams(n: CanvasNode): Record<string, unknown> {
  const p = n.params;
  switch (n.type) {
    case "beat":
      return { kit: String(p.kit ?? "808") };
    case "kick":
      return {
        style: String(p.style ?? "808"),
        pitch: Math.max(30, Math.min(95, Number(p.pitch ?? 52))),
        decay: unit(p.decay, 62, 0.1),
        punch: unit(p.punch, 68),
      };
    case "snare":
      return {
        style: String(p.style ?? "clap"),
        snap: unit(p.snap, 70),
        tone: unit(p.tone, 55),
        decay: unit(p.decay, 45, 0.1),
      };
    case "cycle-merge":
      return { mode: String(p.mode ?? "alt-cyc"), balance: unit(p.balance, 50) };
    case "splice":
      return { every: spliceEvery(n), glitch: unit(p.glitch, 52) };
    case "bass":
      return { grit: unit(p.grit, 42), root: String(p.octave ?? "Low") === "Sub" ? 24 : 36 };
    case "lead":
      return { motion: unit(p.motion, 68), bite: unit(p.bite, 52) };
    case "pad":
      return { warmth: unit(p.warmth, 52), shimmer: unit(p.shimmer, 58) };
    case "sample": {
      const mode = String(p.mode ?? "loop");
      return {
        file: String(p.file ?? "").trim(),
        mode: mode === "beat" || mode === "chop" ? mode : "loop",
        pitch: Math.max(-12, Math.min(12, Number(p.pitch ?? 0))),
        start: unit(p.start, 0, 0, 0.85),
        gain: unit(p.gain, 85),
      };
    }
    case "morph":
      return { blend: unit(p.blend, 50), auto: Boolean(p.cycleAuto) };
    case "drive":
      return { amount: unit(p.drive, 58), crush: unit(p.crush, 22) };
    case "filter":
      return {
        open: unit(p.openness, 82, 0.05),
        res: unit(p.resonance, 30),
        curve: String(p.curve ?? "steady"),
        auto: Boolean(p.autoSweep),
      };
    case "echo": {
      const div = String(p.division ?? "1/8d");
      return { space: unit(p.space, 45), beats: div === "1/4" ? 1 : div === "1/16" ? 0.25 : 0.75 };
    }
    case "out":
      return {};
  }
}

function spliceEvery(n: CanvasNode): number {
  return Math.max(2, Math.min(8, Math.round(Number(n.params.everyCycles ?? 2)) || 2));
}

function compileSection(sec: CanvasSection): CompiledSection {
  const byId = new Map(sec.nodes.map((n) => [n.id, n]));
  const audioInto = (id: string, ports?: string[]) =>
    sec.wires.filter(
      (w) =>
        w.kind === "audio" && w.toNode === id && byId.has(w.fromNode) && (!ports || ports.includes(w.toPort))
    );

  // Signal order: walk the audio cables back from Live Out, so every block comes after the blocks
  // that feed it. A cable that closes a loop is left out (the canvas refuses to draw one).
  const order: CanvasNode[] = [];
  const index = new Map<string, number>();
  const open = new Set<string>();
  const visit = (id: string) => {
    if (index.has(id) || open.has(id)) return;
    open.add(id);
    for (const w of audioInto(id)) visit(w.fromNode);
    open.delete(id);
    const n = byId.get(id)!;
    if (n.type === "out") return;
    index.set(id, order.length);
    order.push(n);
  };
  const out = sec.nodes.find((n) => n.type === "out");
  if (out) visit(out.id);

  const sources = (id: string, ports?: string[]) => {
    const self = index.get(id) ?? order.length;
    return audioInto(id, ports)
      .map((w) => index.get(w.fromNode) ?? self)
      .filter((i) => i < self);
  };

  // The first Splice a grid's drums pass through adds fills to its pattern.
  const spliceAfter = (id: string, seen = new Set<string>()): CanvasNode | undefined => {
    if (seen.has(id)) return undefined;
    seen.add(id);
    for (const w of sec.wires) {
      if (w.kind !== "audio" || w.fromNode !== id || !index.has(w.toNode)) continue;
      const next = byId.get(w.toNode)!;
      const hit = next.type === "splice" ? next : spliceAfter(next.id, seen);
      if (hit) return hit;
    }
    return undefined;
  };

  // Rhythms: the steady one, then each Beat Grid that sounds or drives a block that does.
  const clocks: CompiledClock[] = [STEADY];
  const clockOf = new Map<string, number>();
  const clockFor = (grid: CanvasNode): number => {
    const known = clockOf.get(grid.id);
    if (known !== undefined) return known;
    const p = grid.params;
    const steps = Number(p.length ?? 16) >= 32 ? 32 : 16;
    const splice = index.has(grid.id) ? spliceAfter(grid.id) : undefined;
    const i = clocks.length;
    clockOf.set(grid.id, i);
    clocks.push({
      key: `grid${i}`,
      steady: false,
      steps,
      swing: unit(p.swing, 10) * 0.4,
      density: unit(p.density, 100, 0.05),
      live: i === 1,
      fillEvery: splice ? spliceEvery(splice) : 0,
      kick: laneSteps(p.kick, steps),
      snare: laneSteps(p.snare, steps),
      hat: laneSteps(p.hat, steps),
    });
    return i;
  };
  const gridInto = (id: string) =>
    sec.wires
      .filter((w) => w.kind === "pulse" && w.toNode === id)
      .map((w) => byId.get(w.fromNode))
      .find((n) => n?.type === "beat");

  const count: Partial<Record<NodeType, number>> = {};
  const nodes = order.map((n): CompiledNode => {
    const nth = count[n.type] ?? 0;
    count[n.type] = nth + 1;
    const grid = n.type === "beat" ? n : gridInto(n.id);
    return {
      type: n.type,
      id: n.id,
      key: n.type + nth,
      a: sources(n.id, n.type === "beat" ? ["kickIn"] : ["inA"]),
      b: sources(n.id, ["inB"]),
      clock: grid ? clockFor(grid) : 0,
      live: nth === 0,
      ...blockParams(n),
    };
  });

  return {
    id: sec.id,
    name: sec.name,
    cycles: Math.max(1, Math.min(32, Math.round(sec.cycles || 4))),
    scale: SCALE_INTERVALS[sec.vibe] ?? SCALE_INTERVALS["Dark Minor"],
    clocks,
    nodes,
    out: out ? sources(out.id) : [],
    level: unit(out?.params.volume, 85),
  };
}

/** The values of the canvas knobs that are also host parameters, for one section. */
function sectionKnobs(sec: CompiledSection | undefined) {
  const first = (type: NodeType) => sec?.nodes.find((n) => n.type === type);
  return {
    open: Number(first("filter")?.open ?? 0.82),
    blend: Number(first("morph")?.blend ?? 0.5),
    density: sec?.clocks[1]?.density ?? 1,
    space: Number(first("echo")?.space ?? 0.45),
    level: sec?.level ?? 0.85,
  };
}

// Those knobs as [parameter index, value], for the selected section. Indices follow the param()
// order in compileCanvasToDsp.
export function sectionKnobParams(doc: CanvasDoc): [number, number][] {
  const sec = doc.sections.find((s) => s.id === doc.selectedSectionId) ?? doc.sections[0];
  if (!sec) return [];
  const k = sectionKnobs(compileSection(sec));
  return [
    [0, k.open],
    [1, k.blend],
    [2, k.density],
    [3, k.space],
    [7, k.level],
  ];
}

/** The sections as source you can read: a line per rhythm and per block. */
function sectionsSource(sections: CompiledSection[]): string {
  const lines = (items: unknown[]) => items.map((x) => `\n      ${JSON.stringify(x)},`).join("");
  return `[${sections
    .map(({ clocks, nodes, ...rest }) => {
      const head = JSON.stringify(rest).slice(1, -1);
      return `\n  {\n    ${head},\n    clocks: [${lines(clocks)}\n    ],\n    nodes: [${lines(nodes)}\n    ],\n  },`;
    })
    .join("")}\n]`;
}

export function compileCanvasToDsp(doc: CanvasDoc, libraryStamp = ""): string {
  const sourceSections =
    doc.sections.length > 0 ? doc.sections : [createSectionFromTemplate("empty", 1)];
  const sections = sourceSections.map(compileSection);
  const selectedIdx = Math.max(
    0,
    sourceSections.findIndex((s) => s.id === doc.selectedSectionId)
  );
  const activeSec = sections[selectedIdx] ?? sections[0];
  const knobs = sectionKnobs(activeSec);
  const sampleFiles = Array.from(
    new Set(
      sections.flatMap((s) =>
        s.nodes.filter((n) => n.type === "sample" && n.file).map((n) => String(n.file))
      )
    )
  );
  const title = activeSec.name.replace(/[\r\n\u2028\u2029]+/g, " ");

  const dsp = `${libraryStamp ? `${libraryStamp}\n` : ""}// Universal Canvas — Auto-Compiled Live V8 Patch
// Active Section: ${title} (${doc.playMode === "song" ? "Full Song" : "Section Loop"})
// Move M1-M8 encoders bind directly to your Canvas macros.

const pFilter  = param("Filter Open",  { min: 0, max: 1, default: ${knobs.open.toFixed(2)} });
const pMorph   = param("Morph A-B",    { min: 0, max: 1, default: ${knobs.blend.toFixed(2)} });
const pDensity = param("Beat Density", { min: 0.05, max: 1, default: ${knobs.density.toFixed(2)} });
const pEcho    = param("Echo Space",   { min: 0, max: 1, default: ${knobs.space.toFixed(2)} });
const pBpm     = param("Tempo",        { min: 65, max: 180, default: ${Math.round(doc.bpm)}, unit: "BPM", step: 1 });
const pPlay    = param("Play",         { min: 0, max: 1, default: ${doc.playing ? 1 : 0}, step: 1 });
const pSong    = param("Full Song",    { min: 0, max: 1, default: ${doc.playMode === "song" ? 1 : 0}, step: 1 });
const pLevel   = param("Level",        { min: 0, max: 1, default: ${knobs.level.toFixed(2)} });

// Follow Live: take the tempo, the position, and play and stop from the DAW.
const FOLLOW = ${doc.followHost ? "true" : "false"};

// Every section: its rhythms (clocks), and its blocks in signal order. \`a\` and \`b\` are the blocks
// wired into a block's inputs. \`clock\` is the rhythm it plays: 0 is its own steady one.
const SECTIONS = ${sectionsSource(sections)};
const ACTIVE_SECTION_DEFAULT = ${selectedIdx};
const SAMPLES = {};
for (const file of ${JSON.stringify(sampleFiles)}) SAMPLES[file] = media(file);
${CANVAS_ENGINE}`;

  return embedCanvasDoc(dsp, doc);
}
