import {
  bindDrag,
  createChange,
  definePrimitive,
  dragThreshold,
  type ChangeDetails,
} from "@ui-sdk/core";
import { clamp, stepFromKey } from "@ui-sdk/core/number";

export type KnobChangeReason = "drag" | "step-key" | "double-click" | "imperative";

export interface KnobOptions {
  value?: number;
  defaultValue?: number;
  onValueChange?: (value: number, details: ChangeDetails<KnobChangeReason>) => void;
  onDragStart?: () => void;
  onDragEnd?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  center?: number;
  curve?: "linear" | "log";
  disabled?: boolean;
}

const PIXELS_PER_TURN = 180;

function toFrac(val: number, min: number, max: number, curve: "linear" | "log"): number {
  const c = clamp(val, min, max);
  if (max <= min) return 0;
  if (curve === "log" && min > 0 && max > min) {
    return clamp(Math.log(c / min) / Math.log(max / min), 0, 1);
  }
  return clamp((c - min) / (max - min), 0, 1);
}

function fromFrac(frac: number, min: number, max: number, step: number, curve: "linear" | "log"): number {
  const t = clamp(frac, 0, 1);
  let v =
    curve === "log" && min > 0 && max > min
      ? min * Math.pow(max / min, t)
      : min + t * (max - min);
  if (step > 0) {
    v = Math.round(v / step) * step;
  }
  return clamp(v, min, max);
}

function rangeOf(options: KnobOptions) {
  const min = options.min ?? 0;
  const max = options.max ?? 1;
  const step = options.step ?? 0;
  const curve: "linear" | "log" = options.curve === "log" ? "log" : "linear";
  return { min, max, step, curve };
}

export const knob = definePrimitive({
  name: "knob",
  options: {
    value: "number",
    defaultValue: "number",
    onValueChange: "callback",
    onDragStart: "callback",
    onDragEnd: "callback",
    min: "number",
    max: "number",
    step: "number",
    center: "number",
    curve: "string",
    disabled: "boolean",
  },
  controlled: ["value"],
  state: (options: KnobOptions) => {
    const r = rangeOf(options);
    return {
      value: options.value ?? options.defaultValue ?? options.center ?? r.min,
      min: r.min,
      max: r.max,
      step: r.step,
      curve: r.curve,
      center: options.center ?? r.min,
      disabled: options.disabled ?? false,
      dragging: false,
    };
  },
  sync: (options) => {
    const r = rangeOf(options);
    return {
      min: r.min,
      max: r.max,
      step: r.step,
      curve: r.curve,
      center: options.center ?? r.min,
      disabled: options.disabled ?? false,
      ...(options.value === undefined ? {} : { value: options.value }),
    };
  },
  api: (context) => {
    const change = createChange(context);
    let stop: (() => void) | undefined;
    let frac = 0;
    context.onDestroy(() => stop?.());

    const commitVal = (value: number, details: { reason: KnobChangeReason; event?: Event }) => {
      const r = rangeOf(context.options());
      const v = r.step > 0 ? clamp(Math.round(value / r.step) * r.step, r.min, r.max) : clamp(value, r.min, r.max);
      return change("value", v, details);
    };

    return {
      setValue: (value: number) => commitVal(value, { reason: "imperative" }),
      reset: (event?: Event) => commitVal(context.store.get().center, { reason: "double-click", event }),
      keydown(event: KeyboardEvent) {
        if (context.store.get().disabled) return;
        const move = stepFromKey(event);
        if (!move) return;
        event.preventDefault();
        const s = context.store.get();
        const curF = toFrac(s.value, s.min, s.max, s.curve);
        const nextF =
          move.bound === "min"
            ? 0
            : move.bound === "max"
            ? 1
            : clamp(
                curF + move.direction * (move.size === "large" ? 0.1 : move.size === "small" ? 0.005 : 0.02),
                0,
                1
              );
        let next = fromFrac(nextF, s.min, s.max, s.step, s.curve);
        // A press always moves a stepped knob, also where its steps are far apart
        if (!move.bound && s.step > 0 && Math.abs(next - s.value) < s.step / 2) next = s.value + move.direction * s.step;
        commitVal(next, { reason: "step-key", event });
      },
      pointerdown(event: PointerEvent, el: HTMLElement) {
        if (event.button !== 0 || context.store.get().disabled) return;
        event.preventDefault();
        el.focus();
        stop?.();
        const s0 = context.store.get();
        frac = toFrac(s0.value, s0.min, s0.max, s0.curve);
        let last = { x: event.clientX, y: event.clientY };
        stop = bindDrag(el, event, {
          threshold: dragThreshold,
          onStart: () => {
            context.store.set({ dragging: true });
            context.options().onDragStart?.();
          },
          onMove: ({ x, y, event: move }) => {
            const r = rangeOf(context.options());
            const fine = move.shiftKey ? 0.2 : 1;
            const travel = (x - last.x) * 0.4 - (y - last.y);
            last = { x, y };
            frac = clamp(frac + (travel / PIXELS_PER_TURN) * fine, 0, 1);
            const nextVal = fromFrac(frac, r.min, r.max, r.step, r.curve);
            commitVal(nextVal, { reason: "drag", event: move });
          },
          onEnd: () => {
            context.store.set({ dragging: false });
            context.options().onDragEnd?.(context.store.get().value);
          },
        });
      },
    };
  },
  slots: (slot) => ({
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    root: slot<{}, { value: number; fraction: number; centerFraction: number; dragging: boolean }>({
      role: "slider",
      focus: "tab-stop",
      keys: [
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "PageUp",
        "PageDown",
        "Home",
        "End",
      ],
      state: (state) => ({
        value: state.value,
        fraction: toFrac(state.value, state.min, state.max, state.curve),
        centerFraction: toFrac(state.center, state.min, state.max, state.curve),
        dragging: state.dragging,
      }),
      attrs: (state) => ({
        tabindex: state.disabled ? "-1" : "0",
        "aria-valuenow": String(Number(state.value.toFixed(4))),
        "aria-valuemin": String(state.min),
        "aria-valuemax": String(state.max),
        "aria-disabled": state.disabled ? "true" : undefined,
        "data-dragging": state.dragging ? "" : undefined,
        "data-at-center": Math.abs(state.value - state.center) < 1e-6 ? "" : undefined,
      }),
      on: {
        keydown: (event, { api }) => api.keydown(event as KeyboardEvent),
        pointerdown: (event, { api, el }) => el && api.pointerdown(event as PointerEvent, el),
        dblclick: (event, { api }) => api.reset(event),
      },
    }),
  }),
  agent: { actions: ["setValue", "reset"] },
});
