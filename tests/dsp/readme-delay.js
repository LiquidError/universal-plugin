// @uprender: --input sine:440:0.5 --blocks 100 --swap-at 50:tests/dsp/readme-delay.js --expect-rms 0:0.25:0.60 --expect-rms 1:0.25:0.60
// The bundled "simple delay effect" example, verbatim. Re-saved at block 50 to prove the
// delay lines in `state` survive (a wrong init() guard would crash or drop the tail).
// Simple delay effect — use the audio-effect variant in an Audio FX slot.
//
// An effect as a graph. channel(c) builds one channel: input(c) is this frame's
// sample on that channel, as a signal; add the echo's own output back in (a
// signal reading itself gets last frame's value — that is the feedback path),
// delay the sum, and mix it with the dry sound. It is called twice, for left
// and right. The delay lines are Float32Arrays kept in `state`, so the echoes
// keep ringing while you edit the code and press Save; the graph around them
// is rebuilt each time.

const time = param("Time", { min: 0.02, max: 1.5, default: 0.35, unit: "s" });
const feedback = param("Feedback", { min: 0, max: 0.95, default: 0.45 });
const mix = param("Mix", { min: 0, max: 100, default: 40, unit: "%" });

const wet = mix.map((m) => m / 100), dry = wet.map((w) => 1 - w);

state.lines ??= [0, 1].map(() => new Float32Array(Math.ceil(1.5 * sampleRate) + 2));   // one per channel, room for the longest time

function channel(c) {
  const inp = input(c);
  const echo = inp.add(() => echo.value * feedback.value).delay(time, state.lines[c]);
  return inp.mul(dry).add(echo.mul(wet));
}

const out = [channel(0), channel(1)];   // left and right

function process(inputs, outputs) {
  outputs[0] = out[0].value;
  outputs[1] = out[1].value;
}
