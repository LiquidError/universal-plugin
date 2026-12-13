import { useEffect, useRef, useState } from "react";
import {
  Link2,
  Play,
  Plus,
  Square,
  X,
} from "lucide-react";
import {
  CanvasDoc,
  SONG_MAP_TAB_ID,
  SectionTemplateKind,
} from "../../canvas/canvasModel";
import {
  addCanvasSection,
  addSectionFromTemplate,
  clearSectionBlocks,
  mutateSection,
  removeCanvasSection,
  selectCanvasTab,
  setCanvasBpm,
  setCanvasFollowHost,
  setCanvasPlayMode,
  setCanvasPlaying,
} from "../../canvas/canvasStore";
import { CycleRing } from "./CycleRing";
import { openStudioContextMenu } from "../StudioContextMenu";
import { SwapLabel } from "./SwapLabel";

function TabEar({ side }: { side: "left" | "right" }) {
  return (
    <svg
      className={`canvas-tab-ear canvas-tab-ear-${side}`}
      width="9"
      height="9"
      viewBox="0 0 9 9"
      aria-hidden="true"
    >
      <path
        className="canvas-tab-ear-fill"
        d="M8.5 0 A8 8.5 0 0 1 0.5 8.5 L0.5 9 L9 9 L9 0 Z"
      />
      <path
        className="canvas-tab-ear-line"
        d="M8.5 0 A8 8.5 0 0 1 0.5 8.5"
      />
    </svg>
  );
}

interface CanvasTabsBarProps {
  doc: CanvasDoc;
  liveCycle: number;
  liveTotalCycles: number;
  livePhase: number;
  liveStep: number;
  following: boolean; // tempo and playback come from Live
  hostPlaying: boolean;
  libraryOpen: boolean;
  onToggleLibrary: () => void;
  onCreatedEmptySection?: () => void;
}

export function CanvasTabsBar({
  doc,
  liveCycle,
  liveTotalCycles,
  livePhase,
  liveStep,
  following,
  hostPlaying,
  libraryOpen,
  onToggleLibrary,
  onCreatedEmptySection,
}: CanvasTabsBarProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(800);
  const [bpmDraft, setBpmDraft] = useState<string | null>(null); // what is typed, until it is a tempo
  const addMenuRef = useRef<HTMLDivElement>(null);
  const tabsLeftRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = tabsLeftRef.current;
    if (!el) return;
    const measure = () => setLeftWidth(el.clientWidth || 800);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!addMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!addMenuRef.current?.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [addMenuOpen]);

  const startRename = (sectionId: string, currentName: string) => {
    setRenamingId(sectionId);
    setDraftName(currentName);
  };

  const commitRename = (sectionId: string) => {
    const clean = draftName.trim();
    if (clean) {
      mutateSection(sectionId, (s) => ({ ...s, name: clean }), { compile: true });
    }
    setRenamingId(null);
  };

  const commitBpm = () => {
    const typed = Number(bpmDraft);
    if (bpmDraft?.trim() && Math.round(typed) !== Math.round(doc.bpm)) setCanvasBpm(typed);
    setBpmDraft(null);
  };

  const pickTemplate = (kind: SectionTemplateKind) => {
    setAddMenuOpen(false);
    addSectionFromTemplate(kind);
    if (kind === "empty") onCreatedEmptySection?.();
  };

  // Space-aware tab compression: when width is tight, shorten inactive tabs to 1, 2, 3...
  // and let the active tab display its full name (with clean ellipsis if still ultra-narrow).
  const estimatedFullWidth =
    36 + // Library button
    72 + // Map tab
    40 + // + button
    doc.sections.reduce(
      (sum, s) => sum + Math.min(188, 66 + s.name.length * 6.8),
      0
    );
  const compactTabs = leftWidth > 0 && estimatedFullWidth > leftWidth - 8;
  const inactiveCount = doc.sections.filter((s) => s.id !== doc.activeTabId).length;
  const activeMaxNamePx = compactTabs
    ? Math.max(76, Math.min(180, leftWidth - (36 + 72 + 44 + inactiveCount * 34 + 78)))
    : 156;

  return (
    <div className="canvas-tabs-strip" role="tablist" aria-label="Sound Canvas Sections">
      <div className="canvas-tabs-left" ref={tabsLeftRef}>
        {/* Clean text-only Library toggle + hairline divider */}
        <button
          type="button"
          className={`canvas-strip-text-btn${libraryOpen ? " active" : ""}`}
          title="Open Preset & Sample Library"
          aria-label="Toggle Preset & Sample Library"
          aria-pressed={libraryOpen}
          onClick={onToggleLibrary}
        >
          Library
        </button>
        <span className="canvas-strip-sep" aria-hidden="true">|</span>

        <div className="canvas-tabs-scroll">
          {/* Pinned Map (Main Canvas) tab — clean typographic, no icon */}
          <button
            type="button"
            role="tab"
            aria-selected={doc.activeTabId === SONG_MAP_TAB_ID}
            className="canvas-tab canvas-tab-map"
            title="Map — Connected Sections overview"
            onClick={() => selectCanvasTab(SONG_MAP_TAB_ID)}
          >
            {doc.activeTabId === SONG_MAP_TAB_ID && <TabEar side="left" />}
            <span>Map</span>
            {doc.activeTabId === SONG_MAP_TAB_ID && <TabEar side="right" />}
          </button>

          {/* Per-section tabs: compact numbered pills (1, 2, 3) when tight; active always shows name */}
          {doc.sections.map((sec, idx) => {
            const active = doc.activeTabId === sec.id;
            const prevIsActive =
              idx === 0
                ? doc.activeTabId === SONG_MAP_TAB_ID
                : doc.activeTabId === doc.sections[idx - 1].id;
            const isCompactChip = compactTabs && !active && renamingId !== sec.id;
            return (
              <div
                key={sec.id}
                role="tab"
                tabIndex={0}
                aria-selected={active}
                className={`canvas-tab${active ? " active" : ""}${isCompactChip ? " compact" : ""}${!active && !prevIsActive ? " with-sep" : ""}`}
                title={`${sec.name} · ${sec.cycles} cycles (double-click to rename, right-click for menu)`}
                onClick={() => selectCanvasTab(sec.id)}
                onDoubleClick={() => startRename(sec.id, sec.name)}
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
                      onSelect: () => startRename(sec.id, sec.name),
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
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return; // the × closes
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    selectCanvasTab(sec.id);
                  }
                }}
              >
                {active && <TabEar side="left" />}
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
                ) : isCompactChip ? (
                  <span className="canvas-tab-num">{idx + 1}</span>
                ) : (
                  <>
                    <span
                      className="canvas-tab-name"
                      style={{ maxWidth: `${activeMaxNamePx}px` }}
                    >
                      {sec.name}
                    </span>
                    <span className="canvas-tab-cyc">{sec.cycles}c</span>
                  </>
                )}
                {!isCompactChip && (
                  <button
                    type="button"
                    className="canvas-tab-close"
                    title="Close section"
                    aria-label={`Close ${sec.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeCanvasSection(sec.id);
                    }}
                  >
                    <X size={10} />
                  </button>
                )}
                {active && <TabEar side="right" />}
              </div>
            );
          })}
        </div>

        {/* + Add Section Dropdown */}
        <div className="canvas-add-wrap" ref={addMenuRef}>
          <button
            type="button"
            className={`canvas-tab-add${addMenuOpen ? " open" : ""}`}
            title="Add new section"
            aria-label="Add new section"
            aria-expanded={addMenuOpen}
            onClick={() => setAddMenuOpen((o) => !o)}
          >
            <Plus size={13} />
          </button>

          {addMenuOpen && (
            <div className="canvas-add-menu" role="menu">
              <div className="canvas-add-menu-head">NEW SECTION</div>
              <button type="button" role="menuitem" onClick={() => pickTemplate("empty")}>
                <div>
                  <strong>Empty Canvas</strong>
                  <small>Start blank with interactive hints</small>
                </div>
              </button>
              <button type="button" role="menuitem" onClick={() => pickTemplate("kick-lab")}>
                <div>
                  <strong>Cycle Kick Lab</strong>
                  <small>Kick Lab + Perc merged across Cycles</small>
                </div>
              </button>
              <div className="canvas-add-sep" />
              <button type="button" role="menuitem" onClick={() => pickTemplate("intro")}>
                <div>
                  <strong>Intro (Filtered Rise)</strong>
                  <small>Thinned beat + mood pad + filter sweep</small>
                </div>
              </button>
              <button type="button" role="menuitem" onClick={() => pickTemplate("groove")}>
                <div>
                  <strong>Main Groove</strong>
                  <small>Core beat + sub bass + synth arp + morph</small>
                </div>
              </button>
              <button type="button" role="menuitem" onClick={() => pickTemplate("drop")}>
                <div>
                  <strong>Build &amp; Drop</strong>
                  <small>Snare roll + splice fill + echo + riser</small>
                </div>
              </button>
              <div className="canvas-add-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAddMenuOpen(false);
                  addCanvasSection(doc.selectedSectionId);
                }}
              >
                <div>
                  <strong>Duplicate Current Section</strong>
                  <small>Clone &amp; vary your active section</small>
                </div>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Live Transport + Cycle Ring */}
      <div className="canvas-tabs-right">
        <CycleRing
          cycle={liveCycle}
          totalCycles={liveTotalCycles}
          phase={livePhase}
          playing={doc.playing}
          size={22}
          showLabel
        />
        <span
          className={`canvas-step-pill${doc.playing ? "" : " idle"}`}
          title="Current 16th-note step in cycle"
        >
          STEP {doc.playing ? String(liveStep + 1).padStart(2, "0") : "--"}
        </span>

        <div className="canvas-mode-seg" role="group" aria-label="Playback scope">
          <button
            type="button"
            className={doc.playMode === "section" ? "active" : ""}
            onClick={() => setCanvasPlayMode("section")}
            title="Loop active section"
          >
            Section
          </button>
          <button
            type="button"
            className={doc.playMode === "song" ? "active" : ""}
            onClick={() => setCanvasPlayMode("song")}
            title="Play entire Song Strip from start to end"
          >
            Full Song
          </button>
        </div>

        <button
          type="button"
          className={`canvas-sync-btn${doc.followHost ? " active" : ""}`}
          aria-pressed={Boolean(doc.followHost)}
          title={
            doc.followHost
              ? "Following Live: its tempo, its position, play and stop. Click to run on your own."
              : "Follow Live: take its tempo and position, and play and stop with it"
          }
          onClick={() => setCanvasFollowHost(!doc.followHost)}
        >
          <Link2 size={11} />
          Sync
        </button>

        <label className="canvas-bpm-pill" title={following ? "Live's tempo" : "Tempo (BPM)"}>
          <span>BPM</span>
          <input
            type="number"
            min={65}
            max={180}
            value={following ? Math.round(doc.bpm * 100) / 100 : (bpmDraft ?? Math.round(doc.bpm * 100) / 100)}
            disabled={following}
            onChange={(e) => {
              setBpmDraft(e.target.value);
              // Half of a number isn't a tempo yet: 1 and 13 on the way to 130
              const typed = Number(e.target.value);
              if (typed >= 65 && typed <= 180) setCanvasBpm(typed);
            }}
            onBlur={commitBpm}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitBpm();
              if (e.key === "Escape") setBpmDraft(null);
            }}
          />
        </label>

        <button
          type="button"
          className={`canvas-play-btn${doc.playing ? " playing" : ""}`}
          disabled={hostPlaying}
          title={hostPlaying ? "Live is playing. Stop it in Live, or turn Sync off." : undefined}
          onClick={() => setCanvasPlaying(!doc.playing)}
        >
          {doc.playing ? <Square size={10} fill="currentColor" /> : <Play size={10} fill="currentColor" />}
          <SwapLabel on={doc.playing} onText="Stop" offText="Play" />
        </button>
      </div>
    </div>
  );
}
