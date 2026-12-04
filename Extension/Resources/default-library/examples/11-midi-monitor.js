// MIDI monitor — what does the controller (or the host) actually send?
//
// One line per MIDI channel: the notes held on it (with their velocities), its pitch
// bend and pressure, each controller it has sent, and what it has announced — its
// pitch bend range (RPN 0), an MPE zone (RPN 6, sent on the zone's master channel).
// Whatever just moved lights up; under the bend, pressure and slide bars, a small graph of
// each held note's last two seconds of it. A channel that has gone quiet fades,
// then goes. An MPE controller gives every finger a channel of its own, so there each
// line is one note and its expression. Fold open "messages" for every message as text.
// MIDI clock shows its tempo.
//
// Makes no sound. The panel works in any patch: the + in the corner adds "MIDI in". The keyboard
// shows what is down, and plays (on channel 2) through this plug-in's MIDI, so you can
// watch your own clicks arrive.

function process(inputs, outputs) {}

function ui(root) {
  addMidiMonitor(root);
  addKeyboardWidget(root, { low: 24, high: 108, collapsed: false });
}
