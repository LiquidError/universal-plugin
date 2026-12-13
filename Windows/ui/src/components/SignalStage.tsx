import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Switch } from "@ui-sdk/react/switch";
import {
  getProbesRevision,
  isEngineAlive,
  liveProbes,
  panicAllNotesOff,
  sendMidi,
} from "../bridge";
import { inferSignalChain } from "../presets/inspiration";

interface SignalStageProps {
  title: string;
  code: string;
  sampleRate: number;
  activeNotes: number[];
  octave: number;
  latch: boolean;
  onOctaveChange: (next: number) => void;
  onLatchChange: (next: boolean) => void;
}

const VU_SEGMENTS = 10;

export function SignalStage({
  title,
  code,
  sampleRate,
  activeNotes,
  octave,
  latch,
  onOctaveChange,
  onLatchChange,
}: SignalStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeNotesRef = useRef<number[]>(activeNotes);
  activeNotesRef.current = activeNotes;
  const codeRef = useRef<string>(code);
  codeRef.current = code;
  const [vuLevel, setVuLevel] = useState<[number, number]>([0, 0]);
  const chain = inferSignalChain(code);

  useEffect(() => {
    let raf = 0;
    let phase = 0;
    let lastRev = -1;
    let lastCode = "";
    let probeWindowOffset = -1;
    let smoothPeak = 0;
    let frameCount = 0;

    // For non-Canvas patches that expose a classic 512-sample probe (header + bipolar audio).
    const findOscWindow = () => {
      for (let base = 0; base < 8192 - 260; base += 1) {
        if (liveProbes[base] >= 1 && liveProbes[base] < 1e7) {
          let nonZero = 0;
          let hasPos = false;
          let hasNeg = false;
          let bounded = true;
          for (let j = 2; j < 258; j++) {
            const v = liveProbes[base + j];
            if (Math.abs(v) > 4.0) {
              bounded = false;
              break;
            }
            if (v > 0.002) {
              nonZero++;
              hasPos = true;
            } else if (v < -0.002) {
              nonZero++;
              hasNeg = true;
            }
          }
          if (bounded && nonZero > 24 && hasPos && hasNeg) {
            probeWindowOffset = base + 2;
            return;
          }
        }
      }
      probeWindowOffset = -1;
    };

    const draw = () => {
      const canvas = canvasRef.current;
      let peak = 0;
      if (canvas) {
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (w > 0 && h > 0) {
          if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
            canvas.width = Math.floor(w * dpr);
            canvas.height = Math.floor(h * dpr);
          }
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.save();
            ctx.scale(dpr, dpr);
            ctx.clearRect(0, 0, w, h);

            // Crisp oscilloscope reticle
            ctx.strokeStyle = "rgba(255,255,255,0.05)";
            ctx.lineWidth = 1;
            for (let gx = 1; gx < 8; gx++) {
              const x = Math.round((w * gx) / 8) + 0.5;
              ctx.beginPath();
              ctx.moveTo(x, 0);
              ctx.lineTo(x, h);
              ctx.stroke();
            }
            const mid = Math.round(h / 2) + 0.5;
            ctx.beginPath();
            ctx.moveTo(0, mid);
            ctx.lineTo(w, mid);
            ctx.stroke();

            const curCode = codeRef.current;
            if (curCode !== lastCode) {
              lastCode = curCode;
              probeWindowOffset = -1;
            }
            const isCanvasPatch =
              curCode.includes('probe("canvasWave"') || curCode.includes("canvasWave");

            const rev = getProbesRevision();
            if (rev !== lastRev) {
              lastRev = rev;
              if (!isCanvasPatch && probeWindowOffset < 0) findOscWindow();
            }

            const notes = activeNotesRef.current;
            let drewLive = false;
            const live = rev > 0 && isEngineAlive(); // an engine that is off leaves its last probes behind

            if (isCanvasPatch && live) {
              // Canvas DSP layout: liveProbes[0..5] = canvasClock (slot 4 = filterNorm, slot 5 = rms),
              // liveProbes[6..69] = 64-sample bipolar audio waveform (canvasWave), a ring: slot 73
              // says where its oldest sample is.
              const WAVE_LEN = 64;
              const oldest = liveProbes[73] & 63;
              const waveAt = (i: number) => liveProbes[6 + ((oldest + i) & 63)] || 0;
              let wavePeak = 0;
              for (let i = 0; i < WAVE_LEN; i++) {
                const a = Math.abs(waveAt(i));
                if (a > wavePeak) wavePeak = a;
              }
              const rms = Math.max(0, Math.min(1, liveProbes[5] || 0));
              peak = Math.max(wavePeak, rms * 1.15);

              if (wavePeak > 0.002) {
                // Trigger on a rising zero-crossing within the first 20 samples to stabilize the trace
                let start = 0;
                for (let i = 1; i <= 20; i++) {
                  const prev = waveAt(i - 1);
                  const curr = waveAt(i);
                  if (prev <= 0 && curr > 0) {
                    start = i;
                    break;
                  }
                }
                const displayCount = 44;
                const strokeColor = notes.length > 0 ? "#8de0ff" : "#9ba8ff";
                ctx.beginPath();
                ctx.lineWidth = 1.8;
                ctx.strokeStyle = strokeColor;
                ctx.shadowColor = strokeColor;
                ctx.shadowBlur = 7;

                let prevX = 0;
                let prevY = h / 2;
                for (let i = 0; i < displayCount; i++) {
                  const raw = waveAt(start + i);
                  const s = Math.max(-1.05, Math.min(1.05, raw));
                  const x = (i / (displayCount - 1)) * w;
                  const y = h / 2 - s * (h * 0.42);
                  if (i === 0) {
                    ctx.moveTo(x, y);
                  } else {
                    const mx = (prevX + x) * 0.5;
                    const my = (prevY + y) * 0.5;
                    ctx.quadraticCurveTo(prevX, prevY, mx, my);
                  }
                  prevX = x;
                  prevY = y;
                }
                ctx.lineTo(prevX, prevY);
                ctx.stroke();
                drewLive = true;
              }
            } else if (!isCanvasPatch && probeWindowOffset >= 0 && live) {
              const count = 256;
              let wavePeak = 0;
              for (let i = 0; i < count; i++) {
                const a = Math.abs(liveProbes[probeWindowOffset + i * 2] || 0);
                if (a > wavePeak) wavePeak = a;
              }
              peak = wavePeak;
              if (wavePeak > 0.002) {
                const strokeColor = notes.length > 0 ? "#8de0ff" : "#9ba8ff";
                ctx.beginPath();
                ctx.lineWidth = 1.8;
                ctx.strokeStyle = strokeColor;
                ctx.shadowColor = strokeColor;
                ctx.shadowBlur = 7;
                for (let i = 0; i < count; i++) {
                  const x = (i / (count - 1)) * w;
                  const s = Math.max(-1.05, Math.min(1.05, liveProbes[probeWindowOffset + i * 2] || 0));
                  const y = h / 2 - s * (h * 0.42);
                  if (i === 0) ctx.moveTo(x, y);
                  else ctx.lineTo(x, y);
                }
                ctx.stroke();
                drewLive = true;
              }
            }

            if (!drewLive) {
              if (!isCanvasPatch && notes.length > 0) {
                // Synthetic preview only for non-Canvas patches that don't publish an audio probe
                phase += 0.16;
                peak = 0.55;
                const freqMul = 2 + (notes[notes.length - 1] % 12) * 0.35;
                ctx.beginPath();
                ctx.lineWidth = 1.8;
                ctx.strokeStyle = "#8de0ff";
                ctx.shadowColor = "#8de0ff";
                ctx.shadowBlur = 7;
                for (let x = 0; x <= w; x += 2) {
                  const t = (x / w) * Math.PI * 2 * freqMul + phase;
                  const s = (Math.sin(t) * 0.72 + Math.sin(t * 2) * 0.28) * 0.62;
                  const y = h / 2 - s * (h * 0.42);
                  if (x === 0) ctx.moveTo(x, y);
                  else ctx.lineTo(x, y);
                }
                ctx.stroke();
              } else {
                // Clean flat zero-signal beam when silent
                ctx.beginPath();
                ctx.lineWidth = 1.4;
                ctx.strokeStyle = "rgba(155, 168, 255, 0.45)";
                ctx.shadowColor = "rgba(155, 168, 255, 0.35)";
                ctx.shadowBlur = 4;
                ctx.moveTo(0, mid);
                ctx.lineTo(w, mid);
                ctx.stroke();
              }
            }
            ctx.restore();
          }
        }
      }

      smoothPeak = peak > smoothPeak ? peak : smoothPeak * 0.84;
      if (smoothPeak < 0.002) smoothPeak = 0;
      if (++frameCount % 3 === 0) {
        const l = Math.min(1, smoothPeak * 1.15);
        const r = Math.min(1, smoothPeak * 1.08);
        setVuLevel([l, r]);
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const auditionChord = () => {
    const base = (octave + 1) * 12;
    const chord = [base, base + 4, base + 7, base + 11];
    chord.forEach((n) => sendMidi(0x90, n, 100));
    window.setTimeout(() => {
      chord.forEach((n) => sendMidi(0x80, n, 0));
    }, 650);
  };

  return (
    <div className="upper-bay">
      {/* Recessed Glass OLED Display */}
      <section className="oled-screen" aria-label="Signal Display">
        <div className="oled-header">
          <span className="oled-title">{title}</span>
          <div className="oled-meta">
            <span>{(sampleRate / 1000).toFixed(1)} kHz</span>
            <span>
              {activeNotes.length > 0
                ? `${activeNotes.length} VOICES`
                : vuLevel[0] > 0.03 || vuLevel[1] > 0.03
                  ? "LIVE"
                  : "IDLE"}
            </span>
          </div>
        </div>

        <div className="oled-canvas-box">
          <div className="oled-canvas-wrap">
            <canvas ref={canvasRef} className="oled-canvas" />
          </div>
          <div className="vu-pair" aria-hidden="true">
            {vuLevel.map((lvl, ch) => {
              const litCount = Math.round(lvl * VU_SEGMENTS);
              return (
                <div key={ch} className="vu-col">
                  {Array.from({ length: VU_SEGMENTS }, (_, idx) => {
                    const isLit = idx < litCount;
                    const cls =
                      idx >= 8 ? "hot" : idx >= 6 ? "mid" : "";
                    return (
                      <span
                        key={idx}
                        className={`vu-seg${isLit ? ` lit ${cls}` : ""}`}
                      />
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>

        <div className="oled-chain" aria-label="Signal Flow">
          {chain.map((node, idx) => (
            <span key={`${node}-${idx}`} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span className={`oled-node${idx === 0 ? " src" : ""}`}>{node}</span>
              {idx < chain.length - 1 && <span className="oled-arrow">›</span>}
            </span>
          ))}
        </div>
      </section>

      <div className="rule-v" />

      {/* Right Hardware Deck Transport Rail */}
      <section className="deck-controls" aria-label="Transport Controls">
        <div className="bay-head">
          <span className="print">Audition &amp; Octave</span>
          <span className="lcd-chip">C{octave}</span>
        </div>

        <div className="deck-controls-grid">
          <Button
            className="led-key"
            onClick={auditionChord}
            aria-label="Audition Chord"
            title="Play a quick 4-note chord (major 7th at current octave) to test your synth sound while tweaking knobs"
          >
            <span>Chord</span>
            <span className="led-bar" style={{ ["--led" as string]: "var(--chart-1)" }} />
          </Button>

          <Button
            className="led-key"
            onClick={panicAllNotesOff}
            aria-label="Panic Silence"
            title="All Notes Off — instantly silences any stuck or held MIDI notes"
          >
            <span>Panic</span>
            <span className="led-bar" style={{ ["--led" as string]: "var(--destructive)" }} />
          </Button>
        </div>

        <div className="oct-row">
          <Button
            className="hw-key"
            onClick={() => onOctaveChange(Math.max(1, octave - 1))}
            disabled={octave <= 1}
            aria-label="Octave Down"
            title="Shift pads and keyboard down one octave"
          >
            −
          </Button>
          <Switch
            className="led-key"
            style={{ height: 26, flexDirection: "row", gap: 7, minWidth: 0 }}
            checked={latch}
            onCheckedChange={(checked) => {
              onLatchChange(checked);
              if (!checked) panicAllNotesOff();
            }}
            aria-label="Hold Latch Keys"
            title="Latch mode — keeps notes ringing after release until clicked again or Panic is pressed"
          >
            <span>Hold</span>
            <span className="led-bar" style={{ width: 12 }} />
          </Switch>
          <Button
            className="hw-key"
            onClick={() => onOctaveChange(Math.min(6, octave + 1))}
            disabled={octave >= 6}
            aria-label="Octave Up"
            title="Shift pads and keyboard up one octave"
          >
            +
          </Button>
        </div>
      </section>
    </div>
  );
}
