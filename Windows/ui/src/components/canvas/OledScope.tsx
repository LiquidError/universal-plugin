import { useEffect, useRef } from "react";
import { getProbesRevision, liveProbes } from "../../bridge";

interface OledScopeProps {
  playing: boolean;
  engineAlive: boolean;
  compact?: boolean;
  mode?: "both" | "wave" | "spectrum";
  height?: number;
}

export function OledScope({
  playing,
  engineAlive,
  compact = false,
  mode = "both",
  height = 56,
}: OledScopeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let raf = 0;
    const bars = new Float32Array(16);
    const wave = new Float32Array(64);
    let lastRev = -1;

    const draw = (now: number) => {
      const el = canvasRef.current;
      if (el) {
        const dpr = Math.max(1, window.devicePixelRatio || 1);
        const w = el.clientWidth || (compact ? 136 : 210);
        const h = el.clientHeight || height;
        if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
          el.width = Math.round(w * dpr);
          el.height = Math.round(h * dpr);
        }
        const ctx = el.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, w, h);

          // Subtle OLED gridlines
          ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          for (let gx = 1; gx < 4; gx++) {
            const x = Math.round((w * gx) / 4) + 0.5;
            ctx.moveTo(x, 0);
            ctx.lineTo(x, h);
          }
          const midY = Math.round(h * 0.5) + 0.5;
          ctx.moveTo(0, midY);
          ctx.lineTo(w, midY);
          ctx.stroke();

          // Pull real 64-sample audio scope from V8 probes[6..69], a ring: slot 73 says where its oldest is
          const rev = getProbesRevision();
          const rms = engineAlive ? Math.min(1, (liveProbes[5] || 0) * 2.2) : 0;
          if (engineAlive && rev !== lastRev) {
            lastRev = rev;
            const oldest = liveProbes[73] & 63;
            for (let i = 0; i < 64; i++) {
              wave[i] = liveProbes[6 + ((oldest + i) & 63)] || 0;
            }
          } else if (playing && !engineAlive) {
            // Standalone browser preview wave
            const t = now * 0.008;
            for (let i = 0; i < 64; i++) {
              wave[i] =
                Math.sin(t + i * 0.34) * 0.38 +
                Math.sin(t * 2.1 + i * 0.72) * 0.22;
            }
          } else if (!playing) {
            for (let i = 0; i < 64; i++) {
              wave[i] *= 0.86;
            }
          }

          // Compute 16 lightweight DFT spectrum bars from the 64-sample window
          if (mode === "both" || mode === "spectrum") {
            const barW = (w - 8) / 16;
            for (let b = 0; b < 16; b++) {
              const k = b + 1;
              let re = 0;
              let im = 0;
              for (let n = 0; n < 64; n++) {
                const ang = (2 * Math.PI * k * n) / 64;
                re += wave[n] * Math.cos(ang);
                im -= wave[n] * Math.sin(ang);
              }
              const mag = Math.min(1, Math.sqrt(re * re + im * im) / 11);
              bars[b] = Math.max(mag, bars[b] * 0.82);

              const bh = Math.max(2, bars[b] * (h - 8));
              const bx = 4 + b * barW + 1;
              const bw = Math.max(2, barW - 2.5);
              const grad = ctx.createLinearGradient(0, h - bh, 0, h);
              grad.addColorStop(0, "rgba(56, 189, 248, 0.72)");
              grad.addColorStop(1, "rgba(37, 99, 235, 0.16)");
              ctx.fillStyle = grad;
              ctx.fillRect(bx, h - bh - 2, bw, bh);
            }
          }

          // Glowing Waveform trace
          if (mode === "both" || mode === "wave") {
            ctx.save();
            ctx.beginPath();
            for (let i = 0; i < 64; i++) {
              const x = (i / 63) * w;
              const y = h * 0.5 - Math.max(-0.95, Math.min(0.95, wave[i])) * (h * 0.42);
              if (i === 0) ctx.moveTo(x, y);
              else ctx.lineTo(x, y);
            }
            ctx.strokeStyle = playing || rms > 0.01 ? "rgba(125, 211, 252, 0.95)" : "rgba(148, 163, 184, 0.35)";
            ctx.lineWidth = compact ? 1.4 : 1.75;
            if (playing || rms > 0.01) {
              ctx.shadowColor = "rgba(56, 189, 248, 0.7)";
              ctx.shadowBlur = 7;
            }
            ctx.stroke();
            ctx.restore();
          }
        }
      }
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, engineAlive, compact, mode, height]);

  return (
    <div className={`oled-scope-frame${compact ? " compact" : ""}`} style={{ height }}>
      <canvas ref={canvasRef} className="oled-scope-canvas" />
    </div>
  );
}
