// The light between the leaves in the air, worked out off the page's own thread (airleaf.js: LeafLight).
import { LeafMaths } from './leaflight.js';

const sums = new LeafMaths();

self.onmessage = ({ data: { gen, sheets, shape, tops, glow, rig, domeK, keyK } }) => {
  try {
    sums.setRig(rig);
    sums.domeK = domeK;
    sums.keyK = keyK;
    sums.update(sheets, shape, tops, glow);
  } finally {
    self.postMessage({ gen, d: sums.d }); // (an answer always: the page waits for one before asking again)
  }
};
