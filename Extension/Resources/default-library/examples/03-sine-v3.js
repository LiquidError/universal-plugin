// Sine wave v3: signals — sine wave v2, with the audio built from signals.
//
// The same sound and knobs as sine wave v2, without the hand-written
// oscillator. A signal is a value that changes over time. The knobs are
// signals already, and every signal has methods that make new ones:
// freq.sine() is a sine wave whose frequency follows the knob, .mul(gain)
// scales it by the other knob, and .oscilloscope() draws it in the window.
// process() only reads the result. Change sine() to saw() or pulse(0.2) and
// press Save. (The methods are the library's: see the library tab.)

const freq = param("Frequency", { min: 20, max: 2000, default: 220, unit: "Hz", curve: "log" });
const gain = param("Gain", { min: 0, max: 1, default: 0.15 });

const sound = freq.sine().mul(gain).oscilloscope();

function process(inputs, outputs) {
  outputs[0] = outputs[1] = sound.value;
}
