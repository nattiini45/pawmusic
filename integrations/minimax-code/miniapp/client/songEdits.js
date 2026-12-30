// Song-edit writes share one ordered per-song save queue and optimistic
// overlays. A response for an older write is rebased to the server value and
// any newer pending patches are re-applied, so a late reply or a rejected save
// never reverts a value the musician changed afterwards.
import { state, syncMix } from '/state.js';
import { postJson } from '/api.js';
import { hooks } from '/hooks.js';
import * as edits from '/edits.js';

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const overlays = new Map();

function makeAccessors(kind, id) {
  if (kind === 'master') {
    return {
      get: () => (state.song && state.song.song && state.song.song.master && typeof state.song.song.master === 'object' ? state.song.song.master : {}),
      set: (value) => { if (state.song && state.song.song) state.song.song.master = value; },
      merge: (base, patch) => Object.assign({}, base, patch),
    };
  }
  if (kind === 'loop') {
    return {
      get: () => (state.song && state.song.song && state.song.song.loop && typeof state.song.song.loop === 'object' ? state.song.song.loop : {}),
      set: (value) => { if (state.song && state.song.song) state.song.song.loop = value; },
      merge: (base, patch) => Object.assign({}, base, patch),
    };
  }
  if (kind === 'track') {
    return {
      get: () => (state.song && state.song.song && state.song.song.tracks ? state.song.song.tracks[id] || {} : {}),
      set: (value) => {
        if (!state.song || !state.song.song || !state.song.song.tracks) return;
        state.song.song.tracks[id] = value;
        const mix = state.mix.get(id);
        if (!mix) {
          syncMix();
          return;
        }
        mix.gain_db = Number(value.gain_db) || 0;
        mix.pan = Number(value.pan) || 0;
        mix.mute = Boolean(value.mute);
        mix.solo = Boolean(value.solo);
      },
      merge: (base, patch) => {
        const next = Object.assign({}, base);
        for (const [key, value] of Object.entries(patch || {})) {
          if (key === 'track_engine') next.engine = clone(value);
          else next[key] = clone(value);
        }
        return next;
      },
    };
  }
  if (kind === 'returns') {
    return {
      get: () => (state.song && state.song.song && state.song.song.returns && typeof state.song.song.returns === 'object' ? state.song.song.returns : {}),
      set: (value) => { if (state.song && state.song.song) state.song.song.returns = value; },
      merge: (base, patch) => {
        const next = Object.assign({}, base);
        for (const [bus, value] of Object.entries(patch || {})) {
          if (value === null || value === undefined) delete next[bus];
          else next[bus] = clone(value);
        }
        return next;
      },
    };
  }
  if (kind === 'sections') {
    return {
      get: () => (state.song && state.song.song && Array.isArray(state.song.song.sections) ? state.song.song.sections : []),
      set: (value) => { if (state.song && state.song.song) state.song.song.sections = value; },
      merge: (base, patch) => clone(Array.isArray(patch) ? patch : base),
    };
  }
  return null;
}

function overlayKey(songId, group) {
  return songId + '|' + group;
}

function recompute(ov) {
  if (state.songId !== ov.songId) return;
  let value = clone(ov.base);
  for (const [id, item] of [...ov.pending]) {
    if (item.entry && item.entry.aborted) {
      ov.pending.delete(id);
      continue;
    }
    value = ov.accessors.merge(value, item.patch);
  }
  ov.accessors.set(value);
}

function overlayStart(songId, group, entry, patch, accessors) {
  const key = overlayKey(songId, group);
  let ov = overlays.get(key);
  if (!ov) {
    ov = { songId, group, base: clone(accessors.get()), pending: new Map(), accessors };
    overlays.set(key, ov);
  } else if (!ov.pending.size) {
    ov.base = clone(accessors.get());
    ov.accessors = accessors;
  }
  ov.pending.set(entry.id, { entry, patch: clone(patch) });
  recompute(ov);
}

function overlaySuccess(songId, group, entry, authoritative, accessors) {
  const key = overlayKey(songId, group);
  let ov = overlays.get(key);
  if (!ov) {
    if (authoritative !== undefined) {
      if (state.songId !== songId) return;
      accessors.set(clone(authoritative));
    }
    return;
  }
  ov.pending.delete(entry.id);
  if (authoritative !== undefined) ov.base = clone(authoritative);
  else if (!ov.pending.size) ov.base = clone(ov.accessors.get());
  recompute(ov);
  if (!ov.pending.size) overlays.delete(key);
}

function overlayRemove(songId, group, entry) {
  const key = overlayKey(songId, group);
  const ov = overlays.get(key);
  if (!ov || !ov.pending.has(entry.id)) return;
  ov.pending.delete(entry.id);
  recompute(ov);
  if (!ov.pending.size) overlays.delete(key);
}

function queueResource(songId, spec) {
  const overlay = spec.patch !== undefined && spec.accessors ? { group: spec.group, patch: spec.patch, accessors: spec.accessors } : null;
  const entry = edits.enqueueEditSave(songId, {
    key: spec.key || spec.group,
    group: spec.group,
    blocksRender: spec.blocksRender !== false,
    latestWins: Boolean(spec.latestWins),
    run: async (item) => await spec.run(item),
    onSuccess: async (res, item) => {
      if (overlay) overlaySuccess(songId, overlay.group, item, spec.authoritative ? spec.authoritative(res) : undefined, overlay.accessors);
      if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
      if (typeof spec.onSuccess === 'function') await spec.onSuccess(res, item);
    },
    onError: async (error, item) => {
      if (overlay) overlayRemove(songId, overlay.group, item);
      if (typeof spec.onError === 'function') await spec.onError(error, item);
    },
    onSettled: async (item, outcome) => {
      if (overlay) overlayRemove(songId, overlay.group, item);
      if (typeof spec.onSettled === 'function') await spec.onSettled(item, outcome);
    },
  });
  if (overlay) overlayStart(songId, overlay.group, entry, overlay.patch, overlay.accessors);
  return entry;
}

function editOptions(callbacks, options) {
  const cfg = Object.assign({}, callbacks || {}, options || {});
  const handlers = {};
  if (typeof cfg.onSuccess === 'function') handlers.onSuccess = cfg.onSuccess;
  if (typeof cfg.onError === 'function') handlers.onError = cfg.onError;
  if (typeof cfg.onSettled === 'function') handlers.onSettled = cfg.onSettled;
  return {
    key: cfg.key,
    endpoint: cfg.endpoint,
    body: cfg.body,
    latestWins: cfg.latestWins,
    blocksRender: cfg.blocksRender,
    expectTrack: cfg.expectTrack,
    handlers,
  };
}

export function queueMasterWrite(songId, patch, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('master');
  return queueResource(songId, {
    group: 'master',
    key: opts.key || Object.keys(patch || {}).sort().map((key) => 'master:' + key).join(','),
    patch,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : true,
    blocksRender: opts.blocksRender,
    authoritative: (res) => {
      if (!res || !res.master || typeof res.master !== 'object') throw new Error('The engine did not return the saved master.');
      return res.master;
    },
    run: async (entry) => {
      const res = await postJson('/api/song/master', { id: songId, master: patch }, entry.signal);
      if (!res || !res.master || typeof res.master !== 'object') throw new Error('The engine did not return the saved master.');
      hooks.masterSaved?.();
      return res;
    },
    ...opts.handlers,
  });
}

export function queueTrackWrite(songId, id, patch, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = patch !== null && patch !== undefined ? makeAccessors('track', id) : null;
  return queueResource(songId, {
    group: 'track:' + id,
    key: opts.key || Object.keys(patch || {}).sort().map((key) => 'track:' + id + ':' + key).join(','),
    patch: accessors ? patch : undefined,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : true,
    blocksRender: opts.blocksRender,
    authoritative: opts.expectTrack === false ? undefined : (res) => {
      if (!res || !res.track || typeof res.track !== 'object') throw new Error('The engine did not return the saved track.');
      return res.track;
    },
    run: async (entry) => {
      const endpoint = opts.endpoint || '/api/track/update';
      const body = opts.body || { id: songId, track: id, ...patch };
      const res = await postJson(endpoint, body, entry.signal);
      if (opts.expectTrack !== false && (!res || !res.track || typeof res.track !== 'object')) throw new Error('The engine did not return the saved track.');
      return res;
    },
    ...opts.handlers,
  });
}

export function queueLoopWrite(songId, patch, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('loop');
  return queueResource(songId, {
    group: 'song:loop',
    key: opts.key || 'song:loop:' + Object.keys(patch || {}).sort().join(','),
    patch,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : true,
    blocksRender: opts.blocksRender,
    authoritative: (res) => (res && res.loop && typeof res.loop === 'object' ? res.loop : undefined),
    run: async (entry) => {
      const res = await postJson('/api/song/loop', { id: songId, loop: patch }, entry.signal);
      return res;
    },
    ...opts.handlers,
  });
}

export function queueReturnsWrite(songId, payload, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('returns');
  return queueResource(songId, {
    group: 'song:returns',
    key: opts.key || 'song:returns:' + Object.keys(payload || {}).sort().join(','),
    patch: payload,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : false,
    blocksRender: opts.blocksRender,
    authoritative: (res) => {
      const after = res && res.after && res.after.returns;
      if (after && typeof after === 'object') return after;
      if (res && res.returns && typeof res.returns === 'object') return res.returns;
      return undefined;
    },
    run: async (entry) => {
      const res = await postJson('/api/song/returns', { id: songId, returns: payload }, entry.signal);
      return res;
    },
    ...opts.handlers,
  });
}

export function queueSectionsWrite(songId, draft, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('sections');
  return queueResource(songId, {
    group: 'song:sections',
    key: 'song:sections',
    patch: draft,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : false,
    blocksRender: opts.blocksRender,
    authoritative: (res) => (res && Array.isArray(res.sections) ? res.sections : undefined),
    run: async (entry) => {
      const res = await postJson('/api/song/sections', { id: songId, sections: draft }, entry.signal);
      return res;
    },
    ...opts.handlers,
  });
}

export function queueTrackAutomationWrite(songId, trackId, automation, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('track', trackId);
  const patch = { automation };
  return queueResource(songId, {
    group: 'track:' + trackId,
    key: 'track:' + trackId + ':automation',
    patch,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : true,
    blocksRender: opts.blocksRender,
    authoritative: (res) => {
      if (!res || !res.track || typeof res.track !== 'object') throw new Error('The engine did not return the saved track.');
      return res.track;
    },
    run: async (entry) => {
      const res = await postJson('/api/track/automation', { id: songId, track: trackId, automation }, entry.signal);
      if (!res || !res.track || typeof res.track !== 'object') throw new Error('The engine did not return the saved track.');
      return res;
    },
    ...opts.handlers,
  });
}

function confirmedMaster(songId, reference) {
  const ov = overlays.get(overlayKey(songId, 'master'));
  const base = clone(ov ? ov.base : makeAccessors('master').get());
  base.reference = clone(reference);
  return base;
}

export function queueMasterReferenceWrite(songId, body, callbacks = {}, options = {}) {
  const opts = editOptions(callbacks, options);
  const accessors = makeAccessors('master');
  const patch = body && body.path === null
    ? { reference: null }
    : { reference: { path: body.path, match: Array.isArray(body.match) ? body.match : [], amount: body.amount } };
  return queueResource(songId, {
    group: 'master',
    key: 'master:reference',
    patch,
    accessors,
    latestWins: opts.latestWins !== undefined ? opts.latestWins : true,
    blocksRender: opts.blocksRender,
    authoritative: (res) => confirmedMaster(songId, res && Object.prototype.hasOwnProperty.call(res, 'reference') ? res.reference : null),
    run: async (entry) => {
      const res = await postJson('/api/master/reference', { id: songId, ...body }, entry.signal);
      return res;
    },
    onSuccess: async (res, item) => {
      const saved = res && Object.prototype.hasOwnProperty.call(res, 'reference') ? res.reference : null;
      syncMasterReference(songId, saved);
      if (typeof opts.handlers.onSuccess === 'function') await opts.handlers.onSuccess(res, item);
    },
    onError: async (error, item) => {
      if (typeof opts.handlers.onError === 'function') await opts.handlers.onError(error, item);
    },
    onSettled: async (item, outcome) => {
      if (typeof opts.handlers.onSettled === 'function') await opts.handlers.onSettled(item, outcome);
    },
  });
}

export function syncMasterReference(songId, reference) {
  if (state.songId !== songId || !state.song || !state.song.song) return;
  if (state.song.song.master && typeof state.song.song.master === 'object') state.song.song.master.reference = reference;
  const ov = overlays.get(overlayKey(songId, 'master'));
  if (ov) {
    ov.base = Object.assign({}, ov.base, { reference });
    recompute(ov);
  }
}
