// Output-size maths shared by the server (require) and the browser (<script>), so the size shown in the
// Studio is always exactly the size that gets rendered.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RGeometry = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const even = (n) => Math.max(0, n - (n % 2));
  const round2 = (x) => Math.max(2, Math.round(x / 2) * 2);

  /**
   * Final crop rectangle: detected black borders and/or the VHS edge trim, intersected.
   * Edge trim removes head-switching noise (bottom ~2.5%) and ragged edges (sides 1.5%, top 0.6%)
   * measured on the full frame, so a letterboxed picture that is already cropped is not cut further.
   */
  function cropFor(info, analysis, s) {
    const full = { x: 0, y: 0, w: info.width, h: info.height };
    let c = s.autoCrop && analysis && analysis.crop ? analysis.crop : null;
    if (s.edgeTrim) {
      const side = even(Math.round(info.width * 0.015));
      const top = even(Math.round(info.height * 0.006));
      const bottom = even(Math.round(info.height * 0.025));
      const e = { x: side, y: top, w: info.width - 2 * side, h: info.height - top - bottom };
      const b = c || full;
      const x1 = Math.max(b.x, e.x), y1 = Math.max(b.y, e.y);
      const x2 = Math.min(b.x + b.w, e.x + e.w), y2 = Math.min(b.y + b.h, e.y + e.h);
      c = { x: even(x1), y: even(y1), w: even(x2 - even(x1)), h: even(y2 - even(y1)) };
    }
    return c;
  }

  /** Keep the true display aspect ratio (handles anamorphic DVD pixels); output square pixels. */
  function geometry(info, analysis, s, target) {
    const crop = cropFor(info, analysis, s);
    const w = crop ? crop.w : info.width;
    const h = crop ? crop.h : info.height;
    const dar = (w * (info.sar || 1)) / h;
    let H = target.height;
    let W = round2(H * dar);
    if (W > target.maxW) {
      W = target.maxW;
      H = round2(W / dar);
    }
    return { srcW: w, srcH: h, W, H, dar, factor: H / h, cropped: !!crop };
  }

  return { cropFor, geometry };
});
