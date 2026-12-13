// The part of a compiled canvas patch that is the same for every canvas: it plays SECTIONS.
// compileCanvasToDsp (dspCompiler.ts) writes the parameters and SECTIONS above it.
//
// String.raw: the text below is patch source, not code of this page.
export const CANVAS_ENGINE = String.raw`
// Live clock probe read by Studio Canvas at 60 Hz:
// [0]=sectionIdx, [1]=cycleInSection, [2]=stepInCycle, [3]=cyclePhase(0..1), [4]=filterNorm, [5]=level
const canvasClock = probe("canvasClock", 6);
// Live 64-sample waveform scope (slots 6..69) for OLED wave & spectrum visualizer
const canvasWave = probe("canvasWave", 64);
// Slots 70..73: [0]=running, [1]=tempo in use, [2]=the DAW is playing, [3]=where the scope writes next
const canvasHost = probe("canvasHost", 4);

// The DAW's transport, where the plug-in provides it:
// [block number, playing, tempo (0 = unknown), position, loop start, loop end (0 = no loop)],
// the last three in quarter notes
const TRANSPORT = FOLLOW && typeof __transport !== "undefined" ? __transport : null;

const NEVER = -1e9;
let sr = 48000, dt = 1 / 48000;             // set in init()
let sec = SECTIONS[ACTIVE_SECTION_DEFAULT]; // the section playing now
let bpm = 120, sweep = 0, openNorm = 0;
let inL = 0, inR = 0;                       // what pull() read

// What each kind of block remembers between samples. It is kept in state, so it survives a save.
const MEMORY = {
  "beat": () => ({ kick: 0, kickPhase: 0, snare: 0, snarePhase: 0, hat: 0, hatPrev: 0 }),
  "kick": () => ({ env: 0, phase: 0 }),
  "snare": () => ({ env: 0, phase: 0, at: 0 }),
  "bass": () => ({ env: 0, phase: 0, freq: 55 }),
  "lead": () => ({ env: 0, phase: 0, freq: 220 }),
  "pad": () => ({ p1: 0, p2: 0, p3: 0 }),
  "sample": () => ({ pos: 0, active: 0, end: 0 }),
  "cycle-merge": () => ({}),
  "morph": () => ({}),
  "splice": () => ({}),
  "drive": () => ({ count: 0, holdL: 0, holdR: 0 }),
  "filter": () => ({ lpL: 0, bpL: 0, lpR: 0, bpR: 0 }),
  "echo": () => {
    const len = Math.ceil(sr * 3.05); // a quarter note at Live's slowest tempo, 20 BPM
    return { len, idx: 0, age: 0, last: -1, L: new Float32Array(len), R: new Float32Array(len) };
  },
};

function init() {
  sr = sampleRate > 0 ? sampleRate : 48000;
  dt = 1 / sr;
  if (!state.canvasGraph || state.canvasSr !== sr) {
    state.canvasGraph = true;
    state.canvasSr = sr;
    state.blocks = {};
    state.owners = {};     // section and block on the canvas -> its memory
    state.section = "";    // the section that plays
    state.clocks = {};
    state.running = false;
    state.song = false;
    state.tick = 0;        // sixteenths since the start
    state.stepPhase = 0;   // how far into this one, 0..1
    state.stepIdx = 0;
    state.cycleIdx = 0;
    state.secIdx = ACTIVE_SECTION_DEFAULT;
    state.hostBlock = -1;
    state.hostPlaying = false;
    state.hostPos = 0;
    state.loopEnd = 0;     // of the DAW's loop, when it is inside one
    state.loopLength = 0;
    state.hostBpm = 0;
    state.playKnob = pPlay.value >= 0.5;
    state.hushed = FOLLOW; // a project that follows the DAW opens silent
    state.now = 0;         // samples since the start, playing or not
    state.rng = 0x1234567;
    state.rms = 0; state.waveIdx = 0; state.waveSkip = 0;
    state.midiFreq = 0; state.midiEnv = 0; state.midiPhase = 0;
  }
  assignMemory();
  for (const s of SECTIONS) {
    for (const c of s.clocks) {
      // A rhythm added while playing joins at the next step.
      c.mem = state.clocks[c.key] || (state.clocks[c.key] = { tick: state.running ? state.tick : NEVER });
      c.nodes = [];
    }
    for (const n of s.nodes) {
      n.mem = state.blocks[n.key];
      n.render = RENDER[n.type];
      n.L = 0; n.R = 0;
      s.clocks[n.clock].nodes.push(n);
    }
  }
}

// Gives every key its memory. An edit can give a block another key (the second Kick Lab becomes the
// first), and it goes on sounding with the memory it had. The section that plays goes first.
function assignMemory() {
  const before = state.blocks, owners = state.owners || {}; // none yet: an earlier version saved it
  const blocks = state.blocks = {}, taken = new Set();
  state.owners = {};
  const take = (key, mem) => {
    if (blocks[key] || !mem || taken.has(mem)) return;
    blocks[key] = mem;
    taken.add(mem);
  };
  const ownerOf = (s, n) => s.id + "/" + n.id;
  const order = SECTIONS.slice().sort((a, b) => (b.id === state.section) - (a.id === state.section));
  for (const s of order) for (const n of s.nodes) take(n.key, owners[ownerOf(s, n)]);
  for (const s of order) {
    for (const n of s.nodes) {
      take(n.key, before[n.key]);
      state.owners[ownerOf(s, n)] = blocks[n.key] || (blocks[n.key] = MEMORY[n.type]());
    }
  }
}

function nextNoise() {
  let x = state.rng | 0;
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
  state.rng = x;
  return x / 2147483648;
}

// ------------------------------------------------------------------ Rhythm

const isActive = () => sec === SECTIONS[ACTIVE_SECTION_DEFAULT];
// Each step has its own threshold, so turning Density down always drops the same steps first.
const keeps = (c, s) => ((s * 7 + 3) % 16) / 16 < (c.live && isActive() ? pDensity.value : c.density);
const kickHit = (c, s) => c.kick[s] && ((s & 15) === 0 || keeps(c, s));
const snareHit = (c, s) => c.snare[s] && keeps(c, s + 2);
const hatHit = (c, s) => c.hat[s] && keeps(c, s + 5);
const anyHit = (c, s) => kickHit(c, s) || snareHit(c, s) || hatHit(c, s);

// A step of rhythm c is due: play the blocks that follow it. With a Beat Grid on its orange input
// a block plays on that grid's steps. Without one it keeps a steady rhythm of its own.
function fire(c) {
  const step = state.stepIdx, cycle = state.cycleIdx;
  const s = (cycle * 16 + step) % c.steps;
  const kick = c.steady ? (step & 3) === 0 : kickHit(c, s);
  for (const n of c.nodes) {
    const m = n.mem;
    if (n.type === "beat") {
      const fill = c.fillEvery > 0 && (cycle + 1) % c.fillEvery === 0 && step >= 12;
      if (kick && !n.a.length) { m.kick = 1; m.kickPhase = 0; } // Kick In replaces the grid's own kick
      if (snareHit(c, s) || fill) { m.snare = fill ? 0.85 : 1; m.snarePhase = 0; }
      if (hatHit(c, s) || (fill && (step & 1) === 0)) m.hat = (step & 1) === 0 ? 0.85 : 0.55;
    } else if (n.type === "kick") {
      if (kick) { m.env = 1; m.phase = 0; }
    } else if (n.type === "snare") {
      if (c.steady ? step === 4 || step === 12 || step === 14 : snareHit(c, s)) {
        m.env = 1; m.phase = 0; m.at = state.stepPhase;
      }
    } else if (n.type === "bass") {
      if ((step & 1) === 0 && (c.steady || anyHit(c, s))) {
        m.freq = mtof(n.root + sec.scale[((step >> 1) + cycle) % sec.scale.length]);
        m.env = 1;
      }
    } else if (n.type === "lead") {
      const stride = n.motion > 0.65 ? 1 : n.motion > 0.35 ? 2 : 4;
      if (step % stride === 0 && (c.steady || anyHit(c, s))) {
        const octave = (step + cycle) % 4 === 0 ? 12 : 0;
        m.freq = mtof(57 + sec.scale[(step + cycle * 2) % sec.scale.length] + octave);
        m.env = 0.9;
      }
    } else if (n.type === "sample") {
      const file = SAMPLES[n.file];
      if (!file || !file.ready || !(file.frames > 0)) continue;
      if (n.mode === "beat" && kick) {
        m.pos = n.start * file.frames;
        m.active = 1;
      } else if (n.mode === "chop" && (step & 1) === 0 && (c.steady || anyHit(c, s))) {
        const slice = ((step >> 1) + cycle) % 4;
        m.pos = ((n.start + slice * 0.2) % 0.95) * file.frames;
        m.end = Math.max(m.pos, n.start * file.frames) + 0.2 * file.frames; // where the slice ends
        m.active = 1;
      }
    }
  }
}

// Fires each rhythm's step once, late by its swing on the off-beats.
function runClocks() {
  const tick = state.tick, phase = state.stepPhase;
  for (const c of sec.clocks) {
    const last = c.mem.tick;
    if (last === tick) continue;
    const due = state.stepIdx & 1 ? c.swing : 0;
    if (phase < due) continue;
    // The DAW's position can land a hair before the step just played. That is not a new step.
    if (last === tick + 1 && phase > 0.5) continue;
    c.mem.tick = tick;
    if (phase - due < 0.5) fire(c); // started in the middle of a step: wait for the next one
  }
}

// --------------------------------------------------------------- Transport

const wrap = (x, n) => ((x % n) + n) % n;

// Puts the canvas where the DAW is: bar 1 is the first cycle of the section, or of the song.
function locate(tick, fullSong) {
  state.tick = tick;
  state.stepIdx = wrap(tick, 16);
  let bar = Math.floor(tick / 16);
  if (fullSong) {
    let total = 0;
    for (const s of SECTIONS) total += s.cycles;
    bar = wrap(bar, total);
    let i = 0;
    while (bar >= SECTIONS[i].cycles) bar -= SECTIONS[i++].cycles;
    state.secIdx = i;
    sec = SECTIONS[i];
  }
  state.cycleIdx = wrap(bar, sec.cycles);
}

// The canvas's own clock: one sixteenth on.
function advance(fullSong) {
  state.stepPhase -= 1;
  state.tick++;
  state.stepIdx = (state.stepIdx + 1) & 15;
  if (state.stepIdx !== 0 || ++state.cycleIdx < sec.cycles) return;
  state.cycleIdx = 0;
  if (fullSong) {
    state.secIdx = (state.secIdx + 1) % SECTIONS.length;
    sec = SECTIONS[state.secIdx];
  }
}

// What was cut off by a stop is not heard at the next start.
function forgetNotes() {
  for (const s of SECTIONS) {
    for (const n of s.nodes) {
      const m = n.mem;
      if (n.type === "beat") { m.kick = 0; m.snare = 0; m.hat = 0; }
      else if (n.type === "sample") { m.pos = 0; m.active = 0; }
      else if (m.env > 0) m.env = 0;
    }
  }
}

// Moves time on by one sample. Returns whether the canvas is playing.
function runTransport() {
  const fullSong = pSong.value >= 0.5;
  if (!fullSong) state.secIdx = ACTIVE_SECTION_DEFAULT;
  else if (state.secIdx >= SECTIONS.length) state.secIdx = 0;
  sec = SECTIONS[state.secIdx];

  const wasHost = state.hostPlaying;
  if (!TRANSPORT) {
    state.hostPlaying = false;
    state.hostBpm = 0;
  } else if (TRANSPORT[0] !== state.hostBlock) { // a new block: where is the DAW now?
    state.hostBlock = TRANSPORT[0];
    state.hostPlaying = TRANSPORT[1] > 0;
    state.hostBpm = TRANSPORT[2];
    state.hostPos = TRANSPORT[3] * 4;
    const inLoop = TRANSPORT[3] < TRANSPORT[5];
    state.loopEnd = inLoop ? TRANSPORT[5] * 4 : Infinity;
    state.loopLength = (TRANSPORT[5] - TRANSPORT[4]) * 4;
  }
  bpm = state.hostBpm > 0 ? state.hostBpm : clamp(pBpm.value, 65, 180);

  // When the DAW stops, so does the canvas, even if Play was pressed here. Pressing it again plays.
  const playKnob = pPlay.value >= 0.5;
  if (!FOLLOW) state.hushed = false;
  else if (wasHost && !state.hostPlaying) state.hushed = true;
  else if (playKnob && !state.playKnob) state.hushed = false;
  state.playKnob = playKnob;

  const running = state.hostPlaying || (playKnob && !state.hushed);
  if (running !== state.running || wasHost !== state.hostPlaying) {
    for (const s of SECTIONS) for (const c of s.clocks) c.mem.tick = NEVER;
    if (running && !state.running) {
      forgetNotes();
      if (!state.hostPlaying) { // Play starts at the top of the selected section
        state.secIdx = ACTIVE_SECTION_DEFAULT;
        sec = SECTIONS[state.secIdx];
        state.tick = 0; state.stepPhase = 0; state.stepIdx = 0; state.cycleIdx = 0;
      }
    }
    state.running = running;
  }
  // Full Song switched on while a section loops: from that section's first cycle, without missing a beat.
  if (fullSong && !state.song && running && !state.hostPlaying) state.cycleIdx = 0;
  const switched = fullSong !== state.song;
  state.song = fullSong;
  if (!running) return false;

  const stepInc = (bpm / 60) * 4 * dt;
  if (state.hostPlaying) {
    // The DAW's loop can end inside a block.
    if (state.hostPos >= state.loopEnd) state.hostPos -= state.loopLength;
    const tick = Math.floor(state.hostPos);
    if (tick !== state.tick || !wasHost || switched) locate(tick, fullSong);
    state.stepPhase = state.hostPos - tick;
    state.hostPos += stepInc;
    runClocks();
  } else {
    if (state.cycleIdx >= sec.cycles) state.cycleIdx = 0;
    if (state.stepPhase >= 1) advance(fullSong);
    runClocks();
    state.stepPhase += stepInc;
  }
  return true;
}

// ------------------------------------------------------------------ Blocks

// Adds up the blocks wired into an input.
function pull(from) {
  inL = 0; inR = 0;
  for (let i = 0; i < from.length; i++) {
    const n = sec.nodes[from[i]];
    inL += n.L; inR += n.R;
  }
}

function blend(n, gA, gB) {
  pull(n.a);
  const l = inL * gA, r = inR * gA;
  pull(n.b);
  n.L = l + inL * gB; n.R = r + inR * gB;
}

const RENDER = {
  "beat"(n, m, playing) {
    let l = 0, r = 0;
    if (playing) {
      const kit = n.kit;
      if (m.kick > 0.0005) {
        const base = kit === "punch" ? 52 : kit === "crisp" ? 58 : kit === "lofi" ? 46 : 40;
        const drop = kit === "punch" ? 180 : kit === "crisp" ? 210 : 120;
        m.kickPhase = (m.kickPhase + (base + drop * m.kick * m.kick) * dt) % 1;
        let k = Math.sin(m.kickPhase * TWO_PI) * m.kick * 0.72;
        if (kit === "punch" || kit === "lofi") k = Math.tanh(k * 2.1) * 0.78;
        l += k; r += k;
        m.kick *= Math.exp(-dt * (kit === "808" ? 10.5 : kit === "punch" ? 19 : 16));
      }
      if (m.snare > 0.0005) {
        m.snarePhase = (m.snarePhase + (kit === "crisp" ? 240 : kit === "lofi" ? 150 : 185) * dt) % 1;
        const mix = kit === "crisp" ? 0.8 : 0.65;
        const x = (nextNoise() * mix + Math.sin(m.snarePhase * TWO_PI) * (1 - mix)) * m.snare * 0.44;
        l += x; r += x;
        m.snare *= Math.exp(-dt * (kit === "crisp" ? 30 : 22));
      }
      if (m.hat > 0.0005) {
        const noise = nextNoise();
        const x = (noise - m.hatPrev) * m.hat * (kit === "crisp" ? 0.28 : 0.21);
        m.hatPrev = noise;
        l += x * 0.92; r += x * 1.08;
        m.hat *= Math.exp(-dt * (kit === "lofi" ? 38 : 58));
      }
    }
    pull(n.a);
    n.L = l + inL; n.R = r + inR;
  },

  "kick"(n, m, playing) {
    let x = 0;
    if (playing && m.env > 0.0005) {
      const drop = n.style === "zap" ? 420 : n.style === "punch" ? 210 : n.style === "sub" ? 70 : 145;
      m.phase = (m.phase + (n.pitch + drop * m.env * m.env) * dt) % 1;
      x = Math.sin(m.phase * TWO_PI);
      if (n.style === "zap") x = x * 0.6 + (m.phase * 2 - 1) * 0.4;
      x = Math.tanh(x * (1.1 + n.punch * 2.6)) * m.env * 0.78;
      m.env *= Math.exp(-dt * (4.5 + (1 - n.decay) * 24));
    }
    n.L = x; n.R = x;
  },

  "snare"(n, m, playing) {
    let x = 0;
    if (playing && m.env > 0.0005) {
      const base = 160 + n.tone * 440;
      m.phase = (m.phase + (n.style === "zap" ? base + 700 * m.env * m.env : base) * dt) % 1;
      const tone = Math.sin(m.phase * TWO_PI), noise = nextNoise();
      if (n.style === "clap") {
        const burst = m.env > 0.7 && ((state.stepPhase - m.at + 1) * 12) % 1 >= 0.55 ? 0.2 : 1;
        x = noise * m.env * burst * 0.55;
      } else if (n.style === "rim") {
        x = (tone * 0.75 + noise * 0.25) * m.env * 0.55;
      } else if (n.style === "zap") {
        x = Math.tanh(tone * 2.4) * m.env * 0.48;
      } else {
        x = (noise * (0.4 + n.snap * 0.5) + tone * 0.4) * m.env * 0.5;
      }
      m.env *= Math.exp(-dt * (10 + (1 - n.decay) * 34));
    }
    n.L = x; n.R = x;
  },

  "bass"(n, m, playing) {
    let x = 0;
    if (playing && m.env > 0.0005) {
      m.phase = (m.phase + m.freq * dt) % 1;
      const saw = n.grit * 0.55;
      x = (Math.sin(m.phase * TWO_PI) * (1 - saw) + (m.phase * 2 - 1) * saw) * m.env * 0.36;
      m.env *= Math.exp(-dt * 7.5);
    }
    n.L = x; n.R = x;
  },

  "lead"(n, m, playing) {
    let x = 0;
    if (playing && m.env > 0.0005) {
      m.phase = (m.phase + m.freq * dt) % 1;
      const saw = n.bite * 0.7;
      x = ((1 - 4 * Math.abs(m.phase - 0.5)) * (1 - saw) + (m.phase * 2 - 1) * saw) * m.env * 0.25;
      m.env *= Math.exp(-dt * 14);
    }
    n.L = x; n.R = x;
  },

  "pad"(n, m, playing) {
    n.L = 0; n.R = 0;
    if (!playing) return;
    m.p1 = (m.p1 + mtof(45 + sec.scale[0]) * dt) % 1;
    m.p2 = (m.p2 + mtof(45 + sec.scale[1]) * 1.003 * dt) % 1;
    m.p3 = (m.p3 + mtof(45 + sec.scale[3]) * 0.997 * dt) % 1;
    const x1 = Math.sin(m.p1 * TWO_PI), x2 = Math.sin(m.p2 * TWO_PI);
    const x3 = (m.p3 * 2 - 1) * n.shimmer * 0.35;
    const gain = 0.08 + n.warmth * 0.1;
    n.L = (x1 * 0.5 + x2 * 0.35 + x3) * gain;
    n.R = (x1 * 0.5 + x2 * 0.45 - x3) * gain;
  },

  "sample"(n, m, playing) {
    n.L = 0; n.R = 0;
    const file = SAMPLES[n.file], loop = n.mode === "loop";
    if (!playing || !file || !file.ready || !(file.frames > 0) || !file.channels.length) return;
    if (!loop && m.active !== 1) return;
    if (n.mode === "chop" && m.end > 0 && m.pos >= m.end) { m.active = 0; return; }
    const start = Math.floor(n.start * file.frames);
    let p = Math.max(m.pos, start);
    if (p >= file.frames) {
      if (!loop) { m.active = 0; return; }
      p = start;
    }
    const i = Math.floor(p), j = i + 1 < file.frames ? i + 1 : i, f = p - i;
    const l = file.channels[0], r = file.channels.length > 1 ? file.channels[1] : l;
    n.L = (l[i] + (l[j] - l[i]) * f) * n.gain * 0.85;
    n.R = (r[i] + (r[j] - r[i]) * f) * n.gain * 0.85;
    m.pos = p + Math.pow(2, n.pitch / 12) * (file.sampleRate / sr);
  },

  // Cycle Merger: alternates or fuses Sound A and Sound B.
  "cycle-merge"(n) {
    const cycle = state.cycleIdx;
    if (n.mode === "alt-cyc" || n.mode === "alt-hit") {
      const onB = n.mode === "alt-cyc" ? cycle & 1 : (state.stepIdx >> 1) & 1;
      blend(n, onB ? 0 : 1.15, onB ? 1.15 : 0);
    } else if (n.mode === "bar4-b") {
      const onB = (cycle + 1) % 4 === 0;
      blend(n, onB ? 0.1 : 1.1, onB ? 1.2 : 0);
    } else {
      blend(n, 1.1 - n.balance * 0.8, 0.3 + n.balance * 0.8);
    }
  },

  // Fuse / Morph: a balance between its two inputs, by hand or once around over the section.
  "morph"(n) {
    let x = n.live && isActive() ? pMorph.value : n.blend;
    if (n.auto) x = 0.5 + 0.45 * Math.sin(sweep * TWO_PI);
    blend(n, 1.15 - x * 0.75, 0.4 + x * 0.85);
  },

  // Splice / Fill: stutters what goes in at the end of each cycle, harder on fill cycles.
  "splice"(n, m, playing) {
    pull(n.a);
    let gate = 1;
    if (playing && n.glitch > 0.1) {
      const fill = (state.cycleIdx + 1) % n.every === 0;
      if (state.stepIdx >= (fill ? 10 : 14) && (state.stepPhase * (fill ? 6 : 4)) % 1 >= 1 - n.glitch * 0.65) {
        gate = 0.12;
      }
    }
    n.L = inL * gate; n.R = inR * gate;
  },

  // Drive / Dirt: overdrive, then fewer samples and fewer levels.
  "drive"(n, m) {
    pull(n.a);
    const gain = 1 + n.amount * 7.5;
    n.L = Math.tanh(inL * gain) * 0.88;
    n.R = Math.tanh(inR * gain) * 0.88;
    if (n.crush <= 0.05) return;
    if (++m.count >= 1 + Math.floor(n.crush * 22)) {
      const levels = Math.max(4, Math.floor(64 - n.crush * 54));
      m.count = 0;
      m.holdL = Math.round(n.L * levels) / levels;
      m.holdR = Math.round(n.R * levels) / levels;
    }
    n.L = m.holdL; n.R = m.holdR;
  },

  // Filter Build: a resonant low-pass, swept over the section's cycles with Auto-sweep.
  "filter"(n, m) {
    pull(n.a);
    let l = inL, r = inR;
    pull(n.b);
    l += inL; r += inR;
    let open = n.live && isActive() ? pFilter.value : n.open;
    if (n.auto) {
      if (n.curve === "rise") open = clamp(open * 0.35 + sweep * 0.8, 0.05, 1);
      else if (n.curve === "fall") open = clamp(0.1 + (1 - sweep) * open, 0.05, 1);
      else if (n.curve === "rise-drop") open = sweep < 0.75 ? clamp(0.18 + (sweep / 0.75) * 0.82, 0.05, 1) : 0.96;
    }
    if (n.live) openNorm = open;
    const cutoff = Math.min(140 * Math.pow(80, open), sr * 0.42);
    const f = Math.min(0.85, 2 * Math.sin(Math.PI * cutoff * dt));
    const q = Math.max(0.18, 1 - n.res * 0.78);
    m.bpL += f * (l - m.lpL - q * m.bpL);
    m.lpL += f * m.bpL;
    m.bpR += f * (r - m.lpR - q * m.bpR);
    m.lpR += f * m.bpR;
    n.L = m.lpL; n.R = m.lpR;
  },

  // Space & Echo: a delay in time with the tempo that crosses over between left and right.
  "echo"(n, m) {
    pull(n.a);
    const space = n.live && isActive() ? pEcho.value : n.space;
    const delay = clamp(Math.floor((60 / bpm) * n.beats * sr), 64, m.len - 2);
    const read = (m.idx - delay + m.len) % m.len;
    // After a while in a section without this echo, what it still holds is old.
    if (m.last !== state.now - 1) m.age = 0;
    m.last = state.now;
    const heard = m.age >= delay;
    if (m.age < m.len) m.age++;
    const wetL = heard ? m.L[read] : 0, wetR = heard ? m.R[(read + 37) % m.len] : 0;
    const feedback = 0.25 + space * 0.52;
    m.L[m.idx] = inL + wetR * feedback;
    m.R[m.idx] = inR + wetL * feedback;
    m.idx = (m.idx + 1) % m.len;
    n.L = inL * (1 - space * 0.35) + wetL * space * 0.65;
    n.R = inR * (1 - space * 0.35) + wetR * space * 0.65;
  },
};

// ------------------------------------------------------------------- Sound

function onMidi(m) {
  if (m.type === "noteOn" && m.velocity > 0) {
    state.midiFreq = mtof(m.note);
    state.midiEnv = 0.4 + 0.6 * (m.velocity / 127);
  } else if (m.type === "noteOff") {
    state.midiEnv *= 0.25;
  }
}

function process(inputs, outputs) {
  state.now++;
  const playing = runTransport();
  state.section = sec.id; // the transport can have moved on to the next one
  const cyclePhase = (state.stepIdx + Math.min(1, state.stepPhase)) / 16;
  sweep = (state.cycleIdx + cyclePhase) / sec.cycles;
  openNorm = pFilter.value;

  const nodes = sec.nodes;
  for (let i = 0; i < nodes.length; i++) nodes[i].render(nodes[i], nodes[i].mem, playing);
  pull(sec.out);

  // MIDI notes play a simple synth on top.
  if (state.midiEnv > 0.0005 && state.midiFreq > 20) {
    state.midiPhase = (state.midiPhase + state.midiFreq * dt) % 1;
    const x = (state.midiPhase * 2 - 1) * state.midiEnv * 0.22;
    state.midiEnv *= Math.exp(-dt * 4);
    inL += x; inR += x;
  }

  // Soft ceiling limiter + Master Level
  // The Level parameter is the selected section's. Turned away from it, it moves the others along.
  const own = SECTIONS[ACTIVE_SECTION_DEFAULT].level;
  const level = (isActive() ? pLevel.value : own <= 0 ? sec.level : Math.min(1, (sec.level * pLevel.value) / own)) * 1.25;
  const outL = Math.tanh(inL * level);
  const outR = Math.tanh(inR * level);
  outputs[0] = outL;
  outputs[1] = outR;

  // Publish 60Hz probes for live Canvas Cycles, Playhead, Song Strip & OLED Scope
  state.rms = state.rms * 0.995 + Math.max(Math.abs(outL), Math.abs(outR)) * 0.005;
  state.waveSkip = (state.waveSkip + 1) & 7;
  if (state.waveSkip === 0) {
    canvasWave.values[state.waveIdx] = (outL + outR) * 0.5;
    state.waveIdx = (state.waveIdx + 1) & 63;
  }
  const clock = canvasClock.values, host = canvasHost.values;
  clock[0] = state.secIdx;
  clock[1] = state.cycleIdx;
  clock[2] = state.stepIdx;
  clock[3] = cyclePhase;
  clock[4] = openNorm;
  clock[5] = state.rms;
  host[0] = playing ? 1 : 0;
  host[1] = bpm;
  host[2] = state.hostPlaying ? 1 : 0;
  host[3] = state.waveIdx;
}
`;
