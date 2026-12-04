// A test library: shared code available to every patch.
class Wobble {
  constructor(hz) { this.phase = 0; this.hz = hz; }
  next() { this.phase = (this.phase + this.hz / sampleRate) % 1; return Math.sin(TWO_PI * this.phase); }
}
const LIBRARY_LEVEL = 0.25;
function levelFromLibrary() { return LIBRARY_LEVEL; }
