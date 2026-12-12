interface CycleRingProps {
  cycle: number; // 0-based
  totalCycles: number;
  phase: number; // 0..1 within current cycle
  playing: boolean;
  size?: number;
  showLabel?: boolean;
}

export function CycleRing({
  cycle,
  totalCycles,
  phase,
  playing,
  size = 24,
  showLabel = false,
}: CycleRingProps) {
  const r = (size - 4) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const circ = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, phase));
  const offset = circ * (1 - (playing ? clamped : 0));

  return (
    <span className="cycle-ring-wrap" title={`Cycle ${cycle + 1} of ${totalCycles}`}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className={`cycle-ring-svg${playing ? " playing" : ""}`}
        aria-hidden="true"
      >
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="2.4"
        />
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={playing ? "#38bdf8" : "rgba(255,255,255,0.28)"}
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          transform={`rotate(-90 ${cx} ${cy})`}
        />
        <text
          x={cx}
          y={cy + 3.5}
          textAnchor="middle"
          fontSize={size <= 24 ? "8.5" : "10"}
          fontFamily="var(--font-mono)"
          fill={playing ? "#f8fafc" : "#94a3b8"}
          fontWeight="600"
        >
          {cycle + 1}
        </text>
      </svg>
      {showLabel && (
        <span className="cycle-ring-label">
          CYC {cycle + 1}/{totalCycles}
        </span>
      )}
    </span>
  );
}
