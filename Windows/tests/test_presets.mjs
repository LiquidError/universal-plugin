// Automated DSP compile + render verification for every Inspiration Gallery preset.
// Extracts all presets from Windows/ui/src/presets/inspiration.ts and runs each through
// build/uprender.exe with MIDI or audio input to guarantee zero compile/runtime errors and audible output.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "..");
const presetFile = path.join(root, "Windows", "ui", "src", "presets", "inspiration.ts");
const uprender = path.join(root, "build", process.platform === "win32" ? "uprender.exe" : "uprender");
const outDir = path.join(root, "tests", "out");
fs.mkdirSync(outDir, { recursive: true });

const src = fs.readFileSync(presetFile, "utf8");
const re = /id:\s*"([^"]+)"[\s\S]*?category:\s*"([^"]+)"[\s\S]*?code:\s*`([\s\S]*?)`/g;

let pass = 0;
let fail = 0;
let match;
while ((match = re.exec(src)) !== null) {
  const [, id, cat, code] = match;
  const tmp = path.join(outDir, `preset-${id}.js`);
  fs.writeFileSync(tmp, code, "utf8");
  const args =
    cat === "FX"
      ? [tmp, "--input", "sine", "--blocks", "100", "--expect-rms", "0:0.05:1"]
      : [tmp, "--midi", "0:903C64", "--blocks", "200", "--expect-rms", "0:0.005:1"];
  try {
    execFileSync(uprender, args, { encoding: "utf8", stdio: "pipe", cwd: root });
    console.log(`PASS  preset/${id}`);
    pass++;
  } catch (err) {
    const out = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    console.error(`FAIL  preset/${id}\n      ${out.replace(/\r?\n/g, "\n      ")}`);
    fail++;
  }
}

console.log(`test_presets: ${pass} passed, ${fail} failed`);
if (pass === 0 || fail > 0) process.exit(1);
