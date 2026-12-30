// A picture drawn on a canvas, as the PDF takes it: { w, h, jpeg } or { w, h, grey | rgb }. The page's canvas or one of
// the typesetter's own (worker.js).

export async function packed(c) {
  const { width: w, height: h } = c;
  const px = c.getContext('2d').getImageData(0, 0, w, h).data;
  // drawings and signs stay sharp, photographs become a JPEG
  let grey = true;
  const seen = new Set();
  for (let i = 0; i < px.length; i += 4) {
    if (grey && Math.abs(px[i] - px[i + 1]) + Math.abs(px[i + 1] - px[i + 2]) > 12) grey = false;
    if (seen.size < 400 && i % 28 === 0) seen.add((px[i] >> 2) | ((px[i + 1] >> 2) << 6) | ((px[i + 2] >> 2) << 12));
  }
  if (seen.size >= 400 && !grey) {
    const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/jpeg', quality: 0.88 }) : await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
    return { w, h, comps: 3, jpeg: new Uint8Array(await blob.arrayBuffer()) };
  }
  const n = grey ? 1 : 3;
  const out = new Uint8Array(w * h * n);
  for (let i = 0, o = 0; i < px.length; i += 4) for (let k = 0; k < n; k++) out[o++] = px[i + k];
  return grey ? { w, h, grey: out } : { w, h, rgb: out };
}
