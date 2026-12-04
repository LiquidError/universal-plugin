'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Host } = require('./host');

function lib() {
  const h = new Host({ sampleRate: 48000 });
  return { h, g: (expr) => vm.runInContext(expr, h.context) };
}

test('math helpers', () => {
  const { g } = lib();
  assert.equal(g('mtof(69)'), 440);
  assert.ok(Math.abs(g('mtof(81)') - 880) < 1e-9);
  assert.ok(Math.abs(g('ftom(440)') - 69) < 1e-9);
  assert.ok(Math.abs(g('dbToGain(-20)') - 0.1) < 1e-9);
  assert.ok(Math.abs(g('gainToDb(2)') - 6.0206) < 1e-3);
  assert.equal(g('clamp(5, 0, 1)'), 1);
  assert.equal(g('lerp(0, 10, 0.25)'), 2.5);
});

// Signals compute once per frame: a "step" advances the runtime's frame counter and reads.
function stepper(g) {
  const rt = g('__rt');
  return (s) => { rt.frame++; return s.value; };
}

test('ADSR: attack reaches 1, decays to sustain, releases to idle from the current value', () => {
  const { g } = lib(); const step = stepper(g);
  const env = g('new ADSR(0.001, 0.01, 0.5, 0.02)');
  env.trigger();
  let max = 0;
  for (let i = 0; i < 48; i++) max = Math.max(max, step(env));   // 1 ms attack = 48 samples
  assert.ok(max >= 1 - 1e-6, `attack peaked at ${max}`);
  for (let i = 0; i < 48000 * 0.05; i++) step(env);
  assert.ok(Math.abs(env.value - 0.5) < 1e-3, `sustain ${env.value}`);
  assert.equal(env.stage, 3);
  env.release();
  const start = env.value;
  const first = step(env);
  assert.ok(first < start && first > 0.4, 'release starts from the current value');
  for (let i = 0; i < 48000 * 0.1; i++) step(env);
  assert.ok(env.idle);
  assert.equal(env.value, 0);
  // retrigger from idle then trigger mid-release: no jump to zero
  env.trigger(); for (let i = 0; i < 100; i++) step(env);
  env.release(); step(env);
  const mid = env.value;
  env.trigger();
  assert.ok(Math.abs(step(env) - mid) < 0.05, 'retrigger continues from where it was');
  // the same frame, read twice: the same number (memoized)
  const once = step(env);
  assert.equal(env.value, once);
});

test('ADSR times can be params or functions, read as they change', () => {
  const { g } = lib(); const step = stepper(g);
  const knob = { value: 0.001 };
  const env = g('(k) => new ADSR(k, 0.01, 0.3, 0.2)')(knob);
  env.trigger();
  for (let i = 0; i < 48; i++) step(env);
  assert.equal(env.stage, 2, '1 ms attack done in 48 frames');
  for (let i = 0; i < 2000; i++) step(env);          // decay settles at the sustain level
  assert.equal(env.stage, 3);
  knob.value = 0.1; env.trigger();                   // a longer attack, from the knob
  for (let i = 0; i < 480; i++) step(env);
  assert.equal(env.stage, 1, 'still attacking after 10 ms of a 100 ms attack');
});

test('oscillators: saw in range with ~zero mean; pulse has 50% duty, width is an input; sine has unit amplitude', () => {
  const { g } = lib(); const step = stepper(g);
  const saw = g('new Saw(440)');
  let sum = 0, min = 1, max = -1;
  for (let i = 0; i < 48000; i++) { const v = step(saw); sum += v; min = Math.min(min, v); max = Math.max(max, v); }
  assert.ok(Math.abs(sum / 48000) < 0.01, `saw mean ${sum / 48000}`);
  assert.ok(min >= -1.3 && max <= 1.3, `saw range ${min}..${max}`);
  const width = { value: 0.5 };
  const pulse = g('(w) => new Pulse(440, w)')(width);
  let pos = 0;
  for (let i = 0; i < 48000; i++) if (step(pulse) > 0) pos++;
  assert.ok(Math.abs(pos / 48000 - 0.5) < 0.01, `duty ${pos / 48000}`);
  width.value = 0.25; pos = 0;
  for (let i = 0; i < 48000; i++) if (step(pulse) > 0) pos++;
  assert.ok(Math.abs(pos / 48000 - 0.25) < 0.01, `duty with width 0.25: ${pos / 48000}`);
  const sine = g('new Sine(440)');
  let smax = 0;
  for (let i = 0; i < 4800; i++) smax = Math.max(smax, step(sine));
  assert.ok(smax > 0.999);
  const tri = g('new Tri(440)');
  let tmin = 1, tmax = -1;
  for (let i = 0; i < 4800; i++) { const v = step(tri); tmin = Math.min(tmin, v); tmax = Math.max(tmax, v); }
  assert.ok(tmin < -0.99 && tmax > 0.99);
  const ph = g('new Phasor(1000)');
  step(ph); assert.ok(Math.abs(step(ph) - 1000 / 48000) < 1e-9, 'a phasor is the ramp 0..1');
  const osc = g('new Saw(440)'); osc.freq = 880;       // the frequency is re-assignable
  step(osc); assert.ok(Math.abs(osc.inc - 880 / 48000) < 1e-12);
});

test('Sine.pm: phase modulation by another sine puts sidebands at carrier ± modulator, and self-modulation stays in tune', () => {
  const { g } = lib(); const step = stepper(g);
  const N = 8192, buf = new Float32Array(N);
  const mod = g('new Sine(2000)'), car = g('(m) => new Sine(500).pm(() => 1.0 * m.value)')(mod);
  for (let i = 0; i < N; i++) buf[i] = step(car);
  const power = (f) => { let re = 0, im = 0; for (let n = 0; n < N; n++) { const w = 2 * Math.PI * f * n / 48000; re += buf[n] * Math.cos(w); im -= buf[n] * Math.sin(w); } return Math.sqrt(re * re + im * im) / N; };
  assert.ok(power(500) > 0.3, `carrier (${power(500).toFixed(3)})`);
  assert.ok(power(2500) > 0.15 && power(1500) > 0.15, `sidebands at 500 ± 2000 (${power(2500).toFixed(3)}, ${power(1500).toFixed(3)})`);
  assert.ok(power(2000) < 0.02, 'the modulator itself is not heard');
  const fb = g('() => { const s = new Sine(440); s.pm(() => 0.9 * s.value); return s; }')();   // op-6 style feedback
  let z = 0, last = 0; for (let i = 0; i < 48000; i++) { const v = step(fb); if (i && (v >= 0) !== (last >= 0)) z++; last = v; }
  assert.ok(Math.abs(z / 2 - 440) < 2, `self-modulated sine still at 440 Hz (${z / 2} crossings/s)`);
});

test('SVF: lowpass passes a low tone and attenuates a high one; the other outputs share the step', () => {
  const { g } = lib(); const step = stepper(g);
  function level(freqHz, cutoff, which) {
    const src = { value: 0 };
    const f = g('(src, fc, out) => new SVF(src, fc, 0.707, out)')(src, cutoff, which || 'low');
    let s = 0, n = 48000;
    for (let i = 0; i < n; i++) { src.value = Math.sin(2 * Math.PI * freqHz * i / 48000); const y = step(f); if (i > n / 2) s += y * y; }
    return Math.sqrt(s / (n / 2));
  }
  const low = level(100, 1000), high = level(8000, 1000);
  assert.ok(low > 0.68 && low < 0.72, `100 Hz through 1 kHz LP: ${low}`);
  assert.ok(high < 0.03, `8 kHz through 1 kHz LP: ${high}`);
  assert.ok(level(8000, 1000, 'high') > 0.68 && level(100, 1000, 'high') < 0.03, 'highpass is the complement');
  // the other responses are read from the same step: .high forces this frame's compute
  const src = { value: 1 }, f = g('(src) => new SVF(src, 1000, 0.707)')(src), rt = g('__rt');
  rt.frame++; const hp1 = f.high, lp1 = f.value, hp2 = f.high;
  assert.equal(hp1, hp2); assert.ok(Math.abs(hp1 + lp1 + f.k * f.band - 1) < 1e-9, 'one step: the parts add up to the input');
  // chaining builds the same filter
  const chained = g('(src) => signal(src).hpf(1000, 0.707)')(src);
  assert.equal(chained.output, 'high'); assert.ok(chained instanceof g('SVF'));
  assert.throws(() => g('new SVF(0, 1000, 1, "wat")'), /output must be/);
});

test('Biquad lowpass and highpass behave; unknown type throws', () => {
  const { g } = lib(); const step = stepper(g);
  function level(type, freqHz, cutoff) {
    const src = { value: 0 };
    const f = g('(src, type, fc) => new Biquad(src, type, fc, 0.707)')(src, type, cutoff);
    let s = 0, n = 48000;
    for (let i = 0; i < n; i++) { src.value = Math.sin(2 * Math.PI * freqHz * i / 48000); const y = step(f); if (i > n / 2) s += y * y; }
    return Math.sqrt(s / (n / 2));
  }
  assert.ok(level('lowpass', 100, 1000) > 0.68);
  assert.ok(level('lowpass', 8000, 1000) < 0.03);
  assert.ok(level('highpass', 8000, 1000) > 0.68);
  assert.ok(level('highpass', 100, 1000) < 0.03);
  assert.throws(() => g('new Biquad(0, "wat", 100, 1)'), /unknown type/);
  assert.throws(() => g('new Biquad()'), /input is missing/);
});

test('Smoother converges to its target; OnePole and DCBlocker do their jobs; Delay delays', () => {
  const { g } = lib(); const step = stepper(g);
  const target = { value: 1 };
  const s = g('(t) => new Smoother(t, 10, 0)')(target);
  for (let i = 0; i < 4800; i++) step(s);   // 100 ms = 10 time constants
  assert.ok(s.value > 0.9999);
  const op = g('new OnePole(1, 100)');
  for (let i = 0; i < 48000; i++) step(op);
  assert.ok(Math.abs(step(op) - 1) < 1e-6);
  const dc = g('new DCBlocker(1)');
  let y = 0;
  for (let i = 0; i < 48000; i++) y = step(dc);
  assert.ok(Math.abs(y) < 1e-3, `dc blocker output ${y}`);
  const src = { value: 0 };
  const d = g('(src) => new Delay(src, 0.01, 0.1)')(src);        // 10 ms = 480 frames
  src.value = 1; step(d); src.value = 0;
  let at = -1; for (let i = 1; i < 1000 && at < 0; i++) if (step(d) > 0.5) at = i;
  assert.equal(at, 480, `the impulse comes out 480 frames later (${at})`);
});

test('Noise is bounded and not constant', () => {
  const { g } = lib(); const step = stepper(g);
  const n = g('new Noise(1)');
  let min = 1, max = -1;
  for (let i = 0; i < 10000; i++) { const v = step(n); min = Math.min(min, v); max = Math.max(max, v); }
  assert.ok(min >= -1 && max < 1 && max - min > 1.5);
});

test('MIDI helpers decode records', () => {
  const { h, g } = lib();
  h.noteOn(60, 100, 300, 2);
  h.cc(64, 127, 5);
  const seen = [];
  g('midiForEach')(h.midi, h.midiCount, (st, d1, d2, off, ch) => seen.push([st, d1, d2, off, ch]));
  assert.deepEqual(seen, [[0x90, 60, 100, 300, 2], [0xB0, 64, 127, 5, 0]]);
  assert.equal(g('midiOffset')(h.midi, 0), 300);
  assert.equal(g('midiStatus')(h.midi, 1), 0xB0);
  assert.equal(g('NOTE_ON'), 0x90);
});

test('hard sync: the slave restarts its phase at the master\'s rising zero crossings, at the fraction of a sample where they are', () => {
  const { g } = lib(); const step = stepper(g);
  const master = g('new Sine(100)');
  const slave = g('(m) => new Saw(237, 0, m)')(master);
  let crossings = 0, restarts = 0, fracOK = true, prev = 0;
  for (let i = 0; i < 9600; i++) {
    step(slave);                                                   // reads the master itself
    const v = master.value;
    if (prev < 0 && v >= 0) {
      crossings++;
      if (slave.syncFrom >= 0) restarts++;
      const d = 1 - (-prev / (v - prev)), expectedPhase = d * slave.inc + slave.inc;   // restarted d samples ago, then advanced once
      if (Math.abs(slave.phase - expectedPhase) > 1e-9) fracOK = false;
    }
    prev = v;
  }
  assert.equal(crossings, 19, '100 Hz: 20 cycles in 0.2 s, the first crossing at sample 0 not counted');
  assert.equal(restarts, crossings, 'the slave restarted at every one');
  assert.ok(fracOK, 'from the fraction of the sample where the master crossed');
  // any master wave works the same: a square at the same frequency restarts at the same samples as the sine
  const s2 = g('(m) => new Saw(237, 0, m)')(g('new Pulse(100, 0.5)')), s3 = g('(m) => new Saw(237, 0, m)')(g('new Sine(100)'));
  let same = true;
  for (let i = 0; i < 9600; i++) { step(s2); step(s3); if ((s2.syncFrom >= 0) !== (s3.syncFrom >= 0)) same = false; }
  assert.ok(same, 'a square and a sine master restart the slave on the same samples');
  // the chain forms: pulse(width, sync, phase), saw(phase, sync); a sync that is not a signal is refused
  const p = g('(m) => signal(300).pulse(0.3, m, 0.1)')(master);
  assert.equal(p.sync, master); assert.equal(p.phase, 0.1);
  assert.equal(g('(m) => signal(300).saw(0.2, m)')(master).sync, master);
  assert.throws(() => g('(m) => new Saw(300, 0, m)')("a string"), /sync.*arithmetic|sync: pass/);
  // the output period is the master's: a synced saw at 2.5× is periodic at the master's 93.75 Hz
  // (every 512th sample alike; 1/512 is exact in binary, so the master's crossing doesn't jitter)
  const slave2 = g('(m) => new Saw(237, 0, m)')(g('new Sine(93.75)'));
  const out = []; for (let i = 0; i < 2560; i++) out.push(step(slave2));
  let diff = 0; for (let i = 1024; i < 2560; i++) diff = Math.max(diff, Math.abs(out[i] - out[i - 512]));   // from the second period on
  assert.ok(diff < 1e-6, 'periodic at the master rate: ' + diff);
});
