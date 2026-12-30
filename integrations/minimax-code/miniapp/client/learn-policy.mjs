// Chooses how to show one target: a frame, a colour tint, a close-up, or a mix of them.
// Pure, so every combination can be tested without a browser.

const SMALL_SIDE = 18;
const SMALL_AREA = 520;
const LARGE_SHARE = 0.35;

export function measure(rect, viewport) {
  const width = Math.max(0, rect.width);
  const height = Math.max(0, rect.height);
  const visibleW = Math.max(0, Math.min(rect.left + width, viewport.width) - Math.max(rect.left, 0));
  const visibleH = Math.max(0, Math.min(rect.top + height, viewport.height) - Math.max(rect.top, 0));
  const area = width * height;
  return {
    width, height, area,
    visible: area > 0 ? (visibleW * visibleH) / area : 0,
    share: area / Math.max(1, viewport.width * viewport.height),
    small: width > 0 && height > 0 && (Math.min(width, height) < SMALL_SIDE || area < SMALL_AREA),
  };
}

export function choose(metrics, ctx = {}) {
  const reasons = [];
  const auto = { frame: true, tint: false, zoom: 'none' };
  if (metrics.share > LARGE_SHARE) {
    auto.frame = false;
    auto.tint = true;
    reasons.push('large target: tint instead of a frame');
  } else if (ctx.linked) {
    auto.tint = true;
    reasons.push('linked targets share a colour');
  } else if (Math.min(metrics.width, metrics.height) >= 48 && metrics.area >= 4000) {
    auto.tint = true;
    reasons.push('wide target: tint helps find it');
  }
  if (metrics.small) {
    if (ctx.canvas || ctx.narrow || ctx.linked || (ctx.count || 1) > 1) {
      auto.zoom = 'lens';
      reasons.push(ctx.canvas ? 'tiny event inside a canvas: close-up' : (ctx.count || 1) > 1 ? 'small control among several: close-up keeps the others in view' : 'small control: close-up');
    } else {
      auto.zoom = 'camera';
      reasons.push('small control: zoom the view');
    }
  }
  const out = { ...auto };
  const o = ctx.overrides || {};
  if (typeof o.frame === 'boolean') out.frame = o.frame;
  if (typeof o.tint === 'boolean') out.tint = o.tint;
  if (o.zoom === false || o.zoom === 'none') out.zoom = 'none';
  else if (o.zoom === 'lens' || o.zoom === 'camera') out.zoom = o.zoom;
  else if (o.zoom === true) out.zoom = auto.zoom === 'none' ? (ctx.canvas || ctx.narrow ? 'lens' : 'camera') : auto.zoom;
  out.deferred = false;
  if (out.zoom === 'camera' && ctx.busy) {
    out.deferred = true;
    reasons.push('camera waits until you finish ' + (ctx.busy === 'drag' ? 'dragging' : 'typing'));
  }
  if (out.zoom === 'camera' && metrics.visible === 0 && !ctx.revealed) {
    out.zoom = 'lens';
    reasons.push('target is off screen: close-up instead of moving the view');
  }
  out.motion = ctx.reducedMotion ? 'instant' : 'smooth';
  out.tag = ctx.narrow ? 'compact' : 'full';
  out.reasons = reasons;
  if (!out.frame && !out.tint && out.zoom === 'none') out.tag = 'compact';
  return out;
}

export function cameraFor(rect, viewport, { scale = 1.8, margin = 24 } = {}) {
  const s = Math.max(1, Math.min(scale, (viewport.width - margin * 2) / Math.max(1, rect.width), (viewport.height - margin * 2) / Math.max(1, rect.height)));
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  return { scale: Math.round(s * 100) / 100, originX: cx, originY: cy };
}
