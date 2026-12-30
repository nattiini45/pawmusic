// Ways to listen that change nothing: one tool on its own, or only what a tool or the whole Channel
// changes. They are told to Live alone, never saved, and said on screen for as long as they are on.
import { state } from '/state.js';
import { live } from '/live.js';
import { draft } from '/heard.js';
import { hooks } from '/hooks.js';
import { chainOf, kindOf, nameOf, liveSet } from './store.js';

export const listening = { songId: '', target: '', tool: null, mode: '' };
let timer = null;

const paw = (target) => chainOf(target).filter((stage) => String(stage.fx).startsWith('paw:'));
const nodeOf = (target, id) => live.core?.layout?.tools.find((tool) => tool.name === target + '/' + id)?.node;

function difference(on) {
  const node = listening.tool ? nodeOf(listening.target, listening.tool) : null;
  if (listening.tool && node === undefined) return;
  // Only the live mix can play it, so it takes the render file's place.
  if (on) draft();
  if (kindOf(listening.target) === 'track') live.core?.listen(nameOf(listening.target), listening.tool, on);
  else live.core?.node.port.postMessage({ type: 'listen', track: nameOf(listening.target), node, on });
}

function apply() {
  if (listening.mode === 'solo') {
    for (const stage of paw(listening.target)) liveSet(listening.target, stage.id, 'bypass', stage.id === listening.tool && !stage.bypass ? 0 : 1);
  } else if (listening.mode === 'diff') difference(true);
}

export function stopListening() {
  if (!listening.mode) return;
  if (listening.mode === 'solo') for (const stage of paw(listening.target)) liveSet(listening.target, stage.id, 'bypass', stage.bypass ? 1 : 0);
  else difference(false);
  Object.assign(listening, { songId: '', target: '', tool: null, mode: '' });
  clearInterval(timer);
  timer = null;
}

export const isListening = (target, tool, mode) => listening.songId === state.songId && listening.target === target && listening.tool === tool && listening.mode === mode;

/** Turns a way of listening on, or off when it is already on. */
export function toggleListening(target, tool, mode) {
  const on = isListening(target, tool, mode);
  stopListening();
  if (on) return;
  Object.assign(listening, { songId: state.songId, target, tool, mode });
  apply();
  // Play, a jump, a stop and every saved change build Live's core afresh, so the wish is said again.
  timer = setInterval(() => { if (listening.songId === state.songId) apply(); else stopListening(); }, 250);
  timer.unref?.();
}

// Stop ends what was only a way of listening. A jump or a pause keeps it, as the core does.
globalThis.document?.getElementById('stop')?.addEventListener?.('click', () => {
  if (!listening.mode) return;
  stopListening();
  hooks.renderAll?.();
});

/** A tool can be heard alone on any channel; the difference needs a track. */
export const canDiffer = (target) => kindOf(target) === 'track';
