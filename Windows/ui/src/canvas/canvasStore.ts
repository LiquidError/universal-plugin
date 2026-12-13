import { useSyncExternalStore } from "react";
import {
  BUILTIN_LIBRARY_PRESETS,
  bareCode,
  CanvasDoc,
  CanvasNode,
  CanvasSection,
  CanvasWire,
  NodeType,
  PlayMode,
  SONG_MAP_TAB_ID,
  SavedCanvasPreset,
  SectionTemplateKind,
  SocketKind,
  createDefaultCanvasDoc,
  createNodeTemplate,
  createSectionFromTemplate,
  extractCanvasDoc,
  laneSteps,
  normalizeDoc,
  socketsForNode,
  uid,
} from "./canvasModel";
import { compileCanvasToDsp, sectionKnobParams } from "./dspCompiler";
import { INSPIRATION_PRESETS } from "../presets/inspiration";
import { isEngineAlive, liveProbes, loadedPatch, replacePatch, savePatch, setParamValue } from "../bridge";

let doc: CanvasDoc = createDefaultCanvasDoc();
let lastCompiledCode = "";
let compileTimer: number | null = null;
let libraryStampRef = "";
/**
 * Open while a change waits for the user to say whether it may replace their patch. `doc` already shows
 * the change, so nothing is saved until they answer. `before` is the canvas without it, and `canvasName`
 * the canvas they picked in the Library, if that's what asked.
 */
let question: { before: CanvasDoc; canvasName: string | null } | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

export function getCanvasDoc(): CanvasDoc {
  return doc;
}

export function useCanvasDoc(): CanvasDoc {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => doc
  );
}

export function setCanvasLibraryStamp(stamp: string) {
  libraryStampRef = stamp;
}

function resolveWireEndpoints(
  sec: CanvasSection,
  fromNodeId: string,
  requestedFromPort: string,
  toNodeId: string,
  requestedToPort: string,
  requestedKind?: SocketKind,
  existingWires: CanvasWire[] = sec.wires
): { ok: true; fromPort: string; toPort: string; kind: SocketKind } | { ok: false; error: string } {
  const src = sec.nodes.find((n) => n.id === fromNodeId);
  const dst = sec.nodes.find((n) => n.id === toNodeId);
  if (!src) return { ok: false, error: `Source node not found: ${fromNodeId}` };
  if (!dst) return { ok: false, error: `Destination node not found: ${toNodeId}` };
  if (src.id === dst.id) return { ok: false, error: "Cannot connect a node to itself" };

  const srcOuts = socketsForNode(src.type).out;
  const dstIns = socketsForNode(dst.type).in;

  const exactSrc = srcOuts.find((s) => s.id === requestedFromPort);
  const exactDst = dstIns.find((s) => s.id === requestedToPort);

  // Asking for a pulse cable into a block that has no pulse input must not become an audio cable.
  if ((exactSrc?.kind === "pulse" || requestedKind === "pulse") && !dstIns.some((s) => s.kind === "pulse")) {
    return {
      ok: false,
      error: `${dst.type} has no pulse input. Pulse goes from a beat into kick, snare, bass, lead or sample.`,
    };
  }

  let kind: SocketKind | null = null;
  if (exactSrc && exactDst && exactSrc.kind === exactDst.kind) {
    kind = exactSrc.kind;
  } else if (exactSrc && dstIns.some((s) => s.kind === exactSrc.kind)) {
    kind = exactSrc.kind;
  } else if (exactDst && srcOuts.some((s) => s.kind === exactDst.kind)) {
    kind = exactDst.kind;
  } else if (
    requestedKind &&
    srcOuts.some((s) => s.kind === requestedKind) &&
    dstIns.some((s) => s.kind === requestedKind)
  ) {
    kind = requestedKind;
  } else {
    for (const k of ["audio", "pulse"] as SocketKind[]) {
      if (srcOuts.some((s) => s.kind === k) && dstIns.some((s) => s.kind === k)) {
        kind = k;
        break;
      }
    }
  }

  if (!kind) {
    const outDesc = srcOuts.map((s) => `${s.id}(${s.kind})`).join(", ") || "none";
    const inDesc = dstIns.map((s) => `${s.id}(${s.kind})`).join(", ") || "none";
    return {
      ok: false,
      error: `No compatible socket between ${src.type} [out: ${outDesc}] and ${dst.type} [in: ${inDesc}]`,
    };
  }

  const fromSock =
    (exactSrc && exactSrc.kind === kind ? exactSrc : undefined) ??
    srcOuts.find((s) => s.kind === kind);

  const matchingDsts = dstIns.filter((s) => s.kind === kind);
  let toSock = exactDst && exactDst.kind === kind ? exactDst : undefined;
  if (!toSock && matchingDsts.length > 0) {
    toSock =
      matchingDsts.find(
        (s) => !existingWires.some((w) => w.toNode === dst.id && w.toPort === s.id)
      ) ?? matchingDsts[0];
  }

  if (!fromSock || !toSock) {
    return {
      ok: false,
      error: `Could not resolve ${kind} sockets between ${src.type} and ${dst.type}`,
    };
  }

  if (kind === "audio" && audioReaches(existingWires, dst.id, src.id)) {
    return { ok: false, error: `That cable would make a loop: ${dst.type} already feeds ${src.type}` };
  }

  return { ok: true, fromPort: fromSock.id, toPort: toSock.id, kind };
}

/** Whether sound from one block already reaches another through the cables. */
function audioReaches(wires: CanvasWire[], fromId: string, toId: string, seen = new Set<string>()): boolean {
  if (fromId === toId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  return wires.some((w) => w.kind === "audio" && w.fromNode === fromId && audioReaches(wires, w.toNode, toId, seen));
}

function sanitizeCanvasDoc(raw: CanvasDoc): CanvasDoc {
  return {
    ...raw,
    sections: raw.sections.map((sec) => {
      const fixedWires: CanvasWire[] = [];
      for (const w of sec.wires) {
        const res = resolveWireEndpoints(
          sec,
          w.fromNode,
          w.fromPort,
          w.toNode,
          w.toPort,
          w.kind,
          fixedWires
        );
        if (!res.ok) continue;
        const dup = fixedWires.some(
          (fw) =>
            fw.fromNode === w.fromNode &&
            fw.fromPort === res.fromPort &&
            fw.toNode === w.toNode &&
            fw.toPort === res.toPort
        );
        if (dup) continue;
        // One rhythm per block: the first is the one that played
        if (res.kind === "pulse" && fixedWires.some((fw) => fw.kind === "pulse" && fw.toNode === w.toNode)) continue;
        fixedWires.push({
          ...w,
          fromPort: res.fromPort,
          toPort: res.toPort,
          kind: res.kind,
        });
      }
      return { ...sec, wires: fixedWires };
    }),
  };
}

export function syncCanvasFromIncomingCode(code: string) {
  if (!code || code === lastCompiledCode) return;
  const parsed = extractCanvasDoc(code);
  if (parsed) {
    doc = sanitizeCanvasDoc(parsed);
    question = null;
    lastCompiledCode = code;
    emit();
  } else if (doc.playing && !question && !canvasOwnsPatch()) {
    // Another patch plays now, so the canvas doesn't.
    doc = { ...doc, playing: false };
    emit();
  }
}

/** What new instances held before they started with a synth. */
const OLD_PLACEHOLDER = bareCode("// Universal Studio — Loading Canvas\nfunction process(inputs, outputs) {}\n");

/** Whether opening the canvas may replace the loaded patch: only while the user hasn't made it theirs. */
export function canvasMayReplace(code: string, starterCode: string): boolean {
  return !code || code === starterCode || bareCode(code) === OLD_PLACEHOLDER;
}

/** Whether the code is a canvas from the Library, with nothing changed but what plays and shows. */
export function isUntouchedCanvas(code: string): boolean {
  const saved = extractCanvasDoc(code);
  if (!saved) return false;
  // Every new canvas gets its own ids, so compare them by where they first appear.
  const shape = ({ bpm, sections }: CanvasDoc) => {
    const ids = new Map<unknown, number>();
    return JSON.stringify({ bpm, sections }, (key, value) => {
      if (key !== "id" && key !== "fromNode" && key !== "toNode") return value;
      if (!ids.has(value)) ids.set(value, ids.size);
      return ids.get(value);
    });
  };
  const now = shape(sanitizeCanvasDoc(saved));
  if (!allPresetsCache.some((p) => shape(sanitizeCanvasDoc(normalizeDoc(p.doc))) === now)) return false;
  // The code around the document can have been edited by hand.
  return bareCode(code) === bareCode(compileCanvasToDsp(saved));
}

/** Whether the loaded patch is a canvas, or one the canvas may replace without asking. */
export function canvasOwnsPatch(): boolean {
  const { code, starterCode } = loadedPatch();
  return code === lastCompiledCode || canvasMayReplace(code, starterCode) || extractCanvasDoc(code) !== null;
}

/** Whether a canvas edit can go to the engine: not over another patch, and not while a question is open. */
const canSave = () => !question && canvasOwnsPatch();

/** Whether the loaded patch is the user's own, not one that came with the plug-in or is in the Library. */
export function loadedPatchIsTheUsers(): boolean {
  const { code, starterCode, shippedCode, patchFiles } = loadedPatch();
  if (patchFiles.linked) return true;
  if (canvasMayReplace(code, starterCode) || isUntouchedCanvas(code)) return false;
  const now = bareCode(code);
  return now !== bareCode(shippedCode) && !INSPIRATION_PRESETS.some((p) => bareCode(p.code) === now);
}

/** The question that waits for the user, if any: may this change replace their patch? */
export function useCanvasReplaceQuestion() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => question
  );
}

/**
 * Yes: the canvas, with the change that asked, takes the patch's place. Resolves to false when the patch
 * couldn't be kept in a file: then it stays, and the change is undone.
 */
export async function replacePatchWithCanvas(): Promise<boolean> {
  const before = question?.before ?? doc;
  const sent = doc;
  const code = compileCanvasToDsp(doc, libraryStampRef);
  question = null;
  lastCompiledCode = code;
  const answer = replacePatch(code);
  emit();
  const replaced = await answer;
  if (!replaced && lastCompiledCode === code) {
    lastCompiledCode = "";
    if (doc === sent) doc = { ...before, playing: false };
    emit();
  }
  return replaced;
}

/** No: the patch stays, and the change that asked is undone. */
export function keepPatchInsteadOfCanvas() {
  // Another patch may have been loaded since, and then the canvas doesn't play.
  if (question) doc = canvasOwnsPatch() ? question.before : { ...question.before, playing: false };
  question = null;
  emit();
}

/** A canvas knob that is also a host parameter. Another patch has other knobs in those places. */
function sendCanvasKnob(index: number, value: number) {
  if (canSave()) setParamValue(index, value, "");
}

export function compileAndPushCanvas(immediate = false, resetEngine = false) {
  const editedCode = loadedPatch().code;
  const push = () => {
    compileTimer = null;
    if (loadedPatch().code !== editedCode) return; // another patch was opened while this waited
    if (!canSave()) return; // only updateCanvasDoc and loadCanvasPreset ask
    const compiled = compileCanvasToDsp(doc, libraryStampRef);
    lastCompiledCode = compiled;
    savePatch(compiled, { reset: resetEngine, reload: resetEngine });
  };
  if (compileTimer !== null) {
    window.clearTimeout(compileTimer);
    compileTimer = null;
  }
  if (immediate) {
    push();
  } else {
    compileTimer = window.setTimeout(push, 140);
  }
}

export function updateCanvasDoc(
  updater: (prev: CanvasDoc) => CanvasDoc,
  opts: { compile?: boolean; immediate?: boolean; reset?: boolean } = { compile: true }
) {
  const prev = doc;
  doc = updater(doc);
  emit();
  if (opts.compile !== false) {
    if (!canSave()) {
      question ??= { before: prev, canvasName: null };
      emit();
      return;
    }
    // The engine keeps parameter values by name across saves, so a new `default` in the compiled
    // patch isn't heard. Send the ones this edit changed (a knob, or another section's knobs).
    const before = new Map(sectionKnobParams(prev));
    for (const [index, value] of sectionKnobParams(doc)) {
      if (before.get(index) !== value) setParamValue(index, value, "");
    }
    compileAndPushCanvas(Boolean(opts.immediate), Boolean(opts.reset));
  }
}

export function getActiveSection(d: CanvasDoc = doc): CanvasSection | undefined {
  return (
    d.sections.find((s) => s.id === d.selectedSectionId) ??
    d.sections[0]
  );
}

/** Whether the canvas follows Live and Live is playing (the patch's canvasHost probe, slot 72). */
const hostDrives = () => Boolean(doc.followHost) && isEngineAlive() && liveProbes[72] > 0.5 && canvasOwnsPatch();

export function setCanvasPlaying(playing: boolean, playMode?: PlayMode) {
  if (hostDrives()) {
    // Live decides when to play. What to play is still ours.
    if (playMode && playMode !== doc.playMode) setCanvasPlayMode(playMode);
    return;
  }
  updateCanvasDoc(
    (prev) => ({
      ...prev,
      playing,
      playMode: playMode ?? prev.playMode,
    }),
    { compile: true, immediate: true }
  );
  // Also nudge live params M6 (Play=index 5) & M7 (Full Song=index 6) immediately
  sendCanvasKnob(5, playing ? 1 : 0);
  if (playMode) {
    sendCanvasKnob(6, playMode === "song" ? 1 : 0);
  }
}

export function setCanvasPlayMode(playMode: PlayMode) {
  updateCanvasDoc((prev) => ({ ...prev, playMode }), { compile: true, immediate: true });
  sendCanvasKnob(6, playMode === "song" ? 1 : 0);
}

export function setCanvasBpm(bpm: number) {
  const clamped = Math.max(65, Math.min(180, Math.round(bpm)));
  updateCanvasDoc((prev) => ({ ...prev, bpm: clamped }), { compile: true });
  sendCanvasKnob(4, clamped);
}

/** Follow Live: the canvas takes its tempo, its place in the song, and play and stop from the DAW. */
export function setCanvasFollowHost(followHost: boolean) {
  updateCanvasDoc((prev) => ({ ...prev, followHost }), { compile: true, immediate: true });
}

export function selectCanvasTab(tabId: string) {
  const isSection = doc.sections.some((s) => s.id === tabId);
  const compile = isSection && canvasOwnsPatch(); // looking at a section doesn't replace another patch
  updateCanvasDoc(
    (prev) => ({
      ...prev,
      activeTabId: tabId,
      selectedSectionId: isSection ? tabId : prev.selectedSectionId,
    }),
    { compile, immediate: compile }
  );
}

const LIB_STORAGE_KEY = "up.canvas.library.v1";

function loadUserPresetsFromStorage(): SavedCanvasPreset[] {
  try {
    const raw = window.localStorage.getItem(LIB_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as SavedCanvasPreset[];
  } catch {
    // ignore storage errors
  }
  return [];
}

let userPresets: SavedCanvasPreset[] = loadUserPresetsFromStorage();
let allPresetsCache: SavedCanvasPreset[] = [...userPresets, ...BUILTIN_LIBRARY_PRESETS];
const presetListeners = new Set<() => void>();

/** False when the storage refuses, such as when it's full. Nothing changes then. */
function persistUserPresets(next: SavedCanvasPreset[]): boolean {
  try {
    window.localStorage.setItem(LIB_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  userPresets = next;
  allPresetsCache = [...userPresets, ...BUILTIN_LIBRARY_PRESETS];
  presetListeners.forEach((fn) => fn());
  return true;
}

export function useCanvasLibrary(): SavedCanvasPreset[] {
  return useSyncExternalStore(
    (cb) => {
      presetListeners.add(cb);
      return () => presetListeners.delete(cb);
    },
    () => allPresetsCache
  );
}

export const LIBRARY_FULL = "Not saved: the Library is full. Delete a saved canvas and try again.";

/** Null when there is no room for it in the Library. */
export function saveCurrentCanvasPreset(name: string, desc = ""): SavedCanvasPreset | null {
  const cleanName = name.trim() || `Canvas ${userPresets.length + 1}`;
  const clone = JSON.parse(JSON.stringify(doc)) as CanvasDoc;
  clone.playing = false;
  const preset: SavedCanvasPreset = {
    id: uid("lib"),
    name: cleanName,
    desc: desc.trim() || `${clone.sections.length} section${clone.sections.length === 1 ? "" : "s"} · ${clone.bpm} BPM`,
    createdAt: Date.now(),
    doc: clone,
  };
  return persistUserPresets([preset, ...userPresets]) ? preset : null;
}

export function deleteSavedCanvasPreset(id: string) {
  persistUserPresets(userPresets.filter((p) => p.id !== id));
}

export function loadCanvasPreset(preset: SavedCanvasPreset) {
  const clone = sanitizeCanvasDoc(normalizeDoc(JSON.parse(JSON.stringify(preset.doc)) as CanvasDoc));
  // An edit made just before belongs to the canvas that is about to be replaced, and to its copy.
  if (compileTimer !== null) compileAndPushCanvas(true);
  const before = question?.before ?? doc;
  doc = clone;
  if (loadedPatchIsTheUsers()) {
    question = { before, canvasName: preset.name };
  } else {
    question = null;
    lastCompiledCode = compileCanvasToDsp(doc, libraryStampRef);
    savePatch(lastCompiledCode, { reset: true, reload: true });
  }
  emit();
}

export function addSectionFromTemplate(kind: SectionTemplateKind): CanvasSection {
  const nextSec = createSectionFromTemplate(kind, doc.sections.length + 1);
  updateCanvasDoc(
    (prev) => ({
      ...prev,
      sections: [...prev.sections, nextSec],
      activeTabId: nextSec.id,
      selectedSectionId: nextSec.id,
    }),
    { compile: true, immediate: true }
  );
  return nextSec;
}

export function addCanvasSection(cloneFromId?: string): CanvasSection {
  const num = doc.sections.length + 1;
  let nextSec: CanvasSection;
  const source = cloneFromId ? doc.sections.find((s) => s.id === cloneFromId) : null;
  if (source) {
    const cloned = JSON.parse(JSON.stringify(source)) as CanvasSection;
    const idMap = new Map<string, string>();
    cloned.nodes.forEach((n) => {
      const nid = uid("n");
      idMap.set(n.id, nid);
      n.id = nid;
    });
    cloned.wires.forEach((w) => {
      w.id = uid("w");
      w.fromNode = idMap.get(w.fromNode) ?? w.fromNode;
      w.toNode = idMap.get(w.toNode) ?? w.toNode;
    });
    // Slight musical variation on duplicate
    const beat = cloned.nodes.find((n) => n.type === "beat");
    if (beat) {
      const d = Number(beat.params.density ?? 85);
      beat.params.density = d > 65 ? Math.max(40, d - 22) : Math.min(100, d + 20);
    }
    cloned.id = uid("sec");
    cloned.name = `${num}. ${source.name.replace(/^\d+\.\s*/, "")} (Var)`;
    cloned.mapX = 56 + ((num - 1) % 3) * 320;
    cloned.mapY = 110 + Math.floor((num - 1) / 3) * 240;
    nextSec = cloned;
  } else {
    nextSec = {
      id: uid("sec"),
      name: `${num}. New Section`,
      cycles: 4,
      vibe: "Dark Minor",
      mapX: 56 + ((num - 1) % 3) * 320,
      mapY: 110 + Math.floor((num - 1) / 3) * 240,
      nodes: [
        {
          id: uid("n"),
          type: "out",
          title: "Live Out",
          x: 680,
          y: 160,
          w: 204,
          params: { volume: 84 },
        },
      ],
      wires: [],
    };
  }
  updateCanvasDoc(
    (prev) => ({
      ...prev,
      sections: [...prev.sections, nextSec],
      activeTabId: nextSec.id,
      selectedSectionId: nextSec.id,
    }),
    { compile: true, immediate: true }
  );
  return nextSec;
}

export function removeCanvasSection(sectionId: string) {
  updateCanvasDoc(
    (prev) => {
      const next = prev.sections.filter((s) => s.id !== sectionId);
      const fallback = next[0]?.id ?? "";
      return {
        ...prev,
        playing: next.length === 0 ? false : prev.playing,
        sections: next,
        activeTabId:
          next.length === 0 || prev.activeTabId === sectionId
            ? SONG_MAP_TAB_ID
            : prev.activeTabId,
        selectedSectionId:
          prev.selectedSectionId === sectionId ? fallback : prev.selectedSectionId,
      };
    },
    { compile: true, immediate: true }
  );
  if (doc.sections.length === 0) {
    sendCanvasKnob(5, 0);
  }
}

export function clearSectionBlocks(sectionId: string) {
  mutateSection(
    sectionId,
    (sec) => {
      const outNode =
        sec.nodes.find((n) => n.type === "out") ?? {
          id: uid("n"),
          type: "out" as const,
          title: "Live Out",
          x: 648,
          y: 144,
          w: 204,
          params: { volume: 84 },
        };
      return {
        ...sec,
        nodes: [{ ...outNode, x: 648, y: 144 }],
        wires: [],
      };
    },
    { compile: true, immediate: true }
  );
}

export function duplicateNodeInSection(sectionId: string, nodeId: string): CanvasNode | null {
  let created: CanvasNode | null = null;
  mutateSection(
    sectionId,
    (sec) => {
      const src = sec.nodes.find((n) => n.id === nodeId);
      if (!src || src.type === "out") return sec;
      const clone: CanvasNode = {
        ...JSON.parse(JSON.stringify(src)),
        id: uid("n"),
        x: snap24(src.x + 36),
        y: snap24(src.y + 36),
      };
      created = clone;
      return { ...sec, nodes: [...sec.nodes, clone] };
    },
    { compile: true, immediate: true }
  );
  return created;
}

export function disconnectNodeWires(sectionId: string, nodeId: string) {
  mutateSection(
    sectionId,
    (sec) => ({
      ...sec,
      wires: sec.wires.filter((w) => w.fromNode !== nodeId && w.toNode !== nodeId),
    }),
    { compile: true, immediate: true }
  );
}

export function reorderCanvasSection(sectionId: string, dir: -1 | 1) {
  updateCanvasDoc(
    (prev) => {
      const idx = prev.sections.findIndex((s) => s.id === sectionId);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.sections.length) return prev;
      const arr = prev.sections.slice();
      const [moved] = arr.splice(idx, 1);
      arr.splice(nextIdx, 0, moved);
      // Reflow map positions cleanly
      const reflowed = arr.map((s, i) => ({
        ...s,
        mapX: 56 + (i % 3) * 320,
        mapY: 110 + Math.floor(i / 3) * 240,
      }));
      return { ...prev, sections: reflowed };
    },
    { compile: true, immediate: true }
  );
}

export function mutateSection(
  sectionId: string,
  fn: (sec: CanvasSection) => CanvasSection,
  opts: { compile?: boolean; immediate?: boolean } = { compile: true }
) {
  updateCanvasDoc(
    (prev) => ({
      ...prev,
      sections: prev.sections.map((s) => (s.id === sectionId ? fn(s) : s)),
    }),
    opts
  );
}

const GRID = 24;
const snap24 = (v: number) => Math.round(v / GRID) * GRID;

export function estimateNodeHeight(type: NodeType): number {
  switch (type) {
    case "beat": return 356;
    case "kick": return 260;
    case "snare": return 260;
    case "cycle-merge": return 264;
    case "sample": return 300;
    case "filter": return 300;
    case "out": return 264;
    case "splice": return 248;
    case "morph": return 248;
    case "drive": return 224;
    case "bass": return 224;
    case "lead": return 224;
    case "pad": return 224;
    case "echo": return 224;
  }
}

function findOpenSlot(sec: CanvasSection, startX: number, startY: number, w: number, h: number): { x: number; y: number } {
  const collides = (x: number, y: number) =>
    sec.nodes.some((n) => {
      const nh = estimateNodeHeight(n.type);
      const pad = 20;
      return !(x + w + pad <= n.x || x >= n.x + n.w + pad || y + h + pad <= n.y || y >= n.y + nh + pad);
    });
  let x = snap24(Math.max(24, startX));
  let y = snap24(Math.max(48, startY));
  for (let tries = 0; tries < 400; tries++) {
    if (!collides(x, y)) return { x, y };
    y += 48;
    if (y > 540) {
      y = 48;
      x += 264;
    }
  }
  return { x, y };
}

export function tidySectionLayout(sectionId: string) {
  mutateSection(
    sectionId,
    (sec) => {
      // Assign semantic signal-flow columns (0: Beat/Sources, 1: Kick/Perc/Synths, 2: Mergers/Splice/Morph, 3: FX/Filter/Drive, 4: Live Out)
      const colOf = (n: CanvasNode): number => {
        if (n.type === "beat") return 0;
        if (n.type === "kick" || n.type === "snare" || n.type === "bass" || n.type === "lead" || n.type === "pad" || n.type === "sample") {
          const hasPulseIn = sec.wires.some((w) => w.toNode === n.id && w.kind === "pulse");
          return hasPulseIn ? 1 : 0;
        }
        if (n.type === "cycle-merge" || n.type === "splice" || n.type === "morph") return 2;
        if (n.type === "drive" || n.type === "filter" || n.type === "echo") return 3;
        if (n.type === "out") return 4;
        return 2;
      };

      const buckets = new Map<number, CanvasNode[]>();
      for (const n of sec.nodes) {
        const c = colOf(n);
        if (!buckets.has(c)) buckets.set(c, []);
        buckets.get(c)!.push(n);
      }

      const sortedCols = Array.from(buckets.keys()).sort((a, b) => a - b);
      const posMap = new Map<string, { x: number; y: number }>();
      let curX = 24;

      for (const c of sortedCols) {
        const colNodes = buckets.get(c)!;
        // Preserve relative top-to-bottom order
        colNodes.sort((a, b) => a.y - b.y);
        let maxW = 240;
        let curY = 48;
        for (const n of colNodes) {
          posMap.set(n.id, { x: snap24(curX), y: snap24(curY) });
          maxW = Math.max(maxW, n.w);
          curY += estimateNodeHeight(n.type) + 36;
        }
        curX += maxW + 72;
      }

      // Vertically center single-node columns (e.g. Filter Build & Live Out) relative to tallest column
      let maxBottom = 0;
      for (const n of sec.nodes) {
        const p = posMap.get(n.id)!;
        maxBottom = Math.max(maxBottom, p.y + estimateNodeHeight(n.type));
      }
      for (const c of sortedCols) {
        const colNodes = buckets.get(c)!;
        if (colNodes.length === 1) {
          const n = colNodes[0];
          const nh = estimateNodeHeight(n.type);
          const centeredY = snap24(Math.max(48, 48 + (maxBottom - 48 - nh) * 0.42));
          const p = posMap.get(n.id)!;
          posMap.set(n.id, { x: p.x, y: centeredY });
        }
      }

      return {
        ...sec,
        nodes: sec.nodes.map((n) => {
          const p = posMap.get(n.id);
          return p ? { ...n, x: p.x, y: p.y } : n;
        }),
      };
    },
    { compile: true, immediate: false }
  );
}

const MELODIC_A = new Set<NodeType>(["bass", "pad"]);

/**
 * The section's cables once a new block is wired in. Sounds go to the Filter, or Live Out. An
 * effect goes in front of it and takes over what was wired there, so it is heard at once.
 */
function autoWired(sec: CanvasSection, node: CanvasNode): CanvasWire[] {
  const out = sec.nodes.find((n) => n.type === "out");
  const beat = sec.nodes.find((n) => n.type === "beat");
  const typeOf = (id: string) => sec.nodes.find((n) => n.id === id)?.type;
  const sockets = socketsForNode(node.type);
  let wires = sec.wires;

  if (beat && sockets.in.some((s) => s.kind === "pulse")) {
    wires = [...wires, { id: uid("w"), fromNode: beat.id, fromPort: "pulse", toNode: node.id, toPort: "pulse", kind: "pulse" }];
  }

  const sink = (node.type !== "filter" && sec.nodes.find((n) => n.type === "filter")) || out;
  if (!sink) return wires;
  const isInto = (w: CanvasWire) => w.kind === "audio" && w.toNode === sink.id;
  const into = wires.filter(isInto);
  const takeOver = new Map<string, string>(); // wire id -> the new block's input
  if (node.type === "cycle-merge" || node.type === "morph") {
    // Two sounds to combine. Leave the drums out, and leave the inputs open if there aren't two.
    let sounds = into.filter((w) => typeOf(w.fromNode) !== "beat");
    if (node.type === "morph") {
      const isA = (w: CanvasWire) => MELODIC_A.has(typeOf(w.fromNode) as NodeType);
      sounds = [...sounds.filter(isA), ...sounds.filter((w) => !isA(w))];
    }
    if (sounds.length >= 2) {
      takeOver.set(sounds[0].id, "inA");
      takeOver.set(sounds[1].id, "inB");
    }
  } else if (node.type === "splice") {
    const drums = into.filter((w) => typeOf(w.fromNode) === "beat");
    for (const w of drums.length ? drums : into) takeOver.set(w.id, "inA");
  } else if (node.type === "drive" || node.type === "echo" || node.type === "filter") {
    for (const w of into) takeOver.set(w.id, "inA");
  }
  wires = wires.map((w) => (takeOver.has(w.id) ? { ...w, toNode: node.id, toPort: takeOver.get(w.id)! } : w));

  const output = sockets.out.find((s) => s.kind === "audio");
  const inputs = socketsForNode(sink.type).in.filter((s) => s.kind === "audio");
  const input = inputs.find((s) => !wires.some((w) => isInto(w) && w.toPort === s.id)) ?? inputs[0];
  if (!output || !input) return wires;
  return [...wires, { id: uid("w"), fromNode: node.id, fromPort: output.id, toNode: sink.id, toPort: input.id, kind: "audio" }];
}

export function addNodeToSection(
  sectionId: string,
  type: Exclude<NodeType, "out">,
  opts?: {
    x?: number;
    y?: number;
    params?: Record<string, unknown>;
    title?: string;
    autoWire?: boolean;
  }
): CanvasNode | null {
  const sec = doc.sections.find((s) => s.id === sectionId);
  if (!sec) return null;
  const proto = createNodeTemplate(type, 0, 0);
  const slot =
    typeof opts?.x === "number" && typeof opts?.y === "number"
      ? findOpenSlot(sec, opts.x, opts.y, proto.w, estimateNodeHeight(type))
      : findOpenSlot(sec, 240, 96, proto.w, estimateNodeHeight(type));
  const node: CanvasNode = { ...proto, x: slot.x, y: slot.y };
  if (opts?.title) node.title = opts.title;
  if (opts?.params) node.params = { ...node.params, ...opts.params };

  // Blocks from the sidebar arrive loose. The agent and the quick actions ask for wiring.
  const wires = opts?.autoWire ? autoWired(sec, node) : sec.wires;

  mutateSection(
    sectionId,
    (s) => ({
      ...s,
      nodes: [...s.nodes, node],
      wires,
    }),
    { compile: true, immediate: true }
  );
  return node;
}

export function connectSockets(
  sectionId: string,
  fromNode: string,
  fromPort: string,
  toNode: string,
  toPort: string,
  kind: SocketKind
): boolean {
  if (!fromNode || !toNode || fromNode === toNode) return false;
  const sec = doc.sections.find((s) => s.id === sectionId);
  if (!sec) return false;
  const resolved = resolveWireEndpoints(sec, fromNode, fromPort, toNode, toPort, kind);
  if (!resolved.ok) return false;
  const dup = sec.wires.some(
    (w) =>
      w.fromNode === fromNode &&
      w.fromPort === resolved.fromPort &&
      w.toNode === toNode &&
      w.toPort === resolved.toPort
  );
  if (dup) return false;
  mutateSection(
    sectionId,
    (s) => ({
      ...s,
      wires: [
        // A block plays one rhythm: a second orange cable takes the first one's place
        ...s.wires.filter((w) => resolved.kind !== "pulse" || w.kind !== "pulse" || w.toNode !== toNode),
        {
          id: uid("w"),
          fromNode,
          fromPort: resolved.fromPort,
          toNode,
          toPort: resolved.toPort,
          kind: resolved.kind,
        },
      ],
    }),
    { compile: true, immediate: true }
  );
  return true;
}

export function disconnectWire(sectionId: string, wireId: string) {
  mutateSection(
    sectionId,
    (s) => ({
      ...s,
      wires: s.wires.filter((w) => w.id !== wireId),
    }),
    { compile: true, immediate: true }
  );
}

/** Blender Geometry Nodes-style port matcher: returns in/out ports if a node can splice into a wire of `wireKind`. */
export function findInsertPortsForNode(
  type: NodeType,
  wireKind: SocketKind
): { inPort: string; outPort: string } | null {
  if (type === "out") return null;
  const socks = socketsForNode(type);
  const inp = socks.in.find((s) => s.kind === wireKind);
  const out = socks.out.find((s) => s.kind === wireKind);
  if (!inp || !out) return null;
  return { inPort: inp.id, outPort: out.id };
}

/** Creates a brand-new card and splices it cleanly into an existing wire (A -> New -> B). */
export function insertNewNodeIntoWire(
  sectionId: string,
  type: Exclude<NodeType, "out">,
  wireId: string,
  pos: { x: number; y: number }
): CanvasNode | null {
  const sec = doc.sections.find((s) => s.id === sectionId);
  if (!sec) return null;
  const wire = sec.wires.find((w) => w.id === wireId);
  if (!wire) return null;
  const ports = findInsertPortsForNode(type, wire.kind);
  if (!ports) return null;

  const node = createNodeTemplate(
    type,
    Math.round(pos.x / 24) * 24,
    Math.round(pos.y / 24) * 24
  );

  mutateSection(
    sectionId,
    (s) => {
      const target = s.wires.find((w) => w.id === wireId);
      if (!target) return s;
      const kept = s.wires.filter((w) => w.id !== wireId);
      const wIn: CanvasWire = {
        id: uid("w"),
        fromNode: target.fromNode,
        fromPort: target.fromPort,
        toNode: node.id,
        toPort: ports.inPort,
        kind: target.kind,
      };
      const wOut: CanvasWire = {
        id: uid("w"),
        fromNode: node.id,
        fromPort: ports.outPort,
        toNode: target.toNode,
        toPort: target.toPort,
        kind: target.kind,
      };
      return {
        ...s,
        nodes: [...s.nodes, node],
        wires: [...kept, wIn, wOut],
      };
    },
    { compile: true, immediate: true }
  );
  return node;
}

/** Splices an existing loose card on the canvas into a compatible wire (A -> Node -> B). */
export function spliceExistingNodeIntoWire(
  sectionId: string,
  nodeId: string,
  wireId: string
): boolean {
  const sec = doc.sections.find((s) => s.id === sectionId);
  if (!sec) return false;
  const node = sec.nodes.find((n) => n.id === nodeId);
  const wire = sec.wires.find((w) => w.id === wireId);
  if (!node || !wire || wire.fromNode === nodeId || wire.toNode === nodeId) return false;
  const ports = findInsertPortsForNode(node.type, wire.kind);
  if (!ports) return false;
  // The block may already be wired: putting it between these two must not close a loop.
  if (audioReaches(sec.wires, nodeId, wire.fromNode) || audioReaches(sec.wires, wire.toNode, nodeId)) return false;

  mutateSection(
    sectionId,
    (s) => {
      const target = s.wires.find((w) => w.id === wireId);
      if (!target) return s;
      const kept = s.wires.filter((w) => w.id !== wireId);
      const wIn: CanvasWire = {
        id: uid("w"),
        fromNode: target.fromNode,
        fromPort: target.fromPort,
        toNode: node.id,
        toPort: ports.inPort,
        kind: target.kind,
      };
      const wOut: CanvasWire = {
        id: uid("w"),
        fromNode: node.id,
        fromPort: ports.outPort,
        toNode: target.toNode,
        toPort: target.toPort,
        kind: target.kind,
      };
      return { ...s, wires: [...kept, wIn, wOut] };
    },
    { compile: true, immediate: true }
  );
  return true;
}

/** Removes a card and joins the cables on either side, so deleting an effect never breaks the sound. */
export function removeNodeAndBridge(sectionId: string, nodeId: string) {
  mutateSection(
    sectionId,
    (s) => {
      const into = s.wires.filter((w) => w.toNode === nodeId && w.kind === "audio");
      const outOf = s.wires.filter((w) => w.fromNode === nodeId && w.kind === "audio");
      const keptWires = s.wires.filter((w) => w.fromNode !== nodeId && w.toNode !== nodeId);
      const bridges: CanvasWire[] = [];
      for (const src of into) {
        for (const dst of outOf) {
          const exists = [...keptWires, ...bridges].some(
            (w) =>
              w.fromNode === src.fromNode &&
              w.fromPort === src.fromPort &&
              w.toNode === dst.toNode &&
              w.toPort === dst.toPort
          );
          if (exists) continue;
          bridges.push({
            id: uid("w"),
            fromNode: src.fromNode,
            fromPort: src.fromPort,
            toNode: dst.toNode,
            toPort: dst.toPort,
            kind: "audio",
          });
        }
      }

      return {
        ...s,
        nodes: s.nodes.filter((n) => n.id !== nodeId),
        wires: [...keptWires, ...bridges],
      };
    },
    { compile: true, immediate: true }
  );
}

export function bindImportedSampleToCanvas(
  fileName: string,
  targetNodeId?: string,
  durationSec?: number
) {
  // Another section can be open by now than the one with the card that asked. If that card is gone,
  // no other card gets the sample.
  const sec = targetNodeId
    ? doc.sections.find((s) => s.nodes.some((n) => n.id === targetNodeId && n.type === "sample"))
    : getActiveSection();
  if (!sec) return;
  const smartMode =
    typeof durationSec === "number" && durationSec > 0 && durationSec < 1.6 ? "beat" : "loop";
  const target = sec.nodes.find((n) => n.type === "sample" && (!targetNodeId || n.id === targetNodeId));
  if (target) {
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === target.id
            ? {
                ...n,
                title: fileName.replace(/\.[^.]+$/, "").slice(0, 26),
                params: {
                  ...n.params,
                  file: fileName,
                  ...(typeof durationSec === "number" && durationSec > 0 ? { mode: smartMode } : {}),
                },
              }
            : n
        ),
      }),
      { compile: true, immediate: true }
    );
  } else {
    addNodeToSection(sec.id, "sample", {
      params: { file: fileName, mode: smartMode },
      title: fileName.replace(/\.[^.]+$/, "").slice(0, 26),
      autoWire: true,
    });
  }
}

export function applyQuickSpark(kind: "intro" | "rise" | "morph" | "extend" | "sample", sectionId?: string) {
  const sec = sectionId ? doc.sections.find((s) => s.id === sectionId) : getActiveSection();
  if (!sec) return;
  if (kind === "intro") {
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) => {
          if (n.type === "beat") return { ...n, params: { ...n.params, density: 42 } };
          if (n.type === "filter")
            return { ...n, params: { ...n.params, openness: 32, curve: "rise", autoSweep: true } };
          return n;
        }),
      }),
      { compile: true, immediate: true }
    );
  } else if (kind === "rise") {
    const filter =
      sec.nodes.find((n) => n.type === "filter") ?? addNodeToSection(sec.id, "filter", { autoWire: true });
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === filter?.id
            ? { ...n, params: { ...n.params, openness: 46, resonance: 64, curve: "rise-drop", autoSweep: true } }
            : n
        ),
      }),
      { compile: true, immediate: true }
    );
  } else if (kind === "morph") {
    const morph =
      sec.nodes.find((n) => n.type === "morph") ?? addNodeToSection(sec.id, "morph", { autoWire: true });
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === morph?.id
            ? { ...n, params: { ...n.params, blend: Number(n.params.blend ?? 50) > 60 ? 25 : 78, cycleAuto: true } }
            : n
        ),
      }),
      { compile: true, immediate: true }
    );
  } else if (kind === "extend") {
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        cycles: Math.min(32, s.cycles * 2),
        nodes: s.nodes.map((n) => {
          if (n.type !== "beat") return n;
          // Two cycles of pattern, the second ending in a fill.
          const snare = laneSteps(n.params.snare, 32);
          snare[30] = 1;
          snare[31] = 1;
          return {
            ...n,
            params: {
              ...n.params,
              length: 32,
              kick: laneSteps(n.params.kick, 32),
              snare,
              hat: laneSteps(n.params.hat, 32),
            },
          };
        }),
      }),
      { compile: true, immediate: true }
    );
  } else if (kind === "sample") {
    addNodeToSection(sec.id, "sample", { autoWire: true });
  }
}

// =========================================================================
// MCP / AI Agent Command Dispatch (lets Antigravity MCP & built-in AI build/edit the Canvas!)
// =========================================================================
const VALID_ADD_NODES = new Set<string>([
  "beat", "kick", "snare", "cycle-merge", "splice",
  "bass", "lead", "pad", "sample", "morph", "drive", "filter", "echo",
]);

function summarizeCanvasDoc(d: CanvasDoc) {
  const live = Boolean(d.followHost) && isEngineAlive() && liveProbes[71] > 0 && canvasOwnsPatch(); // what the engine plays
  return {
    bpm: live ? liveProbes[71] : d.bpm,
    playing: live ? liveProbes[70] > 0.5 : d.playing,
    playMode: d.playMode,
    followHost: Boolean(d.followHost),
    activeTabId: d.activeTabId,
    selectedSectionId: d.selectedSectionId,
    sections: d.sections.map((s) => ({
      id: s.id,
      name: s.name,
      cycles: s.cycles,
      vibe: s.vibe,
      nodes: s.nodes.map((n) => {
        const socks = socketsForNode(n.type);
        return {
          id: n.id,
          type: n.type,
          title: n.title,
          in: socks.in.map((sk) => `${sk.id}:${sk.kind}`),
          out: socks.out.map((sk) => `${sk.id}:${sk.kind}`),
          params: n.params,
        };
      }),
      wires: s.wires.map((w) => ({
        id: w.id,
        from: `${w.fromNode}.${w.fromPort}`,
        to: `${w.toNode}.${w.toPort}`,
        kind: w.kind,
      })),
    })),
  };
}

const SPARKS = ["intro", "rise", "morph", "extend", "sample"] as const;

/** What a command names that the canvas doesn't have, or "". */
function missingTarget(cmd: Record<string, unknown>, secId: string): string {
  const action = String(cmd.action ?? "");
  const id = (key: string) => (cmd[key] == null ? "" : String(cmd[key]));
  const has = (list: { id: string }[], key: string) => !id(key) || list.some((x) => x.id === id(key));
  if (action === "addSection") return has(doc.sections, "cloneFromId") ? "" : `Section not found: ${id("cloneFromId")}`;
  if (action === "selectTab") {
    return id("tabId") === SONG_MAP_TAB_ID || has(doc.sections, "tabId") ? "" : `Section not found: ${id("tabId")}`;
  }
  const inSection = ["removeSection", "clearSection", "addNode", "removeNode", "setNodeParam", "connect", "disconnectWire", "tidy", "spark"];
  if (!inSection.includes(action)) return "";
  const sec = doc.sections.find((s) => s.id === secId);
  if (!sec) return secId ? `Section not found: ${secId}` : "No active section — call addTemplate or addSection first";
  if (["removeNode", "setNodeParam", "disconnectWire"].includes(action)) {
    if (!has(sec.nodes, "nodeId")) return `Node not found in section ${secId}: ${id("nodeId")}`;
    if (!has(sec.wires, "wireId")) return `Wire not found in section ${secId}: ${id("wireId")}`;
  }
  return "";
}

type CanvasResult = Record<string, unknown>;

/** The result comes later only when a patch has to be replaced: native says whether it was. */
export function dispatchCanvasCommand(cmd: Record<string, unknown>): CanvasResult | Promise<CanvasResult> {
  // Only the Canvas view follows the loaded patch. From another view, an edit would otherwise put the
  // last canvas shown over the one that is loaded.
  syncCanvasFromIncomingCode(loadedPatch().code);
  // While the Library asks, `doc` is the canvas they picked and not the one that plays.
  const libraryAsks = question !== null && canvasOwnsPatch();
  if (canSave() || (!libraryAsks && ["selectTab", "savePreset"].includes(String(cmd.action))) || cmd.action === "getCanvas") {
    return runCanvasCommand(cmd);
  }
  if (libraryAsks) {
    return { ok: false, error: "Studio is asking the user whether another canvas may replace theirs. Wait for their answer." };
  }
  if (cmd.replacePatch !== true) {
    return {
      ok: false,
      error:
        "The loaded patch isn't a canvas, and this would replace it. Ask the user first. If they agree, send the same command with replacePatch true: their patch is kept in the patches folder.",
    };
  }
  // The edit waits like one made by hand, then replaces the patch in one message. A second message
  // would save the canvas even if native refused the first, and would lose its reset of the knobs.
  const result = runCanvasCommand(cmd);
  if (!result.ok) return result;
  return replacePatchWithCanvas().then((replaced) =>
    replaced
      ? result
      : { ok: false, error: "Nothing changed: the user's patch couldn't be copied to the patches folder, so it is still loaded." }
  );
}

function runCanvasCommand(cmd: Record<string, unknown>): Record<string, unknown> {
  const action = String(cmd.action ?? "");
  const secId = typeof cmd.sectionId === "string" && cmd.sectionId ? cmd.sectionId : (getActiveSection()?.id ?? "");

  const missing = missingTarget(cmd, secId);
  if (missing) return { ok: false, error: missing };

  if (action === "getCanvas") {
    const playing = question && canvasOwnsPatch() ? question.before : doc;
    return {
      ok: true,
      canvas: cmd.full ? playing : summarizeCanvasDoc(playing),
      ...(canvasOwnsPatch() ? {} : { note: "Not playing: the loaded patch isn't this canvas. Changing the canvas would replace that patch." }),
    };
  }
  if (action === "addSection") {
    const created = addCanvasSection(typeof cmd.cloneFromId === "string" ? cmd.cloneFromId : undefined);
    if (typeof cmd.name === "string" && cmd.name.trim()) {
      mutateSection(created.id, (s) => ({ ...s, name: cmd.name as string }), { compile: true, immediate: true });
    }
    return { ok: true, sectionId: created.id, name: created.name };
  }
  if (action === "addTemplate") {
    const kindStr = String(cmd.kind ?? "empty");
    const validKinds: SectionTemplateKind[] = ["empty", "intro", "groove", "drop", "kick-lab"];
    const kind: SectionTemplateKind = validKinds.includes(kindStr as SectionTemplateKind)
      ? (kindStr as SectionTemplateKind)
      : "empty";
    const created = addSectionFromTemplate(kind);
    if (typeof cmd.name === "string" && cmd.name.trim()) {
      mutateSection(created.id, (s) => ({ ...s, name: cmd.name as string }), { compile: true, immediate: true });
    }
    return { ok: true, sectionId: created.id, name: created.name, kind };
  }
  if (action === "removeSection") {
    removeCanvasSection(secId);
    return { ok: true, removedSectionId: secId, remaining: doc.sections.length };
  }
  if (action === "clearSection") {
    clearSectionBlocks(secId);
    return { ok: true, sectionId: secId };
  }
  if (action === "selectTab") {
    const tabId = String(cmd.tabId ?? SONG_MAP_TAB_ID);
    selectCanvasTab(tabId);
    return { ok: true, activeTabId: doc.activeTabId };
  }
  if (action === "addNode") {
    const rawType = String(cmd.type ?? "bass");
    if (!VALID_ADD_NODES.has(rawType)) {
      return { ok: false, error: `Unknown node type '${rawType}'. Valid: ${Array.from(VALID_ADD_NODES).join(", ")}` };
    }
    const type = rawType as Exclude<NodeType, "out">;
    let parsedParams: Record<string, unknown> | undefined;
    if (cmd.params && typeof cmd.params === "object") {
      parsedParams = cmd.params as Record<string, unknown>;
    } else if (typeof cmd.params === "string" && cmd.params.trim().startsWith("{")) {
      try {
        const obj = JSON.parse(cmd.params);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedParams = obj as Record<string, unknown>;
        }
      } catch {
        // ignore invalid JSON string
      }
    }
    const created = addNodeToSection(secId, type, {
      params: parsedParams,
      title: typeof cmd.title === "string" ? cmd.title : undefined,
      autoWire: cmd.autoWire !== false,
    });
    if (!created) return { ok: false, error: "Section not found" };
    const socks = socketsForNode(created.type);
    return {
      ok: true,
      nodeId: created.id,
      type: created.type,
      title: created.title,
      in: socks.in.map((sk) => `${sk.id}:${sk.kind}`),
      out: socks.out.map((sk) => `${sk.id}:${sk.kind}`),
      wires: (doc.sections.find((s) => s.id === secId)?.wires ?? [])
        .filter((w) => w.fromNode === created.id || w.toNode === created.id)
        .map((w) => ({ id: w.id, from: `${w.fromNode}.${w.fromPort}`, to: `${w.toNode}.${w.toPort}`, kind: w.kind })),
    };
  }
  if (action === "removeNode") {
    const nodeId = String(cmd.nodeId ?? "");
    if (!nodeId) return { ok: false, error: "nodeId required" };
    removeNodeAndBridge(secId, nodeId);
    return { ok: true, removedNodeId: nodeId };
  }
  if (action === "setNodeParam") {
    const nodeId = String(cmd.nodeId ?? "");
    const param = String(cmd.param ?? "");
    if (!nodeId || !param) return { ok: false, error: "nodeId and param required" };
    let parsedVal: unknown = cmd.value;
    if (typeof parsedVal === "string") {
      const trimmed = parsedVal.trim();
      if (trimmed === "true") parsedVal = true;
      else if (trimmed === "false") parsedVal = false;
      else if (/^-?\d+(\.\d+)?$/.test(trimmed)) parsedVal = Number(trimmed);
      else if (
        (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
        (trimmed.startsWith("{") && trimmed.endsWith("}"))
      ) {
        try {
          parsedVal = JSON.parse(trimmed);
        } catch {
          // keep raw string
        }
      }
    }
    mutateSection(
      secId,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === nodeId ? { ...n, params: { ...n.params, [param]: parsedVal } } : n
        ),
      }),
      { compile: true, immediate: true }
    );
    return { ok: true, nodeId, param };
  }
  if (action === "connect") {
    const fromNode = String(cmd.fromNode ?? "");
    const fromPort = typeof cmd.fromPort === "string" ? cmd.fromPort : "";
    const toNode = String(cmd.toNode ?? "");
    const toPort = typeof cmd.toPort === "string" ? cmd.toPort : "";
    const kind: SocketKind | undefined =
      cmd.kind === "pulse" ? "pulse" : cmd.kind === "audio" ? "audio" : undefined;
    if (!fromNode || !toNode) return { ok: false, error: "fromNode and toNode required" };
    const sec = doc.sections.find((s) => s.id === secId);
    if (!sec) return { ok: false, error: "Section not found" };
    const resolved = resolveWireEndpoints(sec, fromNode, fromPort, toNode, toPort, kind);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const added = connectSockets(secId, fromNode, resolved.fromPort, toNode, resolved.toPort, resolved.kind);
    return {
      ok: true,
      alreadyConnected: !added,
      from: `${fromNode}.${resolved.fromPort}`,
      to: `${toNode}.${resolved.toPort}`,
      kind: resolved.kind,
    };
  }
  if (action === "disconnectWire") {
    const wireId = typeof cmd.wireId === "string" ? cmd.wireId : "";
    const nodeId = typeof cmd.nodeId === "string" ? cmd.nodeId : "";
    if (wireId) {
      disconnectWire(secId, wireId);
      return { ok: true, disconnectedWireId: wireId };
    }
    if (nodeId) {
      disconnectNodeWires(secId, nodeId);
      return { ok: true, disconnectedNodeId: nodeId };
    }
    return { ok: false, error: "wireId or nodeId required" };
  }
  if (action === "tidy") {
    tidySectionLayout(secId);
    return { ok: true, sectionId: secId };
  }
  if (action === "setPlay") {
    if (hostDrives() && !cmd.playing) {
      return { ok: false, error: "The canvas follows Live, and Live is playing. Stop it in Live, or use setFollowHost with followHost false." };
    }
    setCanvasPlaying(
      Boolean(cmd.playing),
      cmd.playMode === "song" || cmd.playMode === "section" ? cmd.playMode : undefined
    );
    return { ok: true, playing: doc.playing || hostDrives(), playMode: doc.playMode };
  }
  if (action === "setBpm" && typeof cmd.bpm === "number") {
    setCanvasBpm(cmd.bpm);
    return { ok: true, bpm: doc.bpm, ...(doc.followHost ? { note: "Saved, but the canvas follows Live's tempo now." } : {}) };
  }
  if (action === "setFollowHost") {
    setCanvasFollowHost(Boolean(cmd.followHost));
    return { ok: true, followHost: Boolean(doc.followHost) };
  }
  if (action === "spark") {
    const k = SPARKS.find((x) => x === String(cmd.kind ?? "rise"));
    if (!k) return { ok: false, error: `Unknown spark '${String(cmd.kind)}'. Valid: ${SPARKS.join(", ")}` };
    applyQuickSpark(k, secId);
    return { ok: true, kind: k };
  }
  if (action === "savePreset") {
    const name = typeof cmd.name === "string" && cmd.name.trim() ? cmd.name.trim() : "";
    const desc = typeof cmd.desc === "string" ? cmd.desc : "";
    const saved = saveCurrentCanvasPreset(name, desc);
    if (!saved) return { ok: false, error: LIBRARY_FULL };
    return { ok: true, presetId: saved.id, name: saved.name, desc: saved.desc };
  }
  return { ok: false, error: `Unknown canvas action: ${action}` };
}

// Expose globally so @ui-sdk agent & MCP can drive the Canvas directly
(window as unknown as Record<string, unknown>).__upCanvasDispatch = dispatchCanvasCommand;
