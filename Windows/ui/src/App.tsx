import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Meter, MeterIndicator, MeterTrack } from "@ui-sdk/react/meter";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { ExternalLink, Info } from "lucide-react";
import {
  initNativeBridge,
  switchUiMode,
  togglePopOut,
  useStudioState,
} from "./bridge";
import { loadPatch, loadReplacesOwnPatch, type PatchLoad } from "./patchLoad";
import { INSPIRATION_PRESETS } from "./presets/inspiration";
import { KnobRack } from "./components/KnobRack";
import { SignalStage } from "./components/SignalStage";
import { PlaySurface } from "./components/PlaySurface";
import { InspirationGallery } from "./components/InspirationGallery";
import { CodeWorkbench } from "./components/CodeWorkbench";
import { AiAssistant } from "./components/AiAssistant";
import { SoundCanvas } from "./components/canvas/SoundCanvas";
import { StudioTooltipLayer } from "./components/StudioTooltipLayer";
import { StudioContextMenuLayer } from "./components/StudioContextMenu";
import { StudioAbout } from "./components/StudioAbout";
import { ReplacePatchDialog } from "./components/ReplacePatchDialog";

type ViewMode = "canvas" | "studio" | "inspire" | "code" | "agent";

function extractPatchTitle(code: string, linked: string | null): string {
  if (linked) return linked.replace(/\.js$/i, "");
  const lines = code.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || /^\/\/\s*@/.test(t)) continue;
    if (t.startsWith("//")) return t.replace(/^\/\/\s*/, "").slice(0, 44);
    break;
  }
  return "Untitled Patch";
}

export default function App() {
  const state = useStudioState();
  const [view, setView] = useState<ViewMode>("canvas");
  const [octave, setOctave] = useState<number>(3);
  const [latch, setLatch] = useState<boolean>(false);
  const [aboutOpen, setAboutOpen] = useState<boolean>(false);
  const [asking, setAsking] = useState<{ load: PatchLoad; then: () => void } | null>(null);

  useEffect(() => {
    initNativeBridge();
  }, []);

  const title = extractPatchTitle(state.code, state.patchFiles.linked);
  const ledClass = state.isError
    ? "power-led error"
    : state.engineAlive
    ? "power-led"
    : "power-led idle";

  // A refused load leaves the patch as it was, so nothing follows it: the status says why.
  const loadThen = async (load: PatchLoad, then: () => void) => {
    if (await loadPatch(load)) then();
  };
  const askThenLoad = (load: PatchLoad, then: () => void = () => {}) => {
    if (loadReplacesOwnPatch(load)) setAsking({ load, then });
    else void loadThen(load, then);
  };

  return (
    <div className="console-shell">
      <header className="faceplate-top">
        <div className="brand-plate">
          <span className={ledClass} title={state.status} />
          <span className="brand-title">Universal Studio</span>
          <span className="model-sub" title={title}>
            {title}
          </span>
        </div>

        <SegmentedControl
          className="hw-seg hw-seg-clean"
          value={view}
          onValueChange={(v) => {
            if (v) setView(v as ViewMode);
          }}
          aria-label="Workspace View"
        >
          <SegmentedControlIndicator className="hw-seg-indicator" />
          <SegmentedControlItem className="hw-seg-item" value="canvas">
            Canvas
          </SegmentedControlItem>
          <SegmentedControlItem className="hw-seg-item" value="studio">
            Console
          </SegmentedControlItem>
          <SegmentedControlItem className="hw-seg-item" value="inspire">
            Inspire
          </SegmentedControlItem>
          <SegmentedControlItem className="hw-seg-item" value="code">
            Code
          </SegmentedControlItem>
          <SegmentedControlItem className="hw-seg-item" value="agent">
            Agent
          </SegmentedControlItem>
        </SegmentedControl>

        <div className="top-right">
          <Meter
            className="lcd-chip"
            value={Math.min(100, state.loadRecentPct)}
            min={0}
            max={100}
            aria-label="CPU Load"
          >
            <span>CPU {String(state.loadRecentPct).padStart(2, "0")}%</span>
            <MeterTrack className="cpu-bar-track">
              <MeterIndicator
                className={`cpu-bar-fill${state.loadRecentPct > 50 ? " hot" : ""}`}
                style={{ width: `${Math.min(100, Math.max(3, state.loadRecentPct))}%` }}
              />
            </MeterTrack>
          </Meter>

          <Button
            className="hw-key icon"
            onClick={() => setAboutOpen(true)}
            title="About Universal Studio"
            aria-label="About Universal Studio"
          >
            <Info size={12} />
          </Button>

          <Button
            className="hw-key icon"
            onClick={togglePopOut}
            title={state.poppedOut ? "Dock back inside DAW" : "Pop out resizable window"}
            aria-label="Toggle Pop Out Window"
          >
            <ExternalLink size={12} />
          </Button>

          <Button
            className="hw-key"
            onClick={() => switchUiMode("classic")}
            title="Switch to Classic code editor"
          >
            Classic
          </Button>
        </div>
      </header>

      <div className="rule-h" />

      {(state.isError || state.libraryError) && (
        <div className="hw-error-strip" role="alert">
          <span>{state.isError ? state.status : state.libraryError}</span>
          <Button className="hw-key" onClick={() => setView("code")}>
            Open Code
          </Button>
        </div>
      )}

      <main className={`console-body${view === "canvas" ? " canvas-mode" : ""}`}>
        {view === "canvas" && (
          <SoundCanvas patchTitle={title} onOpenAgentTab={() => setView("agent")} />
        )}

        {view === "studio" && (
          <>
            <SignalStage
              title={title}
              code={state.code}
              sampleRate={state.sampleRate}
              activeNotes={state.activeNotes}
              octave={octave}
              latch={latch}
              onOctaveChange={setOctave}
              onLatchChange={setLatch}
            />
            <div className="rule-h" />
            <KnobRack
              params={state.params}
              values={state.paramValues}
              onOpenInspire={() => setView("inspire")}
              onQuickLoadPoly={() => askThenLoad(INSPIRATION_PRESETS[0])}
            />
            <div className="rule-h" />
            <PlaySurface
              octave={octave}
              latch={latch}
              activeNotes={state.activeNotes}
            />
          </>
        )}

        {view === "inspire" && (
          <InspirationGallery
            patchFiles={state.patchFiles}
            onLoad={askThenLoad}
            onLoadedToStudio={() => setView("studio")}
          />
        )}

        {view === "code" && <CodeWorkbench state={state} />}

        {view === "agent" && (
          <AiAssistant
            chat={state.chat}
            modeLabel={
              state.code.includes("__UP_CANVAS_JSON_START__")
                ? "Sound Canvas"
                : "Custom JS Patch"
            }
            paramCount={state.params.length}
            onOpenCanvas={() => setView("canvas")}
          />
        )}
      </main>
      <StudioTooltipLayer />
      <StudioContextMenuLayer />
      {asking && (
        <ReplacePatchDialog
          linked={state.patchFiles.linked}
          onKeep={() => setAsking(null)}
          onReplace={() => {
            setAsking(null);
            void loadThen(asking.load, asking.then);
          }}
        >
          <strong>{title.split(" — ")[0]}</strong> is loaded now. <strong>{asking.load.title}</strong> would take
          its place.
        </ReplacePatchDialog>
      )}
      {aboutOpen && <StudioAbout onClose={() => setAboutOpen(false)} />}
    </div>
  );
}
