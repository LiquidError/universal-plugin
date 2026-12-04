'use strict';
// The editor's autocomplete: introspect.js run on the real runtime + default library (as the
// patch's UI realm does), then complete.js's inference on a patch's text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Host } = require('./host');
const C = require('../../Extension/Resources/complete.js');
const { upIntrospect } = require('../../Extension/Resources/introspect.js');

const R = path.join(__dirname, '../../Extension/Resources/');
const LIB = fs.readFileSync(R + 'default-library/library.js', 'utf8');

function liveDict() {
  const h = new Host();
  const ctx = h.context;
  const builtins = new Set(Object.getOwnPropertyNames(vm.runInNewContext('globalThis')));
  const lexical = [...LIB.matchAll(/^(?:class|const|let|var|function\*?)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
  const globals = vm.runInContext('Object.getOwnPropertyNames(globalThis)', ctx).filter((n) => !builtins.has(n)).concat(lexical);
  return upIntrospect({ globals, lookup: (n) => vm.runInContext(n, ctx), patchNames: [], midiMessage: vm.runInContext('midiMessage', ctx) });
}
const dict = liveDict();

function at(src) {   // src with a | where the cursor is → { buf, pos, model }
  const pos = src.indexOf('|');
  const text = src.slice(0, pos) + src.slice(pos + 1);
  const buf = C.scan(text);
  return { buf, pos, model: new C.Model(dict, buf, pos) };
}
function complete(src) {
  const { buf, pos, model } = at(src);
  const ctx = C.contextAt(buf, pos);
  return ctx ? C.candidates(model, ctx) : null;
}
const names = (items) => items.map((i) => i.name);

test('the realm reports the library as it runs: classes, methods installed at run time, fields', () => {
  for (const c of ['Signal', 'SVF', 'Synth', 'Voice', 'ADSR', 'Limiter', 'Param']) assert.ok(dict.classes[c], c);
  assert.equal(dict.classes.Limiter.base, 'Compressor');
  assert.ok(dict.classes.Param.members.lpf, 'Signal.define put lpf on Param');
  assert.ok(dict.classes.Voice.members.pitch, 'a field from the constructor');
  assert.equal(dict.globals.param.k, 'fn');
  assert.equal(dict.globals.Synth.k, 'class');
  assert.ok(dict.classes['MIDI message'].members.velocity);
});

test('types follow how a value is made', () => {
  const { model } = at('const cutoff = param("Cutoff");\nconst osc = cutoff.saw().lpf(cutoff, 2);\nconst s = signal(0.5);\nconst lim = osc.limit();\n|');
  assert.deepEqual(model.typeOf('cutoff'), { inst: 'Param' });
  assert.deepEqual(model.typeOf('osc'), { inst: 'SVF' });
  assert.deepEqual(model.typeOf('s'), { inst: 'Signal' });   // Fn | Const | Of → their common class
  assert.deepEqual(model.typeOf('lim'), { inst: 'Limiter' });
  assert.deepEqual(model.typeOf('add(osc, s)'), { inst: 'Signal' });
  assert.deepEqual(model.typeOf('new Synth({}).outR'), model.typeOf('new Synth({}).outR'));
});

test('after a dot: the members of what it is, chains across lines included', () => {
  let items = complete('const cutoff = param("Cutoff");\ncutoff.lp|');
  assert.equal(items[0].name, 'lpf');
  assert.equal(items.guess, false);
  items = complete('const osc = param("x").saw();\nconst out = osc\n  .lpf(1000, 2)   // a comment . with dots\n  .mul(level)\n  .|');
  assert.ok(names(items).includes('scope'));
  items = complete('const env = new ADSR(0.01, 0.1, 0.7, 0.3);\nenv.|');
  assert.ok(names(items).includes('trigger') && names(items).includes('release'), names(items).slice(0, 10).join());
  assert.equal(names(complete('const env = new ADSR();\nenv.tr|'))[0], 'trigger', 'its own before what every signal has (tri)');
});

test('this inside a class of the patch, saved or not: its own members and its base class\'s', () => {
  const items = complete('class MyVoice extends Voice {\n  constructor() {\n    super();\n    this.env = new ADSR();\n    this.|\n  }\n}');
  const n = names(items);
  assert.ok(n.includes('env') && n.includes('pitch') && n.includes('velocity') && n.includes('outL'), n.slice(0, 20).join());
  assert.deepEqual(at('class MyVoice extends Voice {\n  constructor() {\n    this.env = new ADSR();\n    this.env.|').model.typeOf('this.env', { thisCls: 'MyVoice' }), { inst: 'ADSR' });
});

test('onMidi(m): m is a MIDI message', () => {
  const n = names(complete('function onMidi(m) {\n  if (m.ty|'));
  assert.equal(n[0], 'type');
  assert.ok(names(complete('function onMidi(m) {\n  m.|')).includes('velocity'));
});

test('names: the file\'s own first, then the library\'s; none in comments or strings, or for a new name', () => {
  const n = names(complete('const myCutoff = 3;\nmyC|'));
  assert.equal(n[0], 'myCutoff');
  assert.ok(names(complete('new Sy|')).includes('Synth'));
  assert.ok(names(complete('dbTo|')).includes('dbToGain'));
  assert.equal(complete('// a comment Sy|'), null);
  assert.equal(complete('log("Sy|'), null);
  assert.equal(complete('const Sy|'), null);
});

test('unknown receiver: every member anything has, marked as a guess', () => {
  const items = complete('function f(x) { return x.lp| }');
  assert.ok(items.guess);
  assert.ok(names(items).includes('lpf'));
});

test('signatures: the call the cursor is in, and which argument', () => {
  let { buf, pos, model } = at('const c = param("C");\nc.lpf(1000, |');
  let s = C.signatureAt(model, buf, pos);
  assert.equal(s.name, 'lpf'); assert.equal(s.argIndex, 1);
  assert.deepEqual(C.splitParams(s.params).length, 2);
  ({ buf, pos, model } = at('const e = new ADSR(0.01, |'));
  s = C.signatureAt(model, buf, pos);
  assert.equal(s.name, 'new ADSR'); assert.equal(s.argIndex, 1);
  ({ buf, pos, model } = at('mtof(|'));
  assert.equal(C.signatureAt(model, buf, pos).name, 'mtof');
});

test('docs: the comment above a definition, or at the end of its line', () => {
  const texts = [LIB, fs.readFileSync(R + 'runtime.js', 'utf8')];
  assert.ok(C.findDoc(texts, 'Limiter', null).length > 20);
  assert.ok(/lowpass/.test(C.findDoc(texts, 'lpf', 'Signal')), 'a trailing comment');
  // with no comment of its own: the base class's, or the doc of the class a method returns
  const src = '// A thing that makes noise.\nclass Base { make() { return new Made(); } }\nclass Sub extends Base {}\n// What make() makes.\nclass Made {}\n|';
  const { model, buf } = at(src);
  const sub = C.docFor(model, [buf.text], 'Sub', null);
  assert.equal(sub.via, 'Base'); assert.match(sub.text, /makes noise/);
  const make = C.docFor(model, [buf.text], 'make', 'Base', buf.classes.Base.members.make);
  assert.equal(make.via, 'Made'); assert.match(make.text, /What make/);
  // a member a class overrides without a comment: the one it overrides
  const comp = C.docFor(new C.Model(dict, C.scan(''), 0), texts, 'compute', 'Synth', dict.classes.Synth.members.compute);
  assert.ok(comp.text.length > 10);
  assert.ok(/onMidi/.test(C.findDoc(texts, 'midiMessage', null)), 'from runtime.js\'s header listing');
});
