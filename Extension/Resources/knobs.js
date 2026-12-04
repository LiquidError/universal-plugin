// knobs.js — the generic parameter strip: one knob per declared param().
//
// Native pushes declarations with __setParamDecls(json) whenever they change
// and values with __setParamValues(json) whenever any value changes. Dragging
// a knob posts {type:'setParam', index, value, gesture} so the host sees the
// change (and can record automation).
(function () {
  'use strict';
  var strip = document.getElementById('params');
  var knobs = {};            // index -> knob record
  var post = window.__post || function () {};

  var DRAG_PX = 150;         // pixels of vertical travel for the full range
  var FINE = 0.1;            // shift multiplier
  var ECHO_MS = 250;         // ignore incoming values this long after we sent one

  function fmt(d, v) {
    if (d.choices) return d.choices[Math.round(v)] || '';
    if (d.step === 1 && d.min === 0 && d.max === 1 && !d.unit) return v >= 0.5 ? 'On' : 'Off';
    var s = (d.step > 0 && d.step % 1 === 0) ? String(Math.round(v)) : Number(v.toPrecision(3)).toString();
    return d.unit ? s + ' ' + d.unit : s;
  }
  function toNorm(d, v) {
    if (d.curve === 'log') return Math.log(v / d.min) / Math.log(d.max / d.min);
    return (v - d.min) / (d.max - d.min);
  }
  function fromNorm(d, n) {
    n = Math.min(1, Math.max(0, n));
    var v = d.curve === 'log' ? d.min * Math.pow(d.max / d.min, n) : d.min + (d.max - d.min) * n;
    if (d.step > 0) v = d.min + Math.round((v - d.min) / d.step) * d.step;
    return Math.min(d.max, Math.max(d.min, v));
  }

  // Arc geometry: 270° sweep clockwise from bottom-left (7 o'clock) to
  // bottom-right (5 o'clock), so the gap is at the bottom. polar() puts 0 at
  // 12 o'clock and increases clockwise.
  var R = 17, CX = 22, CY = 22, START = 225, SWEEP = 270;
  function polar(deg) { var a = (deg - 90) * Math.PI / 180; return [CX + R * Math.cos(a), CY + R * Math.sin(a)]; }
  function arcPath(n0, n1) {
    var a0 = START + SWEEP * n0, a1 = START + SWEEP * n1;
    var p0 = polar(a0), p1 = polar(a1);
    var large = (a1 - a0) > 180 ? 1 : 0;
    return 'M' + p0[0].toFixed(2) + ' ' + p0[1].toFixed(2) + ' A' + R + ' ' + R + ' 0 ' + large + ' 1 ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2);
  }

  function render(k) {
    var n = toNorm(k.decl, k.value);
    k.arc.setAttribute('d', n > 0.001 ? arcPath(0, n) : '');
    var tip = polar(START + SWEEP * n);
    k.needle.setAttribute('x2', tip[0].toFixed(2));
    k.needle.setAttribute('y2', tip[1].toFixed(2));
    k.valueEl.textContent = fmt(k.decl, k.value);
  }

  function send(k, gesture) {
    k.lastSentAt = performance.now();
    post({ type: 'setParam', index: k.decl.i, value: k.value, gesture: gesture || null });
  }

  function makeKnob(d) {
    var cell = document.createElement('div');
    cell.className = 'knob';
    cell.title = d.name + (d.unit ? ' (' + d.unit + ')' : '') + '\n' + fmt(d, d.min) + ' … ' + fmt(d, d.max) + '\ndrag · shift = fine · double-click = default\nKnob ' + (d.i + 1) + ' in the DAW';

    var slotEl = document.createElement('div'); slotEl.className = 'kslot'; slotEl.textContent = d.i + 1;   // the DAW's "Knob 3"
    var nameEl = document.createElement('div'); nameEl.className = 'kname'; nameEl.textContent = d.name;
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 44 44'); svg.setAttribute('class', 'kdial');
    var track = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    track.setAttribute('class', 'ktrack'); track.setAttribute('d', arcPath(0, 1));
    var arc = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arc.setAttribute('class', 'karc');
    var needle = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    needle.setAttribute('class', 'kneedle'); needle.setAttribute('x1', CX); needle.setAttribute('y1', CY);
    svg.appendChild(track); svg.appendChild(arc); svg.appendChild(needle);
    var valueEl = document.createElement('div'); valueEl.className = 'kvalue';
    cell.appendChild(slotEl); cell.appendChild(nameEl); cell.appendChild(svg); cell.appendChild(valueEl);

    var k = { decl: d, value: d.def, cell: cell, arc: arc, needle: needle, valueEl: valueEl,
              dragging: false, lastSentAt: -Infinity };

    var startY = 0, startNorm = 0;
    svg.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      svg.setPointerCapture(e.pointerId);
      k.dragging = true; startY = e.clientY; startNorm = toNorm(k.decl, k.value);
      cell.classList.add('active');
      send(k, 'begin');
    });
    svg.addEventListener('pointermove', function (e) {
      if (!k.dragging) return;
      var dy = (startY - e.clientY) / DRAG_PX * (e.shiftKey ? FINE : 1);
      var v = fromNorm(k.decl, startNorm + dy);
      if (v !== k.value) { k.value = v; render(k); send(k, 'move'); }
    });
    function endDrag(e) {
      if (!k.dragging) return;
      k.dragging = false;
      cell.classList.remove('active');
      send(k, 'end');
    }
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('dblclick', function () {
      k.value = k.decl.def; render(k); send(k, null);
    });
    svg.addEventListener('wheel', function (e) {
      e.preventDefault();
      var n = toNorm(k.decl, k.value) - e.deltaY / 800 * (e.shiftKey ? FINE : 1);
      var v = fromNorm(k.decl, n);
      if (k.decl.step > 0 && v === k.value) v = fromNorm(k.decl, n + (e.deltaY < 0 ? 1 : -1) * k.decl.step / (k.decl.max - k.decl.min));
      if (v !== k.value) { k.value = v; render(k); send(k, null); }
    }, { passive: false });

    render(k);
    return k;
  }

  window.__setParamDecls = function (json) {
    var decls;
    try { decls = JSON.parse(json); } catch (e) { return; }
    var seen = {};
    decls.forEach(function (d) {
      seen[d.i] = true;
      var k = knobs[d.i];
      if (k && JSON.stringify(k.decl) === JSON.stringify(d)) return;   // unchanged: keep (maybe mid-drag)
      if (k) { k.value = Math.min(d.max, Math.max(d.min, k.value)); strip.removeChild(k.cell); }
      var nk = makeKnob(d);
      if (k) nk.value = k.value;
      knobs[d.i] = nk;
    });
    Object.keys(knobs).forEach(function (i) {
      if (!seen[i]) { strip.removeChild(knobs[i].cell); delete knobs[i]; }
    });
    // keep DOM order = slot order
    Object.keys(knobs).map(Number).sort(function (a, b) { return a - b; }).forEach(function (i) {
      strip.appendChild(knobs[i].cell); render(knobs[i]);
    });
  };

  window.__setParamValues = function (json) {
    var values;
    try { values = JSON.parse(json); } catch (e) { return; }
    var now = performance.now();
    Object.keys(knobs).forEach(function (i) {
      var k = knobs[i], v = values[i];
      if (typeof v !== 'number') return;
      if (k.dragging) return;
      if (now - k.lastSentAt < ECHO_MS && Math.abs(v - k.value) < 1e-4 * (k.decl.max - k.decl.min)) return;
      if (v !== k.value) { k.value = v; render(k); }
    });
  };
})();
