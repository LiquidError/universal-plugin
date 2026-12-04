// @uprender: --blocks 20 --expect-decl 0:Cutoff:40:12000:800 --expect-decl 1:Resonance:0:1:0.3 --expect-decl 2:Mode:0:2:1 --expect-rms 0:0.0666:0.0667
// Declarations reach the host with the right slots, names, ranges and defaults;
// values start at the defaults. Output = cutoff.value / 12000 = 800/12000 = 0.0667
// (the smoothed value starts at the target, so no glide from zero).
const cutoff = param("Cutoff",    { min: 40, max: 12000, default: 800, unit: "Hz", curve: "log" });
const reso   = param("Resonance", { min: 0,  max: 1,     default: 0.3 });
const mode   = param("Mode",      { choices: ["LP", "HP", "BP"], default: "HP" });

function init() {
  if (cutoff.index !== 0 || reso.index !== 1 || mode.index !== 2) throw new Error("slot order");
  if (mode.label !== "HP") throw new Error("choice default label, got " + mode.label);
  if (Math.abs(cutoff.normalized - Math.log(20) / Math.log(300)) > 1e-6) throw new Error("log normalized");
}

function process(inputs, outputs) {
  outputs[0] = cutoff.value / 12000;
}
