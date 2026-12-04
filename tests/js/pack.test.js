'use strict';
// Where the patch UI's sections go (library: placeSections): open ones by the skyline rule,
// folded ones after them, in the room that's left.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Host } = require('./host');

const h = new Host();
h.compile('function process(i, o) {}');
const placeSections = vm.runInContext('placeSections', h.context);
const G = vm.runInContext('SECTION_GAP', h.context);

// sections: [name, w, h, 'folded'?]; returns { name: [x, y] } and the layout's height
function place(W, list) {
  const size = new Map(), sects = [];
  for (const [name, w, hh, cls] of list) {
    const s = { name, classList: { contains: (c) => c === cls } };
    sects.push(s); size.set(s, { w, h: hh });
  }
  const at = {}; let H = 0;
  for (const p of placeSections(sects, size, W)) { at[p.s.name] = [p.x, p.y]; H = Math.max(H, p.y + p.h); }
  return { at, H };
}

test('a folded section in the middle goes to the end of the top row', () => {
  // the screenshot: filter envelope (open, tall), amp envelope (folded), knobs, keyboard
  const { at, H } = place(950, [['filter', 325, 170], ['amp', 120, 26, 'folded'], ['knobs', 305, 115], ['keys', 600, 105]]);
  assert.deepEqual(at.filter, [0, 0]);
  assert.deepEqual(at.knobs, [325 + G, 0], 'the knobs move up beside the envelope');
  assert.deepEqual(at.keys, [325 + G, 115 + G]);
  assert.deepEqual(at.amp, [325 + G + 305 + G, 0], 'the folded one, after the knobs');
  assert.equal(H, 115 + G + 105, 'no taller than the open ones alone');
});

test('several folded ones stack in a column there', () => {
  const { at, H } = place(950, [['a', 100, 26, 'folded'], ['filter', 325, 170], ['b', 120, 26, 'folded'], ['knobs', 305, 115], ['c', 90, 26, 'folded'], ['keys', 600, 105]]);
  const x = 325 + G + 305 + G;
  assert.deepEqual(at.a, [x, 0]);
  assert.deepEqual(at.b, [x, 26 + G]);
  assert.deepEqual(at.c, [x, 2 * (26 + G)]);
  assert.equal(H, 115 + G + 105);
});

test('a column that runs out of room starts another beside it', () => {
  // five chips, room for three above the keyboard
  const list = [['filter', 325, 170], ['knobs', 305, 115], ['keys', 600, 105]];
  for (const n of ['a', 'b', 'c', 'd', 'e']) list.push([n, 100, 26, 'folded']);
  const { at, H } = place(950, list);
  const x = 325 + G + 305 + G;
  assert.deepEqual([at.a, at.b, at.c], [[x, 0], [x, 36], [x, 72]]);
  assert.deepEqual(at.d, [x + 100 + G, 0], 'the fourth would overlap the keyboard: next column');
  assert.deepEqual(at.e, [x + 100 + G, 36]);
  assert.equal(H, 115 + G + 105);
});

test('no room at the end of the top row: a gap further down, before a new row', () => {
  // two open sections fill the top row; the keyboard leaves room on its right
  const { at, H } = place(700, [['one', 340, 120], ['x', 110, 26, 'folded'], ['two', 350, 120], ['keys', 500, 105]]);
  assert.deepEqual(at.two, [350, 0]);
  assert.deepEqual(at.keys, [0, 130]);
  assert.deepEqual(at.x, [510, 130], 'beside the keyboard');
  assert.equal(H, 235);
});

test('nowhere to tuck it: a row of its own, at the bottom', () => {
  const { at, H } = place(700, [['x', 110, 26, 'folded'], ['one', 340, 120], ['two', 350, 120], ['wide', 700, 100]]);
  assert.deepEqual(at.one, [0, 0]);
  assert.deepEqual(at.x, [0, 240]);
  assert.equal(H, 266);
});

test('only folded sections: side by side, as before', () => {
  const { at, H } = place(700, [['a', 100, 26, 'folded'], ['b', 120, 26, 'folded'], ['c', 90, 26, 'folded']]);
  assert.deepEqual([at.a, at.b, at.c], [[0, 0], [110, 0], [240, 0]]);
  assert.equal(H, 26);
});

test('open sections keep the skyline rule and their order', () => {
  const { at } = place(700, [['tall', 300, 200], ['a', 200, 60], ['b', 200, 60], ['c', 380, 60]]);
  assert.deepEqual(at.a, [310, 0]);
  assert.deepEqual(at.b, [310, 70]);
  assert.deepEqual(at.c, [310, 140]);
});
