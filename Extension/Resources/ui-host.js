// ui-host.js — the page side of a patch's UI: a sandboxed iframe at the top of the
// window that runs runtime.js + ui-runtime.js + the library + the patch, and calls
// the patch's ui(root). Without a ui() the library's addKnobStrip() shows the knobs
// (knobs.js is the fallback when a library has no addKnobStrip). Native gives us the
// two runtime sources (__setUISources), parameter values and probes; the inline
// script tells us when the patch or the library changed (__uiSync).
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var panel = $('uipanel'), split = $('uisplit');
  var sources = null;             // { runtime, uiRuntime, sampleRate, numInputs, numOutputs }
  var current = { patch: null, library: null };
  var frame = null, frameReady = false, pendingPatch = null;
  var lastValues = null, lastProbes = new Float32Array(65536), probesSeen = false;
  var mediaFiles = null;          // the media/ listing, for a rebuilt iframe
  // Which sections the user folded, per patch (keyed by the patch's first line, its title
  // comment), kept in localStorage on this machine.
  var folds = {};
  try { folds = JSON.parse(localStorage.getItem('uiFolds') || '{}') || {}; } catch (e) { folds = {}; }
  var orders = {};   // the order its sections were dragged into, per patch, the same way
  try { orders = JSON.parse(localStorage.getItem('uiOrders') || '{}') || {}; } catch (e) { orders = {}; }
  var choices = {};  // the panels added (true) or taken away (false) with the +, per patch
  try { choices = JSON.parse(localStorage.getItem('uiPanels') || '{}') || {}; } catch (e) { choices = {}; }
  // Names a source declares, for the autocomplete's look inside the realm (introspect.js):
  // the library's top-level class/const/let (not properties of globalThis, so not found by
  // listing it), and every declaration in the patch (the realm reads them inside its scope;
  // one that isn't at the top level just isn't found).
  function declaredNames(src, topOnly) {
    var re = topOnly ? /^(?:class|const|let|var|function\*?|async\s+function)\s+([A-Za-z_$][\w$]*)/gm
                     : /\b(?:class|const|let|var|function)\s+([A-Za-z_$][\w$]*)/g;
    var out = [], m, seen = {};
    while ((m = re.exec(String(src || ''))) && out.length < 2000) if (!seen[m[1]]) { seen[m[1]] = 1; out.push(m[1]); }
    return out;
  }
  window.__uiSourceTexts = function () {   // for complete.js: where the docs (comments) are
    return { runtime: sources ? sources.runtime : '', uiRuntime: sources ? sources.uiRuntime : '', library: current.library || '' };
  };
  function patchKey(src) {   // the first line that isn't blank or a `// @library:`-style directive
    var lines = String(src || '').split('\n');
    for (var i = 0; i < lines.length; i++) { var l = lines[i].trim(); if (l && !/^\/\/\s*@/.test(l)) return l.slice(0, 120); }
    return '';
  }
  // The panel is as tall as its content (nothing → 0, the knob strip → one row, …).
  // A drag on the bar overrides that for this patch only: loading another patch
  // (example, file) fits again, and nothing is remembered across sessions.
  var heightMode = 'auto';        // 'auto' (content height) | number (dragged)
  var contentPx = 0;              // the iframe's last height report
  try { localStorage.removeItem('uiHeight'); } catch (e) {}   // an older build persisted the drag
  // Each patch's fitted height, remembered (localStorage uiHeights, by patch key) so the sheet
  // is drawn where it will end up from the first frame instead of dropping once the UI reports.
  var heights = {};
  try { heights = JSON.parse(localStorage.getItem('uiHeights') || '{}') || {}; } catch (e) {}
  function rememberHeight(px) {
    var k = patchKey(current.patch); if (!k || heights[k] === px) return;
    heights[k] = px;
    var keys = Object.keys(heights); if (keys.length > 300) delete heights[keys[0]];
    try { localStorage.setItem('uiHeights', JSON.stringify(heights)); } catch (e) {}
  }
  // The fallback knob strip waits until the patch's UI says whether it has panels of its own
  // (or 1.5 s, should it never say): no flash of knobs.js before the panels.
  var decided = false;
  setTimeout(function () { if (!decided) $('params').classList.remove('hide'); }, 1500);

  // The page's tokens (theme.js), the same for the patch's UI; the theme itself is the
  // page's <html data-theme>, given at build and on every change (__uiTheme).
  var THEME = (typeof UP_TOKENS_CSS === 'string' ? UP_TOKENS_CSS : '') +
    'html,body{margin:0;background:var(--ground);color:var(--ink);font:12px/1.45 var(--font);-webkit-font-smoothing:antialiased;-webkit-user-select:none;user-select:none;overflow-x:hidden}' +
    '::-webkit-scrollbar{width:10px}::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:5px;border:2px solid transparent;background-clip:padding-box}::-webkit-scrollbar-track{background:transparent}' +
    // The scrollbar's 10 px are always set aside (and taken off the right padding, so the margins
    // stay even): a scrollbar that came and went changed the width, and a panel scaled to the
    // width (fitWidth) then flipped between two sizes sixty times a second — a hair too tall, so
    // a scrollbar, so narrower and shorter, so no scrollbar, so wider and too tall again.
    // (scrollbar-gutter would say this, but macOS 12's WebKit lacks it.)
    'html{overflow-y:scroll}' +
    '#root{padding:12px 2px 12px 12px}';   // collapsed (html.bench): the instrument stays where it was — nothing moves
  function pageTheme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }

  // What the panel decided, to the unified log (category "ui"): the panel sometimes stays
  // empty after a save, and only the real host shows it.
  function trace(text) { post_native({ type: 'uiTrace', text: text }); }
  function setHeight(px) {
    panel.style.setProperty('--ui-h', Math.max(0, Math.round(px)) + 'px');
    if (window.cm) { cm.refresh(); cmLib.refresh(); }
    showMore();
  }
  panel.addEventListener('transitionend', function (e) {   // the height glides: the editors measure again at its end
    if (e.target === panel && window.cm) { cm.refresh(); cmLib.refresh(); }
  });
  // Fitting: the content's height, at most a share of the window — less in a short window
  // (Logic's 4:3 sizes) so the code keeps room; the library folds its lower-ranked panels to
  // fit (sendRoom). The same on every tab, so the bar stays put when you switch.
  function applyHeight() {
    // The same on every tab in a tall window (the bar stays put when you switch); in a short one
    // (Logic's 4:3 sizes) the help tab gives the conversation the room, and the panels fold to fit.
    var short = window.innerHeight < 720, chat = $('root').classList.contains('tab-chat');
    var share = short ? (chat ? 0.25 : 0.45) : 0.6;
    if (!panel.classList.contains('show')) setHeight(0);   // no UI in this patch
    else if (heightMode === 'auto') setHeight(Math.min(contentPx, window.innerHeight * share));
    else setHeight(heightMode);
    sendRoom(heightMode === 'auto' ? window.innerHeight * share : heightMode);
  }
  // The room the patch's UI may fill: the library folds its lower-ranked panels to fit it
  // (packSections). Sent when it changes and with every patch.
  var roomSent = -1;
  function sendRoom(px) {
    px = Math.round(px);
    if (px === roomSent) return;
    roomSent = px; post({ t: 'room', px: px });
  }
  // A cue when panels are cut off below the fold: a fade and "more below", which scrolls.
  var more = document.createElement('button');
  more.id = 'uimore'; more.type = 'button'; more.textContent = 'more below';
  more.title = 'Some of the patch\u2019s panels are below: click to scroll, drag the handle to make room, or hide the code (\u2318\\)';
  more.addEventListener('mousedown', function (e) { e.preventDefault(); });
  more.addEventListener('click', function () { post({ t: 'scrollBy', px: Math.round(panel.clientHeight * 0.8) }); });
  panel.appendChild(more);
  var scrolledToEnd = false;
  function showMore() {
    var h = parseFloat(panel.style.getPropertyValue('--ui-h')) || 0;
    more.classList.toggle('show', panel.classList.contains('show') && contentPx > h + 8 && !scrolledToEnd);
  }
  window.addEventListener('resize', applyHeight);

  function build() {
    if (!sources || current.library === null) return;
    if (frame) { panel.removeChild(frame); frame = null; }
    frameReady = false;
    trace('build: library ' + (current.library || '').length + ' bytes, patch ' + (current.patch == null ? 'none' : current.patch.length + ' bytes'));
    var f = document.createElement('iframe');
    f.id = 'uiframe'; f.setAttribute('sandbox', 'allow-scripts'); f.title = 'The patch\'s UI: its knobs and panels';
    var boot = 'var __baseGlobals=Object.getOwnPropertyNames(globalThis);var __params=new Float32Array(64),__probes=new Float32Array(65536),__decls=[];' +
      'function __declareParam(i,name,min,max,def,unit,curve,step,choices){__decls[i]={i:i,name:name,min:min,max:max,def:def,unit:unit,curve:curve?"log":"linear",step:step,choices:choices?choices.split("\\u001f"):null};}' +
      'var sampleRate=' + (+sources.sampleRate || 48000) + ',numInputs=' + (+sources.numInputs || 0) + ',numOutputs=' + (+sources.numOutputs || 2) + ';' +
      'function log(){var s="";for(var i=0;i<arguments.length;i++)s+=(i?" ":"")+String(arguments[i]);parent.postMessage({t:"log",text:s},"*");}';
    var html = '<!doctype html><html data-theme="' + pageTheme() + '"><head><meta charset="utf-8"><style>' + THEME + '</style>' +
      '<script>' + boot + '<\/script>' +
      '<script>' + sources.runtime.replace(/<\/script/g, '<\\/script') + '\n//# sourceURL=runtime.js<\/script>' +
      '</head><body><div id="root"></div>' +
      '<script>' + sources.uiRuntime.replace(/<\/script/g, '<\\/script') + '\n//# sourceURL=ui-runtime.js<\/script>' +
      (typeof upIntrospect === 'function' ? '<script>' + upIntrospect.toString().replace(/<\/script/g, '<\\/script') + '\n//# sourceURL=introspect.js<\/script>' : '') +
      '<script>' + (current.library || '').replace(/<\/script/g, '<\\/script') + '\n//# sourceURL=library.js<\/script>' +
      '</body></html>';
    f.srcdoc = html;
    panel.appendChild(f);
    frame = f;
    pendingPatch = current.patch;
  }
  function post(msg) { if (frame && frameReady) frame.contentWindow.postMessage(msg, '*'); }
  function sendPatch() {
    if (!frameReady || pendingPatch == null) { trace('sendPatch deferred: ' + (frameReady ? 'no patch' : 'frame not ready')); return; }
    trace('sendPatch: ' + pendingPatch.length + ' bytes');
    if (window.__uiError) window.__uiError(null);   // a fresh attempt
    if (lastValues) post({ t: 'params', values: lastValues });
    if (probesSeen) post({ t: 'probes', runs: [[0, Array.from(lastProbes)]] });   // everything, once per patch
    if (mediaFiles) post({ t: 'mediaFiles', names: mediaFiles });
    post({ t: 'bench', on: document.body.classList.contains('collapsed') });
    if (roomSent >= 0) post({ t: 'room', px: roomSent });
    var key = patchKey(pendingPatch);
    post({ t: 'patch', source: pendingPatch, folds: folds[key] || {}, order: orders[key] || null, panels: choices[key] || {},
           libNames: declaredNames(current.library || '', true), patchNames: declaredNames(pendingPatch, false) });
    pendingPatch = null;
  }

  window.addEventListener('message', function (ev) {
    if (!frame || ev.source !== frame.contentWindow) return;
    var m = ev.data;
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'ready': trace('frame ready'); frameReady = true; post({ t: 'theme', theme: pageTheme() }); sendPatch(); break;   // the theme may have changed while it loaded
      case 'setParam': post_native({ type: 'setParam', index: m.index, value: m.value, gesture: m.gesture || null }); break;
      case 'midi': post_native({ type: 'midi', status: m.status | 0, d1: m.d1 | 0, d2: m.d2 | 0 }); break;
      case 'esc': if (menuOpen) closeMenu(); break;   // Esc pressed with the keyboard in the patch's UI
      case 'collapse': if (window.__toggleCollapsed) window.__toggleCollapsed(); break;   // ⌘\ pressed in the patch's UI
      case 'fold': {
        var k = patchKey(current.patch); if (!k) break;
        if (!folds[k]) folds[k] = {};
        folds[k][String(m.key)] = !!m.folded;
        try { localStorage.setItem('uiFolds', JSON.stringify(folds)); } catch (e) {}
        break;
      }
      case 'order': {
        var ok = patchKey(current.patch); if (!ok) break;
        orders[ok] = Array.isArray(m.keys) ? m.keys.map(String).slice(0, 64) : [];
        try { localStorage.setItem('uiOrders', JSON.stringify(orders)); } catch (e) {}
        break;
      }
      case 'panel': setChoice(String(m.key), !!m.shown); break;   // the × on a panel
      case 'complete': if (window.__completeData) window.__completeData(m.data); break;
      case 'panels': panelMenu = Array.isArray(m.list) ? m.list : []; plus.style.display = panelMenu.length && !m.inline ? '' : 'none'; if (menuOpen) fillMenu(); break;
      case 'panelmenu': {   // the library's + Panels tile, inside the UI: the menu opens at it
        var fr = frame.getBoundingClientRect();
        var at = { left: fr.left + m.x, top: fr.top + m.y, right: fr.left + m.x + m.w, bottom: fr.top + m.y + m.h };
        if (menuOpen && menuAnchor) closeMenu(); else { closeMenu(); openMenu(!!m.byKey, at); }
        break;
      }
      case 'log': if (window.__appendLog) window.__appendLog(m.text + '\n'); break;
      case 'media': post_native({ type: 'mediaGet', name: String(m.name || '') }); break;
      case 'mediaWrite': post_native({ type: 'mediaWrite', name: String(m.name || ''), sampleRate: +m.sampleRate || 0, channels: m.channels || [] }); break;
      case 'error': trace('error: ' + m.text); if (window.__uiError) window.__uiError(m.text); break;
      case 'hasUI':
        trace('hasUI: custom ' + !!m.custom + ', show ' + !!m.strip + ', content ' + contentPx + ' px, mode ' + heightMode + ', window ' + window.innerHeight + ' px');
        decided = true;
        panel.classList.toggle('show', m.strip);
        $('params').classList.toggle('hide', m.strip);
        applyHeight();
        break;
      case 'height':
        if ((m.px > 0) !== (contentPx > 0)) trace('height: ' + contentPx + ' → ' + m.px + ' px, panel ' + (panel.classList.contains('show') ? 'shown' : 'hidden'));
        contentPx = m.px; applyHeight();
        rememberHeight(panel.classList.contains('show') ? m.px : 0);
        break;
      case 'scrolled': scrolledToEnd = !!m.atEnd; showMore(); break;
    }
  });
  function post_native(msg) { if (window.__post) window.__post(msg); }

  // ---- from native ----
  window.__setUISources = function (json) {
    try { sources = JSON.parse(json); } catch (e) { return; }
    build();
  };
  // Changed runs: [[offset, [values…]], …]. Kept whole here so a rebuilt iframe starts current.
  window.__setProbes = function (json) {
    var runs;
    try { runs = JSON.parse(json); } catch (e) { return; }
    if (!Array.isArray(runs)) return;
    probesSeen = true;
    for (var r = 0; r < runs.length; r++) {
      var off = runs[r][0] | 0, vals = runs[r][1];
      if (!Array.isArray(vals) || off < 0 || off + vals.length > lastProbes.length) continue;
      for (var i = 0; i < vals.length; i++) lastProbes[off + i] = vals[i];
    }
    post({ t: 'probes', runs: runs });
  };
  var origSetValues = window.__setParamValues;
  window.__setParamValues = function (json) {
    if (origSetValues) origSetValues(json);
    try { lastValues = JSON.parse(json); } catch (e) { return; }
    post({ t: 'params', values: lastValues });
  };
  // A decoded file for the UI realm: base64 per channel → ArrayBuffers, transferred.
  function fromB64(s) {
    var bin = atob(s), u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  }
  window.__setMedia = function (json) {
    var m; try { m = JSON.parse(json); } catch (e) { return; }
    if (!frame || !frameReady) return;
    var bufs = (m.channels || []).map(fromB64);
    frame.contentWindow.postMessage({ t: 'media', name: m.name, sampleRate: m.sampleRate, frames: m.frames, error: m.error || '', channels: bufs }, '*', bufs);
  };
  window.__setMediaFiles = function (json) {
    try { mediaFiles = JSON.parse(json); } catch (e) { return; }
    post({ t: 'mediaFiles', names: mediaFiles });
  };
  window.__mediaChanged = function (name) { post({ t: 'mediaChanged', name: name }); };
  // ---- from the inline script: the code the engine last accepted ----
  window.__uiSync = function (patch, library) {
    var libChanged = library !== current.library;
    var patchChanged = patch !== current.patch;
    current.patch = patch; current.library = library;
    trace('sync: patch ' + (patchChanged ? 'changed' : 'same') + ', library ' + (libChanged ? 'changed' : 'same') + (frame ? '' : ', no frame yet'));
    if (!sources || patch == null) { trace('sync skipped: ' + (sources ? 'no patch' : 'no sources yet')); return; }
    if (patchChanged && heightMode === 'auto') {   // where this patch's UI ended up last time: start there
      var was = heights[patchKey(patch)];
      if (typeof was === 'number') {
        decided = true;
        panel.classList.toggle('show', was > 0); $('params').classList.toggle('hide', was > 0);
        contentPx = was; applyHeight();
      }
    }
    if (libChanged || !frame) build();
    else if (patchChanged) { pendingPatch = patch; sendPatch(); }
  };

  // ---- the + in the panel's corner: add or take away the library's (and the patch's)
  // registered panels. Faint until the pointer is over the patch's UI; the menu lists what
  // the UI realm reported (addPanels in the library); a choice is remembered per patch
  // (localStorage uiPanels) and the UI is rebuilt with it. ----
  var panelMenu = [], menuOpen = false;
  var plus = document.createElement('button');
  plus.id = 'uiplus'; plus.setAttribute('aria-label', 'Panels'); plus.setAttribute('aria-haspopup', 'menu'); plus.setAttribute('aria-expanded', 'false'); plus.title = 'Panels: add or take away (keyboard, knobs, scopes, output level)'; plus.style.display = 'none';
  plus.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg>';
  panel.appendChild(plus);
  var menuEl = document.createElement('div'); menuEl.id = 'panelmenu'; menuEl.setAttribute('role', 'menu');
  $('root').appendChild(menuEl);
  function setChoice(key, shown) {
    var k = patchKey(current.patch); if (!k) return;
    if (!choices[k]) choices[k] = {};
    choices[k][key] = shown;
    try { localStorage.setItem('uiPanels', JSON.stringify(choices)); } catch (e) {}
    if (current.patch != null) { pendingPatch = current.patch; sendPatch(); }
  }
  // What the user changed about this patch's window: panels added or taken away, sections
  // folded, the order they were dragged into. Reset forgets all three for the patch.
  function nonEmpty(o) { return !!o && (Array.isArray(o) ? o.length > 0 : Object.keys(o).length > 0); }
  function customized(k) { return !!k && (nonEmpty(folds[k]) || nonEmpty(orders[k]) || nonEmpty(choices[k])); }
  function resetLayout() {
    var k = patchKey(current.patch); if (!k) return;
    delete folds[k]; delete orders[k]; delete choices[k];
    try {
      localStorage.setItem('uiFolds', JSON.stringify(folds));
      localStorage.setItem('uiOrders', JSON.stringify(orders));
      localStorage.setItem('uiPanels', JSON.stringify(choices));
    } catch (e) {}
    if (current.patch != null) { pendingPatch = current.patch; sendPatch(); }
  }
  function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  var RESET_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
  function fillMenu() {
    var h = '<div class="mt">Panels in this window</div>';
    panelMenu.forEach(function (p) {
      var off = p.fromCode || !!p.unavailable;
      h += '<button class="mi" role="menuitemcheckbox" aria-checked="' + !!p.on + '" data-key="' + esc(p.key) + '"' + (off ? ' disabled' : '') + '>' +
        '<span class="ck">' + (p.on ? '\u2713' : '') + '</span><span>' + esc(p.title) + '</span><kbd></kbd>' +
        '<span class="d">' + esc(p.fromCode ? 'part of this patch\u2019s own UI' : p.unavailable || p.about) + '</span></button>';
    });
    var changed = customized(patchKey(current.patch));
    h += '<hr><button class="mi" role="menuitem" data-reset="1"' + (changed ? '' : ' disabled') + '>' +
      '<span class="ck">' + RESET_ICON + '</span><span>Reset layout</span><kbd></kbd>' +
      '<span class="d">' + (changed ? 'back to the panels, folds and order this patch comes with' : 'this window is the way the patch comes') + '</span></button>';
    menuEl.innerHTML = h;
    Array.prototype.forEach.call(menuEl.querySelectorAll('.mi:not([disabled])'), function (b) {
      if (b.hasAttribute('data-reset')) { b.addEventListener('click', resetLayout); return; }
      b.addEventListener('click', function () {
        var key = b.getAttribute('data-key'), p = panelMenu.filter(function (q) { return q.key === key; })[0];
        if (p) setChoice(key, !p.on);
      });
    });
  }
  var menuKeyed = false, menuAnchor = null;   // menuAnchor: the tile's rect, when the menu opened from inside the UI
  function openMenu(byKey, at) {
    menuOpen = true; menuAnchor = at || null; fillMenu(); menuEl.classList.add('show');
    if (at) post({ t: 'panelmenu', open: true });
    else { plus.classList.add('open'); plus.setAttribute('aria-expanded', 'true'); }
    if (!menuKeyed && window.__menuKeys) { window.__menuKeys(menuEl, function () { var a = menuAnchor; closeMenu(); if (!a) plus.focus(); else if (frame) frame.focus(); }); menuKeyed = true; }
    var r = at || plus.getBoundingClientRect(), rootR = $('root').getBoundingClientRect(), mh = menuEl.offsetHeight, mw = menuEl.offsetWidth;
    var top;
    if (at) {   // under the tile (it sits among the panels), else above it
      top = r.bottom - rootR.top + 6;
      if (top + mh > rootR.height - 8 && r.top - rootR.top - mh - 6 >= 8) top = r.top - rootR.top - mh - 6;
    } else {
      top = r.top - rootR.top - mh - 6;
      if (top < 8) top = r.bottom - rootR.top + 6;   // no room above: under the +, over the code
    }
    menuEl.style.top = top + 'px';
    menuEl.style.left = (at ? Math.max(8, Math.min(r.left - rootR.left, rootR.width - mw - 8)) : Math.max(8, r.right - rootR.left - mw)) + 'px';
    if (window.__focusMenu) window.__focusMenu(menuEl, byKey);
    setTimeout(function () { document.addEventListener('mousedown', outside, true); }, 0);
  }
  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false; plus.classList.remove('open'); plus.setAttribute('aria-expanded', 'false'); menuEl.classList.remove('show');
    if (menuAnchor) { menuAnchor = null; post({ t: 'panelmenu', open: false }); }
    document.removeEventListener('mousedown', outside, true);
  }
  function outside(e) { if (!menuEl.contains(e.target) && !plus.contains(e.target)) closeMenu(); }
  plus.addEventListener('mousedown', function (e) { e.preventDefault(); });   // the editor keeps the keyboard
  plus.addEventListener('click', function (e) { if (menuOpen) closeMenu(); else openMenu(e.detail === 0); });
  // a click into the patch's UI (another document) closes it, unless it is the click on the
  // tile that is opening it (the window blurs first; the tile's message follows)
  window.addEventListener('blur', function () { if (!menuAnchor) closeMenu(); });   // (from the tile, a click elsewhere in the UI closes it: ui-runtime sends esc)
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && menuOpen) { e.preventDefault(); e.stopPropagation(); closeMenu(); } }, true);

  // ---- the theme changed (Auto followed the host, or the user picked one) ----
  window.__uiTheme = function (t) { post({ t: 'theme', theme: t }); };
  // ---- the code sheet was collapsed or brought back: the panel's height rules change ----
  window.__uiResized = function () { applyHeight(); post({ t: 'bench', on: document.body.classList.contains('collapsed') }); };

  // ---- from the inline script: another patch is being loaded — fit its UI ----
  window.__uiTab = applyHeight;
  window.__uiFit = function () { heightMode = 'auto'; applyHeight(); };

  // ---- height: the bar under the panel ----
  // Pointer capture: the drag keeps going over the iframe (which would otherwise
  // swallow the mouse), and the pointerup always reaches us.
  split.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    e.preventDefault();
    split.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    var startY = e.clientY, startH = panel.offsetHeight;
    function move(ev) { heightMode = Math.max(0, startH + (ev.clientY - startY)); setHeight(heightMode); }
    function up(ev) {
      split.removeEventListener('pointermove', move); split.removeEventListener('pointerup', up); split.removeEventListener('pointercancel', up);
      document.body.classList.remove('dragging');
    }
    split.addEventListener('pointermove', move); split.addEventListener('pointerup', up); split.addEventListener('pointercancel', up);
  });
  split.addEventListener('dblclick', window.__uiFit);
  // From the keyboard: ↑/↓ by 24 px (⇧: 96), Return or Space fits again.
  split.addEventListener('keydown', function (e) {
    var step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (step) {
      e.preventDefault();
      var h = parseFloat(panel.style.getPropertyValue('--ui-h')) || 0;
      heightMode = Math.max(0, Math.min(window.innerHeight - 120, h + step * (e.shiftKey ? 96 : 24)));
      setHeight(heightMode);
    } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); window.__uiFit(); }
  });
})();
