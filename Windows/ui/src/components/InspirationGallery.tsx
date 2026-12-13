import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { sendMidi, type PatchFilesInfo } from "../bridge";
import type { PatchLoad } from "../patchLoad";
import {
  INSPIRATION_PRESETS,
  type InspirationPreset,
} from "../presets/inspiration";

interface InspirationGalleryProps {
  patchFiles: PatchFilesInfo;
  /** Loads a patch, after asking if it would replace the user's own. `then` runs once the load is sure to happen. */
  onLoad: (load: PatchLoad, then: () => void) => void;
  onLoadedToStudio: () => void;
}

export function InspirationGallery({
  patchFiles,
  onLoad: sendLoad,
  onLoadedToStudio,
}: InspirationGalleryProps) {
  const [filter, setFilter] = useState<string>("All");
  // Another patch, or another view, ends the notes that Try plays.
  const stopAudition = useRef(() => {});
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      stopAudition.current();
    };
  }, []);

  const onLoad = (load: PatchLoad, then: () => void) => {
    stopAudition.current();
    sendLoad(load, then);
  };

  const playAudition = (notes: number[]) => {
    stopAudition.current();
    if (!here.current) return;
    let release = () => {};
    let timer = window.setTimeout(() => {
      notes.forEach((n) => sendMidi(0x90, n, 100));
      release = () => notes.forEach((n) => sendMidi(0x80, n, 0));
      timer = window.setTimeout(() => stopAudition.current(), 700);
    }, 140);
    stopAudition.current = () => {
      window.clearTimeout(timer);
      release();
      stopAudition.current = () => {};
    };
  };

  const filteredPresets =
    filter === "All"
      ? INSPIRATION_PRESETS
      : INSPIRATION_PRESETS.filter((p) => p.category === filter);

  const applyPreset = (preset: InspirationPreset, audition: boolean) => {
    onLoad({ title: preset.title, code: preset.code }, () => {
      if (audition && preset.auditionNotes.length > 0) {
        playAudition(preset.auditionNotes);
      } else {
        onLoadedToStudio();
      }
    });
  };

  return (
    <div className="gallery-wrap">
      <div className="bay-head">
        <div>
          <div className="print" style={{ marginBottom: 4 }}>Patch Bank · Inspiration Gallery</div>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
            Hardware-ready instruments and effects — every template compiles live in V8 and maps M1–M8 to Ableton Move.
          </div>
        </div>

        <SegmentedControl
          className="hw-seg"
          value={filter}
          onValueChange={(v) => {
            if (v) setFilter(v);
          }}
          aria-label="Filter Presets"
        >
          <SegmentedControlIndicator className="hw-seg-indicator" />
          {["All", "Synth", "Bass", "Pad", "Perc", "FX"].map((cat) => (
            <SegmentedControlItem key={cat} className="hw-seg-item" value={cat}>
              {cat}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      <div className="preset-grid">
        {filteredPresets.map((p) => (
          <article key={p.id} className="preset-plate">
            <div className="preset-head">
              <span className="preset-led-tag" style={{ color: p.accent }}>
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 99,
                    background: p.accent,
                    boxShadow: `0 0 6px ${p.accent}`,
                  }}
                />
                {p.category}
              </span>
              <span className="print print-dim">{p.knobs} ENCODERS</span>
            </div>

            <div className="preset-name">{p.title}</div>
            <div className="preset-copy">{p.tagline}</div>

            <div className="oled-chain">
              {p.signalChain.map((n, i) => (
                <span key={`${n}-${i}`} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <span className={`oled-node${i === 0 ? " src" : ""}`}>{n}</span>
                  {i < p.signalChain.length - 1 && <span className="oled-arrow">›</span>}
                </span>
              ))}
            </div>

            <div className="preset-footer">
              <Button className="hw-key accent" style={{ flex: 1 }} onClick={() => applyPreset(p, false)}>
                Load Patch
              </Button>
              {p.auditionNotes.length > 0 && (
                <Button className="hw-key" onClick={() => applyPreset(p, true)}>
                  Try
                </Button>
              )}
            </div>
          </article>
        ))}
      </div>

      {patchFiles.examples.length > 0 && (
        <section className="bank-section">
          <span className="print">Bundled Library Examples</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
            {patchFiles.examples.map((ex) => (
              <Button
                key={ex.name}
                className="hw-key"
                onClick={() =>
                  onLoad(
                    { title: ex.title || ex.name, example: ex.name, library: ex.library || "" },
                    onLoadedToStudio
                  )
                }
              >
                {ex.title || ex.name}
              </Button>
            ))}
          </div>
        </section>
      )}

      {patchFiles.files.length > 0 && (
        <section className="bank-section">
          <span className="print">Your Saved Patches</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
            {patchFiles.files.map((f) => (
              <Button
                key={f}
                className={`hw-key${patchFiles.linked === f ? " accent" : ""}`}
                onClick={() => onLoad({ title: f.replace(/\.js$/i, ""), file: f }, onLoadedToStudio)}
              >
                {f}
              </Button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
