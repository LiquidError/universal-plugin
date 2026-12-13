// Both labels share one grid cell, so the button keeps the wider one's width and the
// strip doesn't shift when playback starts or stops.
export function SwapLabel({ on, onText, offText }: { on: boolean; onText: string; offText: string }) {
  return (
    <span className="swap-label">
      <span className={on ? "" : "swap-off"}>{onText}</span>
      <span className={on ? "swap-off" : ""}>{offText}</span>
    </span>
  );
}
