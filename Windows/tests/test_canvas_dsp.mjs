// Automated DSP compile + render + JSON roundtrip verification for Universal Studio Sound Canvas.
// Bundles canvasModel.ts + dspCompiler.ts via esbuild (shipped with Vite), compiles default sections
// in both Section Loop and Full Song modes, verifies Canvas JSON roundtrip, and renders in uprender.exe.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "..");
const outDir = path.join(root, "tests", "out");
const uprender = path.join(root, "build", process.platform === "win32" ? "uprender.exe" : "uprender");
fs.mkdirSync(outDir, { recursive: true });

const uiRequire = createRequire(path.join(root, "Windows", "ui", "package.json"));
const esbuild = uiRequire("esbuild");

const bundlePath = path.join(outDir, "canvas-compiler-test-bundle.mjs");
await esbuild.build({
  stdin: {
    contents: `
      export { createDefaultCanvasDoc, createKickMergerDemoDoc, createBlankCanvasDoc, extractCanvasDoc, densityKeeps } from "./Windows/ui/src/canvas/canvasModel.ts";
      export { compileCanvasToDsp } from "./Windows/ui/src/canvas/dspCompiler.ts";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  outfile: bundlePath,
  logLevel: "silent",
});

const mod = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);
const { createDefaultCanvasDoc, createKickMergerDemoDoc, createBlankCanvasDoc, extractCanvasDoc, densityKeeps, compileCanvasToDsp } = mod;

let pass = 0;
let fail = 0;

function check(cond, msg) {
  if (cond) {
    console.log(`PASS  canvas/${msg}`);
    pass++;
  } else {
    console.error(`FAIL  canvas/${msg}`);
    fail++;
  }
}

const doc = createDefaultCanvasDoc();
doc.playing = true;

// 1. Test each default section in Section Loop mode
for (const sec of doc.sections) {
  const secDoc = { ...doc, playMode: "section", selectedSectionId: sec.id, activeTabId: sec.id };
  const code = compileCanvasToDsp(secDoc, "");
  const roundtrip = extractCanvasDoc(code);
  check(
    roundtrip && roundtrip.sections.length === doc.sections.length && roundtrip.selectedSectionId === sec.id,
    `roundtrip-${sec.id}`
  );

  const tmp = path.join(outDir, `canvas-${sec.id}.js`);
  fs.writeFileSync(tmp, code, "utf8");
  try {
    execFileSync(uprender, [tmp, "--blocks", "250", "--expect-rms", "0:0.01:1"], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: root,
    });
    check(true, `render-${sec.id}`);
  } catch (err) {
    const out = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    console.error(`FAIL  canvas/render-${sec.id}\n      ${out.replace(/\r?\n/g, "\n      ")}`);
    fail++;
  }
}

// 2. Full Song mode compiles and makes sound (9 checks the order of the sections)
{
  const songDoc = { ...doc, playMode: "song", playing: true };
  const code = compileCanvasToDsp(songDoc, "");
  const tmp = path.join(outDir, "canvas-full-song.js");
  fs.writeFileSync(tmp, code, "utf8");
  try {
    execFileSync(uprender, [tmp, "--blocks", "400", "--expect-rms", "0:0.01:1"], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: root,
    });
    check(true, "render-full-song");
  } catch (err) {
    const out = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    console.error(`FAIL  canvas/render-full-song\n      ${out.replace(/\r?\n/g, "\n      ")}`);
    fail++;
  }
}

// 3. Test Cycle Kick Lab preset (Kick Lab + Perc / Snare + Cycle Merger + Drive / Dirt + Beat Grid Kick In)
{
  const kickDoc = createKickMergerDemoDoc();
  kickDoc.playing = true;
  const code = compileCanvasToDsp(kickDoc, "");
  const roundtrip = extractCanvasDoc(code);
  check(
    roundtrip && roundtrip.sections.length === 1 && roundtrip.sections[0].nodes.some((n) => n.type === "cycle-merge"),
    "roundtrip-kick-merger-lab"
  );
  const tmp = path.join(outDir, "canvas-kick-merger-lab.js");
  fs.writeFileSync(tmp, code, "utf8");
  try {
    execFileSync(uprender, [tmp, "--blocks", "300", "--expect-rms", "0:0.01:1"], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: root,
    });
    check(true, "render-kick-merger-lab");
  } catch (err) {
    const out = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    console.error(`FAIL  canvas/render-kick-merger-lab\n      ${out.replace(/\r?\n/g, "\n      ")}`);
    fail++;
  }
}

// 4. Test Empty Canvas preset compiles cleanly (silent, zero NaN)
{
  const blankDoc = createBlankCanvasDoc();
  blankDoc.playing = true;
  const code = compileCanvasToDsp(blankDoc, "");
  const tmp = path.join(outDir, "canvas-blank.js");
  fs.writeFileSync(tmp, code, "utf8");
  try {
    execFileSync(uprender, [tmp, "--blocks", "60", "--expect-rms", "0:0:0.0001", "--expect-rms", "1:0:0.0001"], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: root,
    });
    check(true, "render-blank-canvas");
  } catch (err) {
    const out = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    console.error(`FAIL  canvas/render-blank-canvas\n      ${out.replace(/\r?\n/g, "\n      ")}`);
    fail++;
  }
}

// 5. Turning a knob that is also a host parameter (Filter Open, Morph, Beat Density, Echo Space,
//    Level) must be heard while the canvas plays. Each edit is a save and the engine keeps
//    parameter values by name across saves, so the new `default` alone changes nothing.
{
  const storePath = path.join(outDir, "canvas-store-test-bundle.mjs");
  await esbuild.build({
    stdin: {
      contents: `
        export { bindImportedSampleToCanvas, canvasMayReplace, dispatchCanvasCommand, getCanvasDoc, keepPatchInsteadOfCanvas, loadCanvasPreset, replacePatchWithCanvas, saveCurrentCanvasPreset, setCanvasPlaying, syncCanvasFromIncomingCode, useCanvasReplaceQuestion } from "./Windows/ui/src/canvas/canvasStore.ts";
        export { compileCanvasToDsp } from "./Windows/ui/src/canvas/dspCompiler.ts";
        export { createDefaultCanvasDoc } from "./Windows/ui/src/canvas/canvasModel.ts";
        export { loadPatch, loadReplacesOwnPatch } from "./Windows/ui/src/patchLoad.ts";
        export { INSPIRATION_PRESETS } from "./Windows/ui/src/presets/inspiration.ts";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    outfile: storePath,
    logLevel: "silent",
    plugins: [
      {
        name: "stub-bridge",
        setup(b) {
          b.onResolve({ filter: /^\.\.?\/bridge$/ }, () => ({ path: "bridge", namespace: "stub" }));
          b.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              export const liveProbes = (globalThis.__liveProbes = new Float32Array(128));
              export const isEngineAlive = () => globalThis.__engineAlive !== false;
              export const loadedPatch = () => globalThis.__patch;
              export const savePatch = (code) => { globalThis.__saves++; globalThis.__patch.code = code; };
              export const replacePatch = (code) => { globalThis.__replaced.push(globalThis.__patch.code); globalThis.__patch.code = code; return Promise.resolve(globalThis.__accepts !== false); };
              export const loadExample = (name) => globalThis.__loads.push(["example", name]);
              export const linkPatch = (name) => globalThis.__loads.push(["file", name]);
              export const keepPatchThenLoad = (load) => globalThis.__loads.push(["keep first", load.type, load.name]);
              export const setParamValue = (i, v) => globalThis.__sentParams.push([i, v]);
              export const useSyncExternalStore = (subscribe, get) => get();
            `,
          }));
        },
      },
    ],
  });
  globalThis.__sentParams = [];
  globalThis.__patch = { code: "", starterCode: "", shippedCode: "", codeDirty: false, patchFiles: { linked: null }, libraryFiles: { stamp: "" } };
  globalThis.__loads = [];
  globalThis.__replaced = [];
  globalThis.__saves = 0;
  globalThis.window = { setTimeout: () => 0, clearTimeout: () => {} };
  const store = await import(`${pathToFileURL(storePath).href}?t=${Date.now()}`);
  globalThis.__canvasStore = store;

  const load = (sectionId) => {
    const d = { ...store.createDefaultCanvasDoc(), playing: true, selectedSectionId: sectionId, activeTabId: sectionId };
    globalThis.__sentParams = [];
    store.syncCanvasFromIncomingCode((globalThis.__patch.code = store.compileCanvasToDsp(d, "")));
  };
  const turn = (type, param, value) => {
    const d = store.getCanvasDoc();
    const node = d.sections.find((s) => s.id === d.selectedSectionId).nodes.find((n) => n.type === type);
    store.dispatchCanvasCommand({ action: "setNodeParam", nodeId: node.id, param, value });
  };
  const near = (a, b) => Math.abs(a - b) < 1e-6;

  for (const [name, sectionId, type, param, value, index, want] of [
    ["filter-cutoff", "sec-main", "filter", "openness", 10, 0, 0.1],
    ["morph", "sec-main", "morph", "blend", 100, 1, 1],
    ["density", "sec-main", "beat", "density", 30, 2, 0.3],
    ["echo-space", "sec-drop", "echo", "space", 100, 3, 1],
    ["master", "sec-main", "out", "volume", 20, 7, 0.2],
  ]) {
    load(sectionId);
    const before = store.compileCanvasToDsp(store.getCanvasDoc(), "");
    turn(type, param, value);
    const sent = globalThis.__sentParams;
    check(sent.length === 1 && sent[0][0] === index && near(sent[0][1], want), `knob-sends-only-its-param-${name}`);

    // The same two saves in the engine: the live value decides what is playing.
    const a = path.join(outDir, "canvas-knob-a.js");
    const b = path.join(outDir, "canvas-knob-b.js");
    fs.writeFileSync(a, before, "utf8");
    fs.writeFileSync(b, store.compileCanvasToDsp(store.getCanvasDoc(), ""), "utf8");
    const at = sent.flatMap(([i, v]) => ["--param-at", `20:${i}=${v}`]);
    let heard = true;
    try {
      execFileSync(
        uprender,
        [a, "--blocks", "60", "--swap-at", `20:${b}`, ...at, "--expect-value", `${index}:${want - 0.001}:${want + 0.001}`],
        { encoding: "utf8", stdio: "pipe", cwd: root }
      );
    } catch {
      heard = false;
    }
    check(heard, `knob-reaches-engine-${name}`);
  }

  // Selecting another section plays that section's own knobs, not the previous one's.
  load("sec-main");
  store.dispatchCanvasCommand({ action: "selectTab", tabId: "sec-intro" });
  const sent = new Map(globalThis.__sentParams);
  check(near(sent.get(0), 0.34) && near(sent.get(2), 0.46) && near(sent.get(7), 0.82), "section-switch-sends-its-knobs");

  // Loading a project must not overwrite the values the host restored, and an edit that is
  // none of these knobs sends nothing (a hardware-turned value stays).
  load("sec-main");
  check(globalThis.__sentParams.length === 0, "load-sends-nothing");
  turn("bass", "grit", 90);
  check(globalThis.__sentParams.length === 0, "other-knob-sends-nothing");
}

// ---------------------------------------------------------------------------------------------
// What the canvas draws is what plays. These render small hand-wired sections and look at the
// audio. At 125 BPM and 48 kHz a step (sixteenth) is exactly 5760 samples.
// ---------------------------------------------------------------------------------------------
const STEP = 5760;
const steps = (...on) => Array.from({ length: on.some((i) => i > 15) ? 32 : 16 }, (_, i) => (on.includes(i) ? 1 : 0));
const every = (n) => steps(...Array.from({ length: 16 }, (_, i) => i).filter((i) => i % n === 0));
const grid = (params) => ["grid", "beat", { kit: "crisp", density: 100, swing: 0, length: 16, kick: steps(), snare: steps(), hat: steps(), ...params }];
const OUT = ["out", "out", { volume: 80 }];

// wires: "a.port > b.port", a pulse cable when the source port is `pulse`
const section = (id, nodes, wires, more = {}) => ({
  id, name: id, cycles: 4, vibe: "Dark Minor", mapX: 0, mapY: 0,
  nodes: nodes.map(([nid, type, params]) => ({ id: nid, type, title: nid, x: 0, y: 0, w: 200, params })),
  wires: wires.map((w, i) => {
    const [from, to] = w.split(" > ").map((s) => s.split("."));
    return { id: `w${i}`, fromNode: from[0], fromPort: from[1], toNode: to[0], toPort: to[1], kind: from[1] === "pulse" ? "pulse" : "audio" };
  }),
  ...more,
});
const canvas = (sections, more = {}) => ({
  version: 1, wiring: 2, bpm: 125, playing: true, playMode: "section",
  activeTabId: sections[0].id, selectedSectionId: sections[0].id, sections, ...more,
});

// The left channel of a render, or null if the patch failed.
function render(d, { cycles = 1, args = [] } = {}) {
  const js = path.join(outDir, "canvas-graph.js");
  const wav = path.join(outDir, "canvas-graph.wav");
  fs.writeFileSync(js, typeof d === "string" ? d : compileCanvasToDsp(d, ""), "utf8");
  const blocks = Math.ceil((cycles * 16 * STEP) / 480);
  fs.rmSync(wav, { force: true }); // never read the last render's
  try {
    execFileSync(uprender, [js, "--frames", "480", "--blocks", String(blocks), "--in", "0", "--wav", wav, "--quiet", ...args], { encoding: "utf8", stdio: "pipe", cwd: root });
  } catch {
    return null;
  }
  const b = fs.readFileSync(wav);
  const at = b.indexOf("data") + 8;
  if (b.length - at !== blocks * 480 * 8) throw new Error(`uprender wrote ${b.length - at} bytes of audio for ${blocks} blocks`);
  return Float32Array.from({ length: (b.length - at) >> 3 }, (_, i) => b.readFloatLE(at + i * 8));
}
const near = (a, b) => Math.abs(a - b) < 1e-6;
const loud = (x, from, to) => {
  let sum = 0;
  for (let i = Math.max(0, Math.round(from)); i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / (to - from));
};
// The steps (counted from the start) on which something new sounds.
function hits(x) {
  const on = [];
  for (let s = 0; s * STEP < x.length; s++) {
    const t = s * STEP;
    if (loud(x, t, t + 480) > 0.004 + 1.5 * (t ? loud(x, t - 480, t) : 0)) on.push(s);
  }
  return on;
}
const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
const isSteps = (x, want) => {
  const got = x && hits(x);
  if (String(got) === String(want)) return true;
  console.error(`      steps ${got} instead of ${want}`);
  return false;
};

// 6. Beat Grid: swing and 32 steps
{
  const beat = (params, cycles) => render(canvas([section("s", [grid(params), OUT], ["grid.audio > out.main1"])]), { cycles });
  const onset = (x, from) => x.findIndex((v, i) => i >= from && Math.abs(v) > 0.02) / STEP;
  const straight = beat({ hat: every(1) });
  const swung = beat({ hat: every(1), swing: 60 });
  check(Math.abs(onset(straight, STEP * 0.9) - 1) < 0.005, "swing-0-is-straight");
  check(Math.abs(onset(swung, STEP * 0.9) - 1.24) < 0.005, "swing-delays-the-off-beats");
  check(Math.abs(onset(swung, STEP * 1.9) - 2) < 0.005, "swing-keeps-the-beats");
  check(isSteps(beat({ length: 32, hat: steps(2, 20) }, 4), [2, 20, 34, 52]), "32-steps-span-two-cycles");
  check(isSteps(beat({ length: 32, hat: steps(2) }, 2), [2, 18]), "32-steps-with-16-written-repeat");
  check(isSteps(beat({ length: 16, hat: steps(2, 20) }, 2), [2, 18]), "16-steps-ignore-the-second-page");

  // The steps the canvas draws dimmed are the ones Density leaves out.
  const drawn = (lane) => Array.from({ length: 16 }, (_, i) => i).filter((i) => densityKeeps(lane, i, 0.4));
  for (const lane of ["kick", "snare", "hat"]) {
    check(drawn(lane).length < 10 && isSteps(beat({ density: 40, [lane]: every(1) }), drawn(lane)), `density-drops-the-dimmed-${lane}-steps`);
  }
}

// 7. Orange cables: a block plays its Beat Grid's steps, and keeps its own rhythm without one
{
  const play = (type, params, g, wired, cycles) =>
    render(canvas([section("s", [grid(g), ["x", type, params], OUT], [...(wired ? ["grid.pulse > x.pulse"] : []), "x.audio > out.main1"])]), { cycles });
  const g = { kick: steps(0, 6), snare: steps(3, 10) };
  const kick = { style: "808", pitch: 60, decay: 10, punch: 60 };
  const perc = { style: "rim", snap: 50, tone: 60, decay: 10 };
  check(isSteps(play("kick", kick, g, true), [0, 6]), "pulse-kick-plays-the-grid");
  check(isSteps(play("kick", kick, g, false), [0, 4, 8, 12]), "no-pulse-kick-four-to-the-floor");
  check(isSteps(play("snare", perc, g, true), [3, 10]), "pulse-perc-plays-the-grid");
  check(isSteps(play("snare", perc, g, false), [4, 12, 14]), "no-pulse-perc-own-rhythm");

  // The bass and the arp leave out the steps where the grid is silent.
  const bass = { grit: 40, octave: "Low" }, arp = { motion: 80, bite: 50 };
  const rests = (x, from, to) => loud(x, from * STEP, to * STEP);
  const b1 = play("bass", bass, { kick: steps(0) }, true), b0 = play("bass", bass, { kick: steps(0) }, false);
  check(rests(b1, 12, 16) < 0.02 * rests(b0, 12, 16) + 0.004, "pulse-bass-rests-with-the-grid");
  const a1 = play("lead", arp, { hat: steps(0, 5) }, true), a0 = play("lead", arp, { hat: steps(0, 5) }, false);
  check(rests(a1, 10, 16) < 0.02 && rests(a0, 10, 16) > 0.03 && rests(a1, 5, 6) > 0.03, "pulse-arp-rests-with-the-grid");
  const late = play("lead", arp, { hat: steps(5), swing: 60 }, true);
  check(Math.abs(late.findIndex((v) => Math.abs(v) > 0.005) / STEP - 5.24) < 0.02, "pulse-carries-the-swing");
  check(isSteps(play("kick", kick, { length: 32, kick: steps(0, 20) }, true, 2), [0, 20]), "pulse-carries-32-steps");
}

// 8. Cyan cables: an effect changes what is wired into it, and nothing else
{
  const g = grid({ kick: every(4), hat: every(2) });
  const bass = ["bass", "bass", { grit: 40, octave: "Low" }];
  const drive = ["fx", "drive", { drive: 90, crush: 40 }];
  const play = (nodes, wires, cycles) => render(canvas([section("s", [...nodes, OUT], wires)]), { cycles });

  const dry = play([g], ["grid.audio > out.main1"]);
  const loose = play([g, drive], ["grid.audio > out.main1", "fx.out > out.main2"]);
  const driven = play([g, drive], ["grid.audio > fx.inA", "fx.out > out.main1"]);
  check(same(dry, loose), "effect-with-nothing-wired-in-changes-nothing");
  check(dry && driven && !same(dry, driven), "effect-changes-what-is-wired-in");

  // A shut filter on the bass leaves the hats bright.
  const shut = ["fx", "filter", { openness: 5, resonance: 0, curve: "steady", autoSweep: false }];
  const hats = grid({ hat: every(2) });
  const open = play([hats], ["grid.audio > out.main1"]);
  const beside = play([hats, bass, shut], ["grid.audio > out.main1", "bass.audio > fx.inA", "fx.out > out.main2"]);
  const through = play([hats, shut], ["grid.audio > fx.inA", "fx.out > out.main1"]);
  const top = (x) => { let s = 0; for (let i = 1; i < x.length; i++) s += (x[i] - x[i - 1]) ** 2; return Math.sqrt(s / x.length); };
  check(top(through) < 0.2 * top(open), "filter-dulls-what-goes-through-it");
  check(top(beside) > 0.9 * top(open), "filter-leaves-the-rest-alone");

  // Any number of the same block
  const twin = ["b2", "bass", bass[2]];
  const one = play([bass], ["bass.audio > out.main1"]);
  const two = play([bass, twin], ["bass.audio > out.main1", "b2.audio > out.main2"]);
  check(loud(two, 0, two.length) > 1.7 * loud(one, 0, one.length), "two-blocks-of-a-type-both-play");

  // Order matters: drive after a shut filter puts some of the high end back, drive before it does not
  const ab = play([hats, drive, ["f", "filter", shut[2]]], ["grid.audio > fx.inA", "fx.out > f.inA", "f.out > out.main1"]);
  const ba = play([hats, drive, ["f", "filter", shut[2]]], ["grid.audio > f.inA", "f.out > fx.inA", "fx.out > out.main1"]);
  const tone = (x) => top(x) / loud(x, 0, x.length);
  check(ab && ba && tone(ba) > 3 * tone(ab), "effects-run-in-cable-order");

  // Kick In replaces the grid's own kick
  const kick = ["k", "kick", { style: "808", pitch: 60, decay: 10, punch: 60 }];
  const kicks = grid({ kick: steps(2, 10) });
  check(isSteps(play([kicks, kick], ["k.audio > grid.kickIn", "grid.audio > out.main1"]), [0, 4, 8, 12]), "kick-in-replaces-the-grids-kick");

  // A Splice the grid's drums run through adds a fill to the last beat of every second cycle
  const splice = ["fx", "splice", { everyCycles: 2, glitch: 0 }];
  check(isSteps(play([grid({ kick: steps(0) }), splice], ["grid.audio > fx.inA", "fx.out > out.main1"], 4),
    [0, 16, 28, 29, 30, 31, 32, 48, 60, 61, 62, 63]), "splice-adds-fills");

  // Morph and Merger work on their inputs, whatever is wired into them
  const merge = (mode) => ["m", "cycle-merge", { mode, balance: 50 }];
  const alt = play([hats, kick, merge("alt-cyc")], ["k.audio > m.inA", "grid.audio > m.inB", "m.out > out.main1"], 2);
  check(isSteps(alt, [0, 4, 8, 12, 16, 18, 20, 22, 24, 26, 28, 30]), "merger-alternates-its-two-inputs");

  // A loop in an old document plays without it instead of hanging
  const loop = play([g, drive, ["f", "filter", shut[2]]], ["grid.audio > fx.inA", "fx.out > f.inA", "f.out > fx.inA", "fx.out > out.main1"]);
  check(loop && loop.every(Number.isFinite) && loud(loop, 0, loop.length) > 0.01, "a-cable-loop-still-plays");

  // An echo does not bring back what it held when its section last played
  const wet = section("a", [grid({ hat: steps(8) }), ["e", "echo", { space: 90, division: "1/4" }], OUT], ["grid.audio > e.inA", "e.out > out.main1"], { cycles: 1 });
  const dull = section("b", [grid({ hat: steps(0) }), OUT], ["grid.audio > out.main1"], { cycles: 1 });
  const back = render(canvas([wet, dull], { playMode: "song" }), { cycles: 3 });
  check(loud(back, 12 * STEP, 13 * STEP) > 0.003 && loud(back, 32 * STEP, 40 * STEP) < 1e-4 && loud(back, 44 * STEP, 45 * STEP) > 0.003, "echo-forgets-between-visits");

  // MIDI notes on top: velocity is 0..127
  const quiet = canvas([section("s", [OUT], [])]);
  const peak = (velocity) => render(quiet, { args: ["--midi", `0:903c${velocity}`] }).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  check(peak("7f") < 0.35 && peak("7f") > 0.1 && peak("20") < 0.7 * peak("7f"), "midi-notes-follow-velocity");

  // Deleting one of two echoes: the other keeps what it holds, though it is the first one now.
  const echoes = (more) => canvas([section("s", [grid({ hat: steps(0) }), ...more, ["e2", "echo", { space: 90, division: "1/4" }], OUT],
    [...more.map(([id]) => `${id}.out > out.main1`), "grid.audio > e2.inA", "e2.out > out.main1"])]);
  const alone = path.join(outDir, "canvas-graph-alone.js");
  fs.writeFileSync(alone, compileCanvasToDsp(echoes([]), ""), "utf8");
  const kept = render(echoes([["e1", "echo", { space: 90, division: "1/4" }]]), { cycles: 1, args: ["--swap-at", `24:${alone}`] });
  check(same(kept, render(echoes([]), { cycles: 1 })) && loud(kept, 4 * STEP, 5 * STEP) > 0.003, "a-block-keeps-its-sound-when-another-is-deleted");

  // The same with a section before the one that plays, which has an echo with the same key.
  const idle = section("idle", [grid({ hat: steps(0) }), ["x", "echo", { space: 90, division: "1/4" }], OUT], ["grid.audio > x.inA", "x.out > out.main1"]);
  const behind = (d) => ({ ...d, sections: [idle, ...d.sections], activeTabId: "s", selectedSectionId: "s" });
  fs.writeFileSync(alone, compileCanvasToDsp(behind(echoes([])), ""), "utf8");
  const keptBehind = render(behind(echoes([["e1", "echo", { space: 90, division: "1/4" }]])), { cycles: 1, args: ["--swap-at", `24:${alone}`] });
  check(same(keptBehind, render(behind(echoes([])), { cycles: 1 })) && loud(keptBehind, 4 * STEP, 5 * STEP) > 0.003, "the-section-that-plays-gets-its-sound-first");

  // And when the edit comes right after the song moved on: bar 2 starts on a block's last sample.
  // k1 follows a grid without kicks, so only k2 has just been hit.
  const kicks808 = (...ids) => ids.map((id) => [id, "kick", { style: "808", pitch: 60, decay: 10, punch: 60 }]);
  const moved = (...ids) => canvas([
    section("a", [grid({ kick: steps(0) }), ...kicks808("ka"), OUT], ["grid.pulse > ka.pulse", "ka.audio > out.main1"], { cycles: 1 }),
    section("b", [grid({}), ...kicks808(...ids), OUT], [...(ids.length > 1 ? ["grid.pulse > k1.pulse", "k1.audio > out.main1"] : []), "k2.audio > out.main1"], { cycles: 1 }),
  ], { playMode: "song", followHost: true });
  fs.writeFileSync(alone, compileCanvasToDsp(moved("k2"), ""), "utf8");
  const bar2 = ["--transport", "0:1:125:0.00006"];
  const keptSong = render(moved("k1", "k2"), { cycles: 2, args: [...bar2, "--swap-at", `192:${alone}`] });
  check(same(keptSong, render(moved("k2"), { cycles: 2, args: bar2 })) && loud(keptSong, 16 * STEP, 17 * STEP) > 0.05, "the-section-the-song-just-reached-gets-its-sound-first");

  // A canvas that has been playing since before blocks had owners: its state has none.
  const older = path.join(outDir, "canvas-graph-older.js");
  fs.writeFileSync(older, compileCanvasToDsp(echoes([]), "").replace("function init() {", "function init() {\n  delete state.owners;"), "utf8");
  check(same(render(echoes([]), { cycles: 1 }), render(echoes([]), { cycles: 1, args: ["--swap-at", `24:${older}`] })), "a-canvas-from-an-earlier-version-plays-on");

  // Saving in the middle of a step neither repeats nor drops a hit
  const steady = canvas([section("s", [grid({ hat: every(1), swing: 30, kick: every(4) }), bass, ["e", "echo", { space: 60, division: "1/8d" }], OUT],
    ["grid.pulse > bass.pulse", "grid.audio > e.inA", "bass.audio > e.inA", "e.out > out.main1"])]);
  const copy = path.join(outDir, "canvas-graph-save.js");
  fs.writeFileSync(copy, `${compileCanvasToDsp(steady, "")}\n// saved\n`, "utf8");
  const whole = render(steady, { cycles: 2 });
  check(same(whole, render(steady, { cycles: 2, args: ["--swap-at", `31:${copy}`, "--swap-at", `160:${copy}`] })), "saving-while-playing-is-seamless");
}

// 9. Follow Live: tempo, place, play and stop come from the DAW
{
  const song = (more) => canvas([
    section("a", [grid({ hat: steps(0) }), OUT], ["grid.audio > out.main1"], { cycles: 1 }),
    section("b", [grid({ hat: steps(4) }), OUT], ["grid.audio > out.main1"], { cycles: 2 }),
  ], { followHost: true, ...more });
  const daw = (...at) => at.flatMap((t) => ["--transport", t]);
  const silent = (x, from = 0, to = x.length) => loud(x, from, to) < 1e-4;

  check(silent(render(song(), { args: daw("0:0:125:0") })), "follow-opens-silent");
  check(isSteps(render(song({ playing: false }), { cycles: 2, args: daw("0:1:125:0") }), [0, 16]), "follow-plays-with-the-daw");
  check(isSteps(render(song({ playing: false, bpm: 90 }), { cycles: 2, args: daw("0:1:125:0") }), [0, 16]), "follow-uses-the-daws-tempo");
  check(isSteps(render(song({ playing: false }), { cycles: 1, args: daw("0:1:125:3") }), [4]), "follow-starts-where-the-daw-is");
  check(isSteps(render(song({ playing: false, playMode: "song" }), { cycles: 4, args: daw("0:1:125:0") }), [0, 20, 36, 48]), "follow-full-song-from-bar-1");
  check(isSteps(render(song({ playing: false, playMode: "song" }), { cycles: 1, args: daw("0:1:125:8") }), [4]), "follow-full-song-from-the-middle");
  check(isSteps(render(song({ playing: false }), { cycles: 2, args: daw("0:1:125:0", "96:1:125:0") }), [0, 8, 24]), "follow-jumps-with-the-daw");

  const stopped = render(song({ playing: true }), { cycles: 3, args: daw("0:1:125:0", "204:0:125:4.25") });
  check(String(hits(stopped).slice(0, 2)) === "0,16" && silent(stopped, 24 * STEP), "daw-stop-silences-the-canvas");
  const pressed = render(song({ playing: false }), { cycles: 3, args: [...daw("0:0:125:0", "96:1:125:0", "300:0:125:4.25"), "--param-at", "10:5=1"] });
  check(loud(pressed, STEP, 2 * STEP) > 0.001 && silent(pressed, 32 * STEP), "daw-stop-silences-a-canvas-played-by-hand");
  // Stopped 24 ms into a snare: the rest of it is not heard at the next start
  const snare = canvas([section("s", [grid({ snare: steps(0) }), OUT], ["grid.audio > out.main1"])], { followHost: true, playing: false });
  const cut = render(snare, { cycles: 2, args: daw("0:1:125:0", "3:0:125:0.06", "96:1:125:1") });
  check(loud(cut, 0, 1440) > 0.05 && silent(cut, 8 * STEP, 19 * STEP), "a-stop-cuts-notes-off-for-good");
  // Live's loop ends in the middle of a block: its first step plays once
  const bar = canvas([section("s", [grid({ kick: steps(0) }), OUT], ["grid.audio > out.main1"])], { followHost: true, playing: false });
  const straight = render(bar, { cycles: 2, args: daw("0:1:125:0.01") });
  check(loud(straight, 16 * STEP, 17 * STEP) > 0.05 && same(straight, render(bar, { cycles: 2, args: daw("0:1:125:0.01:0:4") })), "follow-loops-inside-a-block");
  const again = render(song({ playing: true }), { cycles: 3, args: [...daw("0:1:125:0", "100:0:125:2"), "--param-at", "200:5=0", "--param-at", "300:5=1"] });
  check(silent(again, 12 * STEP, 24 * STEP) && loud(again, 24 * STEP, again.length) > 0.001, "play-after-daw-stop-plays");
  // Live's position can step back a hair across a step that has just played
  const hat1 = (...at) => render(canvas([section("s", [grid({ hat: steps(1) }), OUT], ["grid.audio > out.main1"])], { followHost: true, playing: false }), { args: daw(...at) });
  const smooth = hat1("0:1:125:0", "12:1:125:0.2505");
  check(isSteps(smooth, [1]) && same(smooth, hat1("0:1:125:0", "12:1:125:0.2505", "13:1:125:0.2495")), "follow-plays-a-step-once");
  const midway = render(canvas([section("s", [grid({ hat: steps(0, 3) }), OUT], ["grid.audio > out.main1"])], { followHost: true, playing: false }), { args: daw("0:1:125:0.2") });
  check(silent(midway, 0, 2.1 * STEP) && loud(midway, 2.2 * STEP, 2.4 * STEP) > 0.004, "follow-waits-for-the-next-step");
  check(isSteps(render(song({ followHost: false }), { cycles: 2, args: daw("0:0:60:0") }), [0, 16]), "without-follow-the-daw-is-ignored");
  check(!!render(song({ bpm: 90 }), { args: [...daw("0:0:125:0"), "--param-at", "10:5=0", "--param-at", "20:5=1", "--expect-probe", "70:1:1", "--expect-probe", "71:125:125"] }), "play-while-live-is-stopped-uses-its-tempo");
  check(!!render(song({ playing: false }), { args: [...daw("0:1:99:0"), "--expect-probe", "70:1:1", "--expect-probe", "71:99:99", "--expect-probe", "72:1:1"] }), "the-page-sees-the-daws-state");
  // Full Song switched on 0.23 of a step into bar 2, which is section b
  check(!!render(song({ playing: false }), { args: [...daw("0:1:125:0.1"), "--param-at", "190:6=1", "--expect-probe", "0:1:1"] }), "full-song-moves-at-once-while-the-daw-plays");
  // 194 blocks of 480 samples, one point in eight: the scope's oldest point is number 56
  check(!!render(song({ playing: false }), { cycles: 1.01, args: ["--expect-probe", "73:56:56"] }), "the-scope-says-where-it-starts");
}

// 9b. Where Play and Full Song start, and each section's level
{
  const song = (more) => canvas([
    section("a", [grid({ hat: steps(0) }), OUT], ["grid.audio > out.main1"], { cycles: 2 }),
    section("b", [grid({ hat: steps(4) }), OUT], ["grid.audio > out.main1"], { cycles: 3 }),
  ], more);
  const file = (name, d) => {
    const p = path.join(outDir, `canvas-graph-${name}.js`);
    fs.writeFileSync(p, compileCanvasToDsp(d, ""), "utf8");
    return p;
  };
  check(isSteps(render(song({ playMode: "song" }), { cycles: 6 }), [0, 16, 36, 52, 68, 80]), "full-song-plays-the-sections-in-order");
  // b loops in its second cycle. Select a, then Play All: a from its first cycle, then b.
  const a = file("a", song({ selectedSectionId: "a" }));
  check(isSteps(render(song({ selectedSectionId: "b" }), { cycles: 6, args: ["--swap-at", `264:${a}`, "--param-at", "276:6=1"] }), [4, 20, 32, 52, 68, 84]), "play-all-starts-the-selected-section-over");
  // Full Song has reached b. Stop, then Play: from a again.
  const restart = render(song({ playMode: "song" }), { cycles: 6, args: ["--param-at", "480:5=0", "--param-at", "576:5=1"] });
  check(isSteps(restart, [0, 16, 36, 48, 64, 84]), "play-starts-at-the-selected-section");

  const levels = (b, args = []) => {
    const d = song({ playMode: "song" });
    d.sections[1].nodes[1] = { ...d.sections[1].nodes[1], params: { volume: b } };
    const x = render(d, { cycles: 3, args });
    return [loud(x, 16 * STEP, 17 * STEP), loud(x, 36 * STEP, 37 * STEP)];
  };
  const full = levels(80), low = levels(20), turned = levels(80, ["--param-at", "5:7=0.2"]);
  check(near(low[0], full[0]) && low[1] < 0.35 * full[1], "each-section-has-its-own-level");
  check(turned[0] < 0.35 * full[0] && turned[1] < 0.35 * full[1], "the-level-parameter-moves-the-whole-song");
  const muted = song({ playMode: "song" });
  muted.sections[0].nodes[1] = { ...muted.sections[0].nodes[1], params: { volume: 0 } };
  const quietA = render(muted, { cycles: 3 });
  check(loud(quietA, 16 * STEP, 17 * STEP) < 1e-4 && near(loud(quietA, 36 * STEP, 37 * STEP), full[1]), "a-silent-selected-section-leaves-the-others-alone");
}

// 9c. The knobs that are also host parameters are heard, and the modes of the blocks
{
  const bass = ["bass", "bass", { grit: 80, octave: "Low" }], hats = grid({ hat: every(1) });
  const play = (nodes, wires, opts) => render(canvas([section("s", [...nodes, OUT], wires)]), opts);
  const all = (x) => loud(x, 0, x.length), range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
  const turned = (nodes, wires, index, value) => {
    const a = play(nodes, wires), b = play(nodes, wires, { args: ["--param-at", `5:${index}=${value}`] });
    return loud(b, STEP, b.length) / loud(a, STEP, a.length);
  };
  const through = (fx) => [[hats, fx], ["grid.audio > fx.inA", "fx.out > out.main1"]];
  check(turned(...through(["fx", "filter", { openness: 90, resonance: 0, curve: "steady", autoSweep: false }]), 0, 0.05) < 0.5, "hardware-filter");
  check(turned([bass, ["fx", "morph", { blend: 100, cycleAuto: false }]], ["bass.audio > fx.inA", "fx.out > out.main1"], 1, 0) > 1.5, "hardware-morph");
  check(turned([hats], ["grid.audio > out.main1"], 2, 0.1) < 0.6, "hardware-density");
  check(Math.abs(turned(...through(["fx", "echo", { space: 0, division: "1/16" }]), 3, 1) - 1) > 0.1, "hardware-echo");
  check(turned([hats], ["grid.audio > out.main1"], 7, 0.1) < 0.3, "hardware-level");

  const merged = (mode, cycles, balance = 50) => play(
    [hats, ["k", "kick", { style: "808", pitch: 60, decay: 10, punch: 60 }], ["m", "cycle-merge", { mode, balance }]],
    ["k.audio > m.inA", "grid.audio > m.inB", "m.out > out.main1"], { cycles });
  check(isSteps(merged("alt-hit", 1), [0, 2, 3, 4, 6, 7, 8, 10, 11, 12, 14, 15]), "merger-alternates-every-hit");
  check(isSteps(merged("bar4-b", 4), [...range(0, 12).map((i) => i * 4), ...range(48, 64)]), "merger-plays-b-every-fourth-cycle");
  check(isSteps(merged("fuse", 1), range(0, 16)) && all(merged("fuse", 1, 0)) > 1.5 * all(merged("fuse", 1, 100)), "merger-fuses-by-balance");

  const morph = (p, cycles) => play([bass, ["m", "morph", p]], ["bass.audio > m.inB", "m.out > out.main1"], { cycles });
  check(all(morph({ blend: 100, cycleAuto: false }, 1)) > 2 * all(morph({ blend: 0, cycleAuto: false }, 1)), "morph-fades-to-b");
  const auto = morph({ blend: 50, cycleAuto: true }, 4);
  check(loud(auto, 8 * STEP, 24 * STEP) > 1.5 * loud(auto, 40 * STEP, 56 * STEP), "morph-auto-moves-over-the-section");
  const swept = (curve) => {
    const x = play([hats, ["f", "filter", { openness: 80, resonance: 0, curve, autoSweep: true }]], ["grid.audio > f.inA", "f.out > out.main1"], { cycles: 4 });
    return loud(x, 48 * STEP, 64 * STEP) / loud(x, 0, 16 * STEP);
  };
  check(swept("rise") > 5 && swept("rise-drop") > 5 && swept("fall") < 0.2, "auto-sweep-follows-its-curve");

  // The echo of a hit on step 0 comes a sixteenth, a dotted eighth or a quarter later
  const echoAt = (division) => hits(play([grid({ hat: steps(0) }), ["e", "echo", { space: 80, division }]], ["grid.audio > e.inA", "e.out > out.main1"]))[1];
  check(echoAt("1/16") === 1 && echoAt("1/8d") === 3 && echoAt("1/4") === 4, "echo-keeps-time");

  // Sample Drop: 50 ms of sound, so each trigger is a hit of its own
  const media = path.join(outDir, "canvas-media");
  fs.mkdirSync(media, { recursive: true });
  const frames = 46000, wav = Buffer.alloc(44 + frames * 4);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(3, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(192000, 28);
  wav.writeUInt16LE(4, 32); wav.writeUInt16LE(32, 34); wav.write("data", 36); wav.writeUInt32LE(frames * 4, 40);
  // A blip at the start of each of the four slices that Chop plays
  for (let i = 0; i < frames; i++) wav.writeFloatLE(i % 9200 < 1200 ? 0.5 * Math.sin(i * 0.2) : 0, 44 + i * 4);
  fs.writeFileSync(path.join(media, "blips.wav"), wav);
  const playSample = (mode, wired, on = { kick: steps(3, 6), hat: steps(10) }, start = 0) =>
    play([grid(on), ["smp", "sample", { file: "blips.wav", mode, pitch: 0, start, gain: 85 }]],
      [...(wired ? ["grid.pulse > smp.pulse"] : []), "smp.audio > out.main1"], { args: ["--media", media] });
  const sample = (mode, wired) => {
    const x = playSample(mode, wired);
    // Where a trigger is due, the blip is in the step's first 25 ms
    return x && range(1, 16).filter((s) => loud(x, s * STEP, s * STEP + 480) > 0.1);
  };
  // Beat plays on through the file. Its later blips never fall on the start of a step.
  check(String(sample("beat", true)) === "3,6" && String(sample("beat", false)) === "4,8,12", "sample-beat-plays-the-kick-steps");
  check(String(sample("chop", true)) === "6,10" && String(sample("chop", false)) === "2,4,6,8,10,12,14", "sample-chop-plays-eighths");
  // One trigger, on step 2: Beat goes on to the next blip, Chop ends with its slice
  const once = { kick: steps(2) }, from = 2 * STEP, next = from + 9200;
  const slice = playSample("chop", true, once);
  check(loud(slice, from, from + 1200) > 0.1 && loud(playSample("beat", true, once), next, next + 1200) > 0.1 && loud(slice, next, slice.length) < 1e-4, "sample-chop-ends-with-its-slice");
  // Its fourth slice starts over at Start: 40 % + 3 slices is past the end
  const wrapped = playSample("chop", true, { kick: steps(6) }, 40);
  check(loud(wrapped, 6 * STEP, 6 * STEP + 1200) > 0.1, "sample-chop-slices-past-the-end-still-sound");
}

// 10. The canvas store: cables it refuses, blocks it wires in by itself, and old documents
{
  const store = globalThis.__canvasStore;
  const load = (d) => store.syncCanvasFromIncomingCode((globalThis.__patch.code = store.compileCanvasToDsp(d, "")));
  const run = (action, more = {}) => store.dispatchCanvasCommand({ action, ...more });
  const wires = () => store.getCanvasDoc().sections[0].wires.map((w) => `${w.fromNode}.${w.fromPort} > ${w.toNode}.${w.toPort}`).sort();
  const is = (want) => {
    const ok = String(wires()) === String([...want].sort());
    if (!ok) console.error(`      ${wires().join(", ")}`);
    return ok;
  };
  const bass = ["bass", "bass", {}], lead = ["lead", "lead", {}], echo = ["echo", "echo", {}], drive = ["drive", "drive", {}];
  const filter = ["flt", "filter", {}];

  load(canvas([section("s", [grid({}), echo, drive, OUT], ["grid.audio > echo.inA", "echo.out > drive.inA", "drive.out > out.main1"])]));
  const loop = run("connect", { fromNode: "drive", toNode: "echo" });
  check(!loop.ok && /loop/.test(loop.error), "connect-refuses-a-loop");
  const pulse = run("connect", { fromNode: "grid", fromPort: "pulse", toNode: "echo" });
  check(!pulse.ok && /no pulse input/.test(pulse.error) && wires().length === 3, "connect-refuses-pulse-into-an-effect");

  // An effect the agent adds is heard at once, and deleting it puts the cables back.
  const start = ["grid.audio > out.main1", "bass.audio > out.main2"];
  load(canvas([section("s", [grid({}), bass, OUT], start)]));
  const added = run("addNode", { type: "drive" });
  const id = added.nodeId;
  check(is([`grid.audio > ${id}.inA`, `bass.audio > ${id}.inA`, `${id}.out > out.main1`]) && added.wires.length === 3, "added-effect-takes-the-signal");
  run("removeNode", { nodeId: id });
  check(wires().length === 2 && wires().every((w) => /^(grid|bass)\.audio > out\./.test(w)), "removed-effect-gives-it-back");

  load(canvas([section("s", [grid({}), bass, lead, filter, OUT],
    ["grid.audio > flt.inA", "lead.audio > flt.inB", "bass.audio > flt.inB", "flt.out > out.main1"])]));
  const m = run("addNode", { type: "morph" }).nodeId;
  check(is(["grid.audio > flt.inA", `bass.audio > ${m}.inA`, `lead.audio > ${m}.inB`, `${m}.out > flt.inB`, "flt.out > out.main1"]), "added-morph-joins-the-two-sounds");

  load(canvas([section("s", [grid({}), OUT], ["grid.audio > out.main1"])]));
  const b = run("addNode", { type: "bass" }).nodeId;
  check(is(["grid.audio > out.main1", `grid.pulse > ${b}.pulse`, `${b}.audio > out.main2`]), "added-bass-plays-the-grid");

  // A block plays one grid: a second orange cable takes the first one's place. A document that has
  // two keeps the one it played.
  const two = [grid({}), ["grid2", "beat", {}], bass, OUT];
  load(canvas([section("s", two, ["grid.pulse > bass.pulse", "bass.audio > out.main1"])]));
  run("connect", { fromNode: "grid2", fromPort: "pulse", toNode: "bass", toPort: "pulse" });
  check(is(["grid2.pulse > bass.pulse", "bass.audio > out.main1"]), "a-second-pulse-cable-replaces-the-first");
  load(canvas([section("s", two, ["grid.pulse > bass.pulse", "grid2.pulse > bass.pulse", "bass.audio > out.main1"])]));
  check(is(["grid.pulse > bass.pulse", "bass.audio > out.main1"]), "two-pulse-cables-keep-the-one-that-played");

  // A canvas without sections is a canvas too
  const none = { ...canvas([section("s", [OUT], [])]), sections: [], activeTabId: "song-map", selectedSectionId: "" };
  load(none);
  check(store.getCanvasDoc().sections.length === 0 && !!render(none), "a-canvas-without-sections-opens-and-compiles");
  check(run("addSection", { kind: "empty" }).ok && store.getCanvasDoc().sections.length === 1, "and-takes-a-new-section");

  // Documents from before: orange cables into effects did nothing, and Splice passed the pulse on.
  const old = canvas([section("s", [grid({}), ["spl", "splice", {}], bass, ["pad", "pad", {}], filter, OUT], [
    "grid.audio > spl.inA", "grid.pulse > spl.pulse", "spl.out > flt.inA", "spl.pulse > flt.pulse", "spl.pulse > bass.pulse",
    "grid.pulse > flt.pulse", "grid.pulse > pad.pulse", "bass.audio > flt.inB", "flt.out > out.main1"])]);
  load(old);
  check(is(["grid.audio > spl.inA", "spl.out > flt.inA", "grid.pulse > bass.pulse", "bass.audio > flt.inB", "flt.out > out.main1"]), "old-pulse-cables-are-brought-up-to-date");

  // Before the cables decided the sound, an effect with nothing wired in worked on the section,
  // and a drum followed the grid without a cable.
  const loose = (more) => canvas([section("s", [grid({}), ["kick", "kick", {}], bass, drive, echo, OUT],
    ["grid.audio > out.main1", "kick.audio > out.main1", "bass.audio > out.main2", "echo.out > out.main2", "drive.out > out.main2"])], more);
  const asBefore = ["grid.audio > drive.inA", "kick.audio > drive.inA", "bass.audio > drive.inA", "drive.out > echo.inA", "echo.out > out.main2", "grid.pulse > kick.pulse"];
  load(loose({ wiring: undefined }));
  check(is(asBefore), "old-effects-keep-working-on-the-section");
  store.loadCanvasPreset({ doc: loose({ wiring: undefined }) });
  check(is(asBefore), "old-library-canvases-too");
  load(loose());
  check(wires().length === 5 && wires().includes("grid.audio > out.main1"), "new-canvases-keep-their-loose-effects");

  // A block from a later version is left out, and a name cannot pass for the document.
  const odd = canvas([section("s", [grid({}), ["new", "granulator", {}], OUT], ["grid.audio > new.inA", "new.out > out.main1", "grid.audio > out.main2"])]);
  odd.sections[0].name = "x /*__UP_CANVAS_JSON_START__ y";
  load(canvas([section("other", [OUT], [])]));
  store.syncCanvasFromIncomingCode((globalThis.__patch.code = `// x\n\n/*__UP_CANVAS_JSON_START__\n${JSON.stringify(odd)}\n__UP_CANVAS_JSON_END__*/\n`));
  check(store.getCanvasDoc().sections[0].nodes.length === 2 && is(["grid.audio > out.main2"]), "unknown-blocks-are-left-out");
  load({ ...odd, sections: [{ ...odd.sections[0], nodes: [odd.sections[0].nodes[0], odd.sections[0].nodes[2]], wires: [] }] });
  check(store.getCanvasDoc().sections[0].name === odd.sections[0].name, "a-name-cannot-pass-for-the-document");

  // New blocks find a free place, also on a full canvas
  load({ ...store.createDefaultCanvasDoc(), selectedSectionId: "sec-main", activeTabId: "sec-main" });
  for (const type of ["sample", "splice", "echo", "drive"]) run("addNode", { type });
  const cards = store.getCanvasDoc().sections[1].nodes;
  check(cards.length === 10 && cards.every((a, i) => cards.every((b, j) => i >= j || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + 220 <= b.y || b.y + 220 <= a.y)), "new-blocks-do-not-cover-others");

  // A sample goes to the card that asked for it, also when another section is open by then.
  const smp = (id) => [id, "sample", { file: "" }];
  load(canvas([section("a", [smp("one"), OUT], []), section("b", [smp("two"), OUT], [])], { activeTabId: "b", selectedSectionId: "b" }));
  const filesOf = () => store.getCanvasDoc().sections.map((s) => s.nodes.filter((n) => n.type === "sample").map((n) => n.params.file)).join("|");
  store.bindImportedSampleToCanvas("kick.wav", "one", 1);
  check(filesOf() === "kick.wav|", "a-sample-goes-to-the-card-that-asked");
  store.bindImportedSampleToCanvas("snare.wav", "gone", 1);
  check(filesOf() === "kick.wav|", "a-sample-for-a-deleted-card-goes-nowhere");
  store.bindImportedSampleToCanvas("hat.wav", undefined, 1);
  check(filesOf() === "kick.wav|hat.wav", "a-sample-nobody-asked-for-goes-to-the-open-section");

  // The Library says so when there is no room.
  globalThis.window.localStorage = { getItem: () => null, setItem: () => { throw new Error("full"); } };
  check(store.saveCurrentCanvasPreset("x") === null && !run("savePreset", { name: "x" }).ok, "a-full-library-is-an-error");
  globalThis.window.localStorage.setItem = () => {};
  check(run("savePreset", { name: "x" }).ok, "a-library-with-room-saves");

  // The quick action makes the pattern two cycles long, and the grid keeps both.
  load(canvas([section("s", [grid({ kick: steps(0, 8) }), OUT], ["grid.audio > out.main1"])]));
  run("spark", { kind: "extend" });
  const p = store.getCanvasDoc().sections[0].nodes[0].params;
  check(p.length === 32 && String(p.kick) === String(steps(0, 8, 16, 24)) && p.snare.length === 32 && p.snare[31] === 1 && p.snare[15] === 0, "extend-writes-32-steps");

  // While Live plays a canvas that follows it, Stop is Live's and Full Song is still the canvas's.
  run("setPlay", { playing: false });
  run("setFollowHost", { followHost: true });
  globalThis.__liveProbes[72] = 1;
  const stop = run("setPlay", { playing: false }), all = run("setPlay", { playing: true, playMode: "song" });
  check(!stop.ok && all.ok && all.playing && all.playMode === "song" && !store.getCanvasDoc().playing, "live-decides-when-a-following-canvas-plays");
  globalThis.__liveProbes.set([1, 99], 70);
  const seen = run("getCanvas").canvas;
  check(seen.playing === true && seen.bpm === 99, "the-agent-sees-what-live-does");
  globalThis.__engineAlive = false;
  run("setPlay", { playing: true });
  check(store.getCanvasDoc().playing === true, "play-works-when-audio-went-off-while-live-played");
  run("setPlay", { playing: false });
  globalThis.__engineAlive = true;
  globalThis.__liveProbes[72] = 0;
  run("setPlay", { playing: true });
  check(store.getCanvasDoc().playing === true, "play-works-while-live-is-stopped");
  check(/const FOLLOW = true/.test(store.compileCanvasToDsp(store.getCanvasDoc(), "")) && extractCanvasDoc(store.compileCanvasToDsp(store.getCanvasDoc(), "")).followHost === true, "follow-host-is-saved-with-the-canvas");

  // Opening Studio puts the canvas in place of an untouched starter, never of the user's own patch.
  const starter = "// New synth — a new patch.\nfunction process() {}\n", may = store.canvasMayReplace;
  check(may(starter, starter) && may("", ""), "canvas-replaces-an-untouched-starter");
  check(!may(starter + "// mine\n", starter) && !may("// Sine wave v1, but mine\n", starter), "canvas-keeps-an-edited-starter");
  check(!may(starter, ""), "canvas-keeps-a-starter-the-plug-in-protects");
  const placeholder = "// Universal Studio — Loading Canvas\nfunction process(inputs, outputs) {}\n";
  check(may(`// @library: default 0123456789ab (Default)\n${placeholder}`, "") && !may(`${placeholder}let mine = 1;\n`, ""), "canvas-replaces-only-the-placeholder-itself");

  // A patch that isn't a canvas: an edit shows on the canvas, and reaches the patch only after a yes.
  const mine = "// Mine\nfunction process() {}\n", patch = globalThis.__patch, asks = store.useCanvasReplaceQuestion;
  const open = () => { patch.code = mine; patch.starterCode = ""; store.syncCanvasFromIncomingCode(mine); globalThis.__sentParams = []; globalThis.__replaced = []; globalThis.__saves = 0; };
  open();
  check(!store.getCanvasDoc().playing && !asks(), "another-patch-stops-the-canvas-without-a-question");
  const firstSection = store.getCanvasDoc().sections[0].id;
  run("selectTab", { tabId: firstSection });
  check(!asks() && patch.code === mine, "looking-at-a-section-does-not-ask");
  store.setCanvasPlaying(true);
  check(asks() && store.getCanvasDoc().playing && patch.code === mine && globalThis.__sentParams.length === 0, "play-asks-and-leaves-the-patch-and-its-knobs-alone");
  store.keepPatchInsteadOfCanvas();
  check(!asks() && !store.getCanvasDoc().playing && patch.code === mine, "no-keeps-the-patch-and-undoes-the-edit");
  store.setCanvasPlaying(true);
  store.replacePatchWithCanvas();
  check(!asks() && String(globalThis.__replaced) === mine && extractCanvasDoc(patch.code)?.playing === true, "yes-puts-the-canvas-in-place-and-hands-the-patch-over-to-be-kept");
  store.setCanvasPlaying(false);
  check(!asks() && globalThis.__replaced.length === 1 && extractCanvasDoc(patch.code)?.playing === false, "a-canvas-patch-never-asks");

  open();
  const refused = run("setPlay", { playing: true });
  check(!refused.ok && /replacePatch/.test(refused.error) && !asks() && patch.code === mine, "the-agent-is-told-to-ask");
  check(/isn't this canvas/.test(run("getCanvas").note ?? "") && patch.code === mine, "the-agent-sees-that-the-canvas-is-not-playing");
  const agreed = await run("setPlay", { playing: true, replacePatch: true });
  check(agreed.ok && globalThis.__replaced.length === 1 && extractCanvasDoc(patch.code)?.playing === true, "the-agent-replaces-the-patch-after-a-yes");
  check(globalThis.__saves === 0, "the-agent-replaces-in-one-message-so-a-refusal-holds");

  // Native couldn't keep a copy: it leaves the patch, and the agent must not hear that it worked.
  open();
  globalThis.__accepts = false;
  const blocksBefore = store.getCanvasDoc().sections[0].nodes.length;
  const refusal = run("addNode", { type: "drive", replacePatch: true });
  patch.code = mine;
  const failed = await refusal;
  check(!failed.ok && store.getCanvasDoc().sections[0].nodes.length === blocksBefore && !asks(), "a-refused-replacement-fails-and-can-be-tried-again");
  globalThis.__accepts = true;

  // A command for something that isn't there changes nothing and says so.
  for (const [action, more] of [["removeSection", { sectionId: "gone" }], ["clearSection", { sectionId: "gone" }], ["tidy", { sectionId: "gone" }],
    ["selectTab", { tabId: "gone" }], ["addSection", { cloneFromId: "gone" }], ["removeNode", { nodeId: "gone" }], ["spark", { kind: "gone" }],
    ["setNodeParam", { nodeId: "gone", param: "drive", value: 1 }], ["disconnectWire", { wireId: "gone" }], ["disconnectWire", { nodeId: "gone" }]]) {
    open();
    const was = store.getCanvasDoc();
    const answer = await run(action, { ...more, replacePatch: true });
    check(!answer.ok && answer.error.includes("gone") && store.getCanvasDoc() === was && globalThis.__replaced.length === 0, `missing-target-${action}-${Object.keys(more)[0]}`);
  }

  open();
  const bad = run("addNode", { type: "nonsense", replacePatch: true });
  check(!bad.ok && !asks() && patch.code === mine && globalThis.__replaced.length === 0, "a-command-that-fails-replaces-nothing");
  store.setCanvasPlaying(true);
  run("getCanvas");
  check(asks() && store.getCanvasDoc().playing, "the-agent-looking-does-not-undo-the-edit-that-asked");
  store.keepPatchInsteadOfCanvas();

  // A canvas loaded while another view shows: nothing has called syncCanvasFromIncomingCode.
  patch.code = compileCanvasToDsp(canvas([{ ...store.getCanvasDoc().sections[0], id: "mine", name: "MY SONG" }]), "");
  check(run("setPlay", { playing: true }).ok && extractCanvasDoc(patch.code)?.sections[0].name === "MY SONG", "the-agent-edits-the-canvas-that-is-loaded");

  // A delayed save belongs to the patch it was made on, not to one opened before it runs.
  let delayed = () => {};
  globalThis.window.setTimeout = (fn) => { delayed = fn; return 1; };
  run("setBpm", { bpm: 90 });
  delayed();
  check(extractCanvasDoc(patch.code)?.bpm === 90, "a-delayed-save-reaches-the-canvas-it-was-made-on");
  run("setBpm", { bpm: 100 });
  const opened = (patch.code = compileCanvasToDsp(canvas([{ ...store.getCanvasDoc().sections[0], id: "other", name: "OTHER SONG" }]), ""));
  delayed();
  check(patch.code === opened, "a-delayed-save-leaves-a-patch-opened-since-alone");

  // Inspire: loading another patch asks only when the one loaded is the user's own.
  const { INSPIRATION_PRESETS: presets, loadReplacesOwnPatch: wouldAsk, loadPatch } = store;
  const stamp = "// @library: default 0123456789ab (Default)";
  const preset = presets[1], example = { title: "Sine", example: "01-sine.js", library: "" }, file = { title: "Other", file: "Other.js" };
  const loaded = (code, more = {}) => Object.assign(patch, { code, starterCode: "", shippedCode: "", codeDirty: false, patchFiles: { linked: null }, libraryFiles: { stamp } }, more);
  const asked = () => [preset, example, file].map(wouldAsk).join();
  const always = "true,true,true", never = "false,false,false";

  loaded(mine);
  check(asked() === always, "inspire-asks-before-replacing-your-patch");
  loaded(mine, { starterCode: mine });
  check(asked() === never, "inspire-does-not-ask-for-the-untouched-starter");
  loaded(`${stamp}\n${presets[0].code}`);
  check(asked() === never, "inspire-does-not-ask-from-preset-to-preset");
  loaded(`${stamp}\n${presets[0].code}\nlet mine = 1;`);
  check(asked() === always, "inspire-asks-for-an-edited-preset");
  loaded(mine, { shippedCode: mine });
  check(asked() === never, "inspire-does-not-ask-for-an-untouched-example");
  loaded(mine, { patchFiles: { linked: "Mine.js" } });
  check(asked() === "true,true,false", "inspire-opens-another-saved-patch-without-asking");
  loaded(mine, { patchFiles: { linked: "Mine.js" }, codeDirty: true });
  check(asked() === always, "inspire-asks-for-unsaved-edits-in-a-saved-patch");
  loaded(presets[0].code, { patchFiles: { linked: "Mine.js" } });
  check(wouldAsk(preset), "inspire-asks-for-a-preset-saved-to-a-file");

  const fresh = { ...store.createDefaultCanvasDoc(), playing: true, activeTabId: "sec-intro", selectedSectionId: "sec-intro" };
  loaded(compileCanvasToDsp(fresh, stamp));
  check(asked() === never, "inspire-does-not-ask-for-the-ready-made-canvas");
  loaded(compileCanvasToDsp({ ...fresh, bpm: 90 }, stamp));
  check(asked() === always, "inspire-asks-for-your-canvas");
  loaded(compileCanvasToDsp(fresh, stamp).replace("function process(", "let mine = 1;\nfunction process("));
  check(patch.code.includes("let mine") && asked() === always, "inspire-asks-for-a-canvas-whose-code-was-edited");
  loaded(`let mine = 1;\n${compileCanvasToDsp(fresh, "")}`);
  check(asked() === always, "inspire-asks-for-a-canvas-with-code-added-above-it");

  loaded(mine);
  globalThis.__replaced = []; globalThis.__saves = 0;
  loadPatch(example); loadPatch(file);
  check(globalThis.__loads.join("|") === "keep first,loadExample,01-sine.js|keep first,linkPatch,Other.js", "inspire-keeps-your-patch-before-an-example-or-a-file");
  loadPatch(preset);
  check(String(globalThis.__replaced) === mine && globalThis.__saves === 0 && patch.code === `${stamp}\n${preset.code}`, "inspire-keeps-your-patch-before-a-preset");
  loadPatch(presets[2]); globalThis.__loads = []; loadPatch(example); loadPatch(file);
  check(globalThis.__replaced.length === 1 && globalThis.__saves === 1 && globalThis.__loads.join("|") === "example,01-sine.js|file,Other.js", "inspire-makes-no-copy-of-a-preset");
  loaded(mine, { patchFiles: { linked: "Mine.js" } }); globalThis.__loads = []; loadPatch(file);
  check(globalThis.__loads.join("|") === "keep first,linkPatch,Other.js", "inspire-lets-native-check-the-file-of-a-saved-patch");

  // Library → Canvases: another canvas asks only when the one loaded is the user's own.
  const shelf = (name, doc) => ({ id: name, name, desc: "", createdAt: 1, doc });
  const other = shelf("Other canvas", canvas([section("s", [grid({}), OUT], ["grid.audio > out.main1"])], { bpm: 77 }));
  const openCanvas = (d, more) => { loaded(compileCanvasToDsp(d, ""), more); store.syncCanvasFromIncomingCode(patch.code); globalThis.__replaced = []; globalThis.__saves = 0; globalThis.__sentParams = []; return patch.code; };
  const bpmNow = () => extractCanvasDoc(patch.code)?.bpm;

  openCanvas(fresh);
  store.loadCanvasPreset(other);
  check(!asks() && bpmNow() === 77 && globalThis.__saves === 1, "library-does-not-ask-for-an-untouched-canvas");

  let yours = openCanvas({ ...fresh, bpm: 91 });
  store.loadCanvasPreset(other);
  check(asks()?.canvasName === "Other canvas" && patch.code === yours, "library-asks-before-replacing-your-canvas");
  store.setCanvasPlaying(false);
  run("setPlay", { playing: false, replacePatch: true });
  check(asks() && patch.code === yours && globalThis.__sentParams.length === 0, "nothing-reaches-your-canvas-while-the-library-asks");
  check(run("getCanvas").canvas.bpm === 91, "the-agent-sees-your-canvas-while-the-library-asks");
  check(!run("savePreset", { name: "Wrong one" }).ok, "the-agent-cannot-save-the-picked-canvas-as-yours");
  store.loadCanvasPreset(shelf("Third", other.doc));
  check(asks().canvasName === "Third", "the-question-names-the-last-canvas-picked");
  store.keepPatchInsteadOfCanvas();
  check(!asks() && store.getCanvasDoc().bpm === 91 && patch.code === yours, "no-brings-your-canvas-back");
  store.loadCanvasPreset(other);
  patch.code = mine; // an agent writes a patch that isn't a canvas
  store.syncCanvasFromIncomingCode(mine);
  store.keepPatchInsteadOfCanvas();
  check(!store.getCanvasDoc().playing, "no-after-another-patch-was-loaded-leaves-the-canvas-stopped");
  loaded(`${stamp}\n${presets[0].code}`); globalThis.__saves = 0;
  store.loadCanvasPreset(other);
  check(!asks() && bpmNow() === 77 && globalThis.__saves === 1, "library-does-not-ask-for-an-untouched-preset");
  yours = openCanvas({ ...fresh, bpm: 91 });
  store.loadCanvasPreset(other);
  store.replacePatchWithCanvas();
  check(String(globalThis.__replaced) === yours && bpmNow() === 77 && globalThis.__saves === 0, "yes-keeps-your-canvas-and-loads-the-other");

  openCanvas({ ...fresh, bpm: 91 });
  run("setBpm", { bpm: 92 }); // waits for its delayed save
  store.loadCanvasPreset(other);
  delayed();
  check(asks() && bpmNow() === 92, "the-last-edit-is-in-the-canvas-that-is-kept");
  store.keepPatchInsteadOfCanvas();

  run("savePreset", { name: "Mine" });
  store.loadCanvasPreset(other);
  check(!asks() && bpmNow() === 77, "library-does-not-ask-for-a-canvas-saved-there");
  openCanvas(fresh, { patchFiles: { linked: "Mine.js" } });
  store.loadCanvasPreset(other);
  check(asks(), "library-asks-for-a-canvas-linked-to-a-file");
  store.keepPatchInsteadOfCanvas();
}

// 11. Edits that aren't saved yet: native hears each one, and gives them back to a new page.
{
  const bridgePath = path.join(outDir, "bridge-test-bundle.mjs");
  await esbuild.build({
    stdin: { contents: `export * from "./Windows/ui/src/bridge.ts";`, resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", outfile: bridgePath, logLevel: "silent",
    nodePaths: [path.join(root, "Windows", "ui", "node_modules")],
    plugins: [{
      // Outside a component the store's hook just reads the store.
      name: "react-outside-a-component",
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const useSyncExternalStore = (_s, get) => get();" }));
      },
    }],
  });
  const sent = [];
  globalThis.window = Object.assign(globalThis.window ?? {}, { chrome: { webview: { postMessage: (m) => sent.push(m) } } });
  const bridge = await import(`${pathToFileURL(bridgePath).href}?t=${Date.now()}`);
  bridge.initNativeBridge();
  const last = () => sent.at(-1);
  const now = () => bridge.loadedPatch();

  window.__setCode("saved", false, null);
  check(now().code === "saved" && !now().codeDirty, "edits/a-page-without-edits-shows-the-saved-patch");
  bridge.setLocalCode("typed");
  check(last().type === "unsaved" && last().file === "patch" && last().code === "typed" && last().base === "saved", "edits/native-hears-what-was-typed");
  bridge.setLocalCode("saved");
  check(!now().codeDirty, "edits/undoing-back-to-the-saved-patch-is-no-edit");
  window.__setCode("saved", false, "typed");
  check(now().code === "typed" && now().codeDirty, "edits/a-new-page-gets-them-back");
  bridge.setLocalCode("typed more");
  check(last().base === "saved", "edits/they-still-belong-to-the-saved-patch");
  const refusal = bridge.replacePatch("canvas");
  window.__replaceRefused();
  check((await refusal) === false && now().code === "typed more", "edits/a-refused-replacement-answers-no");
  bridge.keepPatchThenLoad({ type: "linkPatch", name: "Other.js" }); // its answer comes first
  const second = bridge.replacePatch("canvas");
  window.__replaceRefused();
  check(now().code === "canvas", "edits/each-refusal-undoes-its-own-replacement");
  window.__replaceRefused();
  check((await second) === false && now().code === "typed more" && now().codeDirty, "edits/each-replacement-gets-its-own-answer");
  const agreed = bridge.replacePatch("canvas");
  window.__replaceAccepted();
  check((await agreed) === true && now().code === "canvas", "edits/an-accepted-replacement-answers-yes");
  check(!now().replacePending, "edits/an-accepted-replacement-lets-typing-back-in");
  window.__setCode("mine", false, null);
  bridge.replacePatch("first canvas");
  bridge.replacePatch("second canvas");
  window.__replaceRefused();
  window.__replaceRefused();
  check(now().code === "mine", "edits/two-refused-replacements-go-back-to-the-patch-before-both", `code=${now().code}`);
  const loads = [bridge.keepPatchThenLoad({ type: "linkPatch", name: "A.js" }), bridge.keepPatchThenLoad({ type: "linkPatch", name: "B.js" })];
  window.__replaceRefused();
  window.__replaceAccepted();
  const answers = await Promise.all(loads);
  check(answers[0] === false && answers[1] === true, "edits/a-load-says-whether-it-was-made", `answers=${answers}`);
  window.__setCode("saved", false, "typed more");
  bridge.setLocalCode("typed again");
  check(last().base === "saved", "edits/a-refused-replacement-keeps-them");
  bridge.savePatch("typed again");
  bridge.setLocalCode("next");
  check(last().base === "typed again", "edits/a-save-is-what-the-next-edit-starts-from");
  window.__replaceCode("by the agent");
  check(now().code === "by the agent" && !now().codeDirty, "edits/the-agent's-patch-is-saved");
  window.__setCode("saved", false, "");
  check(now().code === "" && now().codeDirty, "edits/deleting-everything-is-an-edit");
  // Typed while native hasn't answered yet: a refusal would go back to the patch native holds and lose it.
  window.__setCode("mine", false, null);
  const pending = bridge.replacePatch("canvas");
  const heard = sent.length;
  bridge.setLocalCode("canvas, typed into");
  check(bridge.useStudioState().replacePending && now().code === "canvas" && sent.length === heard, "edits/nothing-is-typed-while-a-replacement-waits", `code=${now().code}`);
  window.__replaceRefused();
  await pending;
  check(!bridge.useStudioState().replacePending && now().code === "mine", "edits/the-answer-lets-typing-in-again");
  bridge.setLocalCode("mine, typed");
  check(now().code === "mine, typed" && last().base === "mine", "edits/typing-after-the-answer-works");
  window.__setCode("mine", false, null);
  const loadWaits = bridge.keepPatchThenLoad({ type: "linkPatch", name: "A.js" });
  check(!bridge.useStudioState().replacePending, "edits/a-load-by-name-doesn't-stop-typing");
  window.__replaceAccepted();
  await loadWaits;

  window.__setLibraryCode("lib", false, null);
  bridge.setLocalLibraryCode("lib typed");
  check(last().file === "library" && last().code === "lib typed" && last().base === "lib", "edits/native-hears-edits-to-the-library");

  // The agent's steps: what didn't finish isn't shown as done, now or when the chat is opened again.
  const steps = () => bridge.useStudioState().chat.messages.flatMap((m) => m.steps ?? []);
  const turn = (end) => {
    window.__chat(JSON.stringify({ ev: "history", messages: [] }));
    window.__chat(JSON.stringify({ ev: "turnStart" }));
    window.__chat(JSON.stringify({ ev: "toolStart", id: "t1", name: "write_patch" }));
    window.__chat(JSON.stringify({ ev: "turnEnd", ...end }));
    return steps()[0]?.status;
  };
  check(turn({ stopReason: "max_tokens" }) === "error", "chat/a-step-the-cut-off-answer-left-open-failed", `status=${steps()[0]?.status}`);
  check(turn({ stopReason: "end_turn" }) === "done", "chat/a-finished-turn-closes-its-steps");
  window.__chat(JSON.stringify({ ev: "history", messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: ["a", "b", "c"].map((id) => ({ type: "tool_use", id, name: "write_patch", input: {} })) },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "a", content: "ok" },
      { type: "tool_result", tool_use_id: "b", is_error: true, content: "line 3 is broken" },
    ] },
  ] }));
  check(steps().map((s) => s.status).join() === "done,error,error", "chat/history-keeps-what-failed", steps().map((s) => s.status).join());
  check(/line 3 is broken/.test(steps()[1]?.detail ?? ""), "chat/history-keeps-why", `detail=${steps()[1]?.detail}`);
  // Opened during a round: its tools have no results yet because they are still running.
  const round = [
    { role: "user", content: "earlier" },
    { role: "assistant", content: [{ type: "tool_use", id: "old", name: "write_patch", input: {} }] },
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "d", name: "write_patch", input: {} }, { type: "tool_use", id: "e", name: "write_patch", input: {} }] },
  ];
  window.__chat(JSON.stringify({ ev: "state", busy: true }));
  window.__chat(JSON.stringify({ ev: "history", messages: round }));
  check(steps().map((s) => s.status).join() === "error,running,running", "chat/a-round-in-progress-is-still-running", steps().map((s) => s.status).join());
  window.__chat(JSON.stringify({ ev: "toolDone", id: "d", ok: true }));
  window.__chat(JSON.stringify({ ev: "toolDone", id: "e", ok: false, status: "nope" }));
  const msgs = () => bridge.useStudioState().chat.messages;
  check(steps().map((s) => s.status).join() === "error,done,error" && msgs().length === 4, "chat/its-results-reach-the-restored-steps", `${steps().map((s) => s.status).join()} in ${msgs().length} messages`);
  window.__chat(JSON.stringify({ ev: "turnEnd", stopReason: "end_turn" }));
  check(!msgs().some((m) => m.streaming), "chat/the-restored-round-ends-with-the-turn");
  // Gemini numbers its calls per prompt (gem_<round>_<n>): each prompt's result is its own.
  const gem = (results) => results.flatMap((r, i) => [
    { role: "user", content: `prompt ${i}` },
    { role: "assistant", content: [{ type: "tool_use", id: "gem_0_1", name: "write_patch", input: {} }] },
    ...(r ? [{ role: "user", content: [{ type: "tool_result", tool_use_id: "gem_0_1", ...r }] }] : []),
  ]);
  window.__chat(JSON.stringify({ ev: "state", busy: false }));
  window.__chat(JSON.stringify({ ev: "history", messages: gem([{ content: "ok" }, { is_error: true, content: "later broke" }]) }));
  check(steps().map((s) => s.status).join() === "done,error" && !steps()[0].detail, "chat/a-later-prompt's-result-with-the-same-id-isn't-an-earlier-one's", steps().map((s) => `${s.status}:${s.detail ?? ""}`).join());
  window.__chat(JSON.stringify({ ev: "state", busy: true }));
  window.__chat(JSON.stringify({ ev: "history", messages: gem([{ is_error: true, content: "earlier broke" }, null]) }));
  check(steps().map((s) => s.status).join() === "error,running", "chat/an-earlier-prompt's-result-doesn't-end-a-running-call-with-the-same-id", steps().map((s) => s.status).join());
  window.__chat(JSON.stringify({ ev: "turnEnd", stopReason: "end_turn" }));
}

// 12. The play surface: a press after Panic or Latch off plays, even while an older press is held.
{
  const surfacePath = path.join(outDir, "play-surface-test-bundle.mjs");
  await esbuild.build({
    stdin: {
      contents: `export { PlaySurface } from "./Windows/ui/src/components/PlaySurface.tsx"; export * from "./Windows/ui/src/bridge.ts"; export { __render } from "react";`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true, format: "esm", outfile: surfacePath, logLevel: "silent", jsx: "automatic",
    plugins: [{
      // Hooks keep their slots across renders, effects run in the render, and elements are plain objects.
      name: "react-without-a-dom",
      setup(b) {
        b.onResolve({ filter: /^react(\/jsx-runtime)?$|^@ui-sdk\// }, (a) => ({ path: a.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
          contents: a.path === "react/jsx-runtime"
            ? "export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = 'fragment';"
            : a.path === "react"
              ? `let slots = [], at = 0;
                 export const __render = (f) => { at = 0; return f(); };
                 export const useRef = (v) => (slots[at++] ??= { current: v });
                 export const useState = (v) => { const s = (slots[at++] ??= { current: v }); return [s.current, (n) => { s.current = n; }]; };
                 export const useEffect = (fn, deps) => { const k = at++, s = slots[k];
                   if (!s || deps.some((d, j) => d !== s.deps[j])) { s?.cleanup?.(); slots[k] = { deps, cleanup: fn() }; } };
                 export const useSyncExternalStore = (_s, get) => get();`
              : "const C = () => null; export { C as SegmentedControl, C as SegmentedControlIndicator, C as SegmentedControlItem, C as Slider, C as SliderControl, C as SliderIndicator, C as SliderThumb, C as SliderTrack };",
        }));
      },
    }],
  });
  const midi = [], on = {};
  globalThis.HTMLElement ??= class {};
  globalThis.window = {
    chrome: { webview: { postMessage: (m) => m.type === "midi" && midi.push(m) } },
    addEventListener: (t, f) => ((on[t] ??= new Set()).add(f)),
    removeEventListener: (t, f) => on[t]?.delete(f),
  };
  const fire = (t, e) => [...(on[t] ?? [])].forEach((f) => f(e));
  const ps = await import(`${pathToFileURL(surfacePath).href}?t=${Date.now()}`);
  let latch = false, tree;
  const render = () => { tree = ps.__render(() => ps.PlaySurface({ octave: 3, latch, activeNotes: ps.useStudioState().activeNotes })); };
  const find = (n, pred) => {
    if (!n || typeof n !== "object") return null;
    if (Array.isArray(n)) { for (const c of n) { const f = find(c, pred); if (f) return f; } return null; }
    return pred(n) ? n : find(n.props?.children, pred);
  };
  const C3 = 48; // octave 3: key A and the first pad
  const pad = () => find(tree, (n) => /(^| )hw-pad( |$)/.test(n.props?.className ?? ""));
  const keyDown = (key) => { fire("keydown", { key, target: null }); render(); };
  const keyUp = (key) => { fire("keyup", { key }); render(); };
  const padDown = (id) => { pad().props.onPointerDown({ pointerId: id, currentTarget: { setPointerCapture() {} } }); render(); };
  const padUp = (id) => { fire("pointerup", { pointerId: id }); render(); };
  const ons = () => midi.filter((m) => m.status === 0x90 && m.d1 === C3).length;
  const offs = () => midi.filter((m) => m.status === 0x80 && m.d1 === C3).length;
  render();

  keyDown("a");
  padDown(1);
  check(ons() === 1, "play/a-note-held-twice-starts-once", `note-ons=${ons()}`);
  padUp(1);
  check(offs() === 0, "play/it-sounds-until-the-last-lets-go", `note-offs=${offs()}`);
  keyUp("a");
  check(offs() === 1, "play/the-last-release-stops-it", `note-offs=${offs()}`);

  midi.length = 0;
  keyDown("a");
  ps.panicAllNotesOff();
  render();
  padDown(2);
  check(ons() === 2, "play/a-press-after-panic-plays-while-the-older-is-held", `note-ons=${ons()}`);
  padUp(2);
  check(offs() === 2, "play/and-its-release-stops-it", `note-offs=${offs()} (one is Panic's)`);
  keyUp("a");

  midi.length = 0;
  latch = true; render();
  keyDown("a");
  latch = false; ps.panicAllNotesOff(); render(); // what Latch off does
  padDown(3);
  check(ons() === 2, "play/a-press-after-latch-off-plays", `note-ons=${ons()}`);
  padUp(3);
  keyUp("a");
  check(!ps.useStudioState().activeNotes.length, "play/nothing-is-left-sounding", `active=${ps.useStudioState().activeNotes}`);
}

console.log(`test_canvas_dsp: ${pass} passed, ${fail} failed`);
if (pass === 0 || fail > 0) process.exit(1);
