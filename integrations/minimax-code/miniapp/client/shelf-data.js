// What the shelf, the search box and the Channel know about names and machines, read once from the server.
import { getJson } from '/api.js';
import { hooks } from '/hooks.js';
import { namedAs } from './names.mjs';

// `entries` are what the shelf lists, `all` adds what stands under them: what a search looks in.
export const shelfData = { entries: [], all: [], machines: {}, ready: false, error: '', version: 0 };
let loading = null;

export function loadShelfData(fresh) {
  if (loading && !fresh) return loading;
  loading = Promise.all([getJson('/api/shelf' + (fresh ? '?fresh=1' : '')), getJson('/machines.json')])
    .then(([shelf, machines]) => {
      const { about, ...table } = machines;
      Object.assign(shelfData, { entries: shelf.entries, all: [...shelf.entries, ...(shelf.sounds || [])], machines: table, ready: true, error: '', version: shelfData.version + 1 });
      hooks.renderAll?.();
      return true;
    })
    .catch((error) => {
      loading = null;
      Object.assign(shelfData, { error: error.message, version: shelfData.version + 1 });
      hooks.renderShelf?.();
      return false;
    });
  return loading;
}

export const entryById = (id) => shelfData.all.find((entry) => entry.id === id) || null;

/** What a tool that was set up as one of the named effects is called: a chorus set to phaser is a Phaser. */
export const namedEffect = (stage) => namedAs(shelfData.all, stage)?.name || null;
