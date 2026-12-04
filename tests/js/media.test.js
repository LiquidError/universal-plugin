"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('./host');

test('media(name): one request per name, data lands with onLoad, handles survive saves', () => {
  const h = new Host();
  h.compile(`const t = media("table.wav"); const again = media("table.wav");
    const got = probe("got"), fr = probe("frames"), sr = probe("sr"), loads = probe("loads");
    t.onLoad(() => { loads.value++; });
    function process(i, o) { got.value = t.ready ? 1 : 0; fr.value = t.frames; sr.value = t.sampleRate; if (t.ready) o[0] = t.channels[0][0]; }`);
  assert.deepEqual(h.mediaRequests, ['table.wav'], 'asked once, even with two handles');
  h.render();
  assert.equal(h.probes[0], 0, 'not ready yet');
  h.deliverMedia('table.wav', [new Float32Array([0.25, 0.5]), new Float32Array([1, 1])], 44100);
  h.render();
  assert.deepEqual(Array.from(h.probes.subarray(0, 4)), [1, 2, 44100, 1]);
  assert.equal(h.outputs[0][0], 0.25, 'the data is there');
  // a save: same name → the same loaded handle, no new request, onLoad fires at once
  h.mediaRequests.length = 0;
  h.compile(`const t = media("table.wav"); const got = probe("got"), fr = probe("frames"), sr = probe("sr"), loads = probe("loads");
    t.onLoad(() => { loads.value = 10; });
    function process(i, o) { got.value = t.ready ? 1 : 0; }`);
  assert.deepEqual(h.mediaRequests, [], 'no re-read on save');
  assert.equal(h.probes[3], 10, 'onLoad on an already loaded handle fires immediately');
});

test('a missing file: not ready, error set, logged', () => {
  const h = new Host();
  h.compile(`const t = media("nope.wav"); const err = probe("err"); function process(i, o) { err.value = t.error ? 1 : 0; }`);
  h.deliverMedia('nope.wav', [], 0, 'no such file');
  h.render();
  assert.equal(h.probes[0], 1);
  assert.ok(h.logLines.some((l) => /nope\.wav: no such file/.test(l)));
});

test('media.files and media.onChange', () => {
  const h = new Host();
  h.setMediaFiles(['a.wav', 'b.wav']);
  h.compile(`const n = probe("n"), changes = probe("changes");
    media.onChange(() => { changes.value++; });
    function process(i, o) { n.value = media.files.length; }`);
  h.render();
  assert.equal(h.probes[0], 2, 'the listing is there at compile time');
  h.setMediaFiles(['a.wav', 'b.wav', 'c.wav']); h.render();
  assert.deepEqual(Array.from(h.probes.subarray(0, 2)), [3, 1]);
  h.setMediaFiles(['a.wav', 'b.wav', 'c.wav']);
  assert.equal(h.probes[1], 1, 'an identical listing is not a change');
});

test('media.write hands the channels and sample rate to the host', () => {
  const h = new Host();
  h.compile(`function init() { media.write("take.wav", [new Float32Array([0.1, 0.2]), new Float32Array([0.3, 0.4])], { sampleRate: 22050 }); }
    function process(i, o) {}`);
  assert.equal(h.mediaWrites.length, 1);
  assert.equal(h.mediaWrites[0].name, 'take.wav');
  assert.equal(h.mediaWrites[0].sampleRate, 22050);
  assert.deepEqual(Array.from(h.mediaWrites[0].channels[1]).map((v) => +v.toFixed(2)), [0.3, 0.4]);
  assert.throws(() => h.compile(`function init() { media.write("../x.wav", [new Float32Array(2)]); } function process() {}`), /file name/);
});

test('the sampler saves its recording as a WAV on Save', () => {
  const fs = require('node:fs'), path = require('node:path'), { ROOT } = require('./host');
  const h = new Host();
  h.compile(fs.readFileSync(path.join(ROOT, 'Extension', 'Resources', 'default-library', 'examples', '10-sampler.js'), 'utf8'));
  for (let c = 0; c < 2; c++) for (let i = 0; i < h.maxFrames; i++) h.inputs[c][i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / h.sampleRate);
  h.setParam(0, 1); for (let i = 0; i < 4; i++) h.render(); h.setParam(0, 0); h.render();
  h.setParam(4, 1); h.render(); h.render();           // Save held for two blocks: one write
  h.setParam(4, 0); h.render();
  assert.equal(h.mediaWrites.length, 1);
  assert.equal(h.mediaWrites[0].name, 'sampler-1.wav');
  assert.equal(h.mediaWrites[0].channels.length, 2);
  assert.equal(h.mediaWrites[0].channels[0].length, 4 * h.maxFrames);
});
