import type { CSSProperties, ReactNode } from "react";
import { createParts } from "@ui-sdk/react/primitive";
import { knob, type KnobOptions } from "../primitives/knob";

const { Root: KnobRoot } = createParts(knob, { root: "div" });

export interface HardwareKnobProps extends KnobOptions {
  label?: ReactNode;
  readout?: ReactNode;
  badge?: string;
  "aria-label": string;
  size?: "sm" | "md" | "lg";
  scale?: "ticks" | "arc" | "spectrum" | "none";
  bipolar?: boolean;
  className?: string;
}

export function HardwareKnob({
  label,
  readout,
  badge,
  size = "md",
  scale = "ticks",
  bipolar = false,
  className,
  ...options
}: HardwareKnobProps) {
  return (
    <div className={["knob-field", className].filter(Boolean).join(" ")} data-size={size}>
      <div className="knob-label-row">
        {badge ? <span className="encoder-tag">{badge}</span> : null}
        {label ? <span className="print knob-title-print">{label}</span> : null}
      </div>
      <KnobRoot
        {...options}
        center={options.center ?? options.defaultValue} // a double-click goes back to it
        className="knob"
        data-scale={scale}
        style={({ fraction, centerFraction }) => {
          const start = bipolar ? Math.min(fraction, centerFraction) : 0;
          const end = bipolar ? Math.max(fraction, centerFraction) : fraction;
          return {
            "--knob-angle": `${-135 + fraction * 270}deg`,
            "--lit-start": `${start * 270}deg`,
            "--lit-end": `${end * 270}deg`,
          } as CSSProperties;
        }}
      >
        <span className="knob-scale" aria-hidden="true" />
        <span className="knob-body" aria-hidden="true">
          <span className="knob-cap" />
        </span>
        {scale === "spectrum" ? <span className="knob-marker" aria-hidden="true" /> : null}
      </KnobRoot>
      {readout ? <span className="knob-lcd">{readout}</span> : null}
    </div>
  );
}
