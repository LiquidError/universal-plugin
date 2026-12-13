import { useEffect, useRef, useState } from "react";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import { isNoteSounding, sendMidi } from "../bridge";

interface PlaySurfaceProps {
  octave: number;
  latch: boolean;
  activeNotes: number[];
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const SCALES: Record<string, { intervals: number[]; color: string }> = {
  minor: { intervals: [0, 2, 3, 5, 7, 8, 10], color: "var(--chart-1)" },
  major: { intervals: [0, 2, 4, 5, 7, 9, 11], color: "var(--chart-5)" },
  penta: { intervals: [0, 3, 5, 7, 10], color: "var(--chart-3)" },
  chromatic: { intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], color: "var(--chart-2)" },
};

const QWERTY_OFFSETS: Record<string, number> = {
  a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14,
};

function noteName(midi: number): string {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

export function PlaySurface({ octave, latch, activeNotes }: PlaySurfaceProps) {
  const [surface, setSurface] = useState<"piano" | "pads">("pads");
  const [scale, setScale] = useState<"minor" | "major" | "penta" | "chromatic">("minor");
  const [modWheel, setModWheel] = useState<number>(0);
  const held = useRef<Map<string | number, number>>(new Map()); // a computer key or a pointer -> its note
  const latchNow = useRef(latch);
  latchNow.current = latch;

  const baseMidi = (octave + 1) * 12;

  const triggerOn = (midi: number, velocity = 104) => {
    if (latch && activeNotes.includes(midi)) {
      sendMidi(0x80, midi, 0);
      return;
    }
    sendMidi(0x90, midi, velocity);
  };
  // A note held by a key, a pointer and Enter at once sounds once, and until the last lets go.
  // Holders of a note stopped since (Panic, Latch off) hold nothing: this press plays it, and its
  // release stops it.
  const hold = (by: string | number, midi: number, velocity: number) => {
    const sounding = !latchNow.current && isNoteSounding(midi) && [...held.current.values()].includes(midi);
    if (!sounding) for (const [k, n] of held.current) if (n === midi) held.current.delete(k);
    held.current.set(by, midi);
    if (!sounding) triggerOn(midi, velocity);
  };
  const holdNow = useRef(hold);
  holdNow.current = hold;

  const press = (e: React.PointerEvent<HTMLElement>, midi: number, velocity: number) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    hold(e.pointerId, midi, velocity);
  };
  // Enter or Space plays the focused pad or key while it is held.
  const pressKey = (e: React.KeyboardEvent<HTMLElement>, midi: number, velocity: number) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const k = e.key.toLowerCase();
    if (e.repeat || held.current.has(k)) return;
    hold(k, midi, velocity);
  };

  useEffect(() => {
    const release = (by: string | number) => {
      const midi = held.current.get(by);
      if (midi === undefined) return;
      held.current.delete(by);
      if (!latchNow.current && ![...held.current.values()].includes(midi)) sendMidi(0x80, midi, 0);
    };
    // The release never arrives once another view or another window has taken over.
    const releaseAll = () => [...held.current.keys()].forEach(release);
    const onKeyUp = (e: KeyboardEvent) => release(e.key.toLowerCase());
    const onPointerEnd = (e: PointerEvent) => release(e.pointerId);

    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    window.addEventListener("blur", releaseAll);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("blur", releaseAll);
      releaseAll();
    };
  }, []);

  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable || !!el.closest('[aria-modal="true"]');
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      const k = e.key.toLowerCase();
      if (k in QWERTY_OFFSETS) {
        const midi = baseMidi + QWERTY_OFFSETS[k];
        if (!held.current.has(k)) holdNow.current(k, midi, 102);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [baseMidi]);

  const whiteKeys: number[] = [];
  const blackKeys: { midi: number; leftPct: number; widthPct: number }[] = [];
  const totalSemis = 25;
  for (let i = 0; i < totalSemis; i++) {
    const semi = i % 12;
    if (![1, 3, 6, 8, 10].includes(semi)) whiteKeys.push(baseMidi + i);
  }
  const whiteW = 100 / whiteKeys.length;
  let wIdx = 0;
  for (let i = 0; i < totalSemis; i++) {
    const semi = i % 12;
    if ([1, 3, 6, 8, 10].includes(semi)) {
      blackKeys.push({
        midi: baseMidi + i,
        leftPct: wIdx * whiteW - whiteW * 0.32,
        widthPct: whiteW * 0.64,
      });
    } else {
      wIdx++;
    }
  }

  const scaleInfo = SCALES[scale];
  const padNotes: { midi: number; isRoot: boolean }[] = [];
  for (let i = 0; i < 16; i++) {
    const octShift = Math.floor(i / scaleInfo.intervals.length);
    const deg = i % scaleInfo.intervals.length;
    padNotes.push({
      midi: Math.min(127, baseMidi + octShift * 12 + scaleInfo.intervals[deg]),
      isRoot: deg === 0,
    });
  }

  return (
    <section className="perform-bay" aria-label="Playable Surface">
      <div className="bay-head">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <SegmentedControl
            className="hw-seg"
            value={surface}
            onValueChange={(v) => {
              if (v) setSurface(v as "piano" | "pads");
            }}
            aria-label="Play Surface Mode"
          >
            <SegmentedControlIndicator className="hw-seg-indicator" />
            <SegmentedControlItem className="hw-seg-item" value="pads">
              Pads
            </SegmentedControlItem>
            <SegmentedControlItem className="hw-seg-item" value="piano">
              Keys
            </SegmentedControlItem>
          </SegmentedControl>

          {surface === "pads" && (
            <SegmentedControl
              className="hw-seg"
              value={scale}
              onValueChange={(v) => {
                if (v) setScale(v as "minor" | "major" | "penta" | "chromatic");
              }}
              aria-label="Pad Scale"
            >
              <SegmentedControlIndicator className="hw-seg-indicator" />
              <SegmentedControlItem className="hw-seg-item" value="minor">Minor</SegmentedControlItem>
              <SegmentedControlItem className="hw-seg-item" value="major">Major</SegmentedControlItem>
              <SegmentedControlItem className="hw-seg-item" value="penta">Penta</SegmentedControlItem>
              <SegmentedControlItem className="hw-seg-item" value="chromatic">Chrom</SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>

        <span className="print print-dim">QWERTY A–L · Ableton Move MIDI Ready</span>
      </div>

      <div className="perform-row">
        {surface === "pads" ? (
          <div className="hw-pad-grid">
            {padNotes.map((p, idx) => {
              const active = activeNotes.includes(p.midi);
              return (
                <button
                  key={`${p.midi}-${idx}`}
                  type="button"
                  className={`hw-pad${p.isRoot ? " root" : ""}${active ? " active" : ""}`}
                  style={{ ["--mode" as string]: p.isRoot ? "var(--chart-3)" : scaleInfo.color }}
                  onPointerDown={(e) => press(e, p.midi, 108)}
                  onKeyDown={(e) => pressKey(e, p.midi, 108)}
                >
                  <span>{noteName(p.midi)}</span>
                  <small>{idx + 1}</small>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="hw-piano">
            {whiteKeys.map((midi) => {
              const active = activeNotes.includes(midi);
              return (
                <div
                  key={midi}
                  role="button"
                  tabIndex={0}
                  aria-label={noteName(midi)}
                  className={`hw-white-key${active ? " active" : ""}`}
                  onPointerDown={(e) => press(e, midi, 100)}
                  onKeyDown={(e) => pressKey(e, midi, 100)}
                >
                  {midi % 12 === 0 ? noteName(midi) : ""}
                </div>
              );
            })}
            {blackKeys.map((bk) => {
              const active = activeNotes.includes(bk.midi);
              return (
                <div
                  key={bk.midi}
                  role="button"
                  tabIndex={0}
                  aria-label={noteName(bk.midi)}
                  className={`hw-black-key${active ? " active" : ""}`}
                  style={{ left: `${bk.leftPct}%`, width: `${bk.widthPct}%` }}
                  onPointerDown={(e) => press(e, bk.midi, 104)}
                  onKeyDown={(e) => pressKey(e, bk.midi, 104)}
                />
              );
            })}
          </div>
        )}

        {/* Machined Vertical Mod Wheel Fader (CC1) */}
        <div className="fader-col">
          <span className="print print-dim">MOD</span>
          <Slider
            className="hw-fader"
            orientation="vertical"
            min={0}
            max={127}
            step={1}
            value={modWheel}
            onValueChange={(next) => {
              const v = Math.round(Array.isArray(next) ? next[0] : next);
              setModWheel(v);
              sendMidi(0xb0, 1, v);
            }}
          >
            <span className="hw-fader-ticks" aria-hidden="true" />
            <SliderControl className="hw-fader-control">
              <SliderTrack className="hw-fader-track">
                <SliderIndicator className="hw-fader-indicator" />
                <SliderThumb className="hw-fader-thumb" aria-label="Mod Wheel CC1" />
              </SliderTrack>
            </SliderControl>
          </Slider>
          <span className="knob-lcd" style={{ minWidth: 34 }}>{modWheel}</span>
        </div>
      </div>
    </section>
  );
}
