import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  FolderOpen,
  GripVertical,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Square,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  CanvasDoc,
  CanvasNode,
  CanvasSection,
  CycleMergeMode,
  DrumKitStyle,
  FilterCurve,
  KickStyle,
  NODE_PALETTE,
  NodeType,
  SONG_MAP_TAB_ID,
  SOCKET_META,
  SampleMode,
  SnareStyle,
  SocketKind,
  VibeScale,
  laneSteps,
  densityKeeps,
  BeatLane,
  socketsForNode,
} from "../../canvas/canvasModel";
import {
  addNodeToSection,
  applyQuickSpark,
  bindImportedSampleToCanvas,
  clearSectionBlocks,
  canvasMayReplace,
  canvasOwnsPatch,
  compileAndPushCanvas,
  connectSockets,
  disconnectNodeWires,
  disconnectWire,
  duplicateNodeInSection,
  estimateNodeHeight,
  findInsertPortsForNode,
  getActiveSection,
  insertNewNodeIntoWire,
  keepPatchInsteadOfCanvas,
  mutateSection,
  removeNodeAndBridge,
  replacePatchWithCanvas,
  setCanvasLibraryStamp,
  setCanvasPlaying,
  spliceExistingNodeIntoWire,
  syncCanvasFromIncomingCode,
  tidySectionLayout,
  useCanvasDoc,
  useCanvasReplaceQuestion,
} from "../../canvas/canvasStore";
import {
  clearChat,
  getProbesRevision,
  forgetImportError,
  importMediaSample,
  liveProbes,
  previewSampleFile,
  revealMediaFolder,
  stopSamplePreview,
  useStudioState,
} from "../../bridge";
import { CanvasTabsBar } from "./CanvasTabsBar";
import { CycleRing } from "./CycleRing";
import { LibrarySidebar, LibraryTab } from "./LibrarySidebar";
import { MiniKnob } from "./MiniKnob";
import { OledScope } from "./OledScope";
import { SongMapView } from "./SongMapView";
import { SongStrip } from "./SongStrip";
import { AgentComposer } from "../AgentComposer";
import { ReplacePatchDialog } from "../ReplacePatchDialog";
import { openStudioContextMenu } from "../StudioContextMenu";

/** The controls that do something with Space when they have focus. */
const SPACE_TAKERS =
  "button, a[href], summary, [role='button'], [role='tab'], [role='radio'], [role='checkbox'], [role='switch'], [role='slider'], [role='spinbutton'], [role='menuitem'], [role='option']";

const EMPTY_SECTION_FALLBACK: CanvasSection = {
  id: "__empty__",
  name: "Empty",
  cycles: 4,
  vibe: "Dark Minor",
  mapX: 56,
  mapY: 110,
  nodes: [],
  wires: [],
};

interface WorldRect {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function pointInRect(x: number, y: number, r: WorldRect, pad = 0): boolean {
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
}

/** Build a smooth rounded-corner SVG path through waypoints so detoured cables look architectural & never cut across cards. */
function buildRoundedPolylinePath(pts: Array<{ x: number; y: number }>, radius = 16): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 * 0.45, d2 * 0.45);
    if (r < 1) {
      d += ` L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
      continue;
    }
    const pInX = curr.x - ((curr.x - prev.x) / d1) * r;
    const pInY = curr.y - ((curr.y - prev.y) / d1) * r;
    const pOutX = curr.x + ((next.x - curr.x) / d2) * r;
    const pOutY = curr.y + ((next.y - curr.y) / d2) * r;
    d += ` L ${pInX.toFixed(1)} ${pInY.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${pOutX.toFixed(1)} ${pOutY.toFixed(1)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

function samplePolyline(pts: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(2, Math.min(12, Math.ceil(dist / 36)));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

function DockTabEar({ side }: { side: "left" | "right" }) {
  return (
    <svg
      className={`agent-dock-ear agent-dock-ear-${side}`}
      width="9"
      height="9"
      viewBox="0 0 9 9"
      aria-hidden="true"
    >
      <path
        className="agent-dock-ear-fill"
        d={side === "left" ? "M9 0 L9 9 L0 9 A9 9 0 0 0 9 0 Z" : "M0 0 L0 9 L9 9 A9 9 0 0 1 0 0 Z"}
      />
      <path
        className="agent-dock-ear-stroke"
        d={side === "left" ? "M9 0 A9 9 0 0 1 0 9" : "M0 0 A9 9 0 0 0 9 9"}
        fill="none"
        strokeWidth="1"
      />
    </svg>
  );
}

const VIBES: VibeScale[] = [
  "Dark Minor",
  "Warm Dorian",
  "Bright Major",
  "Tense Phrygian",
];

interface WireDraft {
  fromNode: string;
  fromPort: string;
  kind: SocketKind;
  label: string;
  startX: number; // world coords
  startY: number;
  curX: number;
  curY: number;
}

interface PaletteDragGhost {
  type: Exclude<NodeType, "out">;
  label: string;
  clientX: number;
  clientY: number;
  moved: boolean;
}

/** Outside the component: opening the Canvas view again must not apply the last import again. */
let lastImportSeq = 0;

interface SoundCanvasProps {
  patchTitle: string;
  onOpenAgentTab?: () => void;
}

export function SoundCanvas({ patchTitle, onOpenAgentTab }: SoundCanvasProps) {
  const question = useCanvasReplaceQuestion();
  const studio = useStudioState();
  const saved = useCanvasDoc();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [agentDockOpen, setAgentDockOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryTab, setLibraryTab] = useState<LibraryTab>("canvases");
  const [sampleTargetNodeId, setSampleTargetNodeId] = useState<string | undefined>(undefined);
  const [hintsOn, setHintsOn] = useState(true);
  const [hoverTip, setHoverTip] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedWireId, setSelectedWireId] = useState<string | null>(null);
  const [hoveredWireId, setHoveredWireId] = useState<string | null>(null);
  const [spliceTarget, setSpliceTarget] = useState<{ wireId: string; label: string } | null>(null);
  const [wireDraft, setWireDraft] = useState<WireDraft | null>(null);
  const [dragGhost, setDragGhost] = useState<PaletteDragGhost | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});
  const [zoom, setZoom] = useState(0.92);
  const [pan, setPan] = useState({ x: 18, y: 20 });
  const [wireTick, setWireTick] = useState(0);
  const [clock, setClock] = useState({
    sectionIdx: 0,
    cycle: 0,
    step: 0,
    phase: 0,
    running: false,
    bpm: 0,
    hostPlaying: false,
  });
  // Another patch publishes other things in the canvas's probe slots.
  const ownsPatch = useMemo(() => canvasOwnsPatch(), [studio.code, studio.starterCode, saved]);
  // While the canvas follows Live, show the tempo and playback the engine reports.
  const following = Boolean(saved.followHost) && studio.engineAlive && ownsPatch;
  const doc = useMemo<CanvasDoc>(
    () => (following ? { ...saved, playing: clock.running, bpm: clock.bpm || saved.bpm } : saved),
    [saved, following, clock.running, clock.bpm]
  );
  const [beatPages, setBeatPages] = useState<Record<string, number>>({});

  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const bootedRef = useRef(false);
  const userPannedRef = useRef(false);
  // Ends the drag under way, if any. The release never arrives once the canvas is gone.
  const cancelDragRef = useRef<() => void>(() => {});
  useEffect(() => () => cancelDragRef.current(), []);

  // The question is drawn here, so leaving the canvas answers it: nothing is replaced.
  useEffect(() => keepPatchInsteadOfCanvas, []);

  useEffect(() => {
    setCanvasLibraryStamp(studio.libraryFiles.stamp || "");
  }, [studio.libraryFiles.stamp]);

  useEffect(() => {
    syncCanvasFromIncomingCode(studio.code);
  }, [studio.code]);

  useEffect(() => {
    if (!bootedRef.current && studio.connected) {
      bootedRef.current = true;
      if (canvasMayReplace(studio.code, studio.starterCode)) {
        // Reset: values carry over by name, and the starter has a Level knob too.
        compileAndPushCanvas(true, true);
      }
    }
  }, [studio.connected, studio.code, studio.starterCode]);

  useEffect(() => {
    const imp = studio.lastImportedMedia;
    if (imp && imp.seq > lastImportSeq) {
      lastImportSeq = imp.seq;
      if (imp.meta?.error) return;
      bindImportedSampleToCanvas(
        imp.name,
        imp.nodeId || undefined,
        imp.meta?.durationSec
      );
    }
  }, [studio.lastImportedMedia]);

  // Live can stop a canvas that was started with Play. Once it has, Play is off here too, so the
  // next press starts it again. If Live didn't just stop, wait a moment: right after a press the
  // engine hasn't answered yet.
  const hostWasPlaying = useRef(false);
  useEffect(() => {
    const liveStopped = hostWasPlaying.current && !clock.hostPlaying;
    hostWasPlaying.current = clock.hostPlaying;
    if (!following || clock.hostPlaying || clock.running || !saved.playing) return;
    if (liveStopped) {
      setCanvasPlaying(false);
      return;
    }
    const t = window.setTimeout(() => setCanvasPlaying(false), 600);
    return () => window.clearTimeout(t);
  }, [following, clock.hostPlaying, clock.running, saved.playing]);

  // 60 Hz live clock reader from V8 canvasClock probe (slots 0..5) and canvasHost (70..73)
  useEffect(() => {
    let raf = 0;
    let lastRev = -1;
    let simStart = performance.now();

    const tick = () => {
      const rev = getProbesRevision();
      if (rev !== lastRev && studio.engineAlive) {
        lastRev = rev;
        const secIdx = Math.max(0, Math.floor(liveProbes[0] || 0));
        const cyc = Math.max(0, Math.floor(liveProbes[1] || 0));
        const stp = Math.max(0, Math.min(15, Math.floor(liveProbes[2] || 0)));
        const ph = Math.max(0, Math.min(1, liveProbes[3] || 0));
        setClock({
          sectionIdx: secIdx,
          cycle: cyc,
          step: stp,
          phase: ph,
          running: liveProbes[70] > 0.5,
          bpm: liveProbes[71] || 0,
          hostPlaying: liveProbes[72] > 0.5,
        });
      } else if (doc.playing && !studio.engineAlive) {
        const elapsedSec = (performance.now() - simStart) / 1000;
        const beats = elapsedSec * (doc.bpm / 60);
        const totalSteps = Math.floor(beats * 4);
        const step = totalSteps % 16;
        const cycle = Math.floor(totalSteps / 16) % Math.max(1, getActiveSection(doc)?.cycles ?? 4);
        const phase = ((beats * 4) % 16) / 16;
        const secIdx = Math.max(0, doc.sections.findIndex((s) => s.id === doc.selectedSectionId));
        setClock({ sectionIdx: secIdx, cycle, step, phase, running: true, bpm: doc.bpm, hostPlaying: false });
      } else if (!doc.playing) {
        simStart = performance.now();
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [doc.playing, doc.bpm, doc.selectedSectionId, doc.sections, studio.engineAlive]);

  const rawActiveSec = getActiveSection(doc);
  const activeSec = rawActiveSec ?? EMPTY_SECTION_FALLBACK;
  const isSongMap = doc.activeTabId === SONG_MAP_TAB_ID || !rawActiveSec;
  const activeSecIndex = Math.max(
    0,
    doc.sections.findIndex((s) => s.id === activeSec.id)
  );
  const liveSec = doc.sections[clock.sectionIdx] ?? activeSec;
  const isSectionLive = doc.playing && (doc.playMode === "section" || clock.sectionIdx === activeSecIndex);

  // Keyboard shortcuts: Space toggles Play/Pause, Esc cancels draft, Delete removes selected wire
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable ||
        target?.closest('[aria-modal="true"]')
      ) {
        return;
      }
      if (e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // A focused control takes Space itself, clicked or reached with Tab. Elsewhere Space plays.
        if (target?.closest(SPACE_TAKERS)) return;
        e.preventDefault();
        e.stopPropagation();
        setCanvasPlaying(!doc.playing);
        return;
      }
      if (e.key === "Escape") {
        // A drag in progress ends here, or its release would still make the cable or the splice.
        cancelDragRef.current();
        setWireDraft(null);
        setSelectedWireId(null);
        setSpliceTarget(null);
        setAgentDockOpen(false);
      } else if ((e.key === "Delete" || e.key === "Backspace") && selectedWireId) {
        e.preventDefault();
        disconnectWire(activeSec.id, selectedWireId);
        setSelectedWireId(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selectedWireId, activeSec.id, doc.playing]);

  const clientToWorld = (clientX: number, clientY: number) => {
    const world = worldRef.current;
    if (!world) return { x: 240, y: 120 };
    const r = world.getBoundingClientRect();
    return {
      x: (clientX - r.left) / zoom,
      y: (clientY - r.top) / zoom,
    };
  };

  // Compute obstacle-avoiding SVG wire geometry + midpoint for the clickable "× Unplug" tool.
  // Strict routing rule: no cable may cross over an intermediate card — detours route cleanly above or below!
  const wirePaths = useMemo(() => {
    void wireTick;
    if (isSongMap) return [];
    const world = worldRef.current;
    if (!world) return [];
    const wRect = world.getBoundingClientRect();
    // The scale on screen now, not `zoom`: this runs before a new zoom reaches the page, and old
    // positions divided by the new zoom left the cables beside their sockets.
    const scale = new DOMMatrixReadOnly(world.style.transform).a || 1;

    // Measure every node card's real world-space bounding box once per layout pass
    const nodeRects: WorldRect[] = activeSec.nodes.map((n) => {
      const el = world.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(n.id)}"]`);
      if (el) {
        const r = el.getBoundingClientRect();
        return {
          id: n.id,
          left: (r.left - wRect.left) / scale,
          top: (r.top - wRect.top) / scale,
          right: (r.right - wRect.left) / scale,
          bottom: (r.bottom - wRect.top) / scale,
        };
      }
      return {
        id: n.id,
        left: n.x,
        top: n.y,
        right: n.x + n.w,
        bottom: n.y + estimateNodeHeight(n.type),
      };
    });

    let topLaneCount = 0;
    let botLaneCount = 0;

    return activeSec.wires
      .map((w) => {
        const aEl = world.querySelector<HTMLElement>(
          `[data-sock="${CSS.escape(`out:${w.fromNode}:${w.fromPort}`)}"]`
        );
        const bEl = world.querySelector<HTMLElement>(
          `[data-sock="${CSS.escape(`in:${w.toNode}:${w.toPort}`)}"]`
        );
        if (!aEl || !bEl) return null;
        const ar = aEl.getBoundingClientRect();
        const br = bEl.getBoundingClientRect();
        const ax = (ar.left + ar.width / 2 - wRect.left) / scale;
        const ay = (ar.top + ar.height / 2 - wRect.top) / scale;
        const bx = (br.left + br.width / 2 - wRect.left) / scale;
        const by = (br.top + br.height / 2 - wRect.top) / scale;

        const otherRects = nodeRects.filter((r) => r.id !== w.fromNode && r.id !== w.toNode);
        const dx = Math.max(52, Math.abs(bx - ax) * 0.48);
        const c1x = ax + dx;
        const c1y = ay;
        const c2x = bx - dx;
        const c2y = by;

        // Check whether the clean direct S-curve crosses any intermediate card
        let blocked = bx <= ax + 18;
        const bezSamples: Array<{ x: number; y: number }> = [];
        for (let i = 1; i <= 23; i++) {
          const t = i / 24;
          const mt = 1 - t;
          const px =
            mt * mt * mt * ax +
            3 * mt * mt * t * c1x +
            3 * mt * t * t * c2x +
            t * t * t * bx;
          const py =
            mt * mt * mt * ay +
            3 * mt * mt * t * c1y +
            3 * mt * t * t * c2y +
            t * t * t * by;
          if (i % 2 === 1) bezSamples.push({ x: px, y: py });
          if (!blocked && otherRects.some((r) => pointInRect(px, py, r, 10))) {
            blocked = true;
          }
        }

        if (!blocked) {
          return {
            ...w,
            ax,
            ay,
            bx,
            by,
            d: `M ${ax.toFixed(1)} ${ay.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${bx.toFixed(1)} ${by.toFixed(1)}`,
            midX: (ax + bx) * 0.5,
            midY: (ay + by) * 0.5,
            samples: bezSamples,
            color: SOCKET_META[w.kind]?.color ?? SOCKET_META.audio.color,
          };
        }

        // Route strictly above or below ALL blocking cards along the horizontal span
        const exitX = ax + 24;
        const entryX = bx - 24;
        const spanMinX = Math.min(exitX, entryX) - 16;
        const spanMaxX = Math.max(exitX, entryX) + 16;
        const spanRects = (bx <= ax + 18 ? nodeRects : otherRects).filter(
          (r) => r.right >= spanMinX && r.left <= spanMaxX
        );

        const yMid = (ay + by) * 0.5;
        let topY = spanRects.length > 0 ? Math.min(...spanRects.map((r) => r.top)) - 26 : Math.min(ay, by) - 48;
        let botY = spanRects.length > 0 ? Math.max(...spanRects.map((r) => r.bottom)) + 26 : Math.max(ay, by) + 48;

        // Expand corridor if any card still overlaps our horizontal channel
        for (let pass = 0; pass < 4; pass++) {
          const hitTop = spanRects.filter((r) => topY >= r.top - 14 && topY <= r.bottom + 14);
          if (hitTop.length > 0) topY = Math.min(...hitTop.map((r) => r.top)) - 26;
          const hitBot = spanRects.filter((r) => botY >= r.top - 14 && botY <= r.bottom + 14);
          if (hitBot.length > 0) botY = Math.max(...hitBot.map((r) => r.bottom)) + 26;
        }

        const goAbove = Math.abs(topY - yMid) <= Math.abs(botY - yMid);
        const routeY = goAbove
          ? topY - topLaneCount++ * 14
          : botY + botLaneCount++ * 14;

        const pts = [
          { x: ax, y: ay },
          { x: exitX, y: ay },
          { x: exitX, y: routeY },
          { x: entryX, y: routeY },
          { x: entryX, y: by },
          { x: bx, y: by },
        ];
        return {
          ...w,
          ax,
          ay,
          bx,
          by,
          d: buildRoundedPolylinePath(pts, 16),
          midX: (exitX + entryX) * 0.5,
          midY: routeY,
          samples: samplePolyline(pts),
          color: SOCKET_META[w.kind]?.color ?? SOCKET_META.audio.color,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [activeSec.wires, activeSec.nodes, wireTick, isSongMap]);

  // Blender Geometry Nodes-style hit test: find closest compatible wire under (worldX, worldY)
  const findSpliceWireAt = (
    wx: number,
    wy: number,
    nodeType: NodeType,
    excludeNodeId?: string
  ): string | null => {
    let bestId: string | null = null;
    let bestDist = 38;
    for (const w of wirePaths) {
      if (excludeNodeId && (w.fromNode === excludeNodeId || w.toNode === excludeNodeId)) continue;
      if (!findInsertPortsForNode(nodeType, w.kind)) continue;
      for (const p of w.samples) {
        const dist = Math.hypot(wx - p.x, wy - p.y);
        if (dist < bestDist) {
          bestDist = dist;
          bestId = w.id;
        }
      }
    }
    return bestId;
  };

  // wirePaths measures socket elements while rendering, i.e. the DOM of the previous commit:
  // a wire to a node added in the same change, or any wire after nodes move (Tidy), is
  // measured against cards that aren't there yet or are in their old place. Measure again
  // right after every commit that changes nodes or wires, before paint.
  useLayoutEffect(() => {
    setWireTick((t) => t + 1);
  }, [activeSec.id, activeSec.nodes, activeSec.wires, isSongMap]);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setWireTick((t) => t + 1));
    return () => window.cancelAnimationFrame(id);
  }, [activeSec.id, activeSec.nodes.length, activeSec.wires.length, paletteOpen, isSongMap]);

  // Fit-to-View: space-aware auto-scale & center all nodes comfortably inside viewport
  const fitCanvasToView = () => {
    const vp = viewportRef.current;
    // From the store: Tidy has just moved the blocks, and this render's are where they were.
    const nodes = getActiveSection()?.nodes ?? [];
    if (!vp || nodes.length === 0) return;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    if (vw < 120 || vh < 120) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const nh = estimateNodeHeight(n.type);
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + nh);
    }
    const contentW = Math.max(240, maxX - minX);
    const contentH = Math.max(180, maxY - minY);
    const padX = 48;
    const padTop = 84;
    const padBottom = 58; // generous canvas room with compact bottom Agent tab
    const availW = Math.max(160, vw - padX * 2);
    const availH = Math.max(140, vh - padTop - padBottom);
    const nextZoom = Math.max(0.6, Math.min(1.08, Math.min(availW / contentW, availH / contentH)));
    const nextPanX = Math.round((vw - contentW * nextZoom) * 0.5 - minX * nextZoom);
    const nextPanY = Math.round(padTop + (availH - contentH * nextZoom) * 0.45 - minY * nextZoom);
    setZoom(Number(nextZoom.toFixed(2)));
    setPan({ x: nextPanX, y: nextPanY });
    window.requestAnimationFrame(() => setWireTick((t) => t + 1));
  };

  // Keep cables glued to sockets AND auto-center graph cleanly on maximize / Pop-Out resize!
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || isSongMap) return;
    let raf = 0;
    const schedule = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        if (!userPannedRef.current) {
          fitCanvasToView();
        } else {
          setWireTick((t) => t + 1);
        }
      });
    };
    const ro = new ResizeObserver(() => {
      schedule();
    });
    ro.observe(vp);
    window.addEventListener("resize", schedule);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", schedule);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSongMap, activeSec.id]);

  // Auto-fit when switching sections so every tab opens framed neatly in the current window
  useEffect(() => {
    if (isSongMap) return;
    userPannedRef.current = false;
    const id = window.requestAnimationFrame(() => fitCanvasToView());
    return () => window.cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSec.id, isSongMap]);

  // =========================================================================
  // Sidebar Drag-and-Drop (pointer-based so it works 100% smoothly in WebView2!)
  // =========================================================================
  const handlePalettePointerDown = (
    e: React.PointerEvent,
    type: Exclude<NodeType, "out">,
    label: string
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    let currentSpliceWireId: string | null = null;

    setDragGhost({ type, label, clientX: startX, clientY: startY, moved: false });

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
        moved = true;
      }
      setDragGhost({
        type,
        label,
        clientX: ev.clientX,
        clientY: ev.clientY,
        moved,
      });

      const vp = viewportRef.current;
      if (moved && vp) {
        const rect = vp.getBoundingClientRect();
        if (
          ev.clientX >= rect.left &&
          ev.clientX <= rect.right &&
          ev.clientY >= rect.top &&
          ev.clientY <= rect.bottom
        ) {
          const pt = clientToWorld(ev.clientX, ev.clientY);
          const hit = findSpliceWireAt(pt.x, pt.y, type);
          currentSpliceWireId = hit;
          setSpliceTarget(hit ? { wireId: hit, label } : null);
          return;
        }
      }
      currentSpliceWireId = null;
      setSpliceTarget(null);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      cancelDragRef.current = () => {};
      setDragGhost(null);
      setSpliceTarget(null);
    };

    const onCancel = () => {
      cleanup();
    };

    const onUp = (ev: PointerEvent) => {
      cleanup();

      const vp = viewportRef.current;
      if (moved && vp) {
        const rect = vp.getBoundingClientRect();
        if (
          ev.clientX >= rect.left &&
          ev.clientX <= rect.right &&
          ev.clientY >= rect.top &&
          ev.clientY <= rect.bottom
        ) {
          const pt = clientToWorld(ev.clientX, ev.clientY);
          if (currentSpliceWireId) {
            const spliced = insertNewNodeIntoWire(activeSec.id, type, currentSpliceWireId, {
              x: pt.x - 110,
              y: pt.y - 36,
            });
            if (spliced) {
              setSelectedNodeId(spliced.id);
              window.requestAnimationFrame(() => setWireTick((t) => t + 1));
              return;
            }
          }
          const added = addNodeToSection(activeSec.id, type, {
            x: pt.x - 110,
            y: pt.y - 30,
            autoWire: false,
          });
          if (added) setSelectedNodeId(added.id);
          return;
        }
        return; // dragged away outside canvas -> cancel
      }

      // Clean single click fallback -> drops unwired in visible area
      const added = addNodeToSection(activeSec.id, type, { autoWire: false });
      if (added) setSelectedNodeId(added.id);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    cancelDragRef.current = onCancel;
  };

  // =========================================================================
  // Elastic Drag-to-Wire Patch Cable from Output Socket -> Matching Input Socket
  // =========================================================================
  const startWireDraft = (socket: HTMLElement, nodeId: string, portId: string, kind: SocketKind, label: string) => {
    const r = socket.getBoundingClientRect();
    const start = clientToWorld(r.left + r.width / 2, r.top + r.height / 2);
    setWireDraft({
      fromNode: nodeId,
      fromPort: portId,
      kind,
      label,
      startX: start.x,
      startY: start.y,
      curX: start.x,
      curY: start.y,
    });
  };

  const handleOutputSocketPointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
    nodeId: string,
    portId: string,
    kind: SocketKind,
    label: string
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedWireId(null);

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    let dragged = false;

    startWireDraft(e.currentTarget, nodeId, portId, kind, label);

    const onMove = (ev: PointerEvent) => {
      if (!dragged && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) > 5) {
        dragged = true;
      }
      const cur = clientToWorld(ev.clientX, ev.clientY);
      setWireDraft((prev) => (prev ? { ...prev, curX: cur.x, curY: cur.y } : null));
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      cancelDragRef.current = () => {};
    };

    const onCancel = () => {
      cleanup();
      setWireDraft(null);
    };

    const onUp = (ev: PointerEvent) => {
      cleanup();

      if (!dragged) {
        // Keep click-to-wire active until user clicks a matching input socket
        return;
      }

      // Check if released over a compatible input socket
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const targetSock = el?.closest<HTMLElement>("[data-sock-dir='in']");
      if (targetSock) {
        const toNode = targetSock.dataset.sockNode || "";
        const toPort = targetSock.dataset.sockPort || "";
        const toKind = targetSock.dataset.sockKind as SocketKind | undefined;
        if (toNode && toPort && toNode !== nodeId && toKind === kind) {
          connectSockets(activeSec.id, nodeId, portId, toNode, toPort, kind);
        }
      }
      setWireDraft(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    cancelDragRef.current = onCancel;
  };

  const handleInputSocketClick = (
    e: React.MouseEvent,
    nodeId: string,
    portId: string,
    kind: SocketKind
  ) => {
    e.stopPropagation();
    if (wireDraft) {
      if (wireDraft.fromNode !== nodeId && wireDraft.kind === kind) {
        connectSockets(
          activeSec.id,
          wireDraft.fromNode,
          wireDraft.fromPort,
          nodeId,
          portId,
          kind
        );
      }
      setWireDraft(null);
      return;
    }
    // Clicking an already-wired input socket unplugs its incoming wire (Eurorack style!)
    const incoming = activeSec.wires.find((w) => w.toNode === nodeId && w.toPort === portId);
    if (incoming) {
      disconnectWire(activeSec.id, incoming.id);
    }
  };

  const handlePanStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      e.target !== e.currentTarget &&
      !(e.target as HTMLElement).hasAttribute("data-canvas-empty")
    ) {
      return;
    }
    setSelectedNodeId(null);
    setSelectedWireId(null);
    if (wireDraft) {
      setWireDraft(null);
      return;
    }
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = pan.x;
    const oy = pan.y;
    setIsPanning(true);
    const onMove = (ev: PointerEvent) => {
      userPannedRef.current = true;
      setPan({ x: ox + (ev.clientX - sx), y: oy + (ev.clientY - sy) });
    };
    const onUp = () => {
      setIsPanning(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
  };

  const handleDragNode = (e: React.PointerEvent, node: CanvasNode) => {
    if ((e.target as HTMLElement).closest("button, input, select, .knob")) return;
    e.stopPropagation();
    setSelectedNodeId(node.id);
    setSelectedWireId(null);
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = node.x;
    const oy = node.y;
    const nh = estimateNodeHeight(node.type);
    const isLooseNode = !activeSec.wires.some(
      (w) => w.fromNode === node.id || w.toNode === node.id
    );
    let currentSpliceWireId: string | null = null;

    const onMove = (ev: PointerEvent) => {
      const rawX = ox + (ev.clientX - sx) / zoom;
      const rawY = oy + (ev.clientY - sy) / zoom;

      // Snap to 24px grid unless Alt is held, plus magnetic edge/center alignment to sibling nodes
      let nx = ev.altKey ? Math.round(rawX) : Math.round(rawX / 24) * 24;
      let ny = ev.altKey ? Math.round(rawY) : Math.round(rawY / 24) * 24;
      let guideX: number | undefined;
      let guideY: number | undefined;

      if (!ev.altKey) {
        const THRESH = 10;
        for (const other of activeSec.nodes) {
          if (other.id === node.id) continue;
          const oh = estimateNodeHeight(other.type);
          // Align left edge or centerX
          if (Math.abs(rawX - other.x) < THRESH) {
            nx = other.x;
            guideX = other.x;
          } else if (Math.abs(rawX + node.w * 0.5 - (other.x + other.w * 0.5)) < THRESH) {
            nx = Math.round(other.x + other.w * 0.5 - node.w * 0.5);
            guideX = Math.round(other.x + other.w * 0.5);
          }
          // Align top edge or centerY
          if (Math.abs(rawY - other.y) < THRESH) {
            ny = other.y;
            guideY = other.y;
          } else if (Math.abs(rawY + nh * 0.5 - (other.y + oh * 0.5)) < THRESH) {
            ny = Math.round(other.y + oh * 0.5 - nh * 0.5);
            guideY = Math.round(other.y + oh * 0.5);
          }
        }
      }

      // Blender-style wire-drop splice when dragging a loose card (or holding Shift) over a wire
      if (isLooseNode || ev.shiftKey) {
        const hit = findSpliceWireAt(
          rawX + node.w * 0.5,
          rawY + Math.min(nh * 0.42, 64),
          node.type,
          node.id
        );
        currentSpliceWireId = hit;
        setSpliceTarget(hit ? { wireId: hit, label: node.title } : null);
      } else {
        currentSpliceWireId = null;
        setSpliceTarget(null);
      }

      setGuides({ x: guideX, y: guideY });
      mutateSection(
        activeSec.id,
        (s) => ({
          ...s,
          nodes: s.nodes.map((n) => (n.id === node.id ? { ...n, x: nx, y: ny } : n)),
        }),
        { compile: false }
      );
      setWireTick((t) => t + 1);
    };
    const cleanup = () => {
      setGuides({});
      setSpliceTarget(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      cancelDragRef.current = () => {};
    };
    // The block stays where it is, and no cable is cut for it.
    const onCancel = () => {
      cleanup();
      compileAndPushCanvas(false);
    };
    const onUp = () => {
      cleanup();
      if (currentSpliceWireId) {
        spliceExistingNodeIntoWire(activeSec.id, node.id, currentSpliceWireId);
        window.requestAnimationFrame(() => setWireTick((t) => t + 1));
      } else {
        compileAndPushCanvas(false);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    cancelDragRef.current = onCancel;
  };

  const setNodeParam = (nodeId: string, key: string, value: unknown) => {
    mutateSection(
      activeSec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === nodeId ? { ...n, params: { ...n.params, [key]: value } } : n
        ),
      }),
      { compile: true }
    );
  };

  const toggleBeatStep = (node: CanvasNode, lane: "kick" | "snare" | "hat", stepIdx: number) => {
    const stored = node.params[lane];
    const has32 = Number(node.params.length ?? 16) >= 32 || (Array.isArray(stored) && stored.length > 16);
    const arr = laneSteps(stored, has32 ? 32 : 16);
    arr[stepIdx] = arr[stepIdx] ? 0 : 1;
    setNodeParam(node.id, lane, arr);
  };

  // 32 steps start as the first 16 played twice. Back at 16 the second page is kept, not played.
  const setBeatLength = (node: CanvasNode, length: 16 | 32) => {
    const lanes =
      length === 32
        ? Object.fromEntries(["kick", "snare", "hat"].map((lane) => [lane, laneSteps(node.params[lane], 32)]))
        : {};
    mutateSection(
      activeSec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) => (n.id === node.id ? { ...n, params: { ...n.params, ...lanes, length } } : n)),
      }),
      { compile: true }
    );
    setBeatPages((pages) => ({ ...pages, [node.id]: length === 32 ? 1 : 0 }));
  };

  // =========================================================================
  // VST-Grade Machined Controls per Node Type (ZERO default HTML sliders!)
  // =========================================================================
  const renderNodeControls = (node: CanvasNode) => {
    const p = node.params;

    if (node.type === "beat") {
      const kit = String(p.kit ?? "808") as DrumKitStyle;
      const density = Number(p.density ?? 88);
      const swing = Number(p.swing ?? 12);
      const length = Number(p.length ?? 16);
      const densNorm = density / 100;
      const page = length >= 32 ? (beatPages[node.id] ?? 0) : 0;
      const livePage = length >= 32 ? clock.cycle & 1 : 0;
      const lanes: { key: BeatLane; label: string; color: string }[] = [
        { key: "kick", label: "KICK", color: "#f97316" },
        { key: "snare", label: "SNARE", color: "#e879f9" },
        { key: "hat", label: "HAT", color: "#38bdf8" },
      ];
      return (
        <div className="cnode-body">
          <div className="cnode-pill-row">
            <span className="cnode-mini-lbl">KIT</span>
            {(
              [
                ["808", "808"],
                ["punch", "Punch"],
                ["crisp", "Crisp"],
                ["lofi", "Lo-Fi"],
              ] as [DrumKitStyle, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cnode-pill${kit === k ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "kit", k)}
              >
                {lbl}
              </button>
            ))}
            {length >= 32 && (
              <span className="cbeat-pages" role="group" aria-label="Steps shown">
                {["1–16", "17–32"].map((lbl, i) => (
                  <button
                    key={lbl}
                    type="button"
                    className={`cbeat-page${page === i ? " active" : ""}${
                      isSectionLive && livePage === i ? " live" : ""
                    }`}
                    aria-pressed={page === i}
                    title={`Show steps ${lbl}${i ? " (every second cycle)" : ""}`}
                    onClick={() => setBeatPages((pages) => ({ ...pages, [node.id]: i }))}
                  >
                    {i + 1}
                  </button>
                ))}
              </span>
            )}
          </div>
          {lanes.map((lane) => {
            const arr = laneSteps(p[lane.key], length >= 32 ? 32 : 16);
            return (
              <div key={lane.key} className="cbeat-row">
                <span className="cbeat-lane">{lane.label}</span>
                <div className="cbeat-steps">
                  {arr.slice(page * 16, page * 16 + 16).map((on, i) => {
                    const dropped = Boolean(on) && !densityKeeps(lane.key, i, densNorm);
                    const hitPlayhead = isSectionLive && livePage === page && clock.step === i;
                    return (
                      <button
                        key={i}
                        type="button"
                        className={`cbeat-step${on ? " on" : ""}${dropped ? " dropped" : ""}${
                          hitPlayhead ? " playhead" : ""
                        }${i % 4 === 0 && i > 0 ? " beat-gap" : ""}`}
                        style={{ "--step-col": lane.color } as React.CSSProperties}
                        onClick={() => toggleBeatStep(node, lane.key, page * 16 + i)}
                        title={`${lane.label} step ${page * 16 + i + 1}`}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="cnode-knob-row cnode-knob-row-top-rule">
            <MiniKnob
              label="Density"
              value={density}
              min={15}
              max={100}
              defaultValue={100}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "density", v)}
            />
            <MiniKnob
              label="Swing"
              value={swing}
              min={0}
              max={60}
              defaultValue={12}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "swing", v)}
            />
            <div className="cnode-len-col">
              <span className="cnode-mini-lbl">LENGTH</span>
              <button
                type="button"
                className="cnode-mini-btn"
                title="16 steps repeat every cycle, 32 make a pattern two cycles long"
                onClick={() => setBeatLength(node, length >= 32 ? 16 : 32)}
              >
                {length} STEP
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (node.type === "kick") {
      const style = String(p.style ?? "808") as KickStyle;
      const pitch = Number(p.pitch ?? 52);
      const decay = Number(p.decay ?? 62);
      const punch = Number(p.punch ?? 68);
      return (
        <div className="cnode-body">
          <div className="cnode-pill-row">
            {(
              [
                ["808", "808"],
                ["punch", "Punch"],
                ["zap", "Zap"],
                ["sub", "Sub"],
              ] as [KickStyle, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cnode-pill${style === k ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "style", k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div className="cnode-knob-row">
            <MiniKnob
              label="Pitch"
              value={pitch}
              min={32}
              max={90}
              defaultValue={52}
              unit="Hz"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "pitch", v)}
            />
            <MiniKnob
              label="Decay"
              value={decay}
              min={15}
              max={100}
              defaultValue={62}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "decay", v)}
            />
            <MiniKnob
              label="Punch"
              value={punch}
              min={0}
              max={100}
              defaultValue={68}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "punch", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "snare") {
      const style = String(p.style ?? "clap") as SnareStyle;
      const snap = Number(p.snap ?? 70);
      const tone = Number(p.tone ?? 55);
      const decay = Number(p.decay ?? 45);
      return (
        <div className="cnode-body">
          <div className="cnode-pill-row">
            {(
              [
                ["snare", "Snare"],
                ["clap", "Clap"],
                ["rim", "Rim"],
                ["zap", "Zap"],
              ] as [SnareStyle, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cnode-pill${style === k ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "style", k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div className="cnode-knob-row">
            <MiniKnob
              label="Snap"
              value={snap}
              min={0}
              max={100}
              defaultValue={70}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "snap", v)}
            />
            <MiniKnob
              label="Tone"
              value={tone}
              min={0}
              max={100}
              defaultValue={55}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "tone", v)}
            />
            <MiniKnob
              label="Decay"
              value={decay}
              min={15}
              max={100}
              defaultValue={45}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "decay", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "cycle-merge") {
      const mode = String(p.mode ?? "alt-cyc") as CycleMergeMode;
      const balance = Number(p.balance ?? 50);
      const activeIsB =
        mode === "alt-cyc"
          ? (clock.cycle & 1) === 1
          : mode === "alt-hit"
          ? ((clock.step >> 1) & 1) === 1
          : mode === "bar4-b"
          ? (clock.cycle + 1) % 4 === 0
          : false;
      const bothLit = mode === "fuse";
      return (
        <div className="cnode-body">
          <div className="cnode-pill-row">
            {(
              [
                ["alt-cyc", "Alt Cyc"],
                ["alt-hit", "Alt Hit"],
                ["bar4-b", "Bar 4 B"],
                ["fuse", "Fuse"],
              ] as [CycleMergeMode, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cnode-pill${mode === k ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "mode", k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div className="cnode-knob-row">
            <div className="cmerge-leds">
              <span className={`cmerge-led${doc.playing && (bothLit || !activeIsB) ? " lit-a" : ""}`}>
                A
              </span>
              <span className={`cmerge-led${doc.playing && (bothLit || activeIsB) ? " lit-b" : ""}`}>
                B
              </span>
            </div>
            <MiniKnob
              label="Balance"
              value={balance}
              min={0}
              max={100}
              defaultValue={50}
              bipolar
              scale="arc"
              format={(v) => `${100 - Math.round(v)}/${Math.round(v)}`}
              onChange={(v) => setNodeParam(node.id, "balance", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "drive") {
      const drive = Number(p.drive ?? 58);
      const crush = Number(p.crush ?? 22);
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Drive"
              value={drive}
              min={0}
              max={100}
              defaultValue={58}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "drive", v)}
            />
            <MiniKnob
              label="Crush"
              value={crush}
              min={0}
              max={100}
              defaultValue={22}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "crush", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "sample") {
      const file = String(p.file ?? "");
      const mode = String(p.mode ?? "beat") as SampleMode;
      const pitch = Number(p.pitch ?? 0);
      const start = Number(p.start ?? 0);
      const meta = file ? studio.mediaMeta[file] : undefined;
      const lastImport = studio.lastImportedMedia;
      const failedImport = lastImport?.meta?.error && lastImport.nodeId === node.id ? lastImport : null;
      const isPreviewingThis =
        Boolean(file) &&
        Boolean(studio.samplePreview?.playing) &&
        (studio.samplePreview?.key === file || studio.samplePreview?.name === file);
      return (
        <div className="cnode-body">
          <div className="csample-actions">
            <button
              type="button"
              className="csample-import-btn"
              onClick={() => {
                setSampleTargetNodeId(node.id);
                setLibraryTab("samples");
                setLibraryOpen(true);
              }}
              title="Open Sample Library browser to preview and load whole Ableton folders"
            >
              <span>Browse Library…</span>
            </button>
            <button
              type="button"
              className="cnode-mini-btn"
              onClick={() => importMediaSample(node.id)}
              title="Import a single WAV / AIFF / FLAC / MP3 file"
            >
              <Upload size={11} />
            </button>
            <button
              type="button"
              className="cnode-mini-btn"
              onClick={() => revealMediaFolder()}
              title="Open Universal Plug-In media/ folder in Explorer"
            >
              <FolderOpen size={11} />
            </button>
          </div>

          <div className="csample-select-row">
            <select
              className="cnode-select"
              value={file}
              onChange={(e) => {
                forgetImportError(node.id);
                setNodeParam(node.id, "file", e.target.value);
              }}
              aria-label="Choose imported audio sample"
            >
              <option value="">
                {studio.mediaFiles.length > 0 ? "Pick imported sample…" : "No samples loaded yet"}
              </option>
              {studio.mediaFiles.map((fn) => (
                <option key={fn} value={fn}>
                  {fn}
                </option>
              ))}
            </select>
            {file && (
              <button
                type="button"
                className={`cnode-mini-btn csample-audition-btn${isPreviewingThis ? " active" : ""}`}
                onClick={() => {
                  if (isPreviewingThis) {
                    stopSamplePreview();
                  } else {
                    previewSampleFile({ mediaName: file });
                  }
                }}
                title={isPreviewingThis ? "Stop preview" : "Preview loaded sample now"}
              >
                {isPreviewingThis ? <Square size={10} /> : <Play size={10} />}
              </button>
            )}
          </div>

          {failedImport && (
            <div className="csample-status error" role="alert">
              <span>
                {failedImport.name}: {failedImport.meta?.error}
              </span>
            </div>
          )}

          {meta && (
            <div className={`csample-status${meta.error ? " error" : ""}`}>
              {meta.error ? (
                <span>{meta.error}</span>
              ) : (
                <>
                  {meta.peaks.length > 0 && (
                    <div className="csample-mini-wave" aria-hidden="true">
                      {meta.peaks.slice(0, 28).map((pk, idx) => (
                        <span key={idx} style={{ height: `${Math.max(14, Math.round(pk * 100))}%` }} />
                      ))}
                    </div>
                  )}
                  <span className="csample-meta-lbl">
                    {meta.durationSec.toFixed(2)}s · {(meta.sampleRate / 1000).toFixed(1)}k
                  </span>
                </>
              )}
            </div>
          )}

          <div className="cnode-pill-row">
            {(["beat", "loop", "chop"] as SampleMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={`cnode-pill${mode === m ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "mode", m)}
              >
                {m === "loop" ? "Loop" : m === "beat" ? "On Beat" : "Chop 4"}
              </button>
            ))}
          </div>

          <div className="cnode-knob-row">
            <MiniKnob
              label="Pitch"
              value={pitch}
              min={-12}
              max={12}
              defaultValue={0}
              bipolar
              scale="arc"
              format={(v) => `${v > 0 ? "+" : ""}${Math.round(v)}st`}
              onChange={(v) => setNodeParam(node.id, "pitch", v)}
            />
            <MiniKnob
              label="Start"
              value={start}
              min={0}
              max={80}
              defaultValue={0}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "start", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "morph") {
      const blend = Number(p.blend ?? 50);
      const cycleAuto = Boolean(p.cycleAuto);
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="A ↔ B"
              value={blend}
              min={0}
              max={100}
              defaultValue={50}
              bipolar
              scale="arc"
              format={(v) => `${100 - Math.round(v)}/${Math.round(v)}`}
              onChange={(v) => setNodeParam(node.id, "blend", v)}
            />
            <div className="cnode-len-col">
              <span className="cnode-mini-lbl">CYCLE LFO</span>
              <button
                type="button"
                className={`cnode-pill${cycleAuto ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "cycleAuto", !cycleAuto)}
              >
                {cycleAuto ? "AUTO ON" : "MANUAL"}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (node.type === "filter") {
      const openness = Number(p.openness ?? 75);
      const resonance = Number(p.resonance ?? 35);
      const curve = String(p.curve ?? "rise") as FilterCurve;
      const autoSweep = Boolean(p.autoSweep);
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Cutoff"
              value={openness}
              min={5}
              max={100}
              defaultValue={75}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "openness", v)}
            />
            <MiniKnob
              label="Peak"
              value={resonance}
              min={0}
              max={95}
              defaultValue={35}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "resonance", v)}
            />
          </div>
          <div className="cnode-pill-row">
            {(
              [
                ["steady", "Hold"],
                ["rise", "Rise ↗"],
                ["fall", "Fall ↘"],
                ["rise-drop", "Drop"],
              ] as [FilterCurve, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cnode-pill${curve === k ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "curve", k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <label className="cnode-check">
            <input
              type="checkbox"
              checked={autoSweep}
              onChange={(e) => setNodeParam(node.id, "autoSweep", e.target.checked)}
            />
            <span>Auto-sweep across {activeSec.cycles} Cycles</span>
          </label>
        </div>
      );
    }

    if (node.type === "splice") {
      const everyCycles = Number(p.everyCycles ?? 4);
      const glitch = Number(p.glitch ?? 40);
      return (
        <div className="cnode-body">
          <div className="cnode-pill-row">
            {[2, 4, 8].map((n) => (
              <button
                key={n}
                type="button"
                className={`cnode-pill${everyCycles === n ? " active" : ""}`}
                onClick={() => setNodeParam(node.id, "everyCycles", n)}
              >
                /{n} cyc
              </button>
            ))}
          </div>
          <div className="cnode-knob-row">
            <MiniKnob
              label="Stutter"
              value={glitch}
              min={0}
              max={100}
              defaultValue={40}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "glitch", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "bass") {
      const grit = Number(p.grit ?? 42);
      const octave = String(p.octave ?? "Low");
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Grit"
              value={grit}
              min={0}
              max={100}
              defaultValue={42}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "grit", v)}
            />
            <div className="cnode-len-col">
              <span className="cnode-mini-lbl">RANGE</span>
              <div className="cnode-pill-row">
                {["Sub", "Low"].map((o) => (
                  <button
                    key={o}
                    type="button"
                    className={`cnode-pill${octave === o ? " active" : ""}`}
                    onClick={() => setNodeParam(node.id, "octave", o)}
                  >
                    {o}
                  </button>
                ))}
              </div>
              <span className="cnode-scale-tag">{activeSec.vibe}</span>
            </div>
          </div>
        </div>
      );
    }

    if (node.type === "lead") {
      const motion = Number(p.motion ?? 68);
      const bite = Number(p.bite ?? 52);
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Motion"
              value={motion}
              min={0}
              max={100}
              defaultValue={68}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "motion", v)}
            />
            <MiniKnob
              label="Bite"
              value={bite}
              min={0}
              max={100}
              defaultValue={52}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "bite", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "pad") {
      const warmth = Number(p.warmth ?? 52);
      const shimmer = Number(p.shimmer ?? 58);
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Warmth"
              value={warmth}
              min={0}
              max={100}
              defaultValue={52}
              unit="%"
              scale="ticks"
              onChange={(v) => setNodeParam(node.id, "warmth", v)}
            />
            <MiniKnob
              label="Air"
              value={shimmer}
              min={0}
              max={100}
              defaultValue={58}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "shimmer", v)}
            />
          </div>
        </div>
      );
    }

    if (node.type === "echo") {
      const space = Number(p.space ?? 48);
      const division = String(p.division ?? "1/8d");
      return (
        <div className="cnode-body">
          <div className="cnode-knob-row">
            <MiniKnob
              label="Space"
              value={space}
              min={0}
              max={100}
              defaultValue={48}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "space", v)}
            />
            <div className="cnode-len-col">
              <span className="cnode-mini-lbl">TIME</span>
              <div className="cnode-pill-row">
                {["1/16", "1/8d", "1/4"].map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`cnode-pill${division === d ? " active" : ""}`}
                    onClick={() => setNodeParam(node.id, "division", d)}
                  >
                    {d}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (node.type === "out") {
      const volume = Number(p.volume ?? 85);
      return (
        <div className="cnode-body">
          <OledScope
            playing={doc.playing && ownsPatch}
            engineAlive={studio.engineAlive && ownsPatch}
            height={54}
          />
          <div className="cnode-knob-row">
            <MiniKnob
              label="Master"
              value={volume}
              min={0}
              max={100}
              defaultValue={85}
              unit="%"
              scale="arc"
              onChange={(v) => setNodeParam(node.id, "volume", v)}
            />
            <div className="cnode-len-col">
              <span className="cnode-mini-lbl">BUS</span>
              <span className="cout-sub">● ABLETON OUT</span>
            </div>
          </div>
        </div>
      );
    }
    return null;
  };

  // Live elastic draft cable path
  const draftCablePath = useMemo(() => {
    if (!wireDraft) return null;
    const dx = Math.max(48, Math.abs(wireDraft.curX - wireDraft.startX) * 0.45);
    return `M ${wireDraft.startX} ${wireDraft.startY} C ${wireDraft.startX + dx} ${wireDraft.startY}, ${wireDraft.curX - dx} ${wireDraft.curY}, ${wireDraft.curX} ${wireDraft.curY}`;
  }, [wireDraft]);

  const selectedWire = wirePaths.find((w) => w.id === selectedWireId) || null;
  const spliceWire = spliceTarget
    ? wirePaths.find((w) => w.id === spliceTarget.wireId) || null
    : null;

  // Contextual Guided Hints state (shows dotted drop zones & next-step creative prompts when Hints is ON)
  const outNode = activeSec.nodes.find((n) => n.type === "out");
  const nonOutNodes = activeSec.nodes.filter((n) => n.type !== "out");
  const hasAudioIntoOut = Boolean(
    outNode && activeSec.wires.some((w) => w.kind === "audio" && w.toNode === outNode.id)
  );
  const firstUnwiredSource = nonOutNodes.find(
    (n) => !activeSec.wires.some((w) => w.kind === "audio" && w.fromNode === n.id)
  );
  const highlightSidebarTypes = new Set<NodeType>();
  if (hintsOn && !isSongMap) {
    if (nonOutNodes.length === 0) {
      highlightSidebarTypes.add("beat");
      highlightSidebarTypes.add("kick");
    } else if (hasAudioIntoOut) {
      if (!activeSec.nodes.some((n) => n.type === "cycle-merge")) {
        highlightSidebarTypes.add("cycle-merge");
        highlightSidebarTypes.add("kick");
      } else if (!activeSec.nodes.some((n) => n.type === "drive")) {
        highlightSidebarTypes.add("drive");
      } else if (!activeSec.nodes.some((n) => n.type === "filter")) {
        highlightSidebarTypes.add("filter");
      }
    }
  }

  return (
    <div className="sound-canvas-shell">
      {/* 1. Canvas Tabs Strip */}
      <CanvasTabsBar
        doc={doc}
        liveCycle={clock.cycle}
        liveTotalCycles={liveSec.cycles}
        livePhase={clock.phase}
        liveStep={clock.step}
        following={following}
        hostPlaying={following && clock.hostPlaying}
        libraryOpen={libraryOpen}
        onToggleLibrary={() => setLibraryOpen((o) => !o)}
        onCreatedEmptySection={() => setHintsOn(true)}
      />

      {/* 2. Center Workspace */}
      <div className="sound-canvas-body">
        {libraryOpen && (
          <LibrarySidebar
            activeTab={libraryTab}
            onTabChange={setLibraryTab}
            targetSampleNodeId={
              doc.sections.some((s) => s.nodes.some((n) => n.id === sampleTargetNodeId))
                ? sampleTargetNodeId
                : undefined
            }
            onClose={() => {
              setLibraryOpen(false);
              setSampleTargetNodeId(undefined);
            }}
            onLoaded={() => {
              userPannedRef.current = false;
              window.requestAnimationFrame(() => fitCanvasToView());
            }}
          />
        )}

        {isSongMap ? (
          <SongMapView
            doc={doc}
            liveSectionIdx={clock.sectionIdx}
            liveCycle={clock.cycle}
            livePhase={clock.phase}
            onOpenLibrary={() => {
              setLibraryTab("canvases");
              setLibraryOpen(true);
            }}
          />
        ) : (
          <>
            {/* Left Draggable Block Palette (Exact Socket Color Preview!) */}
            {paletteOpen && (
              <aside className="canvas-palette">
                <div className="canvas-palette-head">
                  <span>DRAG TO CANVAS</span>
                  <button
                    type="button"
                    className="palette-toggle-btn"
                    title="Hide block palette"
                    onClick={() => setPaletteOpen(false)}
                  >
                    <PanelLeftClose size={13} />
                  </button>
                </div>

                {/* Crystal-Clear 2-Color Rule Legend */}
                <div className="canvas-socket-legend two-col">
                  <div className="legend-rule" title={SOCKET_META.pulse.hint}>
                    <span className="legend-pip pulse" />
                    <div>
                      <strong>Orange → Orange</strong>
                      <small>Plays the grid&apos;s steps</small>
                    </div>
                  </div>
                  <div className="legend-rule" title={SOCKET_META.audio.hint}>
                    <span className="legend-pip audio" />
                    <div>
                      <strong>Cyan → Cyan</strong>
                      <small>Audio sound cable</small>
                    </div>
                  </div>
                </div>

                <div className="canvas-palette-scroll">
                  {NODE_PALETTE.map((grp) => (
                    <div key={grp.group} className="palette-group">
                      <div className="palette-group-title">{grp.group}</div>
                      {grp.items.map((item) => {
                        const socks = socketsForNode(item.type);
                        const isHinted = highlightSidebarTypes.has(item.type);
                        return (
                          <div
                            key={item.type}
                            role="button"
                            tabIndex={0}
                            className={`palette-item${isHinted ? " hinted" : ""}`}
                            onMouseEnter={() => hintsOn && setHoverTip(`${item.label}: ${item.tip}`)}
                            onMouseLeave={() => setHoverTip(null)}
                            onPointerDown={(e) =>
                              handlePalettePointerDown(e, item.type, item.label)
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                addNodeToSection(activeSec.id, item.type, { autoWire: false });
                              }
                            }}
                            title="Drag onto canvas (or click to drop unwired)"
                          >
                            <div className="palette-item-top">
                              <span className="palette-grip">
                                <GripVertical size={11} />
                                <span className="palette-item-label">{item.label}</span>
                              </span>
                              <span className="palette-sock-preview" aria-hidden="true">
                                {socks.in.map((s) => (
                                  <i
                                    key={`i-${s.id}`}
                                    className={`pip-mini ${s.kind}`}
                                    title={`In: ${s.label}`}
                                  />
                                ))}
                                {socks.in.length > 0 && socks.out.length > 0 && (
                                  <span className="pip-arrow">→</span>
                                )}
                                {socks.out.map((s) => (
                                  <i
                                    key={`o-${s.id}`}
                                    className={`pip-mini ${s.kind}`}
                                    title={`Out: ${s.label}`}
                                  />
                                ))}
                              </span>
                            </div>
                            <div className="palette-item-desc">{item.desc}</div>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>

                <div className="palette-tip">
                  Drag a card onto any <strong>cable</strong> to insert it inline. Press <strong>Space</strong> to play/pause.
                </div>
              </aside>
            )}

            {/* Infinite 24px Dot-Grid Node & Socket Canvas */}
            <div
              ref={viewportRef}
              className={`canvas-viewport${isPanning ? " panning" : ""}`}
              data-canvas-empty=""
              onPointerDown={handlePanStart}
              onContextMenu={(e) => {
                e.preventDefault();
                const pt = clientToWorld(e.clientX, e.clientY);
                const dropAt = (t: Exclude<CanvasNode["type"], "out">) => {
                  const added = addNodeToSection(activeSec.id, t, {
                    x: pt.x - 105,
                    y: pt.y - 32,
                    autoWire: false,
                  });
                  if (added) setSelectedNodeId(added.id);
                };
                openStudioContextMenu(e.clientX, e.clientY, [
                  { type: "header", label: "Add Block Here" },
                  { label: "Beat Grid", hint: "Drums", onSelect: () => dropAt("beat") },
                  { label: "Kick Lab", hint: "Voice", onSelect: () => dropAt("kick") },
                  { label: "Perc / Snare", hint: "Voice", onSelect: () => dropAt("snare") },
                  { label: "Sub Bass", hint: "Synth", onSelect: () => dropAt("bass") },
                  { label: "Synth Arp", hint: "Synth", onSelect: () => dropAt("lead") },
                  { label: "Cycle Merger", hint: "Cycles", onSelect: () => dropAt("cycle-merge") },
                  { label: "Filter Sweep", hint: "FX", onSelect: () => dropAt("filter") },
                  { label: "Sample Drop", hint: "Audio", onSelect: () => dropAt("sample") },
                  { type: "separator" },
                  {
                    label: "Tidy Layout",
                    onSelect: () => {
                      tidySectionLayout(activeSec.id);
                      window.requestAnimationFrame(() => {
                        fitCanvasToView();
                        setWireTick((t) => t + 1);
                      });
                    },
                  },
                  {
                    label: "Fit View",
                    onSelect: () => {
                      userPannedRef.current = false;
                      fitCanvasToView();
                    },
                  },
                  {
                    label: hintsOn ? "Hide Hints" : "Show Hints",
                    onSelect: () => setHintsOn((h) => !h),
                  },
                  {
                    label: doc.playing ? "Pause Playback" : "Play Section",
                    hint: "Space",
                    onSelect: () => setCanvasPlaying(!doc.playing),
                  },
                  { type: "separator" },
                  {
                    label: "Clear Section Blocks",
                    hint: "Keep Out",
                    danger: true,
                    onSelect: () => clearSectionBlocks(activeSec.id),
                  },
                ]);
              }}
              onWheel={(e) => {
                e.preventDefault();
                userPannedRef.current = true;
                const d = e.deltaY < 0 ? 0.08 : -0.08;
                setZoom((z) => Math.max(0.55, Math.min(1.45, +(z + d).toFixed(2))));
                setWireTick((t) => t + 1);
              }}
            >
              {/* Floating Top Overlay Bar + Live OLED Spectrum Monitor */}
              <div className="canvas-overlay-top">
                <div className="canvas-section-hud">
                  {!paletteOpen && (
                    <div className="hud-blocks-wrap">
                      <button
                        type="button"
                        className={`hud-blocks-btn${hintsOn ? " hint-pulse" : ""}`}
                        title="Open Blocks sidebar to drag in drums, synths, mergers & FX"
                        onClick={() => setPaletteOpen(true)}
                      >
                        <PanelLeftOpen size={13} />
                        <span>Blocks</span>
                      </button>
                      {hintsOn && (
                        <button
                          type="button"
                          className="hud-blocks-callout"
                          onClick={() => setPaletteOpen(true)}
                          title="Click to open the Blocks sidebar"
                        >
                          Open Blocks to add drums, synths &amp; FX
                        </button>
                      )}
                    </div>
                  )}
                  <span className="hud-sec-name">{activeSec.name}</span>
                  <span className="hud-sep">·</span>
                  <label className="hud-inline-ctrl" title="Cycles in this section">
                    <span>Cycles</span>
                    <select
                      value={activeSec.cycles}
                      onChange={(e) =>
                        mutateSection(
                          activeSec.id,
                          (s) => ({ ...s, cycles: Number(e.target.value) }),
                          { compile: true }
                        )
                      }
                    >
                      {Array.from({ length: 32 }, (_, i) => i + 1).map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="hud-inline-ctrl" title="Scale Lock (zero clashing notes)">
                    <span>Scale</span>
                    <select
                      value={activeSec.vibe}
                      onChange={(e) =>
                        mutateSection(
                          activeSec.id,
                          (s) => ({ ...s, vibe: e.target.value as VibeScale }),
                          { compile: true }
                        )
                      }
                    >
                      {VIBES.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                  {wireDraft && (
                    <span
                      className="hud-wire-badge"
                      style={{ background: SOCKET_META[wireDraft.kind].color }}
                    >
                      Drop on any {wireDraft.kind === "pulse" ? "Orange" : "Cyan"} IN socket (Esc cancels)
                    </span>
                  )}
                </div>

                <div className="canvas-hud-right">
                  <div className="canvas-oled-hud" title="Live Audio Waveform & 16-Band Spectrum">
                    <OledScope
                      playing={doc.playing && ownsPatch}
                      engineAlive={studio.engineAlive && ownsPatch}
                      compact
                      height={26}
                    />
                  </div>
                  <div className="canvas-zoom-hud">
                    <button
                      type="button"
                      className={`hud-text-btn${hintsOn ? " active-hint" : ""}`}
                      onClick={() => setHintsOn((h) => !h)}
                      title="Toggle interactive dotted drop guides & live connection tips"
                    >
                      <span>Hints</span>
                    </button>
                    <span className="hud-sep-v" />
                    <button
                      type="button"
                      className="hud-text-btn"
                      onClick={() => {
                        tidySectionLayout(activeSec.id);
                        window.requestAnimationFrame(() => {
                          fitCanvasToView();
                          setWireTick((t) => t + 1);
                        });
                      }}
                      title="Auto-arrange all blocks cleanly left-to-right with zero overlap"
                    >
                      <span>Tidy</span>
                    </button>
                    <button
                      type="button"
                      className="hud-icon-btn"
                      onClick={() => {
                        userPannedRef.current = false;
                        fitCanvasToView();
                      }}
                      title="Fit all blocks into view"
                    >
                      <Maximize2 size={11} />
                    </button>
                    <span className="hud-sep-v" />
                    <button
                      type="button"
                      className="hud-icon-btn"
                      onClick={() => {
                        setZoom((z) => Math.max(0.55, +(z - 0.1).toFixed(2)));
                        setWireTick((t) => t + 1);
                      }}
                      title="Zoom out"
                    >
                      <ZoomOut size={12} />
                    </button>
                    <span className="hud-zoom-val">{Math.round(zoom * 100)}%</span>
                    <button
                      type="button"
                      className="hud-icon-btn"
                      onClick={() => {
                        setZoom((z) => Math.min(1.45, +(z + 0.1).toFixed(2)));
                        setWireTick((t) => t + 1);
                      }}
                      title="Zoom in"
                    >
                      <ZoomIn size={12} />
                    </button>
                  </div>
                </div>
              </div>

              {/* Panned & Zoomed World */}
              <div
                ref={worldRef}
                className="canvas-world"
                data-canvas-empty=""
                style={{
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                }}
              >
                {/* Where a cable takes the pointer: below the cards, so a socket can always be reached */}
                <svg className="canvas-wire-hits-svg" width="1" height="1">
                  {wirePaths.map((w) => (
                    <path
                      key={w.id}
                      d={w.d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth="18"
                      className="canvas-wire-hit"
                      onPointerEnter={() => setHoveredWireId(w.id)}
                      onPointerLeave={() =>
                        setHoveredWireId((cur) => (cur === w.id ? null : cur))
                      }
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        setSelectedWireId(w.id);
                        setSelectedNodeId(null);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        disconnectWire(activeSec.id, w.id);
                        setSelectedWireId(null);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedWireId(w.id);
                        openStudioContextMenu(e.clientX, e.clientY, [
                          { type: "header", label: "Patch Cable" },
                          {
                            label: "Disconnect Cable",
                            hint: "Del",
                            danger: true,
                            onSelect: () => {
                              disconnectWire(activeSec.id, w.id);
                              setSelectedWireId(null);
                            },
                          },
                        ]);
                      }}
                    >
                      <title>Click to select cable · Double-click or Right-click to unplug</title>
                    </path>
                  ))}
                </svg>

                {/* SVG Patch Cables Layer (hoverable, selectable, double-click/right-click unplug!) */}
                <svg className="canvas-wires-svg" width="1" height="1">
                  {wirePaths.map((w) => {
                    const isSel = w.id === selectedWireId;
                    const isHov = w.id === hoveredWireId;
                    const isSplice = spliceTarget?.wireId === w.id;
                    return (
                      <g key={w.id}>
                        {(isSel || isHov || isSplice) && (
                          <path
                            d={w.d}
                            fill="none"
                            stroke={isSplice ? "#fbbf24" : w.color}
                            strokeWidth={isSplice ? "10" : "7"}
                            strokeOpacity={isSplice ? "0.35" : "0.22"}
                          />
                        )}
                        <path
                          d={w.d}
                          fill="none"
                          stroke={isSplice ? "#fbbf24" : w.color}
                          strokeWidth={isSplice ? "4" : isSel ? "3.6" : isHov ? "3.2" : "2.4"}
                          strokeDasharray={isSplice ? "7 4" : undefined}
                          strokeOpacity={isSel || isHov || isSplice ? "1" : "0.78"}
                        />
                        {doc.playing && (
                          <path
                            d={w.d}
                            fill="none"
                            stroke="#f8fafc"
                            strokeWidth="1.8"
                            strokeOpacity="0.8"
                            className="canvas-wire-flow"
                          />
                        )}
                      </g>
                    );
                  })}

                  {/* Live Elastic Drag Cable */}
                  {wireDraft && draftCablePath && (
                    <path
                      d={draftCablePath}
                      fill="none"
                      stroke={SOCKET_META[wireDraft.kind].color}
                      strokeWidth="2.8"
                      strokeDasharray="6 4"
                    />
                  )}
                </svg>

                {/* Floating Midpoint "Drop to Insert" Badge (Blender Geometry Nodes style!) */}
                {spliceWire && spliceTarget && (
                  <div
                    className="wire-splice-pill"
                    style={{ left: spliceWire.midX, top: spliceWire.midY }}
                  >
                    <span>+ Drop to insert {spliceTarget.label}</span>
                  </div>
                )}

                {/* Floating Midpoint "Unplug" Tool on Selected Cable */}
                {selectedWire && (
                  <div
                    className="wire-unplug-pill"
                    style={{ left: selectedWire.midX, top: selectedWire.midY }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <span
                      className={`pip-mini ${selectedWire.kind}`}
                    />
                    <span className="wire-unplug-lbl">
                      {selectedWire.kind === "pulse" ? "Pulse" : "Audio"}
                    </span>
                    <button
                      type="button"
                      className="wire-unplug-btn"
                      onClick={() => {
                        disconnectWire(activeSec.id, selectedWire.id);
                        setSelectedWireId(null);
                      }}
                    >
                      <Trash2 size={10} />
                      <span>Unplug</span>
                    </button>
                  </div>
                )}

                {/* Magnetic Snap Alignment Guides */}
                {guides.x !== undefined && (
                  <div className="canvas-guide-v" style={{ left: guides.x }} />
                )}
                {guides.y !== undefined && (
                  <div className="canvas-guide-h" style={{ top: guides.y }} />
                )}

                {/* Interactive Guided Dotted Drop Zones (when Hints toggle is ON) */}
                {hintsOn && nonOutNodes.length === 0 && (
                  <div
                    className="canvas-hint-zone"
                    style={{ left: 168, top: 112, width: 320 }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <div className="hint-zone-step">STEP 1 · START A RHYTHM</div>
                    <div className="hint-zone-title">Drop a Beat Grid or Kick Lab here</div>
                    <p className="hint-zone-desc">
                      Drag any highlighted block from the left sidebar into this dotted zone, then wire its Cyan Audio socket to Live Out.
                    </p>
                    <div className="hint-zone-actions">
                      <button
                        type="button"
                        onClick={() => {
                          addNodeToSection(activeSec.id, "beat", { x: 168, y: 96, autoWire: false });
                        }}
                      >
                        + Drop Beat Grid
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          addNodeToSection(activeSec.id, "kick", { x: 168, y: 112, autoWire: false });
                        }}
                      >
                        + Drop Kick Lab
                      </button>
                    </div>
                  </div>
                )}

                {hintsOn && nonOutNodes.length > 0 && !hasAudioIntoOut && firstUnwiredSource && outNode && (
                  <div
                    className="canvas-hint-zone compact"
                    style={{
                      left: Math.round((firstUnwiredSource.x + firstUnwiredSource.w + outNode.x) * 0.5 - 125),
                      top: Math.max(48, Math.min(firstUnwiredSource.y, outNode.y) - 18),
                      width: 250,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <div className="hint-zone-step">STEP 2 · CONNECT TO HEAR IT</div>
                    <p className="hint-zone-desc">
                      Drag from <strong>{firstUnwiredSource.title}</strong>&apos;s Cyan right socket to <strong>Live Out</strong> (and hit Play).
                    </p>
                    <div className="hint-zone-actions">
                      <button
                        type="button"
                        onClick={() => {
                          const outSock = socketsForNode(firstUnwiredSource.type).out.find((s) => s.kind === "audio");
                          if (outSock) {
                            connectSockets(
                              activeSec.id,
                              firstUnwiredSource.id,
                              outSock.id,
                              outNode.id,
                              "main1",
                              "audio"
                            );
                          }
                        }}
                      >
                        Connect Cyan → Out
                      </button>
                    </div>
                  </div>
                )}

                {hintsOn && hasAudioIntoOut && outNode && (
                  <div
                    className="canvas-hint-zone try-next"
                    style={{ left: outNode.x, top: outNode.y + 276, width: 252 }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <div className="hint-zone-step">TRY NEXT · EXPERIMENT</div>
                    {!activeSec.nodes.some((n) => n.type === "cycle-merge") ? (
                      <>
                        <p className="hint-zone-desc">
                          Alternate two kicks or percs across Cycles: drop <strong>Kick Lab</strong> + <strong>Cycle Merger</strong> and flip <strong>Alt Cyc</strong>.
                        </p>
                        <div className="hint-zone-actions">
                          <button
                            type="button"
                            onClick={() => {
                              const k = addNodeToSection(activeSec.id, "kick", { autoWire: false });
                              const m = addNodeToSection(activeSec.id, "cycle-merge", { autoWire: false });
                              if (k && m) {
                                connectSockets(activeSec.id, k.id, "audio", m.id, "inA", "audio");
                                connectSockets(activeSec.id, m.id, "out", outNode.id, "main2", "audio");
                              }
                            }}
                          >
                            + Try Kick &amp; Cycle Merger
                          </button>
                        </div>
                      </>
                    ) : !activeSec.nodes.some((n) => n.type === "drive") ? (
                      <>
                        <p className="hint-zone-desc">
                          Add instant grit &amp; lo-fi crunch: drop <strong>Drive / Dirt</strong> and dial Drive + Crush!
                        </p>
                        <div className="hint-zone-actions">
                          <button
                            type="button"
                            onClick={() => addNodeToSection(activeSec.id, "drive", { autoWire: true })}
                          >
                            + Add Drive / Dirt
                          </button>
                        </div>
                      </>
                    ) : (
                      <p className="hint-zone-desc">
                        Switch <strong>Beat Grid</strong> Kits (808 / Punch / Crisp / Lo-Fi), or drag an Ableton sample into <strong>Sample Drop</strong>!
                      </p>
                    )}
                  </div>
                )}

                {/* Node Cards */}
                {activeSec.nodes.map((node) => {
                  const socks = socketsForNode(node.type);
                  const rows = Math.max(socks.in.length, socks.out.length);
                  const headerPip =
                    node.type === "beat"
                      ? SOCKET_META.pulse.color
                      : node.type === "out"
                      ? "#22c55e"
                      : SOCKET_META.audio.color;

                  return (
                    <div
                      key={node.id}
                      data-node-id={node.id}
                      className={`cnode-card${selectedNodeId === node.id ? " selected" : ""}`}
                      style={{ left: node.x, top: node.y, width: node.w }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedNodeId(node.id);
                        const hasWires = activeSec.wires.some(
                          (w) => w.fromNode === node.id || w.toNode === node.id
                        );
                        openStudioContextMenu(e.clientX, e.clientY, [
                          { type: "header", label: node.title },
                          ...(node.type !== "out"
                            ? [
                                {
                                  label: "Duplicate Block",
                                  onSelect: () => {
                                    const copy = duplicateNodeInSection(activeSec.id, node.id);
                                    if (copy) setSelectedNodeId(copy.id);
                                  },
                                },
                              ]
                            : [
                                {
                                  label: "Reset Master Volume",
                                  hint: "85%",
                                  onSelect: () => setNodeParam(node.id, "volume", 85),
                                },
                              ]),
                          {
                            label: "Disconnect Cables",
                            disabled: !hasWires,
                            onSelect: () => disconnectNodeWires(activeSec.id, node.id),
                          },
                          ...(node.type !== "out"
                            ? [
                                { type: "separator" as const },
                                {
                                  label: "Delete Block",
                                  danger: true,
                                  onSelect: () => {
                                    removeNodeAndBridge(activeSec.id, node.id);
                                    setSelectedNodeId(null);
                                  },
                                },
                              ]
                            : []),
                        ]);
                      }}
                    >
                      <div
                        className="cnode-head"
                        onPointerDown={(e) => handleDragNode(e, node)}
                      >
                        <div className="cnode-head-left">
                          <span className="cnode-dot" style={{ background: headerPip }} />
                          <span className="cnode-title">{node.title}</span>
                        </div>
                        <div className="cnode-head-right">
                          {(node.type === "beat" ||
                            node.type === "filter" ||
                            node.type === "splice") && (
                            <CycleRing
                              cycle={isSectionLive ? clock.cycle : 0}
                              totalCycles={activeSec.cycles}
                              phase={isSectionLive ? clock.phase : 0}
                              playing={isSectionLive}
                              size={18}
                            />
                          )}
                          {node.type !== "out" && (
                            <button
                              type="button"
                              className="cnode-del"
                              title="Remove block (auto-bridges inline wires)"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeNodeAndBridge(activeSec.id, node.id);
                              }}
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Strict 2-Color Socket Rows (IN on left ▸, OUT on right ▸) */}
                      <div className="cnode-sockets">
                        {Array.from({ length: rows }).map((_, rowIdx) => {
                          const inp = socks.in[rowIdx];
                          const out = socks.out[rowIdx];
                          const inpWired =
                            inp &&
                            activeSec.wires.some(
                              (w) => w.toNode === node.id && w.toPort === inp.id
                            );
                          const outWired =
                            out &&
                            activeSec.wires.some(
                              (w) => w.fromNode === node.id && w.fromPort === out.id
                            );

                          const inpMatch =
                            Boolean(
                              inp &&
                                wireDraft &&
                                wireDraft.fromNode !== node.id &&
                                wireDraft.kind === inp.kind
                            );
                          const inpMismatch = Boolean(inp && wireDraft && !inpMatch);
                          const isSource = Boolean(
                            out &&
                              wireDraft &&
                              wireDraft.fromNode === node.id &&
                              wireDraft.fromPort === out.id
                          );

                          return (
                            <div key={rowIdx} className="csock-row">
                              <div className="csock-side">
                                {inp && (
                                  <>
                                    <button
                                      type="button"
                                      data-sock={`in:${node.id}:${inp.id}`}
                                      data-sock-dir="in"
                                      data-sock-node={node.id}
                                      data-sock-port={inp.id}
                                      data-sock-kind={inp.kind}
                                      className={`csock-dot in ${inp.kind}${
                                        inpWired ? " wired" : ""
                                      }${inpMatch ? " candidate" : ""}${
                                        inpMismatch ? " dimmed" : ""
                                      }`}
                                      style={
                                        {
                                          "--sock-col": SOCKET_META[inp.kind].color,
                                        } as React.CSSProperties
                                      }
                                      title={
                                        inpWired
                                          ? `${inp.label} (${inp.kind.toUpperCase()} IN) — click to unplug`
                                          : `${inp.label} (${inp.kind.toUpperCase()} IN)`
                                      }
                                      onMouseEnter={() =>
                                        hintsOn &&
                                        setHoverTip(
                                          `${node.title} · ${inp.label} (${inp.kind.toUpperCase()} IN): ${
                                            inp.hint || SOCKET_META[inp.kind].hint
                                          }`
                                        )
                                      }
                                      onMouseLeave={() => setHoverTip(null)}
                                      onClick={(e) =>
                                        handleInputSocketClick(e, node.id, inp.id, inp.kind)
                                      }
                                    />
                                    <span className="csock-lbl">
                                      <i className="csock-arrow">▸</i>
                                      {inp.label}
                                    </span>
                                  </>
                                )}
                              </div>
                              <div className="csock-side">
                                {out && (
                                  <>
                                    <span className="csock-lbl">
                                      {out.label}
                                      <i className="csock-arrow">▸</i>
                                    </span>
                                    <button
                                      type="button"
                                      data-sock={`out:${node.id}:${out.id}`}
                                      data-sock-dir="out"
                                      data-sock-node={node.id}
                                      data-sock-port={out.id}
                                      data-sock-kind={out.kind}
                                      className={`csock-dot out ${out.kind}${
                                        outWired ? " wired" : ""
                                      }${isSource ? " connecting" : ""}`}
                                      style={
                                        {
                                          "--sock-col": SOCKET_META[out.kind].color,
                                        } as React.CSSProperties
                                      }
                                      title={`Drag from ${out.label} (${out.kind.toUpperCase()} OUT) to a matching ${
                                        out.kind === "pulse" ? "Orange" : "Cyan"
                                      } IN socket`}
                                      onMouseEnter={() =>
                                        hintsOn &&
                                        setHoverTip(
                                          `${node.title} · ${out.label} (${out.kind.toUpperCase()} OUT): ${
                                            out.hint || SOCKET_META[out.kind].hint
                                          }`
                                        )
                                      }
                                      onMouseLeave={() => setHoverTip(null)}
                                      onPointerDown={(e) =>
                                        handleOutputSocketPointerDown(
                                          e,
                                          node.id,
                                          out.id,
                                          out.kind,
                                          out.label
                                        )
                                      }
                                      onClick={(e) => {
                                        // Enter or Space: the cable waits for an input, as after a click
                                        if (e.detail === 0) startWireDraft(e.currentTarget, node.id, out.id, out.kind, out.label);
                                      }}
                                    />
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {renderNodeControls(node)}
                    </div>
                  );
                })}
              </div>

              {/* Live Socket / Block Tip Bar when Hints is ON */}
              {hintsOn && hoverTip && (
                <div className="canvas-live-tip" role="status">
                  <span>{hoverTip}</span>
                </div>
              )}

              {/* Bottom-Center Collapsible Curved-Ear Agent Chat Dock (minimized by default) */}
              <div
                className={`canvas-agent-drawer${agentDockOpen ? " open" : ""}`}
                onWheel={(e) => e.stopPropagation()}
              >
                {agentDockOpen && (
                  <div className="canvas-agent-panel" onPointerDown={(e) => e.stopPropagation()}>
                    {(studio.chat.busy ||
                      (studio.chat.messages.length > 0 &&
                        studio.chat.messages[studio.chat.messages.length - 1].role !== "user")) && (
                      <div className="canvas-agent-status">
                        <span className="canvas-agent-status-text">
                          {studio.chat.busy ? (
                            <span className="canvas-agent-live-wrap">
                              <span className="ai-live-dot" aria-hidden="true" />
                              <span>{studio.chat.phase || "Thinking…"}</span>
                            </span>
                          ) : (
                            (
                              studio.chat.messages[studio.chat.messages.length - 1].text ||
                              "Done — updated your Sound Canvas."
                            ).slice(0, 120)
                          )}
                        </span>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {!studio.chat.busy && (
                            <button
                              type="button"
                              className="canvas-agent-clear-btn"
                              onClick={() => clearChat()}
                              title="Clear conversation"
                            >
                              Clear
                            </button>
                          )}
                          {onOpenAgentTab && (
                            <button
                              type="button"
                              className="canvas-agent-open-btn"
                              onClick={onOpenAgentTab}
                            >
                              Full Thread
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="canvas-spark-chips">
                      <button type="button" onClick={() => applyQuickSpark("intro")} title="Thin beat & add filtered rise">
                        Thin for Intro
                      </button>
                      <button type="button" onClick={() => applyQuickSpark("rise")} title="Add or arm Filter Build riser">
                        Filter Rise
                      </button>
                      <button type="button" onClick={() => applyQuickSpark("morph")} title="Enable auto cycle morph">
                        Fuse &amp; Morph
                      </button>
                      <button type="button" onClick={() => applyQuickSpark("extend")} title="Double section cycles">
                        Extend ×2
                      </button>
                      <button type="button" onClick={() => applyQuickSpark("sample")} title="Drop a Sample Drop card">
                        + Sample Drop
                      </button>
                    </div>

                    <AgentComposer
                      chat={studio.chat}
                      compact
                    />
                  </div>
                )}

                <button
                  type="button"
                  className={`canvas-agent-tab${agentDockOpen ? " active" : ""}${studio.chat.busy ? " busy" : ""}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => setAgentDockOpen((open) => !open)}
                  aria-expanded={agentDockOpen}
                  title={agentDockOpen ? "Minimize Agent chat (Esc)" : "Open Agent chat & quick mutations"}
                >
                  <DockTabEar side="left" />
                  <span className="agent-tab-dot" aria-hidden="true" />
                  <span>Agent Chat</span>
                  <DockTabEar side="right" />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* 3. Visual Cycles + Waveform Timeline Strip */}
      <SongStrip
        doc={doc}
        liveSectionIdx={clock.sectionIdx}
        liveCycle={clock.cycle}
        livePhase={clock.phase}
        engineAlive={studio.engineAlive}
        ownsPatch={ownsPatch}
        hostPlaying={following && clock.hostPlaying}
      />

      {question && (
        <ReplacePatchDialog
          linked={studio.patchFiles.linked}
          onKeep={keepPatchInsteadOfCanvas}
          onReplace={replacePatchWithCanvas}
        >
          <strong>{patchTitle.split(" — ")[0]}</strong>{" "}
          {question.canvasName ? (
            <>
              is loaded now. <strong>{question.canvasName}</strong> would take its place.
            </>
          ) : (
            "is loaded now, and it isn't a canvas. This change puts the canvas in its place."
          )}
        </ReplacePatchDialog>
      )}

      {/* Sidebar Drag Ghost Preview */}
      {dragGhost && dragGhost.moved && (
        <div
          className="palette-drag-ghost"
          style={{ left: dragGhost.clientX + 12, top: dragGhost.clientY + 12 }}
        >
          <span>+ {dragGhost.label}</span>
          <small>Drop on canvas</small>
        </div>
      )}
    </div>
  );
}
