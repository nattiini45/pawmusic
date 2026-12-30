// What moves while the song plays shares one loop, so playheads, meters and spectrum land in the same
// frame 30 times a second. Sizes are read when they change, and only changed things are written.

const jobs = new Set();
let frame = 0;
let last = 0;

function run(time) {
  frame = 0;
  if (!jobs.size) return;
  // The next frame is only asked for close to when it is due: a frame asked and left unused still costs.
  frame = setTimeout(() => { frame = requestAnimationFrame(run); }, 22);
  // A display frame early still counts, so 60 and 120 Hz screens both settle at 30.
  if (time - last < 30) return;
  last = time;
  for (const job of [...jobs]) {
    try {
      job(time);
    } catch (error) {
      console.error(error);
    }
  }
}

/** Runs job about 30 times a second until the returned function is called. */
export function everyFrame(job) {
  jobs.add(job);
  if (!frame && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(run);
  return () => jobs.delete(job);
}

const sizes = new WeakMap();
const resizers = new WeakMap();
const measure = (node) => ({ width: node?.clientWidth || 0, height: node?.clientHeight || 0 });
const observer = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const before = sizes.get(target);
    const now = measure(target);
    sizes.set(target, now);
    if (before && (before.width !== now.width || before.height !== now.height)) resizers.get(target)?.();
  }
}) : null;

/** A node's inner size without asking layout again until it changes; changed is called when it does. */
export function sizeOf(node, changed) {
  let size = sizes.get(node);
  if (size) return size;
  size = measure(node);
  if (observer && typeof Element === 'function' && node instanceof Element) {
    sizes.set(node, size);
    if (changed) resizers.set(node, changed);
    observer.observe(node);
  }
  return size;
}

// The text node is kept and its characters changed, so nothing counts as added to the page.
export function setText(node, text) {
  if (node.textContent === text) return;
  const only = node.firstChild;
  if (only && only === node.lastChild && only.nodeType === 3) only.data = text;
  else node.textContent = text;
}

const written = new WeakMap();

/** A running number, rewritten at most ten times a second so it can be read. */
export function setNumber(node, text) {
  if (node.textContent === text) return;
  const now = Date.now();
  if (now - (written.get(node) || 0) < 100) return;
  written.set(node, now);
  setText(node, text);
}

export function setAttr(node, name, value) {
  if (node.getAttribute?.(name) !== value) node.setAttribute(name, value);
}

/** Moves an element without layout, in whole screen pixels: a move too small to see draws nothing. */
export function slide(node, x, y = 0) {
  const ratio = globalThis.devicePixelRatio || 1;
  const to = (value) => Math.round(value * ratio) / ratio;
  const next = to(x) + 'px ' + to(y) + 'px';
  if (node.style.translate !== next) node.style.translate = next;
}
