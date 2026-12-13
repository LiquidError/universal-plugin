// complete.js — autocomplete and parameter hints in the editors.
//
// Two sources, merged at every keystroke:
//   1. What the patch's UI realm reports after each load (introspect.js, via ui-host.js →
//      __completeData): every global the runtime and the library define, every class with its
//      methods, getters and fields, and the patch's own top-level names with their real
//      classes. That is the library as it runs, whichever library it is.
//   2. What the editor's text says now, saved or not: declarations (`const out = …`), classes
//      (`class MyVoice extends Voice { … }`), functions and their parameters.
// Types come from how a value is made: `new X(…)` is an X; a call is whatever the function's
// `return`s make (read from its source; `return this` is the receiver); a field is what its
// constructor assigns. Where that runs out, after a dot: every member of every class.
// Docs are the comment above a definition, or at the end of its line.
//
// The pure half (scanning, inference, ranking) is exported for the tests; the rest attaches to
// CodeMirror: completeAttach(cm) — the popup (#cmpl), the hint (#cmhint), ⌃Space / ⌘I.
(function (root) {
  'use strict';
  var IDSTART = /[A-Za-z_$]/, IDCHAR = /[\w$]/;
  var KEYWORDS = ('break case catch class const continue debugger default delete do else export extends false finally for function if import in ' +
    'instanceof let new null return super switch this throw true try typeof undefined var void while with yield async await of static get set').split(' ');
  var KW = {}; KEYWORDS.forEach(function (k) { KW[k] = 1; });

  // ─── text ────────────────────────────────────────────────────────────────
  // The text with comments and the insides of strings turned to spaces (newlines kept), so
  // brackets and dots in them don't count. Same length as the text.
  function blank(text) {
    var out = text.split(''), n = text.length, i = 0;
    function sp(a, b) { for (var k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; }
    while (i < n) {
      var c = text[i], d = text[i + 1];
      if (c === '/' && d === '/') { var e = text.indexOf('\n', i); if (e < 0) e = n; sp(i, e); i = e; }
      else if (c === '/' && d === '*') { var f = text.indexOf('*/', i + 2); f = f < 0 ? n : f + 2; sp(i, f); i = f; }
      else if (c === '"' || c === "'" || c === '`') {
        var j = i + 1;
        while (j < n && text[j] !== c) { if (text[j] === '\\') j++; else if (c !== '`' && text[j] === '\n') break; j++; }
        sp(i + 1, Math.min(j, n)); i = j + 1;
      } else i++;
    }
    return out.join('');
  }
  var OPEN = { '(': ')', '[': ']', '{': '}' }, CLOSE = { ')': '(', ']': '[', '}': '{' };
  function matchForward(b, i) {   // b[i] opens: index of its close, or -1
    var depth = 0;
    for (var j = i; j < b.length; j++) {
      if (OPEN[b[j]]) depth++;
      else if (CLOSE[b[j]]) { depth--; if (depth === 0) return j; }
    }
    return -1;
  }
  function matchBack(b, i) {      // b[i] closes: index of its open, or -1
    var depth = 0;
    for (var j = i; j >= 0; j--) {
      if (CLOSE[b[j]]) depth++;
      else if (OPEN[b[j]]) { depth--; if (depth === 0) return j; }
    }
    return -1;
  }
  function skipWsBack(b, i) { while (i >= 0 && /\s/.test(b[i])) i--; return i; }
  function skipWs(b, i) { while (i < b.length && /\s/.test(b[i])) i++; return i; }
  // An expression starting at i, to the end of its statement: brackets skipped whole, a line
  // break ends it unless the next line goes on with a dot (a chain).
  function readExpr(b, i) {
    var j = i;
    while (j < b.length) {
      var c = b[j];
      if (OPEN[c]) { var k = matchForward(b, j); if (k < 0) return b.slice(i); j = k + 1; continue; }
      if (c === ';' || c === ',' || CLOSE[c]) break;
      if (c === '\n') { var nx = skipWs(b, j); if (b[nx] !== '.' || b[nx + 1] === '.') break; j = nx; continue; }
      j++;
    }
    return b.slice(i, j).trim();
  }
  // Split "a, b = f(1, 2), c" at its top-level commas.
  function splitParams(p) {
    var out = [], depth = 0, cur = '';
    for (var i = 0; i < p.length; i++) {
      var c = p[i];
      if (OPEN[c]) depth++; else if (CLOSE[c]) depth--;
      if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function paramNames(p) {
    return splitParams(p).map(function (x) { var m = /^(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(x); return m ? m[1] : null; }).filter(Boolean);
  }

  // ─── the editor's text ───────────────────────────────────────────────────
  // decls: name → [{ at, kind: 'var' | 'fn' | 'class' | 'param', init, params, ret, type, cls }]
  // classes: name → { base, at, end, ctor, members: { name: { k, params, ret, init, at } }, statics }
  // words: identifiers in the text; dotted: names that follow a dot somewhere.
  function scan(text) {
    var b = blank(text), decls = {}, classes = {}, words = {}, dotted = {}, m;
    function add(name, d) { (decls[name] || (decls[name] = [])).push(d); }
    function retsIn(a, e) {
      var rs = [], re = /\breturn\s+/g, s = b.slice(a, e), r;
      while ((r = re.exec(s)) && rs.length < 6) rs.push(readExpr(s, r.index + r[0].length));
      return rs;
    }
    function paramsAt(i) {   // b[i] is '(': its text and where the body ends
      var j = matchForward(b, i);
      if (j < 0) return null;
      var bodyOpen = skipWs(b, j + 1), bodyEnd = b[bodyOpen] === '{' ? matchForward(b, bodyOpen) : -1;
      return { params: b.slice(i + 1, j).replace(/\s+/g, ' ').trim(), end: j, body: bodyEnd > 0 ? [bodyOpen, bodyEnd] : null };
    }
    function addParams(fname, p, at) {
      paramNames(p).forEach(function (n, k) { add(n, { at: at, kind: 'param', type: fname === 'onMidi' && k === 0 ? 'MIDI message' : null }); });
    }
    var re = /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
    while ((m = re.exec(b))) add(m[2], { at: m.index, kind: 'var', init: readExpr(b, m.index + m[0].length) });
    re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?=[;\n])/g;
    while ((m = re.exec(b))) add(m[1], { at: m.index, kind: 'var', init: '' });
    re = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g;
    while ((m = re.exec(b))) {
      var pa = paramsAt(m.index + m[0].length - 1);
      if (!pa) continue;
      if (m[1]) add(m[1], { at: m.index, kind: 'fn', params: pa.params, ret: pa.body ? retsIn(pa.body[0], pa.body[1]) : [] });
      addParams(m[1], pa.params, m.index);
    }
    re = /(?:\(([^()]*)\)|\b([A-Za-z_$][\w$]*))\s*=>/g;
    while ((m = re.exec(b))) addParams(null, m[1] != null ? m[1] : m[2], m.index);
    re = /\bclass\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?\s*\{/g;
    while ((m = re.exec(b))) {
      var open = m.index + m[0].length - 1, end = matchForward(b, open);
      if (end < 0) end = b.length;
      var c = { base: m[2] || null, at: m.index, end: end, ctor: null, members: {}, statics: {} };
      classes[m[1]] = c;
      add(m[1], { at: m.index, kind: 'class' });
      // members: names at depth 1 of the body, followed by '('
      var depth = 0;
      for (var i = open; i < end; i++) {
        var ch = b[i];
        if (OPEN[ch]) { depth++; continue; }
        if (CLOSE[ch]) { depth--; continue; }
        if (depth !== 1 || !IDSTART.test(ch) || IDCHAR.test(b[i - 1] || '')) continue;
        var mm = /^(static\s+)?(?:(get|set)\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(b.slice(i, i + 200));
        if (!mm || KW[mm[3]] && mm[3] !== 'get' && mm[3] !== 'set') { var w = /^[\w$]+/.exec(b.slice(i, i + 80)); i += w ? w[0].length - 1 : 0; continue; }
        var pp = paramsAt(i + mm[0].length - 1);
        if (!pp) continue;
        var d = { k: mm[2] ? 'get' : 'method', params: pp.params, ret: pp.body ? retsIn(pp.body[0], pp.body[1]) : [], at: i };
        if (mm[3] === 'constructor') c.ctor = pp.params;
        else (mm[1] ? c.statics : c.members)[mm[3]] = d;
        addParams(mm[3], pp.params, i);
        i = (pp.body ? pp.body[1] : pp.end);
      }
      var fr = /\bthis\.([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g, f, body = b.slice(0, end);
      fr.lastIndex = open;
      while ((f = fr.exec(body))) if (!c.members[f[1]]) c.members[f[1]] = { k: 'field', init: readExpr(b, f.index + f[0].length), at: f.index };
    }
    re = /(\.\s*)?\b([A-Za-z_$][\w$]{2,})/g;
    while ((m = re.exec(b))) { if (KW[m[2]]) continue; if (m[1]) dotted[m[2]] = 1; else words[m[2]] = 1; }
    return { text: text, b: b, decls: decls, classes: classes, words: words, dotted: dotted };
  }
  // The class a position is inside of (in the editor's text), for `this`.
  function classAt(buf, pos) {
    var best = null;
    for (var n in buf.classes) { var c = buf.classes[n]; if (c.at < pos && pos < c.end && (!best || c.at > buf.classes[best].at)) best = n; }
    return best;
  }

  // ─── types ───────────────────────────────────────────────────────────────
  // A type: { inst: 'Class' } | { cls: 'Class' } (the class itself) | { fn: desc } |
  // { members: { name: desc } } | { prim: true } | null (unknown).
  function Model(dict, buf, pos) {
    this.dict = dict || { globals: {}, patch: {}, classes: {} };
    this.buf = buf || scan('');
    this.pos = pos == null ? this.buf.text.length : pos;
  }
  Model.prototype.cls = function (name) {   // the live class, with the editor's text over it
    var live = this.dict.classes[name], ed = this.buf.classes[name];
    if (!ed) return live || null;
    var c = { base: ed.base || (live && live.base), params: ed.ctor != null ? ed.ctor : live && live.params, members: {}, statics: {}, fromText: true };
    var k;
    if (live) { for (k in live.members) c.members[k] = live.members[k]; for (k in live.statics || {}) c.statics[k] = live.statics[k]; }
    for (k in ed.members) c.members[k] = ed.members[k];
    for (k in ed.statics) c.statics[k] = ed.statics[k];
    return c;
  };
  Model.prototype.chain = function (name) {   // the class and its bases
    var out = [], guard = 0;
    while (name && guard++ < 30 && out.indexOf(name) < 0) { var c = this.cls(name); if (!c) break; out.push(name); name = c.base; }
    return out;
  };
  Model.prototype.descType = function (d) {
    if (!d) return null;
    if (d.k === 'class') return { cls: d.cls };
    if (d.k === 'fn') return { fn: d };
    if (d.k === 'obj') return d.cls ? { inst: d.cls } : d.members ? { members: d.members } : null;
    if (d.k === 'num' || d.k === 'str' || d.k === 'bool') return { prim: true };
    return null;
  };
  // The declaration of name nearest before pos in the editor's text (or the first).
  Model.prototype.decl = function (name) {
    var ds = this.buf.decls[name];
    if (!ds || !ds.length) return null;
    var best = null;
    for (var i = 0; i < ds.length; i++) if (ds[i].at <= this.pos && (!best || ds[i].at >= best.at)) best = ds[i];
    return best || ds[0];
  };
  Model.prototype.nameType = function (name, depth) {
    var d = this.decl(name);
    if (d) {
      if (d.kind === 'class') return { cls: name };
      if (d.kind === 'fn') return { fn: { params: d.params, ret: d.ret } };
      if (d.kind === 'param') { if (d.type) return { inst: d.type }; }
      else if (d.kind === 'var' && d.init) { var t = this.typeOf(d.init, { thisCls: classAt(this.buf, d.at) }, depth + 1); if (t) return t; }
    }
    if (this.dict.patch[name]) return this.descType(this.dict.patch[name]);
    if (this.dict.globals[name]) return this.descType(this.dict.globals[name]);
    if (this.buf.classes[name]) return { cls: name };
    return null;
  };
  // Every member a type offers: [{ name, d, owner }]
  Model.prototype.members = function (t) {
    var out = [], seen = {}, self = this;
    function put(map, owner) { for (var n in map || {}) if (!seen[n]) { seen[n] = 1; out.push({ name: n, d: map[n], owner: owner }); } }
    if (!t) return out;
    if (t.inst) this.chain(t.inst).forEach(function (c) { put(self.cls(c).members, c); });
    else if (t.cls) this.chain(t.cls).forEach(function (c) { put(self.cls(c).statics, c); });
    else if (t.fn) put(t.fn.statics, null);
    else if (t.members) put(t.members, null);
    return out;
  };
  Model.prototype.member = function (t, name) {
    var ms = this.members(t);
    for (var i = 0; i < ms.length; i++) if (ms[i].name === name) return ms[i];
    return null;
  };
  Model.prototype.common = function (a, b) {   // the nearest class both are
    var ca = this.chain(a), cb = this.chain(b);
    for (var i = 0; i < ca.length; i++) if (cb.indexOf(ca[i]) >= 0) return ca[i];
    return null;
  };
  // `c ? a : b` → [a, b] (each split again); anything else → [expr]
  function alternatives(e) {
    var depth = 0, q = -1, nest = 0;
    for (var i = 0; i < e.length; i++) {
      var c = e[i];
      if (OPEN[c]) depth++; else if (CLOSE[c]) depth--;
      else if (depth === 0 && c === '?' && e[i + 1] !== '.' && e[i + 1] !== '?' && e[i - 1] !== '?') { if (q < 0) q = i; else nest++; }
      else if (depth === 0 && c === ':' && q >= 0) { if (nest) nest--; else return alternatives(e.slice(q + 1, i).trim()).concat(alternatives(e.slice(i + 1).trim())); }
    }
    return [e];
  }
  Model.prototype.retType = function (rets, ctx, depth) {
    var cls = null, self = this, any = null, all = [];
    (rets || []).forEach(function (e) { all = all.concat(alternatives(e)); });
    all.forEach(function (e) {
      var t = self.typeOf(e, ctx, depth + 1);
      if (!t) return;
      if (t.inst) cls = cls === null ? t.inst : cls && self.common(cls, t.inst);
      else if (!any) any = t;
    });
    return cls ? { inst: cls } : any;
  };
  // What a member is worth on a receiver: a method's value is the function; a field's, its
  // initializer's type (`this` there is the class that wrote it).
  Model.prototype.valueOf = function (m, recv, depth) {
    var d = m.d;
    if (d.k === 'field' && d.init) return this.typeOf(d.init, { thisCls: m.owner }, depth + 1);
    if (d.k === 'get') return this.retType(d.ret, { thisCls: recv && recv.inst || m.owner }, depth);
    if (d.k === 'method') return { fn: d, method: true };
    return this.descType(d);
  };
  Model.prototype.callType = function (t, recv, depth) {
    if (!t) return null;
    if (t.fn) return this.retType(t.fn.ret, { thisCls: recv && recv.inst || null }, depth);
    return null;
  };
  // The type of an expression like `new X(…).a.b(…)`, `name.m(…)`, `this.f`, `f(…)`.
  Model.prototype.typeOf = function (expr, ctx, depth) {
    depth = depth || 0;
    if (depth > 8 || !expr) return null;
    var s = expr, i = skipWs(s, 0), t = null, m, recv = null;
    if ((m = /^new\s+([A-Za-z_$][\w$]*)/.exec(s.slice(i)))) {
      t = { inst: m[1] }; i += m[0].length; i = skipWs(s, i);
      if (s[i] === '(') { var e = matchForward(s, i); if (e < 0) return t; i = e + 1; }
    } else if ((m = /^this\b/.exec(s.slice(i)))) {
      t = ctx && ctx.thisCls ? { inst: ctx.thisCls } : null; i += 4;
    } else if ((m = /^([A-Za-z_$][\w$]*)/.exec(s.slice(i)))) {
      t = this.nameType(m[1], depth); i += m[0].length;
    } else if (/^[\d.]/.test(s.slice(i))) return { prim: true };
    else return null;
    for (;;) {
      i = skipWs(s, i);
      if (s[i] === '(') {
        var c = matchForward(s, i); if (c < 0) return null;
        t = this.callType(t, recv, depth); recv = null; i = c + 1;
      } else if (s[i] === '.' && s[i + 1] !== '.') {
        i = skipWs(s, i + 1);
        var n = /^[A-Za-z_$][\w$]*/.exec(s.slice(i)); if (!n) return null;
        i += n[0].length;
        var mem = this.member(t, n[0]);
        recv = t;
        t = mem ? this.valueOf(mem, t, depth) : null;
        if (!t && !mem) return null;
      } else if (s[i] === '[') { return null; }
      else break;
    }
    return t;
  };

  // ─── where the cursor is ─────────────────────────────────────────────────
  // The expression that ends just before index i (a receiver, or a callee): `a.b(…).c`.
  function exprBefore(b, i) {
    var j = skipWsBack(b, i - 1), start = j + 1;
    for (;;) {
      if (j < 0) break;
      if (b[j] === ')' || b[j] === ']') { var o = matchBack(b, j); if (o < 0) break; j = skipWsBack(b, o - 1); continue; }
      if (IDCHAR.test(b[j])) {
        var s = j; while (s > 0 && IDCHAR.test(b[s - 1])) s--;
        if (!IDSTART.test(b[s])) break;
        start = s;
        var k = skipWsBack(b, s - 1);
        if (b[k] === '.' && b[k - 1] !== '.') { j = skipWsBack(b, k - 1); continue; }
        var nw = /new\s+$/.exec(b.slice(Math.max(0, s - 12), s));
        if (nw && !IDCHAR.test(b[s - nw[0].length - 1] || '')) start = s - nw[0].length;
        break;
      }
      break;
    }
    return b.slice(start, i).trim();
  }
  // What is being typed at pos: { word, start, member, receiver } or null (in a comment or a
  // string, or naming a new variable).
  function contextAt(buf, pos) {
    var b = buf.b, t = buf.text;
    if (pos > 0 && b[pos - 1] === ' ' && t[pos - 1] !== ' ' && t[pos - 1] !== '\n') return null;   // inside a comment or string
    var ws = pos; while (ws > 0 && IDCHAR.test(b[ws - 1])) ws--;
    var word = b.slice(ws, pos);
    if (word && !IDSTART.test(word[0])) return null;   // a number
    if (/\b(const|let|var|function|class|catch)\s+$/.test(b.slice(Math.max(0, ws - 12), ws))) return null;
    if (b[ws - 1] === '.' && b[ws - 2] !== '.') {
      if (/\d/.test(b[ws - 2] || '') && !IDCHAR.test(exprBefore(b, ws - 1).slice(-1))) return null;
      return { word: word, start: ws, member: true, receiver: exprBefore(b, ws - 1) };
    }
    return { word: word, start: ws, member: false };
  }
  // The call the cursor is in the arguments of: { callee, argIndex, open } or null.
  function callAt(buf, pos) {
    var b = buf.b, depth = 0, commas = 0;
    for (var j = pos - 1; j >= 0 && pos - j < 4000; j--) {
      var c = b[j];
      if (CLOSE[c]) depth++;
      else if (c === '(' || c === '[' || c === '{') {
        if (depth > 0) { depth--; continue; }
        if (c !== '(') return null;
        var callee = exprBefore(b, j);
        if (!callee || /^(if|for|while|switch|catch|function|return)$/.test(callee)) return null;
        return { callee: callee, argIndex: commas, open: j };
      } else if (c === ',' && depth === 0) commas++;
      else if (c === ';' && depth === 0) return null;
    }
    return null;
  }

  // ─── candidates ──────────────────────────────────────────────────────────
  function kindOf(d) {
    if (!d) return 'word';
    if (d.k === 'class' || d.kind === 'class') return 'class';
    if (d.k === 'fn' || d.kind === 'fn') return 'fn';
    if (d.k === 'method') return 'method';
    if (d.k === 'get') return 'get';
    return 'value';
  }
  function score(name, word) {
    if (!word) return 3;
    if (name.slice(0, word.length) === word) return name === word ? 0.5 : 0;
    var lw = word.toLowerCase(), ln = name.toLowerCase();
    if (ln.slice(0, lw.length) === lw) return 1;
    var hump = name.replace(/[a-z\d$]+/g, '').toLowerCase();   // capitals: dbToGain → TG
    if (word.length > 1 && (name[0].toLowerCase() + hump.slice(name[0] === name[0].toUpperCase() ? 1 : 0)).indexOf(lw) === 0) return 1.5;
    if (word.length > 1 && ln.indexOf(lw) > 0) return 2;
    return -1;
  }
  // [{ name, kind, params, owner, from, s }] best first.
  function candidates(model, ctx) {
    var out = [], seen = {}, word = ctx.word, priv = word.charAt(0) === '_';
    function put(name, d, from, rank, owner) {
      if (seen[name] || (!priv && name.charAt(0) === '_') || name === 'constructor') return;
      var s = score(name, word);
      if (s < 0) return;
      seen[name] = 1;
      var k = kindOf(d);
      out.push({ name: name, kind: k, d: d, params: d && d.params != null && (k === 'fn' || k === 'method') ? d.params : d && k === 'class' ? model.ctorParams(name) : null,
                 owner: owner || null, from: from, s: s + rank });
    }
    if (ctx.member) {
      var t = model.typeOf(ctx.receiver, { thisCls: classAt(model.buf, ctx.start) });
      var ms = model.members(t);
      var chain = t && t.inst ? model.chain(t.inst) : [];   // the class's own members before what it inherits
      ms.forEach(function (m) { put(m.name, m.d, 'type', Math.max(0, chain.indexOf(m.owner)) * 0.01, m.owner); });
      if (!ms.length && !(t && t.prim)) {   // don't know what it is: everything anything has
        var names = Object.keys(model.dict.classes).concat(Object.keys(model.buf.classes));
        names.forEach(function (c) { var cl = model.cls(c); for (var n in cl.members) put(n, cl.members[n], 'any', 0.3, c); });
        for (var w in model.buf.dotted) put(w, null, 'word', 0.6);
      }
      out.guess = !ms.length;
    } else {
      var b = model.buf, n2;
      for (n2 in b.decls) { var d = model.decl(n2); put(n2, d && d.kind === 'fn' ? { kind: 'fn', params: d.params } : d, 'text', 0); }
      for (n2 in model.dict.patch) put(n2, model.dict.patch[n2], 'patch', 0);
      for (n2 in model.dict.globals) put(n2, model.dict.globals[n2], 'global', 0.1);
      if (word.length >= 2) for (n2 in b.words) if (n2 !== word) put(n2, null, 'word', 0.6);
    }
    out.sort(function (a, c) { return a.s - c.s || a.name.length - c.name.length || (a.name < c.name ? -1 : 1); });
    var res = out.slice(0, 80);
    res.guess = out.guess;
    return res;
  }
  Model.prototype.ctorParams = function (name) {
    var chain = this.chain(name);
    for (var i = 0; i < chain.length; i++) { var c = this.cls(chain[i]); if (c && c.params != null) return c.params; }
    var d = this.decl(name);
    return d && d.kind === 'class' ? '' : null;
  };
  // The signature of the call the cursor is in: { name, params, argIndex, owner } or null.
  function signatureAt(model, buf, pos) {
    var call = callAt(buf, pos);
    if (!call) return null;
    var e = call.callee, m;
    if ((m = /^new\s+([A-Za-z_$][\w$]*)$/.exec(e))) {
      var p = model.ctorParams(m[1]);
      return p == null ? null : { name: 'new ' + m[1], params: p, argIndex: call.argIndex, owner: m[1], member: 'constructor' };
    }
    var dot = e.lastIndexOf('.');
    if (dot > 0) {
      var recv = model.typeOf(e.slice(0, dot), { thisCls: classAt(buf, pos) });
      var mem = model.member(recv, e.slice(dot + 1).trim());
      if (!mem || mem.d.params == null) return null;
      return { name: e.slice(dot + 1).trim(), params: mem.d.params, argIndex: call.argIndex, owner: mem.owner, d: mem.d };
    }
    var t = model.nameType(e, 0);
    if (t && t.fn && t.fn.params != null) return { name: e, params: t.fn.params, argIndex: call.argIndex };
    if (t && t.cls) { var cp = model.ctorParams(t.cls); if (cp != null) return { name: e, params: cp, argIndex: call.argIndex, owner: t.cls, member: 'constructor' }; }
    return null;
  }

  // ─── docs: the comment that goes with a definition ───────────────────────
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function commentFor(text, at) {   // at: index of the start of the defining line
    var lineEnd = text.indexOf('\n', at); if (lineEnd < 0) lineEnd = text.length;
    var line = text.slice(at, lineEnd), tb = blank(line), k = tb.length;
    var trail = '';
    var ci = line.indexOf('//');
    while (ci >= 0 && tb.slice(ci, ci + 2) !== '  ' && ci < k) ci = line.indexOf('//', ci + 1);   // a // inside a string doesn't count
    if (ci >= 0) trail = line.slice(ci + 2).trim();
    var above = [], p = at - 1;
    while (p > 0 && above.length < 40) {
      var s = text.lastIndexOf('\n', p - 1), l = text.slice(s + 1, p).trim();
      if (!/^\/\//.test(l)) break;
      if (/^\/\/\s*[─—-]{3}/.test(l)) break;   // a section rule
      above.unshift(l.replace(/^\/\/\s?/, ''));
      p = s;
    }
    var doc = above.join('\n').trim();
    return trail && doc ? trail + '\n' + doc : trail || doc;
  }
  // strict: only inside the owner's class body (for walking up the class chain)
  function findDoc(texts, name, owner, strict) {
    var n = escapeRe(name), i, m, t;
    var defs = [];
    if (owner && owner !== 'constructor') {
      defs.push(new RegExp('^[ \\t]*(?:static\\s+)?(?:get\\s+|set\\s+)?' + n + '\\s*\\(', 'm'));
      defs.push(new RegExp('^[ \\t]*' + n + '\\s*:', 'm'));
      defs.push(new RegExp('define\\([\'"]' + n + '[\'"]', 'm'));
      defs.push(new RegExp('this\\.' + n + '\\s*=(?!=)', 'm'));
    }
    defs.push(new RegExp('^[ \\t]*(?:export\\s+)?(?:class|function\\*?|const|let|var)\\s+' + n + '\\b', 'm'));
    // a class: look inside it first
    for (i = 0; i < texts.length; i++) {
      t = texts[i]; if (!t) continue;
      if (owner) {
        var cm = new RegExp('^[ \\t]*class\\s+' + escapeRe(owner) + '\\b', 'm').exec(t);
        if (cm) {
          var bt = blank(t), open = bt.indexOf('{', cm.index), close = open >= 0 ? matchForward(bt, open) : -1;
          var body = close > 0 ? t.slice(open, close) : '';
          for (var d = 0; d < defs.length - 1; d++) {
            m = defs[d].exec(body);
            if (m) { var at = open + m.index, c0 = commentFor(t, t.lastIndexOf('\n', at) + 1); if (c0) return c0; break; }
          }
        }
      }
    }
    if (strict) return '';
    for (var dd = 0; dd < defs.length; dd++) for (i = 0; i < texts.length; i++) {
      t = texts[i]; if (!t) continue;
      m = defs[dd].exec(t);
      if (m) { var c = commentFor(t, t.lastIndexOf('\n', m.index) + 1); if (c) return c; }
    }
    // a file's header listing: `//   name(args)  what it is` (or `//   a, name, b  what they
    // are`), and the lines under it
    var hl = new RegExp('^[ \\t]*//[ \\t]+(?:[\\w$]+,\\s*)*' + n + '(?:\\s*\\(|,|[ \\t]{2})', 'm');
    for (i = 0; i < texts.length; i++) {
      t = texts[i]; if (!t || !(m = hl.exec(t))) continue;
      var lines = t.slice(m.index).split('\n'), first = lines[0].replace(/^\s*\/\/\s*/, ''), ind = /^\s*\/\/(\s*)/.exec(lines[0])[1].length;
      var close = first.indexOf('(') >= 0 && first.indexOf('(') < first.search(/\s{2}|$/) ? matchForward(first, first.indexOf('(')) : -1;
      var out = [(close > 0 ? first.slice(close + 1) : first.replace(/^[\w$,\s]*?\S\s{2,}/, '')).trim()];
      for (var k = 1; k < lines.length && k < 6; k++) {
        var mm = /^\s*\/\/(\s*)(.*)$/.exec(lines[k]);
        if (!mm || mm[1].length <= ind) break;
        out.push(mm[2]);
      }
      return out.join(' ').trim();
    }
    return '';
  }
  // The doc, or else what it's built on: a class without a comment shows its base class's; a
  // method without one, the class it returns. { text, via }
  function docFor(model, texts, name, owner, member) {
    var d = '';
    if (owner) {   // the class that has it, then the ones it inherits from (an override says what the original does)
      var up = model.chain(owner);
      for (var u = 0; u < up.length && !d; u++) { d = findDoc(texts, name, up[u], true); if (d && u > 0) return { text: d, via: up[u] + '.' + name }; }
    }
    if (!d) d = findDoc(texts, name, owner);
    if (d) return { text: d, via: null };
    if (!owner && model.cls(name)) {
      var chain = model.chain(name);
      for (var i = 1; i < chain.length; i++) { d = findDoc(texts, chain[i], null); if (d) return { text: d, via: chain[i] }; }
    }
    if (owner && member && member.k === 'method') {
      var t = model.retType(member.ret, { thisCls: owner }, 0);
      if (t && t.inst && t.inst !== owner) { var r = docFor(model, texts, t.inst, null); if (r.text) return { text: r.text, via: r.via ? t.inst + ', a ' + r.via : t.inst }; }
    }
    return { text: '', via: null };
  }

  var api = { blank: blank, scan: scan, Model: Model, contextAt: contextAt, callAt: callAt, candidates: candidates,
              signatureAt: signatureAt, findDoc: findDoc, docFor: docFor, splitParams: splitParams, exprBefore: exprBefore, readExpr: readExpr };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.__completeApi = api;   // for poking at it from the inspector

  // ─── in the page ─────────────────────────────────────────────────────────
  var dict = null;
  root.__completeData = function (d) { dict = d; };
  // The user's choice (the ⓘ sheet), for every instance on this Mac: suggestions 'type' (as
  // you type) | 'ask' (on ⌃Space / ⌘I only) | 'off'; argument hints on or off.
  var prefs = { suggest: 'type', hints: true };
  try {
    var saved = JSON.parse(localStorage.getItem('editorAssist') || '{}') || {};
    if (saved.suggest === 'type' || saved.suggest === 'ask' || saved.suggest === 'off') prefs.suggest = saved.suggest;
    if (typeof saved.hints === 'boolean') prefs.hints = saved.hints;
  } catch (e) {}
  function savePrefs() { try { localStorage.setItem('editorAssist', JSON.stringify(prefs)); } catch (e) {} }
  // The ⓘ sheet's controls: a segmented control of buttons with data-suggest, and a checkbox.
  root.completeSettings = function (seg, hintBox) {
    function show() {
      Array.prototype.forEach.call(seg.children, function (b) { b.classList.toggle('on', b.getAttribute('data-suggest') === prefs.suggest); });
      hintBox.checked = prefs.hints;
    }
    Array.prototype.forEach.call(seg.children, function (b) {
      b.addEventListener('click', function () { prefs.suggest = b.getAttribute('data-suggest'); savePrefs(); show(); if (prefs.suggest === 'off') close(); });
    });
    hintBox.addEventListener('change', function () { prefs.hints = hintBox.checked; savePrefs(); if (!prefs.hints) hint.classList.remove('show'); });
    show();
  };
  var docCache = {}, docTexts = null, docStamp = '';
  function texts(cm) {
    var src = root.__uiSourceTexts ? root.__uiSourceTexts() : {};
    return [cm.getValue(), src.library || '', src.runtime || '', src.uiRuntime || ''];
  }
  function docOf(cm, model, name, owner, d) {   // { text, via }
    var ts = texts(cm), stamp = ts[1].length + ':' + ts[2].length + ':' + cm.changeGeneration() + ':' + (dict ? 1 : 0);
    if (stamp !== docStamp) { docCache = {}; docStamp = stamp; }
    var key = (owner || '') + '.' + name;
    if (!(key in docCache)) docCache[key] = docFor(model, ts, name, owner, d);
    return docCache[key];
  }
  function returnsOf(model, it) {   // ' → SVF' for a method or function whose result we know
    if (!it.d || (it.kind !== 'method' && it.kind !== 'fn') || !it.d.ret) return '';
    var t = model.retType(it.d.ret, { thisCls: it.owner }, 0);
    return t && t.inst ? ' → ' + t.inst : '';
  }
  var bufCache = { gen: -1, cm: null, buf: null };
  function bufferOf(cm) {
    var g = cm.changeGeneration();
    if (bufCache.cm !== cm || bufCache.gen !== g) bufCache = { gen: g, cm: cm, buf: scan(cm.getValue()) };
    return bufCache.buf;
  }
  // A comment as prose: its lines flow together, except indented ones and aligned columns
  // (code and tables), which keep their line.
  function reflow(text) {   // → HTML: a <div> per paragraph, the fixed lines unwrapped
    var out = [], plain = false;
    text.split('\n').forEach(function (l) {
      var fixed = /^\s/.test(l) || /\S {3,}\S/.test(l) || !l.trim();
      if (!fixed && plain) out[out.length - 1].t += ' ' + l.trim();
      else out.push({ t: fixed ? l : l.trim(), fixed: fixed });
      plain = !fixed;
    });
    return out.map(function (o) { return '<div class="' + (o.fixed ? 'fx' : 'pl') + '">' + (esc(o.t) || '&nbsp;') + '</div>'; }).join('');
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  var GLYPH = { class: 'C', fn: 'ƒ', method: 'm', get: 'g', value: 'v', word: 'w' };

  var pop = document.createElement('div'); pop.id = 'cmpl'; pop.setAttribute('role', 'listbox');
  pop.innerHTML = '<div class="cl"></div><div class="cdoc"></div>';
  var listEl = pop.querySelector('.cl'), docEl = pop.querySelector('.cdoc');
  var hint = document.createElement('div'); hint.id = 'cmhint';
  document.body.appendChild(pop); document.body.appendChild(hint);

  var state = null;   // { cm, items, sel, start: {line, ch}, guess }
  var hintOff = null; // the call the user dismissed with Esc (its open bracket)

  function place(el, cm, at, above) {
    var c = cm.cursorCoords(at, 'window');
    el.style.left = '0px'; el.style.top = '0px';
    var w = el.offsetWidth, h = el.offsetHeight, W = window.innerWidth, H = window.innerHeight;
    var x = Math.max(6, Math.min(c.left - (above ? 8 : 26), W - w - 6));
    var y = above ? c.top - h - 4 : c.bottom + 3;
    if (!above && y + h > H - 6) y = Math.max(6, c.top - h - 3);
    if (above && y < 6) y = c.bottom + 3;
    el.style.left = x + 'px'; el.style.top = y + 'px';
  }
  function render() {
    var s = state, h = '';
    s.items.forEach(function (it, i) {
      var w = s.word, nm = it.name, hl = w && nm.slice(0, w.length).toLowerCase() === w.toLowerCase() ? '<b>' + esc(nm.slice(0, w.length)) + '</b>' + esc(nm.slice(w.length)) : esc(nm);
      h += '<div class="ci' + (i === s.sel ? ' sel' : '') + '" data-i="' + i + '" role="option"><span class="k k-' + it.kind + '">' + GLYPH[it.kind] + '</span>' +
        '<span class="n">' + hl + (it.params != null ? '<span class="p">(' + esc(it.params) + ')</span>' : '') + '</span>' +
        (it.owner ? '<span class="o">' + esc(it.owner) + '</span>' : '') + '</div>';
    });
    listEl.innerHTML = h;
    showDoc();
    var sel = listEl.children[s.sel];
    if (sel) { var top = sel.offsetTop, bot = top + sel.offsetHeight; if (top < listEl.scrollTop) listEl.scrollTop = top; else if (bot > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = bot - listEl.clientHeight; }
  }
  function showDoc() {
    var it = state.items[state.sel];
    if (!it) { docEl.innerHTML = ''; return; }
    var doc = it.kind === 'word' ? { text: '' } : docOf(state.cm, state.model, it.name, it.owner, it.d);
    var head = it.kind === 'class' ? 'new ' + it.name + '(' + (it.params || '') + ')' : it.name + (it.params != null ? '(' + it.params + ')' : '') + returnsOf(state.model, it);
    var sub = it.owner ? (state.guess ? 'on ' + it.owner + ' (a guess: the receiver’s type is unknown)' : 'on ' + it.owner) : it.from === 'text' ? 'in this file' : it.kind === 'word' ? 'a word in this file' : '';
    if (it.kind === 'value') {   // what it holds, when we can tell: "an ADSR"
      var t = null;
      try { t = it.owner ? state.model.valueOf({ d: it.d, owner: it.owner }, null, 0) : state.model.nameType(it.name, 0); } catch (e) {}
      if (t && t.inst) sub = (sub ? sub + ' · ' : '') + (/^[AEIOU]/.test(t.inst) ? 'an ' : 'a ') + t.inst;
    }
    var html = '<div class="sig">' + esc(head) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') +
      (doc.text ? (doc.via ? '<div class="via">' + esc(doc.via) + ':</div>' : '') + '<div class="txt">' + reflow(doc.text) + '</div>' : '');
    // a method with a short note of its own: the class it makes says the rest (its options)
    var made = returnsOf(state.model, it).replace(' → ', '');
    if (made && !doc.via && doc.text && doc.text.length < 100 && made !== it.owner) {
      var more = docOf(state.cm, state.model, made, null);
      if (more.text) html += '<div class="via">' + esc(made) + ':</div><div class="txt">' + reflow(more.text) + '</div>';
    }
    docEl.innerHTML = html;
  }
  function close() {
    if (!state) return;
    state.cm.removeKeyMap(keys);
    state = null;
    pop.classList.remove('show');
  }
  function accept() {
    var s = state, it = s.items[s.sel];
    if (!it) return close();
    var cm = s.cm, cur = cm.getCursor();
    close();
    cm.replaceRange(it.name, s.start, cur, '+complete');
  }
  function move(d) {
    if (!state) return;
    var n = state.items.length;
    state.sel = d === 'top' ? 0 : d === 'end' ? n - 1 : Math.max(0, Math.min(n - 1, state.sel + d));
    render();
  }
  var keys = {
    Up: function () { move(-1); }, Down: function () { move(1); },
    PageUp: function () { move(-8); }, PageDown: function () { move(8); },
    Enter: accept, Tab: accept, Esc: close,
  };
  function update(cm, forced) {
    if (!dict && !forced && !state) { /* the text alone still helps */ }
    var buf = bufferOf(cm), cur = cm.getCursor(), pos = cm.indexFromPos(cur);
    var ctx = contextAt(buf, pos);
    if (!ctx || (!ctx.member && !ctx.word && !forced)) return close();
    var model = new Model(dict, buf, pos);
    var items = candidates(model, ctx);
    if (!items.length || (items.length === 1 && items[0].name === ctx.word && !forced)) return close();
    var keep = state && state.cm === cm && state.items[state.sel] ? state.items[state.sel].name : null;
    if (!state) cm.addKeyMap(keys);
    state = { cm: cm, model: model, items: items, sel: 0, start: cm.posFromIndex(ctx.start), word: ctx.word, guess: items.guess };
    if (keep) for (var i = 0; i < items.length; i++) if (items[i].name === keep && ctx.word && keep.indexOf(ctx.word) === 0) { state.sel = i; break; }
    pop.classList.add('show');
    render();
    place(pop, cm, state.start, false);
    hint.classList.remove('show');
  }
  function updateHint(cm) {
    if (state || !prefs.hints) { hint.classList.remove('show'); return; }
    var buf = bufferOf(cm), pos = cm.indexFromPos(cm.getCursor());
    var model = new Model(dict, buf, pos), sig = signatureAt(model, buf, pos);
    var call = sig && callAt(buf, pos);
    if (!sig || (call && hintOff === call.open)) { hint.classList.remove('show'); return; }
    hintOff = null;
    var ps = splitParams(sig.params);
    var h = '<span class="nm">' + esc(sig.name) + '</span>(' + ps.map(function (p, i) { return i === sig.argIndex ? '<b>' + esc(p) + '</b>' : esc(p); }).join(', ') + ')';
    var doc = sig.member === 'constructor' ? docOf(cm, model, sig.owner, null) : docOf(cm, model, sig.name, sig.owner, sig.d);
    if (doc.text) {   // its first sentence
      var flat = doc.text.replace(/\s*\n\s*/g, ' '), first = /^.*?[.;](\s|$)/.exec(flat);
      h += '<div class="txt">' + esc((first ? first[0] : flat).trim().slice(0, 200)) + '</div>';
    }
    hint.innerHTML = h;
    hint.classList.add('show');
    place(hint, cm, cm.posFromIndex(call.open), true);
  }
  var hintTimer = 0;
  root.completeAttach = function (cm) {
    cm.on('inputRead', function (cm, ch) {
      var t = ch.text.join('\n');
      if (ch.origin === '+input' && /[\w$.]$/.test(t) && prefs.suggest === 'type') update(cm, false);   // fast typing arrives several characters at once (a paste is 'paste')
      else if (state) update(cm, false);
    });
    cm.on('change', function (cm, ch) { if (state && ch.origin === '+delete') setTimeout(function () { if (state) update(cm, false); }, 0); });
    cm.on('cursorActivity', function (cm) {
      if (state) {
        var cur = cm.getCursor();
        if (cur.line !== state.start.line || cur.ch < state.start.ch) close();
      }
      clearTimeout(hintTimer); hintTimer = setTimeout(function () { if (cm.hasFocus()) updateHint(cm); }, 60);
    });
    cm.on('blur', function () { close(); hint.classList.remove('show'); });
    cm.on('scroll', function () { close(); hint.classList.remove('show'); });
    cm.addKeyMap({
      'Ctrl-Space': function (cm) { if (prefs.suggest === 'off') return CodeMirror.Pass; update(cm, true); },
      'Cmd-I': function (cm) { if (prefs.suggest === 'off') return CodeMirror.Pass; update(cm, true); },
      'Ctrl-I': function (cm) { if (prefs.suggest === 'off') return CodeMirror.Pass; update(cm, true); },
      Esc: function (cm) {   // the hint goes away for this call; otherwise Esc does what it did
        if (hint.classList.contains('show')) { var c = callAt(bufferOf(cm), cm.indexFromPos(cm.getCursor())); hintOff = c ? c.open : null; hint.classList.remove('show'); return; }
        return CodeMirror.Pass;
      },
    });
  };
  listEl.addEventListener('mousedown', function (e) {
    e.preventDefault();
    var row = e.target.closest('.ci'); if (!row || !state) return;
    state.sel = +row.getAttribute('data-i'); accept();
  });
  listEl.addEventListener('mousemove', function (e) {
    var row = e.target.closest('.ci'); if (!row || !state) return;
    var i = +row.getAttribute('data-i'); if (i !== state.sel) { state.sel = i; render(); }
  });
})(typeof window !== 'undefined' ? window : globalThis);
