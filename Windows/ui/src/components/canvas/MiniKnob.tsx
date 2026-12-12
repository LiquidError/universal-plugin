import { HardwareKnob } from "../HardwareKnob";

interface MiniKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue?: number;
  step?: number;
  unit?: string;
  scale?: "ticks" | "arc" | "spectrum";
  bipolar?: boolean;
  format?: (v: number) => string;
  onChange: (v: number) => void;
}

export function MiniKnob({
  label,
  value,
  min,
  max,
  defaultValue,
  step = 1,
  unit = "",
  scale = "ticks",
  bipolar = false,
  format,
  onChange,
}: MiniKnobProps) {
  const readout = format
    ? format(value)
    : `${step >= 1 ? Math.round(value) : value.toFixed(1)}${unit}`;

  return (
    <HardwareKnob
      className="cnode-knob"
      size="sm"
      scale={scale}
      bipolar={bipolar}
      label={label}
      readout={readout}
      aria-label={label}
      value={value}
      min={min}
      max={max}
      defaultValue={defaultValue ?? Math.round((min + max) / 2)}
      step={step}
      onValueChange={(next) => {
        const clamped = Math.max(min, Math.min(max, next));
        onChange(step >= 1 ? Math.round(clamped) : Number(clamped.toFixed(2)));
      }}
    />
  );
}
