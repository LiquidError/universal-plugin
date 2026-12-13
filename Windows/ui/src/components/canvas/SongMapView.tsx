import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CopyPlus,
  Minus,
  Pencil,
  Plus,
} from "lucide-react";
import {
  CanvasDoc,
  CanvasSection,
  VibeScale,
  sectionEnergy,
} from "../../canvas/canvasModel";
import {
  addCanvasSection,
  addSectionFromTemplate,
  clearSectionBlocks,
  compileAndPushCanvas,
  mutateSection,
  removeCanvasSection,
  reorderCanvasSection,
  selectCanvasTab,
  setCanvasPlaying,
} from "../../canvas/canvasStore";
import { CycleRing } from "./CycleRing";
import { MiniKnob } from "./MiniKnob";
import { openStudioContextMenu } from "../StudioContextMenu";

const VIBES: VibeScale[] = [
  "Dark Minor",
  "Warm Dorian",
  "Bright Major",
  "Tense Phrygian",
];

interface SongMapViewProps {
  doc: CanvasDoc;
  liveSectionIdx: number;
  liveCycle: number;
  livePhase: number;
  onOpenLibrary?: () => void;
}

export function SongMapView({
  doc,
  liveSectionIdx,
  liveCycle,
  livePhase,
  onOpenLibrary,
}: SongMapViewProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");

  const commitRename = (sectionId: string) => {
    const clean = draftName.trim();
    if (clean) {
      mutateSection(sectionId, (s) => ({ ...s, name: clean }), { compile: true });
    }
    setRenamingId(null);
  };
  // Ends the drag under way, if any. The release never arrives once the map is gone.
  const endDragRef = useRef<() => void>(() => {});
  useEffect(() => () => endDragRef.current(), []);

  const handleDragCard = (e: React.PointerEvent, sec: CanvasSection) => {
    if ((e.target as HTMLElement).closest("button, input, select, .knob")) return;
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = sec.mapX;
    const origY = sec.mapY;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      moved = true;
      const nx = Math.max(16, Math.round(origX + (ev.clientX - startX)));
      const ny = Math.max(24, Math.round(origY + (ev.clientY - startY)));
      mutateSection(sec.id, (s) => ({ ...s, mapX: nx, mapY: ny }), { compile: false });
    };
    const end = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", end);
      endDragRef.current = () => {};
      if (moved) compileAndPushCanvas(false); // the card's place is saved with the canvas
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === e.pointerId) end();
    };
    endDragRef.current();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", end);
    endDragRef.current = end;
  };

  const setQuickParam = (sec: CanvasSection, nodeId: string, param: string, val: number) => {
    mutateSection(
      sec.id,
      (s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === nodeId ? { ...n, params: { ...n.params, [param]: val } } : n
        ),
      }),
      { compile: true }
    );
  };

  return (
    <div className="song-map-surface">
      <div className="song-map-banner">
        <div>
          <span className="song-map-title">Map — Connected Sections</span>
          <span className="song-map-sub">
            Drag cards to arrange · click any title to rename · dial Cycles, Hits, or Filter right here
          </span>
        </div>
        <button
          type="button"
          className="song-map-add-btn"
          onClick={() => addCanvasSection(doc.selectedSectionId)}
        >
          <span>Add Section</span>
        </button>
      </div>

      <div
        className="song-map-stage"
        onContextMenu={(e) => {
          e.preventDefault();
          openStudioContextMenu(e.clientX, e.clientY, [
            { type: "header", label: "Map" },
            {
              label: "New Blank Section",
              hint: "4c",
              onSelect: () => addSectionFromTemplate("empty"),
            },
            {
              label: "New Intro",
              hint: "4c",
              onSelect: () => addSectionFromTemplate("intro"),
            },
            {
              label: "New Main Groove",
              hint: "8c",
              onSelect: () => addSectionFromTemplate("groove"),
            },
            {
              label: "New Build & Drop",
              hint: "4c",
              onSelect: () => addSectionFromTemplate("drop"),
            },
            ...(onOpenLibrary
              ? [
                  { type: "separator" as const },
                  { label: "Open Library", onSelect: onOpenLibrary },
                ]
              : []),
          ]);
        }}
      >
        {doc.sections.length === 0 && (
          <div className="map-empty-state">
            <div className="map-empty-title">Empty Canvas</div>
            <div className="map-empty-sub">
              Start from a blank section, drop in a groove template, or right-click anywhere on the grid.
            </div>
            <div className="map-empty-actions">
              <button
                type="button"
                className="primary"
                onClick={() => addSectionFromTemplate("empty")}
              >
                New Blank Section
              </button>
              <button
                type="button"
                onClick={() => addSectionFromTemplate("groove")}
              >
                New Main Groove
              </button>
              {onOpenLibrary && (
                <button type="button" onClick={onOpenLibrary}>
                  Open Library
                </button>
              )}
            </div>
          </div>
        )}
        <svg className="song-map-wires" width="1" height="1" aria-hidden="true">
          {doc.sections.slice(0, -1).map((sec, idx) => {
            const next = doc.sections[idx + 1];
            const ax = sec.mapX + 276;
            const ay = sec.mapY + 112;
            const bx = next.mapX;
            const by = next.mapY + 112;
            const dx = Math.max(48, Math.abs(bx - ax) * 0.45);
            const d = `M ${ax} ${ay} C ${ax + dx} ${ay}, ${bx - dx} ${by}, ${bx} ${by}`;
            const activeEdge = doc.playing && doc.playMode === "song" && idx === liveSectionIdx;
            return (
              <g key={`${sec.id}-${next.id}`}>
                <path
                  d={d}
                  fill="none"
                  stroke={activeEdge ? "#38bdf8" : "rgba(148,163,184,0.35)"}
                  strokeWidth={activeEdge ? 3 : 2}
                />
                {activeEdge && (
                  <path
                    d={d}
                    fill="none"
                    stroke="#f8fafc"
                    strokeWidth="2"
                    className="canvas-wire-flow"
                  />
                )}
              </g>
            );
          })}
        </svg>

        {doc.sections.map((sec, idx) => {
          const beatNode = sec.nodes.find((n) => n.type === "beat");
          const filterNode = sec.nodes.find((n) => n.type === "filter");
          const density = beatNode ? Number(beatNode.params.density ?? 85) : 0;
          const openness = filterNode ? Number(filterNode.params.openness ?? 80) : 80;
          const isLive = doc.playing && idx === liveSectionIdx;
          const isSelected = sec.id === doc.selectedSectionId;
          const energy = sectionEnergy(sec);

          return (
            <div
              key={sec.id}
              className={`map-section-card${isSelected ? " selected" : ""}${isLive ? " live" : ""}`}
              style={{ left: sec.mapX, top: sec.mapY }}
              onPointerDown={(e) => handleDragCard(e, sec)}
              onDoubleClick={() => selectCanvasTab(sec.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openStudioContextMenu(e.clientX, e.clientY, [
                  { type: "header", label: sec.name },
                  {
                    label: "Open Canvas",
                    onSelect: () => selectCanvasTab(sec.id),
                  },
                  {
                    label: "Play Section",
                    onSelect: () => {
                      selectCanvasTab(sec.id);
                      setCanvasPlaying(true, "section");
                    },
                  },
                  {
                    label: "Rename…",
                    onSelect: () => {
                      setRenamingId(sec.id);
                      setDraftName(sec.name);
                    },
                  },
                  {
                    label: "Duplicate & Vary",
                    onSelect: () => addCanvasSection(sec.id),
                  },
                  {
                    label: "Clear Blocks",
                    hint: "Keep Out",
                    onSelect: () => clearSectionBlocks(sec.id),
                  },
                  { type: "separator" },
                  {
                    label: "Delete Section",
                    danger: true,
                    onSelect: () => removeCanvasSection(sec.id),
                  },
                ]);
              }}
            >
              {idx > 0 && <span className="map-port map-port-in" />}
              {idx < doc.sections.length - 1 && <span className="map-port map-port-out" />}

              <div className="map-card-head">
                <div className="map-card-title-row">
                  <CycleRing
                    cycle={isLive ? liveCycle : 0}
                    totalCycles={sec.cycles}
                    phase={isLive ? livePhase : 0}
                    playing={isLive}
                    size={26}
                  />
                  <div className="map-card-titles">
                    {renamingId === sec.id ? (
                      <input
                        className="canvas-tab-rename"
                        value={draftName}
                        autoFocus
                        onFocus={(e) => e.currentTarget.select()}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setDraftName(e.target.value)}
                        onBlur={() => commitRename(sec.id)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") commitRename(sec.id);
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="map-card-name-btn"
                        title="Click to rename section"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingId(sec.id);
                          setDraftName(sec.name);
                        }}
                      >
                        <span className="map-card-name">{sec.name}</span>
                        <Pencil size={10} className="map-name-pencil" />
                      </button>
                    )}
                    <div className="map-card-meta">
                      {sec.nodes.length} blocks · Energy {energy}%
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="map-open-btn"
                  onClick={() => selectCanvasTab(sec.id)}
                  title="Open section node canvas"
                >
                  <span>Open</span>
                </button>
              </div>

              <div className="map-card-controls">
                <div className="map-ctrl-row">
                  <span className="map-ctrl-label">Cycles</span>
                  <div className="map-stepper">
                    <button
                      type="button"
                      onClick={() =>
                        mutateSection(
                          sec.id,
                          (s) => ({ ...s, cycles: Math.max(1, s.cycles - 1) }),
                          { compile: true }
                        )
                      }
                      aria-label="Decrease cycles"
                    >
                      <Minus size={10} />
                    </button>
                    <span className="map-stepper-val">{sec.cycles}</span>
                    <button
                      type="button"
                      onClick={() =>
                        mutateSection(
                          sec.id,
                          (s) => ({ ...s, cycles: Math.min(32, s.cycles + 1) }),
                          { compile: true }
                        )
                      }
                      aria-label="Increase cycles"
                    >
                      <Plus size={10} />
                    </button>
                  </div>
                </div>

                <div className="map-ctrl-row">
                  <span className="map-ctrl-label">Scale</span>
                  <select
                    className="map-select"
                    value={sec.vibe}
                    onChange={(e) =>
                      mutateSection(
                        sec.id,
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
                </div>

                {/* Machined VST Rotary Knobs for Hits & Filter */}
                <div className="cnode-knob-row">
                  {beatNode && (
                    <MiniKnob
                      label="Hits"
                      value={density}
                      min={15}
                      max={100}
                      defaultValue={85}
                      unit="%"
                      scale="arc"
                      onChange={(v) => setQuickParam(sec, beatNode.id, "density", v)}
                    />
                  )}
                  {filterNode && (
                    <MiniKnob
                      label="Filter"
                      value={openness}
                      min={5}
                      max={100}
                      defaultValue={80}
                      unit="%"
                      scale="ticks"
                      onChange={(v) => setQuickParam(sec, filterNode.id, "openness", v)}
                    />
                  )}
                </div>
              </div>

              <div className="map-card-foot">
                <button
                  type="button"
                  className="map-foot-btn"
                  title="Audition this section"
                  onClick={() => {
                    selectCanvasTab(sec.id);
                    setCanvasPlaying(true, "section");
                  }}
                >
                  <span>Play</span>
                </button>
                <div className="map-foot-right">
                  <button
                    type="button"
                    className="map-icon-btn"
                    disabled={idx === 0}
                    title="Move earlier in song"
                    onClick={() => reorderCanvasSection(sec.id, -1)}
                  >
                    <ArrowLeft size={11} />
                  </button>
                  <button
                    type="button"
                    className="map-icon-btn"
                    disabled={idx === doc.sections.length - 1}
                    title="Move later in song"
                    onClick={() => reorderCanvasSection(sec.id, 1)}
                  >
                    <ArrowRight size={11} />
                  </button>
                  <button
                    type="button"
                    className="map-icon-btn"
                    title="Duplicate & vary section"
                    onClick={() => addCanvasSection(sec.id)}
                  >
                    <CopyPlus size={11} />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
