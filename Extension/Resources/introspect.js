// introspect.js — what the patch's UI realm can say about the names in it, for the editor's
// autocomplete (complete.js). The page loads this file, and ui-host.js gives its source to the
// patch-UI iframe, where it runs after every load of a patch: the library and the patch are
// running there, so this reports what really exists (methods a library adds to a class at run
// time included), for any library, with nothing declared. It only reads: it never calls a
// function or reads a getter (it reads their source text instead). Plain JS, no DOM, so the
// tests run it in Node.
//
// upIntrospect({ globals, lookup, patchNames, patchLookup }) →
//   { globals: { name: desc }, patch: { name: desc }, classes: { Name: classDesc } }
//   globals: names to describe; lookup(name): the value (throws when there is none);
//   patchNames / patchLookup: the same for the patch's own top-level names.
// desc:      { k: 'class', cls } | { k: 'fn', params, ret, statics } | { k: 'obj', cls }
//          | { k: 'obj', members: { name: desc } } | { k: 'num' | 'str' | 'bool' | 'other' }
// classDesc: { base, params, members: { name: { k: 'method' | 'get' | 'field', params, ret,
//              init } }, statics: { name: desc } }
//   ret: the expressions after `return` in the source (or an arrow's body), for the page to
//   infer a type from; init: a field's `this.x = …` expression.
function upIntrospect(env) {
  'use strict';
  const fnSrc = Function.prototype.toString;
  const classes = {}, seen = new Map();
  const SKIP_STATICS = { length: 1, name: 1, prototype: 1, arguments: 1, caller: 1 };

  function source(f) { try { return fnSrc.call(f); } catch (e) { return ''; } }
  function isClass(f) { return /^class\b/.test(source(f)); }
  // The text between the first '(' and its match: the parameter list, short.
  function paramsIn(src, from) {
    let i = src.indexOf('(', from || 0);
    if (i < 0) { const m = /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(src); return m ? m[1] : ''; }
    let depth = 0, j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) break; }
    }
    return src.slice(i + 1, j).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim().slice(0, 90);
  }
  function returns(src) {
    if (/\[native code\]/.test(src)) return [];
    const out = [], re = /\breturn\s+([^;\n]+)/g;
    let m;
    while ((m = re.exec(src)) && out.length < 6) out.push(m[1].trim().slice(0, 120));
    const arrow = /^\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?!\{)([^\n]+)/.exec(src);
    if (arrow) out.push(arrow[1].trim().slice(0, 120));
    // `return p`: what p was given (`p = new Param(…)`), each assignment a possibility
    const res = [];
    for (const r of out) {
      if (!/^[A-Za-z_$][\w$]*$/.test(r) || r === 'this') { res.push(r); continue; }
      const re2 = new RegExp('\\b' + r + '\\s*=(?![=>])\\s*([^;\\n]+)', 'g');
      let a, n = 0;
      while ((a = re2.exec(src)) && n++ < 4) res.push(a[1].trim().slice(0, 120));
      if (!n) res.push(r);
    }
    return res;
  }
  function fnDesc(f) {
    const src = source(f);
    const d = { k: 'fn', params: /\[native code\]/.test(src) ? '' : paramsIn(src), ret: returns(src) };
    const st = statics(f);
    if (st) d.statics = st;
    return d;
  }
  function statics(f) {
    let st = null;
    for (const n of Object.getOwnPropertyNames(f)) {
      if (SKIP_STATICS[n] || n.charAt(0) === '_') continue;
      const p = Object.getOwnPropertyDescriptor(f, n);
      if (!p) continue;
      (st || (st = {}))[n] = p.get ? { k: 'get' } : shallow(p.value);
    }
    return st;
  }
  function shallow(v) {
    if (typeof v === 'function') return isClass(v) ? (addClass(v), { k: 'class', cls: v.name }) : fnDesc(v);
    if (typeof v === 'number') return { k: 'num' };
    if (typeof v === 'string') return { k: 'str' };
    if (typeof v === 'boolean') return { k: 'bool' };
    if (v && typeof v === 'object') {
      const C = Object.getPrototypeOf(v) && Object.getPrototypeOf(v).constructor;
      if (C && C !== Object && typeof C === 'function' && C.name && !/\[native code\]/.test(source(C))) { addClass(C); return { k: 'obj', cls: C.name }; }
      return { k: 'obj' };
    }
    return { k: 'other' };
  }
  function describe(v) {
    const d = shallow(v);
    if (d.k === 'obj' && !d.cls && v && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v)) {
      d.members = {};
      let n = 0;
      for (const key of Object.keys(v)) { if (key.charAt(0) === '_' || n++ > 200) continue; d.members[key] = shallow(v[key]); }
    }
    return d;
  }
  // A class: its own methods and getters (from the prototype, so methods a library installs
  // at run time are there), fields from `this.x = …` in its constructor, its base.
  function addClass(C) {
    if (seen.has(C)) return;
    const name = C.name || 'anonymous';
    seen.set(C, name);
    const src = source(C);
    const base = Object.getPrototypeOf(C);
    const hasBase = typeof base === 'function' && base !== Function.prototype && base.name;
    if (hasBase && !/\[native code\]/.test(source(base))) addClass(base);
    const ctorAt = src.search(/\bconstructor\s*\(/);
    const d = { base: hasBase ? base.name : null, params: ctorAt >= 0 ? paramsIn(src, ctorAt) : null, members: {} };
    if (ctorAt >= 0) {
      const re = /\bthis\.([A-Za-z_$][\w$]*)\s*=(?!=)\s*([^;\n]*)/g;
      let m;
      while ((m = re.exec(src))) if (!d.members[m[1]]) d.members[m[1]] = { k: 'field', init: m[2].trim().slice(0, 120) };
    }
    const P = C.prototype;
    if (P) for (const n of Object.getOwnPropertyNames(P)) {
      if (n === 'constructor') continue;
      const p = Object.getOwnPropertyDescriptor(P, n);
      if (!p) continue;
      if (p.get || p.set) d.members[n] = { k: 'get', ret: p.get ? returns(source(p.get)) : [], set: !!p.set };
      else if (typeof p.value === 'function') { const f = fnDesc(p.value); d.members[n] = { k: 'method', params: f.params, ret: f.ret }; }
      else d.members[n] = Object.assign({ k: 'field' }, shallow(p.value), { k: 'field' });
    }
    const st = statics(C);
    if (st) d.statics = st;
    classes[name] = d;
  }

  const out = { globals: {}, patch: {}, classes };
  for (const n of env.globals || []) {
    if (n.charAt(0) === '_' || out.globals[n]) continue;
    let v;
    try { v = env.lookup(n); } catch (e) { continue; }
    if (v === undefined) continue;
    try { out.globals[n] = describe(v); } catch (e) {}
  }
  for (const n of env.patchNames || []) {
    let v;
    try { v = env.patchLookup(n); } catch (e) { continue; }
    if (v === undefined) continue;
    try { out.patch[n] = describe(v); } catch (e) {}
  }
  // The message onMidi(m) gets: every field midiMessage() can set, as a class of its own.
  if (typeof env.midiMessage === 'function') {
    const members = {};
    for (const s of [0x80, 0x90, 0xA0, 0xB0, 0xC0, 0xD0, 0xE0]) {
      try { const m = env.midiMessage(s, 60, 100); for (const k of Object.keys(m)) members[k] = { k: 'field', init: typeof m[k] === 'string' ? '""' : '0' }; } catch (e) {}
    }
    members.legato = { k: 'field', init: 'false' };
    classes['MIDI message'] = { base: null, params: null, members };
  }
  return out;
}
if (typeof module !== 'undefined' && module.exports) module.exports = { upIntrospect };
