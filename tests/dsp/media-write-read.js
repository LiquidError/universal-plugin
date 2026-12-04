// @uprender: --media tests/out/media --blocks 40 --expect-probe 0:1:1 --expect-probe 1:4800:4800 --expect-probe 2:2:2 --expect-probe 3:0.49:0.51 --expect-probe 4:1:1
// media: init() writes a stereo 0.1 s file, a later block asks for it back; the host
// (uprender's --media, as UPAudioUnit does at 10 Hz) writes, then decodes and delivers.
const ready = probe("ready"), frames = probe("frames"), chans = probe("chans"), peak = probe("peak"), listed = probe("listed");
let table = null, written = false, block = 0;
function init() {
  const n = Math.round(sampleRate / 10), l = new Float32Array(n), r = new Float32Array(n);
  for (let i = 0; i < n; i++) { l[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sampleRate); r[i] = -l[i]; }
  media.write("roundtrip.wav", [l, r], { sampleRate });
}
function processBlock(inputs, outputs, nframes) {
  block++;
  if (block === 3 && !table) table = media("roundtrip.wav");      // the write landed (block 1's service)
  if (table && table.ready) {
    ready.value = 1; frames.value = table.frames; chans.value = table.channels.length;
    let p = 0; for (let i = 0; i < table.frames; i++) p = Math.max(p, Math.abs(table.channels[0][i]));
    peak.value = p;
  }
  listed.value = media.files.indexOf("roundtrip.wav") >= 0 ? 1 : 0;
}
