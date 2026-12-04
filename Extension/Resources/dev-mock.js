// dev-mock.js — lets index.html run in an ordinary browser for UI work.
//
// Inside the real plug-in, WKWebView provides window.webkit.messageHandlers.bridge
// and this file does nothing. In a browser (e.g. `python3 -m http.server 8765
// -d Extension/Resources`, then http://localhost:8765/) it installs a fake bridge
// that loads default-library/examples/01-sine-v1.js into the patch editor and default-library/library.js into the
// library editor, syntax-checks saves, and extracts param() declarations so the
// knob strip can be exercised without a host.
(function () {
  var hasNative = false;
  try { hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bridge); } catch (e) {}
  if (hasNative) return;

  function later(fn) { setTimeout(fn, 0); }
  function mockListed() { var n = 16; try { var v = localStorage.getItem('mockListed'); if (v !== null) n = +v; } catch (e) {} return n; }

  var values = new Array(32).fill(0);
  var decls = [];
  var FOLDER = '/Users/you/Music/Universal Plug-In';
  var patches = { 'demo.js': '// a patch in the mock folder\nfunction process(i, o, f) {}\n' };
  var linked = null;
  // The bundle's examples (a static server can't list a folder); titled from their first
  // line on ready, as native does. Unlinked, like a Release build.
  var EXAMPLE_NAMES = ['01-sine-v1.js', '02-sine-v2.js', '03-sine-v3.js', '04-sine-v4.js', '05-delay.js',
    '06-monosynth-v1.js', '07-monosynth-v2.js', '08-polysynth-v1.js', '09-polysynth-v2.js', '10-sampler.js',
    '11-midi-monitor.js'];
  var examples = EXAMPLE_NAMES.map(function (n) { return { name: n, title: n.replace(/\.js$/, '') }; });
  function exampleTitle(src, name) {
    var line = (src.split('\n').filter(function (l) { return l.trim(); })[0] || '').trim();
    if (line.indexOf('//') !== 0) return name.replace(/\.js$/, '');
    var t = line.slice(2).trim().split(' \u2014 ')[0].replace(/\.$/, '').trim();
    return t && t[0] !== '@' ? t : name.replace(/\.js$/, '');
  }
  function pushFiles() {
    var cur = libraries[libId];
    if (window.__setPatchFiles) window.__setPatchFiles(JSON.stringify({ files: Object.keys(patches).sort(), examples: cur.id === 'default' ? examples : [], otherExamples: cur.id === 'default' ? [] : [{ id: 'default', name: 'Default', examples: examples }], examplesLinked: false, linked: linked, folder: FOLDER,
      starters: cur.empty ? { sound: true, synth: true, effect: true } : cur.id === 'default' ? { sound: true, synth: true, effect: true } : { sound: true, synth: false, effect: true },
      component: (/[?&]component=(\w+)/.exec(location.search) || [0, 'aumu'])[1] }));
  }
  Promise.all(examples.map(function (e) {
    return fetch('default-library/examples/' + e.name).then(function (r) { return r.text(); }).then(function (t) {
      e.title = exampleTitle(t, e.name);
      var m = /\b(onMidi|new Synth|addMidiMonitor|midiTransform|slideFix)\b/.test(t), a = /\binputs\s*(\[|\.length)|\binput\s*\(/.test(t);
      e.needs = m && a ? 'midi audio' : m ? 'midi' : a ? 'audio' : '';   // as native's +needsOfSource:
    });
  })).then(function () { later(pushFiles); }).catch(function () {});

  // Libraries: the built-in default (frozen), one of yours, one received (frozen). A library
  // that doesn't parse is refused, as the engine does.
  var libraries = {
    'default': { id: 'default', fp: '3d2199d3b1d6', name: 'Default', yours: false, code: '', origin: 'Shipped with Universal Plug-In.' },
    'a324f90e-b29f-4d6d-903c-83a663eb91ca': { id: 'a324f90e-b29f-4d6d-903c-83a663eb91ca', name: 'My library', yours: true, code: '' },
    '9c41e2d8-0b7a-4f3e-8d55-1e2f3a4b5c6d': { id: '9c41e2d8-0b7a-4f3e-8d55-1e2f3a4b5c6d', fp: '8be41f07a9c2', name: 'Nina\u2019s analog kit', yours: false, code: '// Nina\u2019s analog kit\n', origin: 'From Nina, 24 Nov 2026.' },
  };
  var libId = 'default';
  var libError = '';            // persists until the next library change
  var lastStatus = 'compiled OK (mock: no audio in the browser)';
  // Native stamps a loaded example (sourceByStamping:): the @library line is its first line,
  // so the editor's line numbers are the file's from the start.
  function stamped(code) {
    var c = libraries[libId], line = '// @library: ' + c.id + (c.yours ? '' : ' ' + c.fp) + ' (' + c.name + ')';
    var lines = code.split('\n');
    for (var i = 0; i < lines.length && /^\s*(\/\/|$)/.test(lines[i]); i++)
      if (/^\s*\/\/\s*@library:/.test(lines[i])) { lines.splice(i, 1); break; }
    lines.unshift(line);
    return lines.join('\n');
  }
  function pushLibFiles() {
    var c = libraries[libId];
    var listing = Object.keys(libraries).map(function (k) { return libraries[k]; }).sort(function (a, b) {
      var ra = a.yours ? 0 : a.id === 'default' ? 1 : 2, rb = b.yours ? 0 : b.id === 'default' ? 1 : 2;
      return ra - rb || a.name.localeCompare(b.name);
    }).map(function (l) {   // with the names each library declares, as native's libraryListing
      var names = [], re = /^(?:class|const|let|var|function\*?|async\s+function)\s+([A-Za-z_$][\w$]*)/gm, m;
      while ((m = re.exec(l.code || ''))) if (names.indexOf(m[1]) < 0) names.push(m[1]);
      return { id: l.id, name: l.name, yours: l.yours, names: names };
    });
    if (window.__setLibraryFiles) window.__setLibraryFiles(JSON.stringify({
      libraries: listing,
      current: { id: c.id, fp: c.yours ? null : c.fp, name: c.name, yours: c.yours, editable: c.yours, origin: c.origin || null, note: null },
      stamp: '// @library: ' + c.id + (c.yours ? '' : ' ' + c.fp) + ' (' + c.name + ')', folder: FOLDER }));
  }
  function pickLib(id) {
    libId = id;
    later(function () {
      libError = '';
      if (window.__setLibraryCode) window.__setLibraryCode(libraries[libId].code, true);
      if (window.__appendLog) window.__appendLog('[mock] using the library ' + libraries[libId].name + ' — restarting\n');
      status('compiled OK (mock: fresh state, library changed)', false);
      pushLibFiles(); pushFiles();
    });
  }
  function status(text, isError) {
    if (!isError) lastStatus = text;
    if (window.__setStatus) window.__setStatus(text, isError, libError);
  }

  // A syntax check that reports the line, like the engine: a <script> with a
  // syntax error calls window.onerror with the position, and wrapping the code
  // in a function that is never called keeps valid code from running. Returns
  // "(file:line:col): message" or null.
  function syntaxError(code, file) {
    var found = null;
    var prev = window.onerror;
    window.onerror = function (message, src, line, col) {
      var m = String(message).replace(/^Uncaught /, '').replace(/^SyntaxError: Failed to execute 'appendChild' on 'Node': /, 'SyntaxError: ');
      found = '(' + file + ':' + line + ':' + col + '): ' + m;
      return true;
    };
    var el = document.createElement('script');
    el.text = 'void function(){' + code + '\n}';
    document.head.appendChild(el);
    document.head.removeChild(el);
    window.onerror = prev;
    return found;
  }

  // Best-effort: find `param("Name", { ... })` calls in the source text.
  function extractDecls(code) {
    var out = [], re = /param\(\s*(["'])(.*?)\1\s*(?:,\s*(\{[\s\S]*?\}))?\s*\)/g, m, i = 0;
    while ((m = re.exec(code)) && i < 32) {
      var o = {};
      try { o = m[3] ? new Function('return (' + m[3] + ')')() : {}; } catch (e) {}
      var d = { i: i, name: m[2], min: o.min == null ? 0 : o.min, max: o.max == null ? 1 : o.max,
                step: o.step > 0 ? o.step : 0, curve: o.curve === 'log' ? 'log' : 'linear', unit: o.unit || '' };
      if (Array.isArray(o.choices)) { d.choices = o.choices; d.min = 0; d.max = o.choices.length - 1; d.step = 1; }
      d.def = o.default == null ? d.min : o.default;
      out.push(d); i++;
    }
    return out;
  }

  function pushDecls(code) {
    var fresh = extractDecls(code);
    fresh.forEach(function (d) {
      var old = decls[d.i];
      if (!old || old.name !== d.name) values[d.i] = d.def;   // rename → default (as the engine does)
      else values[d.i] = Math.min(d.max, Math.max(d.min, values[d.i]));
    });
    decls = fresh;
    if (window.__setParamDecls) window.__setParamDecls(JSON.stringify(decls));
    if (window.__setParamValues) window.__setParamValues(JSON.stringify(values));
  }

  // ---- Claude, faked: one canned turn that exercises every transcript element ----
  var chat = { hasKey: false, model: 'claude-opus-5-5', effort: 'high', showThinking: true };
  var chatTimers = [];
  function ev(e) { if (window.__chat) window.__chat(JSON.stringify(e)); }
  function pushChatState(busy) { ev({ ev: 'state', hasKey: chat.hasKey, model: chat.model, effort: chat.effort, showThinking: chat.showThinking, busy: !!busy }); }
  function chatStop() { chatTimers.forEach(clearTimeout); chatTimers = []; ev({ ev: 'turnEnd', stopped: true }); }
  function runCannedTurn(prompt) {
    var t = 0, steps = [];
    function at(ms, fn) { t += ms; steps.push([t, fn]); }
    function stream(kind, text, per) { text.match(/[^ ]+ ?|\n/g).forEach(function (w) { at(per, function () { ev({ ev: kind, delta: w }); }); }); }
    at(100, function () { ev({ ev: 'turnStart' }); ev({ ev: 'request', round: 0, attempt: 0 }); });
    at(900, function () { ev({ ev: 'connected', cacheRead: 5800, input: 410 }); });
    at(600, function () { ev({ ev: 'thinkingStart' }); });
    if (chat.showThinking) stream('thinking', 'The patch is a plain sine with a fixed frequency. The user wants a knob, so I should turn `freq` into a param() call with a log curve — that is a one-line edit, so edit_file rather than a rewrite.', 25);
    at(1200, function () { ev({ ev: 'thinkingEnd' }); });
    stream('text', "I'll turn the fixed frequency into a **Frequency** knob (log curve, 40–2000 Hz):\n\n```js\nconst freq = param(\"Frequency\", { min: 40, max: 2000, default: 220, unit: \"Hz\", curve: \"log\" });\n```\n\nApplying it now.", 18);
    var oldLine = 'const freq = 220;';
    var newLine = 'const freq = param("Frequency", { min: 40, max: 2000, default: 220, unit: "Hz", curve: "log" });';
    var id = 'toolu_mock_' + Date.now();
    at(200, function () { ev({ ev: 'toolStart', id: id, name: 'edit_file' }); });
    at(150, function () { ev({ ev: 'toolInputDelta', id: id, delta: '{"file": "patch", "old": "' }); });
    at(150, function () { ev({ ev: 'toolInputDelta', id: id, delta: oldLine + '", "new": "' + newLine.slice(0, 40) }); });
    at(150, function () { ev({ ev: 'toolInputDelta', id: id, delta: newLine.slice(40) + '"}' }); });
    at(50, function () { ev({ ev: 'toolInput', id: id, input: { file: 'patch', old: oldLine, new: newLine } }); ev({ ev: 'toolStatus', id: id, status: 'saving' }); });
    at(300, function () { ev({ ev: 'toolStatus', id: id, status: 'compiling…' }); });
    at(200, function () {
      var r = window.__chatEdit('patch', oldLine, newLine);
      var code = window.__chatGetCode('patch');
      later(function () {
        if (r.ok) { pushDecls(code); if (linked) patches[linked] = code; }
        status(r.ok ? 'compiled OK — 1 param (mock)' : lastStatus, false);
        ev({ ev: 'toolDone', id: id, name: 'edit_file', ok: r.ok, file: 'patch', before: r.before, after: r.after,
             status: r.ok ? 'compiled OK — 1 param' : 'old text matched ' + r.count + ' times; nothing changed (already a knob?)',
             snapshotPath: linked ? FOLDER + '/history/' + linked.replace(/\.js$/, '') + '/2026-09-25T14-03-22.js' : null });
      });
    });
    stream('text', 'Done — the knob is above the editor, and the sine keeps running while you turn it. ' + (prompt.length > 60 ? 'You asked a lot; I did the first part.' : ''), 18);
    at(100, function () { ev({ ev: 'usage', input: 6210, cacheRead: 5800, output: 312, model: chat.model }); });
    at(50, function () { ev({ ev: 'turnEnd', stopReason: 'end_turn' }); });
    steps.forEach(function (s) { chatTimers.push(setTimeout(s[1], s[0])); });
  }

  var bridge = {
    postMessage: function (msg) {
      console.log('[mock bridge] page → native', msg);
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        var isFx = /[?&]component=au(fx|mf)/.test(location.search);   // the audio effect starts from the effect starter, as native does
        Promise.all([isFx ? 'default-library/new-effect.js' : 'default-library/examples/01-sine-v1.js', 'default-library/library.js', 'runtime.js', 'ui-runtime.js'].map(function (f) { return fetch(f, { cache: 'reload' }); })).then(function (rs) {
          return Promise.all(rs.map(function (r) { return r.text(); }));
        }).then(function (texts) {
          later(function () {
            libraries['default'].code = texts[1];
            libraries['a324f90e-b29f-4d6d-903c-83a663eb91ca'].code = texts[1];
            if (window.__setUISources) window.__setUISources(JSON.stringify({ runtime: texts[2], uiRuntime: texts[3], sampleRate: 48000, numInputs: 2, numOutputs: 2 }));
            if (isFx) texts[0] = texts[0].replace(/\{\{name\}\}/g, 'Audio effect');
            if (window.__setCode) window.__setCode(texts[0]);
            if (window.__setMediaFiles) window.__setMediaFiles(JSON.stringify(['saw.wav']));
            if (window.__setLibraryCode) window.__setLibraryCode(libraries[libId].code);
            status('compiled OK (mock: no audio in the browser)', false);
            pushDecls(texts[0]);
            pushFiles();
            pushLibFiles();
            pushChatState(false);
            ev({ ev: 'history', messages: [], meta: {} });
            var theme = 'auto'; try { theme = localStorage.getItem('mockTheme') || 'auto'; } catch (e) {}
            if (window.__setThemePref) window.__setThemePref(theme);
            if (window.__setListedParameters) window.__setListedParameters(mockListed(), 16);
          });
        }).catch(function (err) {
          later(function () { status('mock: could not fetch default-library/examples/01-sine-v1.js (' + err + ')', true); });
        });
      } else if (msg.type === 'setListedParameters') {
        try { localStorage.setItem('mockListed', String(msg.count)); } catch (e) {}
        if (window.__setListedParameters) window.__setListedParameters(mockListed(), 16);
      } else if (msg.type === 'setTheme') {
        try { localStorage.setItem('mockTheme', msg.theme); } catch (e) {}
      } else if (msg.type === 'save') {
        later(function () {
          var err = syntaxError(msg.code, 'dsp.js');
          if (err) { status('compile error ' + err + ' — previous version still running', true); return; }
          try {
            var how = msg.reload ? 'reloaded' : msg.reset ? 'restarted' : 'saved';
            status('compiled OK (mock: syntax only, ' + how + ')', false);
            if (window.__appendLog) window.__appendLog('[mock] ' + how + ' ' + msg.code.length + ' chars\n');
            if (/setStatus\(/.test(msg.code) && window.__appendLog) window.__appendLog('\u0007mock: setStatus() would show here\n');
            if (msg.reload) decls = [];      // knobs back to defaults
            pushDecls(msg.code);
            if (linked) patches[linked] = msg.code;
          } catch (err) {
            status('mock compile error: ' + err.message, true);
          }
        });
      } else if (msg.type === 'saveLibrary') {
        later(function () {
          var lerr = syntaxError(msg.code, 'library.js');
          try {
            if (lerr) throw new Error(lerr);
            libraries[libId].code = msg.code;
            libError = '';
            if (window.__appendLog) window.__appendLog('[mock] ' + libraries[libId].name + ' saved — restarting' + (msg.reload ? ', knobs to defaults' : '') + '\n');
            if (msg.reload) decls = [];
            status('compiled OK (mock: fresh state after a library save)', false);
          } catch (err) {
            libError = 'library error ' + err.message + ' — the previous library is still running';
            status(lastStatus, false);
          }
          pushLibFiles();
        });
      } else if (msg.type === 'selectLibrary') {
        if (libraries[msg.id]) pickLib(msg.id);
      } else if (msg.type === 'newLibrary' || msg.type === 'copyLibrary') {
        var nid = 'mock-' + Math.random().toString(16).slice(2, 10);
        libraries[nid] = { id: nid, name: msg.name, yours: true, empty: msg.type === 'newLibrary',
                           code: msg.type === 'copyLibrary' ? libraries[libId].code : '// A library of your own.\n' };
        pickLib(nid);
      } else if (msg.type === 'renameLibrary') {
        if (libraries[msg.id] && libraries[msg.id].yours) libraries[msg.id].name = msg.name;
        later(pushLibFiles);
      } else if (msg.type === 'revealLibrary') {
        if (window.__appendLog) window.__appendLog('[mock] would show ' + libraries[libId].name + '\u2019s folder in Finder\n');
      } else if (msg.type === 'linkPatch') {
        linked = msg.name;
        later(function () { if (window.__setCode) window.__setCode(patches[msg.name] || '', true); pushFiles(); });
      } else if (msg.type === 'newPatch') {   // like native: the starting point, titled, linked and loaded
        var n = /\.js$/.test(msg.name) ? msg.name : msg.name + '.js';
        fetch((libraries[libId].empty ? 'empty-library/new-' : 'default-library/new-') + (msg.kind || 'synth') + '.js', { cache: 'reload' }).then(function (r) { return r.text(); }).then(function (t) {
          var c = libraries[libId];
          patches[n] = t.replace(/\{\{name\}\}/g, n.replace(/\.js$/, '')); patches[n] = '// @library: ' + c.id + (c.yours ? '' : ' ' + c.fp) + ' (' + c.name + ')\n' + patches[n]; linked = n;   // its first line, like native
          later(function () { if (window.__setCode) window.__setCode(patches[n], true); pushFiles(); });
        });
      } else if (msg.type === 'savePatchToFile') {   // like native: the editor's code becomes patches/<name>.js, linked
        var sn = /\.js$/.test(msg.name) ? msg.name : msg.name + '.js';
        if (patches[sn] != null || !/^[A-Za-z0-9 _.-]+\.js$/.test(sn)) { later(function () { if (window.__appendLog) window.__appendLog('[files] could not save to patches/' + sn + ' (bad name, or it exists \u2014 pick another name)'); }); }
        else { patches[sn] = msg.code; linked = sn; later(function () { pushFiles(); status('compiled OK (mock)', false); }); }
      } else if (msg.type === 'deleteLibrary') {
        if (libraries[msg.id] && libraries[msg.id].yours) { delete libraries[msg.id]; if (libId === msg.id) pickLib('default'); }
        later(pushLibFiles);
      } else if (msg.type === 'deletePatch') {
        delete patches[msg.name]; if (linked === msg.name) linked = null;
        later(pushFiles);
      } else if (msg.type === 'unlinkPatch') {
        linked = null;
        later(pushFiles);
      } else if (msg.type === 'loadExample') {
        linked = null;
        if (msg.library && msg.library !== libId && libraries[msg.library]) pickLib(msg.library);   // another library's example
        fetch('default-library/examples/' + msg.name, { cache: 'reload' }).then(function (r) { return r.text(); }).then(function (code) {
          later(function () {
            if (window.__replaceCode) window.__replaceCode(stamped(code));
            pushFiles();
            decls = [];                     // a patch switch: knobs at their defaults
            status('compiled OK (mock: syntax only, example)', false);
            pushDecls(code);
          });
        });
      } else if (msg.type === 'chat') {
        chat.model = msg.model || chat.model; chat.effort = msg.effort || chat.effort; chat.showThinking = !!msg.showThinking;
        if (!chat.hasKey) { later(function () { ev({ ev: 'error', message: 'authentication_error: invalid x-api-key (mock)', needsKey: true }); }); return; }
        if (/fail|break|error/i.test(msg.text)) { later(function () { ev({ ev: 'turnStart' }); ev({ ev: 'text', delta: 'Trying something that will not compile…' }); ev({ ev: 'error', message: '400 invalid_request_error: max_tokens must be … (mock error card)' }); }); return; }
        runCannedTurn(msg.text);
      } else if (msg.type === 'chatStop') {
        chatStop();
      } else if (msg.type === 'chatSetKey') {
        chat.hasKey = !!msg.key; later(pushChatState);
      } else if (msg.type === 'chatSettings') {
        chat.model = msg.model || chat.model; chat.effort = msg.effort || chat.effort; chat.showThinking = !!msg.showThinking;
      } else if (msg.type === 'chatClear') {
        // nothing to keep in the mock
      } else if (msg.type === 'chatVersions') {
        later(function () { ev({ ev: 'versions', file: msg.file, names: linked || msg.file === 'library' ? ['2026-09-25T14-03-22.118.js', '2026-09-25T13-41-09.402.js'] : [] }); });
      } else if (msg.type === 'chatLoadVersion') {
        later(function () { window.__chatApply(msg.file, '// version ' + msg.name + ' (mock)\n' + window.__chatGetCode(msg.file)); status('compiled OK (mock: version loaded)', false); });
      } else if (msg.type === 'mediaGet') {
        // media/: a fake folder with one 2048-sample single-cycle saw, 'saw.wav'
        later(function () {
          if (msg.name !== 'saw.wav') { window.__setMedia(JSON.stringify({ name: msg.name, error: 'no such file (mock)' })); return; }
          var n = 2048, f = new Float32Array(n); for (var i = 0; i < n; i++) f[i] = 2 * i / n - 1;
          var u8 = new Uint8Array(f.buffer), s = ''; for (var j = 0; j < u8.length; j++) s += String.fromCharCode(u8[j]);
          window.__setMedia(JSON.stringify({ name: msg.name, sampleRate: 48000, frames: n, channels: [btoa(s)] }));
        });
      } else if (msg.type === 'mediaWrite') {
        later(function () { if (window.__appendLog) window.__appendLog('[mock] media.write ' + msg.name + ' (' + msg.channels.length + ' ch)\n'); });
      } else if (msg.type === 'chatRevert') {
        later(function () {
          window.__chatApply(msg.file, msg.code);
          if (msg.file === 'patch') pushDecls(msg.code);
          status('compiled OK (mock: reverted)', false);
          ev({ ev: 'reverted', file: msg.file });
        });
      } else if (msg.type === 'midi') {
        if (window.__appendLog) window.__appendLog('[mock] midi ' + msg.status.toString(16) + ' ' + msg.d1 + ' ' + msg.d2 + '\n');
      } else if (msg.type === 'setParam') {
        values[msg.index] = msg.value;
        if (msg.gesture === 'end' && window.__appendLog) {
          window.__appendLog('[mock] param ' + msg.index + ' = ' + msg.value + '\n');
        }
      }
    }
  };

  window.webkit = window.webkit || {};
  window.webkit.messageHandlers = window.webkit.messageHandlers || {};
  window.webkit.messageHandlers.bridge = bridge;
  window.__mockBridge = bridge;
  console.log('[mock bridge] installed — running outside the plug-in');
})();
