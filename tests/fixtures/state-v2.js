// Swap target for tests/dsp/state-survives-swap.js. Reads state.level that the
// first version set; never sets it itself. Outputs twice the value.
function process(inputs, outputs) {
  outputs[0] = state.level ? state.level[0] * 2 : 0;
}
