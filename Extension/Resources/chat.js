// chat.js — the help tab (Claude): its options row, transcript, composer, and the page
// side of Claude's edits. Loaded after the inline script (uses cm, cmLib, tab,
// showTab, lastCodeTab, activeCm, startCompiling, post, showToast). Native drives it through
// window.__chat(json) and reads editor text through __chatApply/__chatEdit/
// __chatGetCode; nothing here talks to the network.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var transcriptEl = $('transcript'), inputEl = $('chatinput'), modelEl = $('chatmodel');
  // The models, quickest first: [id, name, a few words]. Native moves a chat saved with an
  // older id to its successor (UPClaudeSession), so the menu only needs these.
  var MODELS = [
    ['claude-haiku-5-5', 'Haiku 5.5', 'quickest, costs the least; small edits'],
    ['claude-sonnet-5-5', 'Sonnet 5.5', 'fast; most edits'],
    ['claude-opus-5-5', 'Opus 5.5', 'the default; new patches, hard bugs'],
    ['claude-fable-5-2', 'Fable 5.2', 'the most capable; slowest, costs the most']
  ];
  var settings = { model: 'claude-opus-5-5', effort: 'high', showThinking: true, hasKey: false };
  var busy = false;

  // ---- the help tab: ⌘J goes there, and back to the code tab you came from ----
  function onChatTab() { return tab === 'chat'; }
  function toggleChat() {
    if (onChatTab()) { showTab(lastCodeTab); activeCm.focus(); }
    else { showTab('chat'); setTimeout(function () { inputEl.focus(); }, 0); }   // after the key event: CodeMirror would take the focus back
  }
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'j' || e.key === 'J' || e.code === 'KeyJ')) {
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) post({ type: 'popOut' });
      else toggleChat();
    }
  }, true);
  $('popbtn').addEventListener('click', function () { post({ type: 'popOut' }); });
  var POP_OUT_SVG = $('popbtn').innerHTML;
  var POP_IN_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>';
  window.__setPoppedOut = function (out) {
    var popKey = (window.__KEYS && window.__KEYS.pop) || 'Ctrl+Shift+J';
    $('popbtn').innerHTML = out ? POP_IN_SVG : POP_OUT_SVG;
    $('popbtn').title = out ? 'Bring the editor back into the host\'s window (' + popKey + ')'
                            : 'Open the editor in its own window, any size or shape (' + popKey + '); again to bring it back';
  };

  // ---- settings: the model and effort under the prompt; the key, the model with a few words
  // about each, and the thinking switch in the gear's sheet ----
  MODELS.forEach(function (m) { var o = document.createElement('option'); o.value = m[0]; o.textContent = m[1]; modelEl.appendChild(o); });
  MODELS.forEach(function (m) {
    var b = document.createElement('button'); b.className = 'model'; b.setAttribute('data-model', m[0]);
    b.innerHTML = '<span class="r"></span><span><b>' + m[1] + '</b><span class="w">' + m[2] + '</span></span>';
    b.addEventListener('click', function () { settings.model = m[0]; applySettingsToUI(); pushSettings(); });
    $('models').appendChild(b);
  });
  var replacingKey = false;
  function applySettingsToUI() {
    if (typeof refreshIntro === 'function') refreshIntro();
    var known = MODELS.some(function (m) { return m[0] === settings.model; });
    if (!known && !modelEl.querySelector('option[value="' + settings.model + '"]')) {
      var o = document.createElement('option'); o.value = settings.model; o.textContent = settings.model; modelEl.appendChild(o);
    }
    modelEl.value = settings.model;
    Array.prototype.forEach.call($('models').children, function (b) { b.classList.toggle('on', b.getAttribute('data-model') === settings.model); });
    $('chateffort').value = settings.effort;
    if (window.__fitSelect) { window.__fitSelect(modelEl); window.__fitSelect($('chateffort')); }
    $('chatthink').checked = !!settings.showThinking;
    $('keysaved').style.display = settings.hasKey ? '' : 'none';
    $('keyform').style.display = settings.hasKey && !replacingKey ? 'none' : '';
    $('keyhint').style.display = settings.hasKey ? 'none' : '';
  }
  function pushSettings() { post({ type: 'chatSettings', model: settings.model, effort: settings.effort, showThinking: settings.showThinking }); }
  modelEl.addEventListener('change', function () { settings.model = modelEl.value; applySettingsToUI(); pushSettings(); });
  $('chateffort').addEventListener('change', function () { settings.effort = $('chateffort').value; pushSettings(); });
  $('chatthink').addEventListener('change', function () { settings.showThinking = $('chatthink').checked; pushSettings(); });
  function openSettings() {
    replacingKey = false; applySettingsToUI();
    window.__openSheet('claudesheet');
    if (!settings.hasKey) setTimeout(function () { $('chatkey').focus(); }, 0);
  }
  $('chatgear').addEventListener('click', openSettings);
  $('keyreplace').addEventListener('click', function () { replacingKey = true; applySettingsToUI(); $('chatkey').focus(); });
  $('chatkeysave').addEventListener('click', function () {
    var key = $('chatkey').value.trim();
    if (!key) return;
    post({ type: 'chatSetKey', key: key });
    $('chatkey').value = '';
    settings.hasKey = true; replacingKey = false; applySettingsToUI();
    window.__closeSheet();
  });
  $('chatkey').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('chatkeysave').click(); if (e.key !== 'Escape') e.stopPropagation(); });
  $('chatclear').addEventListener('click', function () { if (busy) return; transcriptEl.innerHTML = ''; post({ type: 'chatClear' }); });

  // ---- composer ----
  function autoGrow() { inputEl.style.height = 'auto'; inputEl.style.height = Math.min(160, inputEl.scrollHeight) + 'px'; }
  inputEl.addEventListener('input', autoGrow);
  inputEl.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); send(); }
    else if (e.key === 'Escape' && busy) { e.preventDefault(); post({ type: 'chatStop' }); }
    if (!((e.metaKey || e.ctrlKey) && (e.key === 'j' || e.key === 'J'))) e.stopPropagation();   // ⌘S etc. stay here; ⌘J still toggles
  });
  $('chatsend').addEventListener('click', send);
  // Before the first message: what to ask, the key if there is none, and help that needs no Claude.
  var chatEl = $('chat');
  function refreshIntro() {
    if (!chatEl) return;   // before this part of the file has run
    chatEl.classList.toggle('fresh', !transcriptEl.firstChild);
    chatEl.classList.toggle('nokey', !settings.hasKey);
    $('chatclear').disabled = !transcriptEl.firstChild;   // nothing to clear
  }
  new MutationObserver(refreshIntro).observe(transcriptEl, { childList: true });
  Array.prototype.forEach.call(chatEl.querySelectorAll('#chatintro .tries .try'), function (b) {   // Claude's prompts (the doc links are .try too)
    b.addEventListener('click', function () { inputEl.value = b.textContent; autoGrow(); inputEl.focus(); });
  });
  $('chataddkey').addEventListener('click', function () { openSettings(); });
  Array.prototype.forEach.call(chatEl.querySelectorAll('#chatintro [data-help]'), function (b) {
    b.addEventListener('click', function () {
      var what = b.getAttribute('data-help');
      if (what === 'api') post({ type: 'openURL', url: 'https://github.com/inkandswitch/universal-plugin/blob/main/docs/api.md' });
      else if (what === 'keys') window.__openSheet('aboutsheet');
      else if (what === 'examples') { setTimeout(function () { if (window.__openExamples) window.__openExamples(false); else { showTab('patch'); document.getElementById('file').click(); } }, 0); }
    });
  });
  $('chatstop').addEventListener('click', function () { post({ type: 'chatStop' }); });
  function send() {
    var text = inputEl.value.trim();
    if (!text || busy) return;
    if (!settings.hasKey) { openSettings(); return; }
    inputEl.value = ''; autoGrow();
    addUser(text);
    setBusy(true);
    post({ type: 'chat', text: text, model: settings.model, effort: settings.effort, showThinking: settings.showThinking });
  }
  // The tab's dot: amber while a turn runs, red after an error (until the next turn).
  function setBusy(b) {
    busy = b;
    document.body.classList.toggle('chat-busy', b);
    $('tabchat').classList.toggle('busy', b);
    if (b) $('tabchat').classList.remove('error');
    cm.setOption('readOnly', b ? 'nocursor' : false);
    cmLib.setOption('readOnly', b ? 'nocursor' : false);
  }
  window.__chatSetBusy = setBusy;

  // ---- markdown (a small subset: enough for answers) ----
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function inline(s) {
    var out = '', i = 0, m;
    while (i < s.length) {
      var rest = s.slice(i);
      if ((m = /^`([^`]+)`/.exec(rest))) { out += '<code>' + esc(m[1]) + '</code>'; i += m[0].length; continue; }
      if ((m = /^\*\*([^*]+)\*\*/.exec(rest))) { out += '<b>' + inline(m[1]) + '</b>'; i += m[0].length; continue; }
      if ((m = /^\*([^*\s][^*]*)\*/.exec(rest))) { out += '<i>' + inline(m[1]) + '</i>'; i += m[0].length; continue; }
      if ((m = /^\[([^\]]+)\]\(([^)]+)\)/.exec(rest))) { out += '<u>' + inline(m[1]) + '</u>'; i += m[0].length; continue; }
      var next = rest.slice(1).search(/[`*\[]/);
      var chunk = next < 0 ? rest : rest.slice(0, next + 1);
      out += esc(chunk); i += chunk.length;
    }
    return out;
  }
  // CodeMirror's mode API, used the way the runmode addon does it: spans with cm-* classes.
  function highlight(code, lang) {
    if (!window.CodeMirror || !/^(js|javascript)?$/.test(lang || '')) return esc(code);
    var mode = CodeMirror.getMode(CodeMirror.defaults, 'javascript');
    if (!mode || !mode.token) return esc(code);
    var state = CodeMirror.startState(mode), out = '';
    code.split('\n').forEach(function (line, n) {
      if (n) out += '\n';
      if (!line) { if (mode.blankLine) mode.blankLine(state); return; }
      var stream = new CodeMirror.StringStream(line, 2, { lookAhead: function () { return null; }, baseToken: function () { return null; } });
      while (!stream.eol()) {
        var style = mode.token(stream, state);
        var text = stream.current();
        out += style ? '<span class="cm-' + esc(style.replace(/ +/g, ' cm-')) + '">' + esc(text) + '</span>' : esc(text);
        stream.start = stream.pos;
      }
    });
    return out;
  }
  function markdown(src) {
    var lines = src.split('\n'), out = '', i = 0;
    function para(buf) { if (buf.length) out += '<p>' + inline(buf.join(' ')) + '</p>'; }
    var buf = [];
    while (i < lines.length) {
      var l = lines[i];
      var fence = /^```\s*(\w*)\s*$/.exec(l);
      if (fence) {
        para(buf); buf = [];
        var lang = fence[1], code = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
        i++;
        out += '<pre><code>' + highlight(code.join('\n'), lang) + '</code></pre>';
        continue;
      }
      var h = /^(#{1,3})\s+(.*)$/.exec(l);
      if (h) { para(buf); buf = []; out += '<h' + h[1].length + '>' + inline(h[2]) + '</h' + h[1].length + '>'; i++; continue; }
      if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
        para(buf); buf = [];
        var ordered = /^\s*\d+\./.test(l);
        out += ordered ? '<ol>' : '<ul>';
        while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
          out += '<li>' + inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, '')) + '</li>'; i++;
        }
        out += ordered ? '</ol>' : '</ul>';
        continue;
      }
      if (!l.trim()) { para(buf); buf = []; i++; continue; }
      buf.push(l); i++;
    }
    para(buf);
    return out;
  }
  window.__chatMarkdown = markdown;   // for tests

  // ---- line diff (LCS), for the edit cards ----
  function lineDiff(a, b) {
    var A = a.split('\n'), B = b.split('\n'), n = A.length, m = B.length;
    if (n * m > 4e6) return null;   // too big to bother; the card shows counts only
    var dp = new Uint16Array((n + 1) * (m + 1)), W = m + 1;
    for (var i = n - 1; i >= 0; i--) for (var j = m - 1; j >= 0; j--)
      dp[i * W + j] = A[i] === B[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    var ops = [], x = 0, y = 0;
    while (x < n && y < m) {
      if (A[x] === B[y]) { ops.push(['c', A[x]]); x++; y++; }
      else if (dp[(x + 1) * W + y] >= dp[x * W + y + 1]) { ops.push(['d', A[x]]); x++; }
      else { ops.push(['a', B[y]]); y++; }
    }
    while (x < n) ops.push(['d', A[x++]]);
    while (y < m) ops.push(['a', B[y++]]);
    return ops;
  }
  function diffCounts(ops) {
    var adds = 0, dels = 0;
    ops.forEach(function (o) { if (o[0] === 'a') adds++; else if (o[0] === 'd') dels++; });
    return { adds: adds, dels: dels };
  }
  function renderDiff(ops) {
    // keep 2 lines of context around changes; collapse the rest
    var keep = new Array(ops.length).fill(false);
    ops.forEach(function (o, i) { if (o[0] !== 'c') for (var k = Math.max(0, i - 2); k <= Math.min(ops.length - 1, i + 2); k++) keep[k] = true; });
    var html = '', gap = 0;
    ops.forEach(function (o, i) {
      if (!keep[i]) { gap++; return; }
      if (gap) { html += '<div class="l gap">… ' + gap + ' unchanged line' + (gap === 1 ? '' : 's') + ' …</div>'; gap = 0; }
      var sign = o[0] === 'a' ? '+' : o[0] === 'd' ? '−' : ' ';
      html += '<div class="l ' + o[0] + '">' + sign + ' ' + esc(o[1]) + '</div>';
    });
    if (gap) html += '<div class="l gap">… ' + gap + ' unchanged line' + (gap === 1 ? '' : 's') + ' …</div>';
    return '<div class="diff">' + html + '</div>';
  }
  window.__chatLineDiff = lineDiff;

  // ---- transcript ----
  var cur = null;          // the assistant message being streamed: { el, block, blockKind, text, thinkStart }
  var cards = {};          // tool_use id → { el, name, input, before, after, file }
  var renderTimer = null;
  // New output keeps the end in view only while the transcript is scrolled to the end: scroll
  // up to read and it stays put; scroll back down and it follows again. Our own scrolls are
  // told apart from the user's by where they left scrollTop; a hidden tab (height 0) says nothing.
  var stick = true, ourTop = -1;
  transcriptEl.addEventListener('scroll', function () {
    var t = transcriptEl;
    if (!t.clientHeight || Math.abs(t.scrollTop - ourTop) < 2) return;
    stick = t.scrollHeight - t.scrollTop - t.clientHeight < 24;
  });
  function scrollDown(force) {
    if (force) stick = true;
    if (!stick) return;
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
    ourTop = transcriptEl.scrollTop;
  }
  function addUser(text) {
    var el = document.createElement('div'); el.className = 'msg user'; el.textContent = text;
    transcriptEl.appendChild(el); scrollDown(true);   // the user's own message
  }
  function startAssistant() {
    var el = document.createElement('div'); el.className = 'msg assistant';
    transcriptEl.appendChild(el);
    cur = { el: el, block: null, kind: null, text: '', start: performance.now(), phases: [], phase: null, phaseText: '' };
    if (!clock) clock = setInterval(tick, 250);
    return cur;
  }
  // The gaps made visible: a status line while nothing streams ("sending…", "waiting
  // for Claude… 3 s", "reading the result…"), the thinking phase with its clock even
  // when the summary text isn't requested, and a strip of what happened at the end.
  var clock = null;
  function secs(ms) { return Math.max(1, Math.round(ms / 1000)); }
  function setPhase(text) {
    if (!cur) return;
    cur.phaseText = text;
    if (!text) { if (cur.phase) { cur.phase.remove(); cur.phase = null; } return; }
    if (!cur.phase) { cur.phase = document.createElement('div'); cur.phase.className = 'phase'; cur.phaseStart = performance.now(); }
    cur.el.appendChild(cur.phase);          // always last
    tick(); scrollDown();
  }
  function tick() {
    if (!cur) { clearInterval(clock); clock = null; return; }
    if (cur.phase) cur.phase.textContent = cur.phaseText + (performance.now() - cur.phaseStart > 1500 ? ' ' + secs(performance.now() - cur.phaseStart) + ' s' : '');
    if (cur.kind === 'think' && cur.block) cur.block.querySelector('summary').textContent = 'thinking… ' + secs(performance.now() - cur.thinkStart) + ' s';
  }
  function notePhase(text) { if (cur) cur.phases.push(text); }
  function endBlock() {
    if (!cur || !cur.block) return;
    cur.block.classList.remove('cursor');
    if (cur.kind === 'think') {
      var s = secs(performance.now() - cur.thinkStart);
      cur.block.querySelector('summary').textContent = 'thought for ' + s + ' s';
      cur.block.open = false;
      if (!cur.text) cur.block.classList.add('empty');     // nothing to unfold: the summary wasn't requested
      notePhase('thought ' + s + ' s');
    }
    cur.block = null; cur.kind = null; cur.text = '';
  }
  function ensureBlock(kind) {
    if (!cur) startAssistant();
    if (cur.kind === kind && cur.block) return cur.block;
    endBlock();
    setPhase(null);                           // something is streaming: the gap is over
    var el;
    if (kind === 'think') {
      el = document.createElement('details'); el.className = 'think'; el.open = settings.showThinking;
      el.innerHTML = '<summary>thinking…</summary><div class="body"></div>';
      cur.thinkStart = performance.now();
    } else {
      el = document.createElement('div'); el.className = 'md cursor';
    }
    cur.el.appendChild(el); cur.block = el; cur.kind = kind; cur.text = '';
    return el;
  }
  function endTurnStrip(stopped) {
    if (!cur) return;
    setPhase(null);
    var parts = cur.phases.slice();
    parts.push((stopped ? 'stopped after ' : '') + secs(performance.now() - cur.start) + ' s');
    var el = document.createElement('div'); el.className = 'usage strip'; el.textContent = parts.join(' · ');
    cur.el.appendChild(el);
  }
  function renderCurrent() {
    renderTimer = null;
    if (!cur || !cur.block) return;
    if (cur.kind === 'think') cur.block.querySelector('.body').textContent = cur.text;
    else cur.block.innerHTML = markdown(cur.text);
    scrollDown();
  }
  function appendDelta(kind, delta) {
    ensureBlock(kind);
    cur.text += delta;
    if (!renderTimer) renderTimer = setTimeout(renderCurrent, 40);
  }

  // Drawn at the bar's icons' stroke weight: a lens for reads, a pencil for writes.
  var READ_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg>';
  var WRITE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-4-4L4 16z"/><path d="M14 6l4 4"/></svg>';
  function toolGlyph(name) { return name === 'read_patch' || name === 'list_patches' ? READ_SVG : WRITE_SVG; }
  function toolLabel(name, input) {
    if (name === 'write_patch') return 'patch';
    if (name === 'write_library') return 'library';
    if (name === 'edit_file') return input && input.file ? input.file : 'edit';
    if (name === 'read_patch') return 'read ' + (input && input.name ? 'patches/' + input.name : '');
    if (name === 'list_patches') return 'list files';
    return name;
  }
  function makeCard(id, name) {
    endBlock();
    if (!cur) startAssistant();
    setPhase(null);
    var el = document.createElement('div'); el.className = 'card';
    el.innerHTML = '<div class="title"><span class="glyph">' + toolGlyph(name) + '</span><span class="label">' + esc(toolLabel(name)) + '</span><span class="meta"></span></div><div class="status"></div><pre class="tail"></pre><div class="body"></div>';
    el.querySelector('.title').addEventListener('click', function () { el.classList.toggle('open'); });
    cur.el.appendChild(el);
    var card = { el: el, name: name, id: id, input: null };
    cards[id] = card;
    scrollDown();
    return card;
  }
  function setCardStatus(card, text, ok) {
    var s = card.el.querySelector('.status');
    s.textContent = text || '';
    s.className = 'status ' + (text ? (ok === true ? 'ok' : ok === false ? 'err' : '') : '');
  }
  // The last lines of the code being written, read out of the half-arrived JSON.
  function cardTail(card) {
    var p = card.partial || '', m = /"(?:code|new)"\s*:\s*"/.exec(p);
    if (!m) return '';
    var s = p.slice(m.index + m[0].length).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    var lines = s.split('\n');
    return lines.slice(Math.max(0, lines.length - 3)).join('\n');
  }
  function finishCard(card, d) {
    // d: { ok, file, summary, before, after, status, snapshotPath, result }
    card.el.querySelector('.label').textContent = toolLabel(card.name, card.input || d);
    var meta = card.el.querySelector('.meta');
    var body = card.el.querySelector('.body');
    body.innerHTML = '';
    if (typeof d.before === 'string' && typeof d.after === 'string') {
      var ops = lineDiff(d.before, d.after);
      if (ops) {
        var c = diffCounts(ops);
        meta.innerHTML = '<span class="adds">+' + c.adds + '</span> <span class="dels">−' + c.dels + '</span>';
        body.innerHTML = renderDiff(ops);
      } else {
        meta.textContent = 'rewritten';
        body.innerHTML = '<div class="text">' + esc(d.after.slice(0, 4000)) + '</div>';
      }
      card.before = d.before; card.after = d.after; card.file = d.file;
      var actions = document.createElement('div'); actions.className = 'actions';
      var rev = document.createElement('button'); rev.className = 'btn'; rev.textContent = 'Revert';
      rev.title = 'Put the previous text back (saved and compiled, like any edit)';
      rev.addEventListener('click', function (e) {
        e.stopPropagation();
        if (busy) return;
        post({ type: 'chatRevert', file: card.file, code: card.before });
      });
      actions.appendChild(rev);
      if (d.snapshotPath) { var sp = document.createElement('span'); sp.className = 'stopped'; sp.textContent = 'snapshot: ' + d.snapshotPath.replace(/^.*Universal Plug-In\//, ''); sp.style.alignSelf = 'center'; actions.appendChild(sp); }
      body.appendChild(actions);
    } else if (d.result) {
      body.innerHTML = '<div class="text">' + esc(d.result.slice(0, 6000)) + '</div>';
    }
    if (d.summary) meta.textContent = d.summary;
    card.el.querySelector('.tail').textContent = '';
    setCardStatus(card, d.status || '', d.ok !== false);
    notePhase((card.name === 'read_patch' || card.name === 'list_patches' ? 'read ' : (d.ok === false ? 'failed: ' : 'edited ')) + toolLabel(card.name, card.input || d).replace(/^read /, ''));
    scrollDown();
  }

  function addUsage(u) {
    if (!cur) return;
    var el = document.createElement('div'); el.className = 'usage';
    var parts = [];
    if (u.input != null) parts.push(u.input + ' in');
    if (u.cacheRead) parts.push(u.cacheRead + ' cached');
    if (u.output != null) parts.push(u.output + ' out');
    if (u.model) parts.push(u.model);
    el.textContent = parts.join(' · ');
    cur.el.appendChild(el);
  }
  function addNote(text) {
    var el = document.createElement('div'); el.className = 'stopped'; el.textContent = text;
    (cur ? cur.el : transcriptEl).appendChild(el); scrollDown();
  }
  function addError(message) {
    var el = document.createElement('div'); el.className = 'errcard'; el.textContent = message;
    transcriptEl.appendChild(el); scrollDown();
  }

  // Render a stored conversation (the API history + per-tool meta) after reopening.
  function renderHistory(messages, meta) {
    transcriptEl.innerHTML = ''; cur = null; cards = {};
    var pendingResults = {};
    (messages || []).forEach(function (m) {
      var content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
      if (m.role === 'user') {
        content.forEach(function (b) {
          if (b.type === 'text' && !/^<(context|library )/.test(b.text)) { cur = null; addUser(b.text); }
          if (b.type === 'tool_result') {
            var card = cards[b.tool_use_id];
            var text = typeof b.content === 'string' ? b.content : (b.content || []).map(function (x) { return x.text || ''; }).join('\n');
            if (card) { var d = (meta || {})[b.tool_use_id] || {}; finishCard(card, { ok: !b.is_error, summary: d.summary, status: text, snapshotPath: d.snapshotPath, result: card.name === 'read_patch' || card.name === 'list_patches' ? text : null }); }
          }
        });
      } else {
        startAssistant();
        content.forEach(function (b) {
          if (b.type === 'text') { ensureBlock('text'); cur.text = b.text; renderCurrent(); endBlock(); }
          else if (b.type === 'thinking') { if (b.thinking) { ensureBlock('think'); cur.text = b.thinking; renderCurrent(); cur.block.querySelector('summary').textContent = 'thought'; cur.block.open = false; cur.block = null; cur.kind = null; } }
          else if (b.type === 'tool_use') { var c = makeCard(b.id, b.name); c.input = b.input; c.el.querySelector('.label').textContent = toolLabel(b.name, b.input); }
        });
        endBlock();
      }
    });
    cur = null;
    scrollDown(true);
  }

  // ---- events from native ----
  window.__chat = function (json) {
    var e; try { e = typeof json === 'string' ? JSON.parse(json) : json; } catch (err) { return; }
    switch (e.ev) {
      case 'state':
        settings.hasKey = !!e.hasKey;
        if (e.model) settings.model = e.model;
        if (e.effort) settings.effort = e.effort;
        if (e.showThinking != null) settings.showThinking = !!e.showThinking;
        applySettingsToUI();
        if (e.busy != null && e.busy !== busy) setBusy(!!e.busy);
        break;
      case 'history': renderHistory(e.messages, e.meta); break;
      case 'turnStart': startAssistant(); break;
      case 'request': endBlock(); setPhase(e.round ? 'reading the result… (round ' + (e.round + 1) + ')' : (e.attempt ? 'sending again…' : 'sending…')); break;
      case 'connected': if (cur && cur.phase) setPhase('waiting for Agent…' + (e.cacheRead ? ' · context cached' : '')); break;
      case 'thinkingStart': ensureBlock('think'); break;
      case 'thinkingEnd': if (cur && cur.kind === 'think') endBlock(); break;
      case 'text': appendDelta('text', e.delta || ''); break;
      case 'thinking': appendDelta('think', e.delta || ''); break;
      case 'toolStart': { var c = makeCard(e.id, e.name); setCardStatus(c, 'writing…', null); break; }
      case 'toolInputDelta': { var c2 = cards[e.id]; if (c2) { c2.bytes = (c2.bytes || 0) + (e.delta || '').length; c2.partial = (c2.partial || '') + (e.delta || ''); c2.el.querySelector('.meta').textContent = (c2.bytes / 1024).toFixed(1) + ' KB'; c2.el.querySelector('.tail').textContent = cardTail(c2); scrollDown(); } break; }
      case 'toolInput': { var c3 = cards[e.id]; if (c3) { c3.input = e.input; c3.el.querySelector('.label').textContent = toolLabel(c3.name, e.input); } break; }
      case 'toolStatus': { var c5 = cards[e.id]; if (c5) setCardStatus(c5, e.status || '', null); break; }
      case 'toolDone': { var c4 = cards[e.id] || makeCard(e.id, e.name); finishCard(c4, e); break; }
      case 'usage': addUsage(e); break;
      case 'retry': addNote(e.delay ? 'retrying (' + e.attempt + ') in ' + e.delay + ' s — ' + (e.note || '') : (e.note || 'retrying…')); break;
      case 'turnEnd':
        endBlock();
        endTurnStrip(!!e.stopped);
        if (!e.stopped && e.stopReason && e.stopReason !== 'end_turn' && e.stopReason !== 'tool_use') addError(e.stopReason === 'max_tokens' ? 'output limit reached — the answer was cut off and this turn was not kept; ask for it in smaller steps' : (e.explanation || e.stopReason));
        cur = null; setBusy(false); if (onChatTab()) inputEl.focus();   // never steal focus from a code tab
        break;
      case 'error':
        endBlock(); if (cur) setPhase(null); cur = null; setBusy(false);
        $('tabchat').classList.add('error');
        addError(e.message || 'error');
        if (e.needsKey) { settings.hasKey = false; applySettingsToUI(); if (onChatTab()) openSettings(); }
        break;
      case 'reverted': showToast(e.status ? 'reverted the ' + e.file + ' — ' + e.status : 'reverted the ' + (e.file || '')); break;
      case 'versions': showVersions(e.file, e.names || []); break;
    }
  };

  // ---- about: the sheet itself is the page's (index.html); the version comes from native ----
  window.__setVersion = function (v) { $('aboutver').textContent = v ? 'v' + v : ''; };

  // ---- Versions…: the snapshots in history/ for the linked patch / the library in use ----
  var versionsEl = $('versions');
  function showVersions(file, names) {
    versionsEl.innerHTML = '';
    var head = $(file === 'library' ? 'libhead' : 'patchhead');
    var r = head.getBoundingClientRect(), rootR = $('root').getBoundingClientRect();
    versionsEl.style.left = (r.left - rootR.left + 10) + 'px';
    versionsEl.style.top = (r.bottom - rootR.top + 2) + 'px';
    if (!names.length) {
      var n = document.createElement('div'); n.className = 'vnote';
      n.textContent = 'No saved versions yet — a copy goes to history/ before every Agent edit.';
      versionsEl.appendChild(n);
    }
    names.forEach(function (name) {
      var it = document.createElement('div'); it.className = 'vitem';
      var m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);
      it.textContent = m ? m[1] + ' ' + m[2] + ':' + m[3] + ':' + m[4] : name;
      it.title = 'Load this version into the editor (saved and compiled; the current text is kept as a version too)';
      it.addEventListener('click', function () { post({ type: 'chatLoadVersion', file: file, name: name }); hideVersions(); });
      versionsEl.appendChild(it);
    });
    versionsEl.classList.add('show');
    setTimeout(function () { document.addEventListener('mousedown', outside, true); }, 0);
  }
  function outside(e) { if (!versionsEl.contains(e.target)) hideVersions(); }
  function hideVersions() { versionsEl.classList.remove('show'); document.removeEventListener('mousedown', outside, true); }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideVersions(); });

  // ---- the page side of Claude's edits (called by native via evaluateJavaScript) ----
  function editorFor(file) { return file === 'library' ? cmLib : cm; }
  function docFor(file) { return file === 'library' ? lib : patch; }
  window.__chatGetCode = function (file) { return editorFor(file).getValue(); };
  // `after` is the editor's text once the edit is in — the patch's @library stamp included,
  // so native saves and shows what the editor holds.
  window.__chatApply = function (file, code) {
    var ed = editorFor(file), before = ed.getValue();
    if (code !== before) {
      var last = ed.lastLine();
      ed.replaceRange(code, { line: 0, ch: 0 }, { line: last, ch: ed.getLine(last).length }, 'claude');
    }
    if (file === 'patch') __stampLibrary(ed);
    var after = ed.getValue();
    docFor(file).saved = after;
    if (file === 'library') libSaving = true;
    startCompiling();
    return { before: before, after: after };
  };
  window.__chatEdit = function (file, oldText, newText) {
    var ed = editorFor(file), before = ed.getValue();
    var count = 0, at = before.indexOf(oldText);
    if (oldText) { var p = at; while (p >= 0) { count++; p = before.indexOf(oldText, p + oldText.length); } }
    if (count !== 1) return { ok: false, count: count, before: before, after: before };
    var from = ed.posFromIndex(at), to = ed.posFromIndex(at + oldText.length);
    ed.replaceRange(newText, from, to, 'claude');
    if (file === 'patch') __stampLibrary(ed);
    var after = ed.getValue();
    docFor(file).saved = after;
    if (file === 'library') libSaving = true;
    startCompiling();
    return { ok: true, count: 1, before: before, after: after };
  };

  applySettingsToUI();
})();
