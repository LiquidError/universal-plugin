// @uprender: --blocks 10 --swap-library-at 5:tests/fixtures/library-broken.js --quiet
// @expect-exit: 1
// A library that doesn't parse is refused with the error's text, made in the running patch's
// context: a toString() the patch has replaced must not hang the render thread.
SyntaxError.prototype.toString = function () { while (true) {} };
function process(inputs, outputs) {
  outputs[0] = 0.3;
}
