// ui-runtime.js — the UI realm's half of the runtime. Runs inside the patch-UI
// iframe after runtime.js and before the library and the patch. The same patch
// source is evaluated here as in the audio engine; only `ui(root)` is called.
//
// What the realm provides (on top of runtime.js's globals):
//   param(...)   handles whose .value reads the host's value and whose assignment
//                writes it through the host (with automation gestures)
//   probe(...)   handles whose .value is the number the audio side last wrote
//   onFrame(fn)  fn runs before every screen repaint while the UI is showing
//   uiFold(key [, folded])  what the user chose for a section of this patch (the page
//                remembers), or record a choice
//   uiOrder([keys])  the order the user dragged this patch's sections into (an array of
//                section keys; the page remembers), or record a new one
//   uiPanelChoice([key [, shown]])  the panels the user added (true) or took away (false)
//                with the + in the window's corner, for this patch ({key: shown}); with
//                two arguments, record a choice (the page then rebuilds the UI)
//   uiPanelMenu(el)  opens the page's panel menu at el (the library's + Panels tile)
//   sendMidi(status, d1, d2, channel)  a MIDI message into the patch (its onMidi(m),
//                at the start of the next block) — the keyboard widget plays this way
//   state        persists across saves, like the audio side's (separately)
//   log(...)     a toast in the plug-in window
//   root         the element ui(root) is given; emptied before every save
(function (g) {
  'use strict';
  function send(msg) { parent.postMessage(msg, '*'); }
  // Esc closes the page's menus (the panel +) even while the patch's UI has the keyboard.
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') send({ t: 'esc' });
    else if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); send({ t: 'collapse' }); }   // ⌘\: the code, hidden or back
  });
  // The page shows "more below" while panels are cut off; it hides once scrolled to the end.
  var atEnd = null;
  function reportScroll() {
    var el = document.scrollingElement || document.documentElement;
    var end = el.scrollTop + window.innerHeight >= el.scrollHeight - 4;
    if (end !== atEnd) { atEnd = end; send({ t: 'scrolled', atEnd: end }); }
  }
  window.addEventListener('scroll', reportScroll, { passive: true });
  window.addEventListener('resize', reportScroll);

  // ── params: read the host's value, write through it ──
  const P = g.Param.prototype;
  const gestures = new Map();     // index → timer that will send 'end'
  const held = new Set();         // indexes we are sending; ignore echoes meanwhile
  function setParam(p, v) {
    v = g.clamp(+v, p.min, p.max);
    if (p.step > 0) v = g.clamp(p.min + Math.round((v - p.min) / p.step) * p.step, p.min, p.max);
    g.__params[p.index] = v;
    const first = !gestures.has(p.index);
    if (!first) clearTimeout(gestures.get(p.index));
    held.add(p.index);
    send({ t: 'setParam', index: p.index, value: v, gesture: first ? 'begin' : 'move' });
    gestures.set(p.index, setTimeout(function () {
      gestures.delete(p.index);
      send({ t: 'setParam', index: p.index, value: g.__params[p.index], gesture: 'end' });
      setTimeout(function () { held.delete(p.index); }, 250);
    }, 200));
  }
  Object.defineProperty(P, 'value', { get: function () { return this.target; }, set: function (v) { setParam(this, v); }, configurable: true });
  // ── media: the host decodes files for us too (its own copy of the data) ──
  g.__mediaRequest = function (name) { send({ t: 'media', name: name }); };
  function b64(f32) {   // Float32Array → base64 of its bytes, in chunks (no spread of huge arrays)
    const u8 = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 0x8000, u8.length)));
    return btoa(s);
  }
  g.__mediaWrite = function (name, channels, sampleRate) {
    send({ t: 'mediaWrite', name: name, sampleRate: sampleRate, channels: channels.map((c) => b64(c instanceof Float32Array ? c : Float32Array.from(c))) });
  };

  // ── MIDI into the engine, as bytes (the patch's onMidi(m) gets it parsed) ──
  g.sendMidi = function (status, d1, d2, channel) {
    const ch = channel == null ? 1 : Math.max(1, Math.min(16, channel | 0));
    send({ t: 'midi', status: (status & 0xf0) | (ch - 1), d1: Math.max(0, Math.min(127, d1 | 0)), d2: Math.max(0, Math.min(127, d2 | 0)) });
  };

  // ── sections folded or not, remembered by the page per patch ──
  let folds = {};
  g.uiFold = function (key, folded) {
    if (arguments.length < 2) return folds[key];
    folds[key] = !!folded;
    send({ t: 'fold', key: String(key), folded: !!folded });
  };
  let panelChoice = {};
  g.uiPanelChoice = function (key, shown) {
    if (!arguments.length) return Object.assign({}, panelChoice);
    if (arguments.length < 2) return panelChoice[key];
    panelChoice[key] = !!shown;
    send({ t: 'panel', key: String(key), shown: !!shown });
  };
  // The page's panel menu, opened at an element of the UI (the library's + Panels tile);
  // the element carries .open while it shows.
  let menuAt = null;
  g.uiPanelMenu = function (el, byKey) {
    const r = el.getBoundingClientRect();
    if (menuAt && menuAt !== el) menuAt.classList.remove('open');
    menuAt = el;
    send({ t: 'panelmenu', x: r.left, y: r.top, w: r.width, h: r.height, byKey: !!byKey });
  };
  document.addEventListener('pointerdown', function (e) { if (menuAt && !menuAt.contains(e.target)) send({ t: 'esc' }); }, true);
  g.__uiPanelMenuShown = function (on) { if (menuAt) menuAt.classList.toggle('open', !!on); if (!on) menuAt = null; };
  let order = null;
  g.uiOrder = function (keys) {
    if (!arguments.length) return order ? order.slice() : undefined;
    order = Array.isArray(keys) ? keys.map(String) : null;
    send({ t: 'order', keys: order || [] });
  };

  // ── frames ──
  let frameFns = [];
  let raf = 0;
  function tick() {
    raf = 0;
    for (let i = 0; i < frameFns.length; i++) {
      try { frameFns[i](); } catch (e) { report(e); }
    }
    if (frameFns.length) raf = requestAnimationFrame(tick);
  }
  g.onFrame = function (fn) { frameFns.push(fn); if (!raf) raf = requestAnimationFrame(tick); };

  // ── errors → the page (shown in the patch's status and at the line) ──
  function report(e) {
    let line = e && e.line != null ? e.line : (e && e.lineNumber), col = e && e.column != null ? e.column : (e && e.columnNumber);
    let file = 'dsp.js';
    const m = e && e.stack && /(dsp\.js|library\.js|ui-runtime\.js|runtime\.js):(\d+)(?::(\d+))?/.exec(e.stack);
    if (m) { file = m[1]; if (line == null) { line = +m[2]; col = m[3] ? +m[3] : undefined; } }
    const where = line ? ' (' + file + ':' + line + (col ? ':' + col : '') + ')' : '';
    send({ t: 'error', text: 'ui error' + where + ': ' + plain(e && e.message ? e.message : String(e)) });
  }
  // The patch is run by appending a <script>, so a syntax error in it arrives wrapped in the
  // DOM's words ("Failed to execute 'appendChild' on 'Node': …"): keep only the patch's part.
  function plain(msg) { return String(msg).replace(/Failed to execute '[^']*' on '[^']*': /, ''); }
  window.onerror = function (message, source, line, col, error) {
    const file = /library\.js$/.test(source || '') ? 'library.js' : /(runtime|ui-runtime)\.js$/.test(source || '') ? source.replace(/^.*\//, '') : 'dsp.js';
    const where = line ? ' (' + file + ':' + line + (col ? ':' + col : '') + ')' : '';
    send({ t: 'error', text: 'ui error' + where + ': ' + plain(String(message).replace(/^Uncaught /, '')) });
    return true;
  };

  // ── the patch ──
  const root = document.getElementById('root');
  g.root = root;
  // plays: a function saying whether the patch plays MIDI (onMidi, or a 4-argument
  // processBlock), asked before ui() runs so widgets can follow it (the keyboard opens)
  g.__uiBegin = function (plays) {
    try { g.__uiPlaysMidi = !!(plays && plays()); } catch (e) { g.__uiPlaysMidi = false; }   // a const onMidi isn't defined yet: false
    g.__rt.begin();
    frameFns = [];
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    while (root.firstChild) root.removeChild(root.firstChild);
    root.className = '';
  };
  g.__uiCollect = function (h) {
    let custom = false, menu = [];
    try {
      if (typeof h.ui === 'function') { custom = true; h.ui(root); }
    } catch (e) { report(e); }
    try {
      // the library's registered panels: the default UI of a patch without ui(), and what the
      // user added or took away with the + (a library from before panels: the old default)
      const patch = { midi: !!h.midi };   // what the panels' defaults follow
      if (typeof g.addPanels === 'function') menu = g.addPanels(root, custom, patch) || [];
      else if (!custom && typeof g.addKnobStrip === 'function') {
        g.addKnobStrip(root);
        if (typeof g.addScopes === 'function') g.addScopes(root);
        if (patch.midi && typeof g.addKeyboardWidget === 'function') g.addKeyboardWidget(root);
      }
      else if (!custom) { send({ t: 'panels', list: [] }); send({ t: 'hasUI', custom: false, strip: false }); return; }
    } catch (e) { report(e); }
    send({ t: 'panels', list: menu, inline: !!root.querySelector('.sect.sadd') });
    describeForEditor(h.scope);
    // No ui() and no params: nothing to show, and the page keeps its own strip hidden too. A
    // ui() that chose to show nothing (addKnobStrip(root, [])) gets exactly that, not the fallback.
    if (!custom && contentHeight() === 0) { send({ t: 'hasUI', custom: false, strip: false }); return; }
    send({ t: 'hasUI', custom: custom, strip: true });
    reportHeight();
  };
  // What exists here, for the editor's autocomplete (introspect.js; the page gives us its
  // source). Globals: what runtime.js, this file and the library added to globalThis, plus the
  // library's top-level class/const/let names; the patch's names are read inside its scope.
  let libNames = [], patchNames = [];
  function describeForEditor(scope) {
    if (typeof g.upIntrospect !== 'function') return;
    try {
      const base = new Set(g.__baseGlobals || []);
      const globals = Object.getOwnPropertyNames(g).filter((n) => !base.has(n) && n !== 'upIntrospect').concat(libNames);
      const data = g.upIntrospect({ globals, lookup: (n) => (0, eval)(n), patchNames,
        patchLookup: scope || function () { throw new Error('no scope'); }, midiMessage: g.midiMessage });
      send({ t: 'complete', data });
    } catch (e) { /* the editor just knows less */ }
  }
  // What the root holds, measured from its children (an empty knob strip is 0), not the
  // document's scrollHeight: that is never less than the iframe's current height, so
  // the panel could grow but never shrink.
  function contentHeight() {
    const top = root.getBoundingClientRect().top;
    let bottom = top, tallest = 0;
    for (const c of root.children) { const r = c.getBoundingClientRect(); bottom = Math.max(bottom, r.bottom); tallest = Math.max(tallest, r.height); }
    if (tallest === 0) return 0;
    return Math.ceil(bottom - top + parseFloat(getComputedStyle(root).paddingBottom || 0));
  }
  function reportHeight() { send({ t: 'height', px: contentHeight() }); }
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(reportHeight).observe(root);

  // ── messages from the page ──
  window.addEventListener('message', function (ev) {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'params') { for (let i = 0; i < m.values.length; i++) if (!held.has(i)) g.__params[i] = m.values[i]; }
    else if (m.t === 'media') { g.__rt.deliverMedia(m.name, (m.channels || []).map((b) => new Float32Array(b)), m.sampleRate || 0, m.frames || 0, m.error || ''); }
    else if (m.t === 'mediaFiles') { g.__rt.setMediaFiles(JSON.stringify(m.names || [])); }
    else if (m.t === 'mediaChanged') { g.__rt.mediaChanged(m.name); }
    else if (m.t === 'theme') {   // the page's theme changed: restyle, and tell canvases to redraw
      document.documentElement.setAttribute('data-theme', m.theme === 'light' ? 'light' : 'dark');
      window.dispatchEvent(new Event('themechange'));
    }
    else if (m.t === 'bench') {   // the code sheet went away (or came back): the instrument has the window
      document.documentElement.classList.toggle('bench', !!m.on);
      if (typeof g.repackSections === 'function') g.repackSections();
    }
    else if (m.t === 'room') {   // how tall the page lets this UI be: the library fits its panels to it
      g.__uiRoom = m.px;
      if (typeof g.repackSections === 'function') g.repackSections();
    }
    else if (m.t === 'panelmenu') { g.__uiPanelMenuShown(m.open); }   // the page's panel menu opened or closed
    else if (m.t === 'scrollBy') { window.scrollBy({ top: m.px, behavior: 'smooth' }); }
    else if (m.t === 'probes') {
      for (const run of m.runs) { const off = run[0], vals = run[1]; if (off + vals.length <= g.__probes.length) g.__probes.set(vals, off); }
    }
    else if (m.t === 'patch') {
      folds = m.folds && typeof m.folds === 'object' ? m.folds : {};
      order = Array.isArray(m.order) ? m.order.map(String) : null;
      panelChoice = m.panels && typeof m.panels === 'object' ? m.panels : {};
      libNames = Array.isArray(m.libNames) ? m.libNames : [];
      patchNames = Array.isArray(m.patchNames) ? m.patchNames : [];
      const s = document.createElement('script');
      s.text = "(function(){__uiBegin(function(){return typeof onMidi==='function'||(typeof processBlock==='function'&&processBlock.length>=4);});" + m.source + "\n;__uiCollect({ui:typeof ui==='function'?ui:undefined,midi:typeof onMidi==='function'||(typeof processBlock==='function'&&processBlock.length>=4),scope:function(__n){return eval(__n);}});})();\n//# sourceURL=dsp.js";
      document.head.appendChild(s); s.remove();
    }
  });
  send({ t: 'ready' });
})(globalThis);
