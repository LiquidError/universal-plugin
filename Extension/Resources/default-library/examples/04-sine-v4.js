// Sine wave v4: custom UI — sine wave v3 with an XY pad, written entirely in this file.
//
// The audio half is sine wave v3. The UI half is ui(root): it runs in the
// plug-in window (same file, a separate realm), adds the knobs and the scope,
// builds an SVG pad, and talks to the audio through the param() handles:
//   • reading .value gives the host's value
//   • assigning it sets the host's parameter
//     (Logic records that as automation)
// Drag the dot: x is the frequency, y the gain.

const freq = param("Frequency", { min: 20, max: 2000, default: 220, unit: "Hz", curve: "log" });
const gain = param("Gain", { min: 0, max: 1, default: 0.15 });

const sound = freq.sine().mul(gain).oscilloscope();

function process(inputs, outputs) {
  outputs[0] = outputs[1] = sound.value;
}

function ui(root) {
  addKnobStrip(root);
  addScopes(root);
  const W = 220, H = 160, R = 8;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", W); svg.setAttribute("height", H);
  svg.style.cssText = "background: var(--panel); border: 1px solid var(--line); border-radius: 12px; cursor: crosshair";
  const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  ring.setAttribute("fill", "var(--accent)"); ring.setAttribute("opacity", "0.25");
  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("r", R); dot.setAttribute("fill", "var(--accent)");
  const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
  label.setAttribute("x", 8); label.setAttribute("y", H - 8); label.setAttribute("fill", "var(--ink-3)"); label.setAttribute("font-size", "11");
  svg.append(ring, dot, label);
  root.appendChild(svg);

  // pad position ↔ parameter values (x on a log scale, like the knob)
  const toX = () => R + (W - 2 * R) * Math.log(freq.value / freq.min) / Math.log(freq.max / freq.min);
  const toY = () => H - R - (H - 2 * R) * gain.value / gain.max;
  let dragging = false;
  const place = (e) => {
    const box = svg.getBoundingClientRect();
    const nx = clamp((e.clientX - box.left - R) / (W - 2 * R), 0, 1);
    const ny = clamp(1 - (e.clientY - box.top - R) / (H - 2 * R), 0, 1);
    freq.value = freq.min * Math.pow(freq.max / freq.min, nx);
    gain.value = gain.max * ny;
  };
  svg.addEventListener("pointerdown", (e) => { dragging = true; svg.setPointerCapture(e.pointerId); place(e); });
  svg.addEventListener("pointermove", (e) => { if (dragging) place(e); });
  svg.addEventListener("pointerup", () => { dragging = false; });

  onFrame(() => {                                  // before every repaint
    const x = toX(), y = toY();
    dot.setAttribute("cx", x); dot.setAttribute("cy", y);
    ring.setAttribute("cx", x); ring.setAttribute("cy", y);
    ring.setAttribute("r", R + 20 * gain.value);
    label.textContent = Math.round(freq.value) + " Hz · gain " + gain.value.toFixed(2);
  });
}
