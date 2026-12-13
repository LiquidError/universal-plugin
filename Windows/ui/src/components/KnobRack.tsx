import { Button } from "@ui-sdk/react/button";
import {
  formatParamValue,
  setParamValue,
  type ParamDecl,
} from "../bridge";
import { HardwareKnob } from "./HardwareKnob";

interface KnobRackProps {
  params: ParamDecl[];
  values: number[];
  onOpenInspire: () => void;
  onQuickLoadPoly: () => void;
}

export function KnobRack({
  params,
  values,
  onOpenInspire,
  onQuickLoadPoly,
}: KnobRackProps) {
  const bankSlots = Math.max(8, Math.ceil(params.length / 8) * 8);
  const bySlot = new Map<number, ParamDecl>();
  params.forEach((p, idx) => bySlot.set(p.i ?? idx, p));

  return (
    <section className="encoder-bay" aria-label="Move Encoder Bank">
      <div className="bay-head">
        <span className="print">
          Encoder Bank · Ableton Move M1–M8
        </span>
        <span className="print print-dim">
          Drag vertically · Shift = Fine · Dbl-Click = Default
        </span>
      </div>

      {params.length === 0 ? (
        <div className="empty-bay">
          <div>
            <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 2 }}>
              No macro parameters declared in this patch
            </div>
            <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>
              Load an 8-knob hardware synth preset to activate M1–M8 encoders and live MIDI playback.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
            <Button className="hw-key accent" onClick={onQuickLoadPoly}>
              Load Neon Poly
            </Button>
            <Button className="hw-key" onClick={onOpenInspire}>
              Inspire Gallery
            </Button>
          </div>
        </div>
      ) : (
        <div className="encoder-grid">
          {Array.from({ length: bankSlots }, (_, slot) => {
            const p = bySlot.get(slot);
            if (!p) {
              return (
                <div key={`blank-${slot}`} className="encoder-blank" aria-hidden="true">
                  <div className="knob-label-row">
                    {slot < 8 && <span className="encoder-tag">M{slot + 1}</span>}
                    <span className="print print-dim">—</span>
                  </div>
                  <div className="encoder-blank-well">·</div>
                  <span className="knob-lcd" style={{ opacity: 0.4 }}>---</span>
                </div>
              );
            }
            const val = values[p.i] ?? p.def;
            return (
              <HardwareKnob
                key={p.i}
                aria-label={p.name}
                label={p.name}
                badge={slot < 8 ? `M${slot + 1}` : undefined}
                readout={formatParamValue(p, val)}
                size="md"
                scale={slot < 4 ? "ticks" : "arc"}
                min={p.min}
                max={p.max}
                step={p.step}
                center={p.def}
                curve={p.curve}
                value={val}
                onDragStart={() => setParamValue(p.i, val, "begin")}
                onValueChange={(next, details) => {
                  const gesture = details.reason === "drag" ? "move" : "";
                  setParamValue(p.i, next, gesture);
                }}
                onDragEnd={(finalVal) => setParamValue(p.i, finalVal, "end")}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
