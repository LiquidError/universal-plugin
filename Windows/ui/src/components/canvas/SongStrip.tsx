import { Play } from "lucide-react";
import { CanvasDoc, CanvasSection, laneSteps, sectionEnergy } from "../../canvas/canvasModel";
import {
  addCanvasSection,
  addSectionFromTemplate,
  selectCanvasTab,
  setCanvasPlaying,
} from "../../canvas/canvasStore";
import { CycleRing } from "./CycleRing";
import { OledScope } from "./OledScope";
import { SwapLabel } from "./SwapLabel";

interface SongStripProps {
  doc: CanvasDoc;
  liveSectionIdx: number;
  liveCycle: number;
  livePhase: number;
  engineAlive?: boolean;
  ownsPatch: boolean; // the patch that plays is this canvas: only then are the probes its own
  hostPlaying?: boolean; // Live drives playback: these buttons choose what plays, not when
}

// Build a crisp visual waveform & filter-envelope silhouette for each timeline block
function buildSectionWaveBars(sec: CanvasSection, barCount = 24): number[] {
  const beat = sec.nodes.find((n) => n.type === "beat");
  const filter = sec.nodes.find((n) => n.type === "filter");
  const steps = Number(beat?.params.length ?? 16) >= 32 ? 32 : 16;
  const kick = laneSteps(beat?.params.kick, steps);
  const snare = laneSteps(beat?.params.snare, steps);
  const hat = laneSteps(beat?.params.hat, steps);
  const dens = beat ? Number(beat.params.density ?? 85) / 100 : 0.4;
  const open = filter ? Number(filter.params.openness ?? 80) / 100 : 0.75;
  const curve = String(filter?.params.curve ?? "steady");
  const auto = Boolean(filter?.params.autoSweep);
  const baseEnergy = sectionEnergy(sec) / 100;

  const out: number[] = [];
  for (let i = 0; i < barCount; i++) {
    const t = i / Math.max(1, barCount - 1);
    const step = i % steps;
    let env = open;
    if (auto) {
      if (curve === "rise") env = 0.25 + t * 0.75;
      else if (curve === "fall") env = 0.95 - t * 0.7;
      else if (curve === "rise-drop") env = t < 0.75 ? 0.22 + (t / 0.75) * 0.65 : 1.0;
    }
    const hit =
      (kick[step] ? 0.45 : 0) +
      (snare[step] ? 0.35 : 0) +
      (hat[step] ? 0.18 : 0);
    const amp = Math.min(1, Math.max(0.14, (0.28 + hit * dens) * (0.45 + env * 0.55) * (0.7 + baseEnergy * 0.4)));
    out.push(amp);
  }
  return out;
}

export function SongStrip({
  doc,
  liveSectionIdx,
  liveCycle,
  livePhase,
  engineAlive = false,
  ownsPatch,
  hostPlaying = false,
}: SongStripProps) {
  const totalCycles = doc.sections.reduce((acc, s) => acc + Math.max(1, s.cycles), 0);
  const totalSecs = Math.round((totalCycles * 4 * 60) / (doc.bpm > 0 ? doc.bpm : 120));
  const mm = Math.floor(totalSecs / 60);
  const ss = String(totalSecs % 60).padStart(2, "0");

  const activeSec = doc.sections[liveSectionIdx] ?? doc.sections[0];
  let runningCycleStart = 1;

  return (
    <footer className="song-strip timeline-strip" aria-label="Visual Cycles & Waveform Timeline">
      <div className="song-strip-controls">
        <div className="strip-btn-stack">
          <button
            type="button"
            className={`strip-play-btn${doc.playing && doc.playMode === "song" ? " active" : ""}`}
            title="Play full song across all sections"
            disabled={hostPlaying && doc.playMode === "song"}
            onClick={() => {
              if (doc.playing && doc.playMode === "song") {
                setCanvasPlaying(false);
              } else {
                setCanvasPlaying(true, "song");
              }
            }}
          >
            <SwapLabel on={doc.playing && doc.playMode === "song"} onText="Stop All" offText="Play All" />
          </button>

          <button
            type="button"
            className={`strip-play-btn${doc.playing && doc.playMode === "section" ? " active" : ""}`}
            title="Loop just the selected section"
            disabled={hostPlaying && doc.playMode === "section"}
            onClick={() => {
              if (doc.playing && doc.playMode === "section") {
                setCanvasPlaying(false);
              } else {
                setCanvasPlaying(true, "section");
              }
            }}
          >
            <SwapLabel on={doc.playing && doc.playMode === "section"} onText="Stop Loop" offText="Section" />
          </button>
        </div>

        <div className="strip-monitor-col">
          <OledScope
            playing={doc.playing && ownsPatch}
            engineAlive={engineAlive && ownsPatch}
            compact
            mode="spectrum"
            height={28}
          />
          <div className="strip-meta">
            <CycleRing
              cycle={liveCycle}
              totalCycles={activeSec?.cycles ?? 4}
              phase={livePhase}
              playing={doc.playing}
              size={18}
            />
            <span className="strip-meta-text">
              {totalCycles} cyc · {mm}:{ss}
            </span>
          </div>
        </div>
      </div>

      {/* Visual Timeline Lane with Cycle Ruler + Waveform Silhouettes + Sweeping Playhead */}
      <div className="song-strip-blocks timeline-lane">
        {doc.sections.length === 0 ? (
          <div className="strip-empty-lane">
            No sections — click + or right-click the Map to start a section
          </div>
        ) : (
        doc.sections.map((sec, idx) => {
          const cycStart = runningCycleStart;
          runningCycleStart += Math.max(1, sec.cycles);
          const isSelected = sec.id === doc.selectedSectionId;
          const isPlayingThis = doc.playing && idx === liveSectionIdx;
          const progressPct = isPlayingThis
            ? Math.min(100, ((liveCycle + livePhase) / Math.max(1, sec.cycles)) * 100)
            : 0;
          const bars = buildSectionWaveBars(sec, Math.min(32, Math.max(16, sec.cycles * 4)));

          return (
            <button
              key={sec.id}
              type="button"
              className={`strip-block timeline-block${isSelected ? " selected" : ""}${
                isPlayingThis ? " live" : ""
              }`}
              style={{ flexGrow: Math.max(2, sec.cycles) }}
              onClick={() => selectCanvasTab(sec.id)}
              title={`${sec.name} — Cycles ${cycStart}–${cycStart + sec.cycles - 1} (${sec.vibe})`}
            >
              {/* Cycle Ruler Header */}
              <div className="timeline-ruler">
                <span className="strip-block-name">
                  {isPlayingThis && (
                    <Play size={8} fill="currentColor" className="strip-live-icon" />
                  )}
                  {sec.name}
                </span>
                <span className="strip-block-cyc">
                  C{cycStart}–C{cycStart + sec.cycles - 1}
                </span>
              </div>

              {/* Waveform + Cycle Division Grid */}
              <div className="timeline-wave-box">
                {/* Cycle tick vertical gridlines */}
                <div className="timeline-cyc-grid" aria-hidden="true">
                  {Array.from({ length: Math.min(8, Math.max(1, sec.cycles)) }).map((_, ci) => (
                    <span key={ci} className="timeline-cyc-tick" />
                  ))}
                </div>

                {/* Symmetrical Waveform Silhouette Bars */}
                <svg
                  className="timeline-wave-svg"
                  viewBox={`0 0 ${bars.length * 4} 28`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {bars.map((amp, bi) => {
                    const bh = Math.max(3, amp * 24);
                    const y = (28 - bh) * 0.5;
                    const played = isPlayingThis && (bi / bars.length) * 100 <= progressPct;
                    return (
                      <rect
                        key={bi}
                        x={bi * 4 + 0.8}
                        y={y}
                        width={2.4}
                        height={bh}
                        rx={1}
                        fill={
                          played
                            ? "#38bdf8"
                            : isSelected
                            ? "rgba(125, 211, 252, 0.52)"
                            : "rgba(148, 163, 184, 0.34)"
                        }
                      />
                    );
                  })}
                </svg>

                {/* Sweeping Glowing Playhead Needle */}
                {isPlayingThis && (
                  <>
                    <span
                      className="strip-block-progress"
                      style={{ width: `${progressPct}%` }}
                    />
                    <span
                      className="timeline-playhead-needle"
                      style={{ left: `${progressPct}%` }}
                    />
                  </>
                )}
              </div>
            </button>
          );
        })
        )}
      </div>

      <div className="song-strip-actions">
        <button
          type="button"
          className="strip-extend-btn"
          onClick={() =>
            doc.sections.length > 0
              ? addCanvasSection(doc.selectedSectionId)
              : addSectionFromTemplate("empty")
          }
          title={
            doc.sections.length > 0
              ? "Duplicate active section with a rhythmic variation"
              : "Create a new blank section"
          }
        >
          <span>{doc.sections.length > 0 ? "Extend & Vary" : "New Section"}</span>
        </button>
      </div>
    </footer>
  );
}

