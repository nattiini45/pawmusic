// Effect chain editor, agent effect-change review and the entry point that wires
// review capture into the studio. Session undo/redo and version compare are
// mounted by studio.js, so they do not depend on this module loading.
import { state, enc, h, clear, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { canonical } from '/history.js';
import { queueTrackWrite } from '/songEdits.js';

export const fxData = { schema: null, presets: null, error: '', loading: false, attempted: false, ready: false };

const proposals = new Map(); // track id -> pending agent proposal
const handledSeqs = new Set(); // journal seqs already turned into proposals
let reviewDialog = null;
let mounted = false;
let loadPromise = null;

const trackOf = (id) => (state.song && state.song.song && state.song.song.tracks ? state.song.song.tracks[id] : null);
const cloneStage = (stage) => JSON.parse(JSON.stringify(stage));
const sameStage = (a, b) => canonical(a) === canonical(b);

export function schemaEntry(name) {
  return (fxData.schema || []).find((entry) => entry && entry.fx === name) || null;
}

function rerender() {
  if (typeof hooks.renderInspector === 'function') hooks.renderInspector();
  renderReviewDialog();
}

export function ensureFxData(force) {
  if (!force && (loadPromise || fxData.attempted)) return loadPromise || Promise.resolve(Boolean(fxData.ready));
  fxData.loading = true;
  fxData.error = '';
  loadPromise = (async () => {
    const results = await Promise.allSettled([getJson('/api/fx/schema'), getJson('/api/fx/presets')]);
    const schemaRes = results[0];
    const presetsRes = results[1];
    const errors = [];
    if (schemaRes.status === 'fulfilled' && Array.isArray(schemaRes.value)) fxData.schema = schemaRes.value;
    else if (schemaRes.status === 'rejected') errors.push((schemaRes.reason && schemaRes.reason.message) || 'the effect list could not be loaded');
    if (presetsRes.status === 'fulfilled' && Array.isArray(presetsRes.value)) fxData.presets = presetsRes.value;
    else if (!fxData.presets) fxData.presets = [];
    if (presetsRes.status === 'rejected') errors.push('presets could not be loaded');
    fxData.error = errors.join('; ');
    fxData.ready = Boolean(fxData.schema);
    fxData.loading = false;
    fxData.attempted = true;
    loadPromise = null;
    rerender();
    return fxData.ready;
  })();
  return loadPromise;
}

// ---- chain helpers ----------------------------------------------------------
// A bypassed stage stays in the stored chain with bypass: true so it keeps its
// position and settings; the engine skips it when rendering.

export function mergedChain(id) {
  const item = trackOf(id);
  const base = item && Array.isArray(item.fx) ? item.fx : [];
  return base.map((stage) => ({ stage, bypass: Boolean(stage && stage.bypass === true) }));
}

function storedChain(id) {
  const item = trackOf(id);
  return item && Array.isArray(item.fx) ? item.fx.map(cloneStage) : [];
}

// ---- writing ----------------------------------------------------------------

export async function writeTrackFx(id, fx, options) {
  const opts = options || {};
  const songId = state.songId;
  const previous = storedChain(id);
  const entry = queueTrackWrite(songId, id, { fx }, {
    endpoint: '/api/track/fx',
    body: { id: songId, track: id, fx, stageOrder: opts.stageOrder },
    key: 'track:' + id + ':fx',
    onSuccess: async (res) => {
      const song = state.song;
      if (state.songId !== songId || !song || !song.song || !song.song.tracks || !song.song.tracks[id]) return;
      hooks.syncFxAutomation?.(id, opts.stageOrder || previous.some((stage, i) => stage.fx !== fx[i]?.fx));
      if (!opts.keepProposal) proposals.delete(id);
      rerender();
      // Live prints the changed track by itself; a full render is for a mix it cannot carry.
      if ((!state.liveOk || !state.raw?.tracks?.[id]) && typeof hooks.startRender === 'function') await hooks.startRender(false);
    },
    onError: async (error) => {
      if (state.songId === songId) setStatus('Effects were not changed: ' + (error && error.message ? error.message : 'unknown error'), true);
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : null;
}

export async function addStage(id, name) {
  if (!name) return null;
  const item = trackOf(id);
  if (item && item.locked) {
    setStatus('Unlock ' + id + ' before adding effects.', true);
    return null;
  }
  const chain = storedChain(id);
  chain.push({ fx: name });
  const saved = await writeTrackFx(id, chain);
  if (saved) setStatus('Added ' + name + ' to ' + id + '.', false);
  return saved;
}

export async function applyPreset(id, index) {
  const preset = (fxData.presets || [])[index];
  if (!preset || !Array.isArray(preset.chain)) return null;
  const item = trackOf(id);
  if (item && item.locked) {
    setStatus('Unlock ' + id + ' before changing its effects.', true);
    return null;
  }
  const saved = await writeTrackFx(id, preset.chain.map(cloneStage));
  if (!saved) return null;
  setStatus('Applied preset ' + (preset.name || '') + ' to ' + id + '.', false);
  return saved;
}

export async function updateParam(id, stageIndex, name, value) {
  const item = trackOf(id);
  if (item && item.locked) return null;
  const chain = storedChain(id);
  const stage = chain[stageIndex];
  if (!stage) return null;
  chain[stageIndex] = Object.assign({}, stage, { [name]: value });
  return writeTrackFx(id, chain);
}

export async function moveStage(id, index, delta) {
  const item = trackOf(id);
  if (item && item.locked) return null;
  const chain = storedChain(id);
  const target = index + delta;
  if (index < 0 || index >= chain.length || target < 0 || target >= chain.length) return null;
  const moved = chain.splice(index, 1)[0];
  chain.splice(target, 0, moved);
  const stageOrder = chain.map((_, i) => i);
  stageOrder.splice(target, 0, stageOrder.splice(index, 1)[0]);
  return writeTrackFx(id, chain, { stageOrder });
}

export async function toggleBypass(id, index) {
  const item = trackOf(id);
  if (item && item.locked) return null;
  const chain = storedChain(id);
  const stage = chain[index];
  if (!stage) return null;
  const bypass = stage.bypass !== true;
  if (bypass) stage.bypass = true;
  else delete stage.bypass;
  const saved = await writeTrackFx(id, chain);
  if (saved) setStatus((bypass ? 'Bypassed ' : 'Enabled ') + (stage.fx || 'effect') + ' on ' + id + '.', false);
  return saved;
}

export async function removeStage(id, index) {
  const item = trackOf(id);
  if (item && item.locked) return null;
  const chain = storedChain(id);
  if (index < 0 || index >= chain.length) return null;
  const stageOrder = chain.map((_, i) => i);
  stageOrder.splice(index, 1);
  const removed = chain.splice(index, 1)[0];
  const saved = await writeTrackFx(id, chain, { stageOrder });
  if (saved) setStatus('Removed ' + (removed.fx || 'effect') + ' from ' + id + '.', false);
  return saved;
}

// ---- editor rendering -------------------------------------------------------

function decimalsFor(step) {
  const text = String(step);
  if (text.indexOf('e-') >= 0) return Math.min(6, Math.max(0, Number(text.split('e-')[1]) || 0));
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : Math.min(4, text.length - dot - 1);
}

function paramLabel(id, stageIndex, param) {
  return param.name + ' for ' + id + ' stage ' + (stageIndex + 1);
}

function paramRow(id, stageIndex, stage, param, locked) {
  const current = Object.prototype.hasOwnProperty.call(stage, param.name) ? stage[param.name] : param.default;
  const commit = (value) => {
    void updateParam(id, stageIndex, param.name, value);
  };
  const type = param.type || 'number';
  if (type === 'boolean') {
    const box = h('input', {
      type: 'checkbox',
      'aria-label': paramLabel(id, stageIndex, param),
      disabled: locked,
      onchange: (event) => commit(Boolean(event.target.checked)),
    });
    box.checked = Boolean(current);
    return h('label', { class: 'fxedit-param fxedit-param-bool' }, h('span', { class: 'fxedit-param-name', text: param.name }), box);
  }
  if (type === 'enum') {
    const options = Array.isArray(param.options) ? param.options : [];
    const select = h(
      'select',
      { 'aria-label': paramLabel(id, stageIndex, param), disabled: locked, onchange: (event) => commit(String(event.target.value)) },
      options.map((option) => h('option', { value: String(option), text: String(option) })),
    );
    if (options.length) select.value = String(current === null || current === undefined ? options[0] : current);
    return h('label', { class: 'fxedit-param fxedit-param-wide' }, h('span', { class: 'fxedit-param-name', text: param.name }), select);
  }
  if (type === 'string') {
    return h(
      'label',
      { class: 'fxedit-param fxedit-param-wide' },
      h('span', { class: 'fxedit-param-name', text: param.name }),
      h('input', {
        type: 'text',
        'aria-label': paramLabel(id, stageIndex, param),
        disabled: locked,
        value: String(current === null || current === undefined ? '' : current),
        onchange: (event) => commit(String(event.target.value)),
      }),
    );
  }
  const rawMin = Number(param.min);
  const rawMax = Number(param.max);
  const rawStep = Number(param.step);
  const min = Number.isFinite(rawMin) ? rawMin : -100;
  const max = Number.isFinite(rawMax) ? rawMax : 100;
  const step = rawStep > 0 ? rawStep : 0.1;
  const rawValue = Number(current);
  const value = Number.isFinite(rawValue) ? rawValue : Number(param.default) || 0;
  const low = Math.min(min, value);
  const high = Math.max(max, value);
  const decimals = decimalsFor(step);
  const out = h('output', { text: value.toFixed(decimals) });
  const slider = h('input', {
    type: 'range',
    min: String(low),
    max: String(high),
    step: String(step),
    value: String(value),
    'aria-label': paramLabel(id, stageIndex, param),
    disabled: locked,
    oninput: (event) => {
      out.textContent = Number(event.target.value).toFixed(decimals);
    },
    onchange: (event) => {
      const next = Number(event.target.value);
      out.textContent = next.toFixed(decimals);
      commit(next);
    },
  });
  return h('label', { class: 'fxedit-param' }, h('span', { class: 'fxedit-param-name', title: param.name, text: param.name }), slider, out);
}

function stageRow(id, entry, index, count, locked) {
  const stage = entry.stage || {};
  const name = stage.fx || 'effect';
  const bypass = Boolean(entry.bypass);
  const head = h(
    'div',
    { class: 'fxedit-head' },
    h(
      'span',
      { class: 'fxedit-title' },
      h('span', { class: 'fxedit-index', text: String(index + 1) }),
      h('span', { class: 'fxedit-name', text: name }),
      bypass ? h('span', { class: 'tag locked', text: 'Bypassed' }) : null,
    ),
    h(
      'div',
      { class: 'fxedit-actions' },
      h('button', { type: 'button', class: 'btn small', text: '↑', title: 'Move ' + name + ' earlier', 'aria-label': 'Move ' + name + ' up on ' + id, disabled: locked || index === 0, onclick: () => void moveStage(id, index, -1) }),
      h('button', { type: 'button', class: 'btn small', text: '↓', title: 'Move ' + name + ' later', 'aria-label': 'Move ' + name + ' down on ' + id, disabled: locked || index === count - 1, onclick: () => void moveStage(id, index, 1) }),
      h('button', { type: 'button', class: 'btn small', text: bypass ? 'Enable' : 'Bypass', 'aria-pressed': String(bypass), 'aria-label': (bypass ? 'Enable ' : 'Bypass ') + name + ' on ' + id, disabled: locked, onclick: () => void toggleBypass(id, index) }),
      h('button', { type: 'button', class: 'btn small danger', text: 'Remove', 'aria-label': 'Remove ' + name + ' from ' + id, disabled: locked, onclick: () => void removeStage(id, index) }),
    ),
  );
  const node = h('li', { class: 'fxedit-stage' + (bypass ? ' bypassed' : ''), 'data-fx': name, 'aria-disabled': bypass ? 'true' : null }, head);
  if (!bypass) {
    const entrySchema = schemaEntry(name);
    if (!entrySchema) {
      node.append(h('p', { class: 'muted', text: 'This engine lists no controls for ' + name + '.' }));
    } else if (!Array.isArray(entrySchema.params) || !entrySchema.params.length) {
      node.append(h('p', { class: 'muted', text: name + ' has no adjustable parameters.' }));
    } else {
      const params = h('div', { class: 'fxedit-params' });
      for (const param of entrySchema.params) params.append(paramRow(id, index, stage, param, locked));
      node.append(params);
    }
  }
  return node;
}

export function renderFxEditor(id) {
  const group = h('div', { class: 'group fxedit-group', 'data-track': id }, h('h3', { text: 'Effects' }));
  const item = trackOf(id);
  if (!item) return group;
  const locked = Boolean(item.locked);
  if (!fxData.schema) {
    if (!fxData.attempted && !fxData.loading) void ensureFxData();
    const text = fxData.error && !fxData.loading ? 'Effect controls are unavailable: ' + fxData.error : 'Loading effect controls…';
    group.append(h('p', { class: 'muted', text }));
    if (fxData.error && !fxData.loading) {
      group.append(
        h(
          'div',
          { class: 'row' },
          h('button', {
            type: 'button',
            class: 'btn small',
            text: 'Retry',
            onclick: () => {
              void ensureFxData(true);
              rerender();
            },
          }),
        ),
      );
    }
    return group;
  }
  const names = fxData.schema.map((entry) => entry.fx).filter(Boolean);
  const addSelect = h(
    'select',
    { class: 'fxedit-select', 'aria-label': 'Effect to add to ' + id, disabled: locked || !names.length },
    names.length ? names.map((name) => h('option', { value: name, text: name })) : h('option', { value: '', text: 'No effects available' }),
  );
  const addButton = h('button', {
    type: 'button',
    class: 'btn small',
    text: 'Add stage',
    disabled: locked || !names.length,
    onclick: () => {
      if (addSelect.value) void addStage(id, addSelect.value);
    },
  });
  group.append(h('div', { class: 'row fxedit-toolbar' }, h('span', { class: 'fxedit-toolbar-label', text: 'Add' }), addSelect, addButton));

  const presets = Array.isArray(fxData.presets) ? fxData.presets : [];
  const presetSelect = h(
    'select',
    { class: 'fxedit-select', 'aria-label': 'Effect preset for ' + id, disabled: locked || !presets.length },
    h('option', { value: '', text: presets.length ? 'Choose a preset…' : 'No presets' }),
    presets.map((preset, index) => h('option', { value: String(index), text: (preset && preset.name) || 'Preset ' + (index + 1) })),
  );
  const presetButton = h('button', {
    type: 'button',
    class: 'btn small',
    text: 'Apply preset',
    disabled: locked || !presets.length,
    onclick: () => {
      if (presetSelect.value === '') return;
      const index = Number(presetSelect.value);
      if (Number.isInteger(index)) void applyPreset(id, index);
    },
  });
  group.append(h('div', { class: 'row fxedit-toolbar' }, h('span', { class: 'fxedit-toolbar-label', text: 'Preset' }), presetSelect, presetButton));

  const merged = mergedChain(id);
  const older = (entry) => !String(entry.stage?.fx).startsWith('paw:');
  if (!merged.some(older)) {
    group.append(h('p', { class: 'muted', text: 'No effects on this track.' }));
    return group;
  }
  const list = h('ol', { class: 'fxedit-chain' });
  merged.forEach((entry, index) => { if (older(entry)) list.append(stageRow(id, entry, index, merged.length, locked)); });
  group.append(list);
  return group;
}

// ---- agent effect proposals -------------------------------------------------

export function pairStages(before, after) {
  const used = new Set();
  const match = after.map((stage) => {
    for (let j = 0; j < before.length; j += 1) {
      if (used.has(j)) continue;
      if (before[j] && stage && before[j].fx === stage.fx) {
        used.add(j);
        return j;
      }
    }
    return -1;
  });
  return { match, removed: before.map((_, j) => j).filter((j) => !used.has(j)) };
}

export function makeProposal(trackId, seq, beforeStages, afterStages) {
  const before = (Array.isArray(beforeStages) ? beforeStages : []).map(cloneStage);
  const after = (Array.isArray(afterStages) ? afterStages : []).map(cloneStage);
  const paired = pairStages(before, after);
  const afterRows = after.map((stage, index) => {
    const j = paired.match[index];
    if (j < 0) return { key: 'after:' + index, kind: 'added', afterIndex: index, beforeIndex: -1 };
    if (sameStage(before[j], stage)) return { key: 'after:' + index, kind: 'unchanged', afterIndex: index, beforeIndex: j };
    return { key: 'after:' + index, kind: 'changed', afterIndex: index, beforeIndex: j };
  });
  const removedRows = paired.removed.map((j) => ({ key: 'removed:' + j, kind: 'removed', afterIndex: -1, beforeIndex: j }));
  const rows = afterRows.filter((row) => row.kind !== 'unchanged').concat(removedRows);
  return { trackId, songId: state.songId, seq, before, after, match: paired.match, afterRows, removedRows, rows, decisions: new Map() };
}

// Computes the chain the track should have once the given decisions are applied.
// Undecided rows keep the agent's version.
export function buildChain(proposal, decisions) {
  const chosen = decisions || proposal.decisions;
  const chain = [];
  const placed = new Map();
  for (const row of proposal.afterRows) {
    const stage = proposal.after[row.afterIndex];
    if (row.kind === 'unchanged') {
      chain.push(cloneStage(stage));
      placed.set(row.beforeIndex, chain.length - 1);
      continue;
    }
    const decision = chosen.get(row.key);
    if (row.kind === 'added') {
      if (decision === 'reject') continue;
      chain.push(cloneStage(stage));
      continue;
    }
    if (decision === 'reject') chain.push(cloneStage(proposal.before[row.beforeIndex]));
    else chain.push(cloneStage(stage));
    placed.set(row.beforeIndex, chain.length - 1);
  }
  const removed = proposal.removedRows.slice().sort((a, b) => a.beforeIndex - b.beforeIndex);
  for (const row of removed) {
    if (chosen.get(row.key) !== 'reject') continue;
    let at = 0;
    for (let k = row.beforeIndex - 1; k >= 0; k -= 1) {
      if (placed.has(k)) {
        at = placed.get(k) + 1;
        break;
      }
    }
    chain.splice(at, 0, cloneStage(proposal.before[row.beforeIndex]));
    for (const pair of placed) {
      if (pair[1] >= at) placed.set(pair[0], pair[1] + 1);
    }
    placed.set(row.beforeIndex, at);
  }
  return chain;
}

function formatValue(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 10000) / 10000);
  return String(value);
}

function stageSummary(stage) {
  const keys = Object.keys(stage || {}).filter((key) => key !== 'fx');
  if (!keys.length) return 'engine defaults';
  return keys.map((key) => key + ' ' + formatValue(stage[key])).join(', ');
}

function changedSummary(beforeStage, afterStage) {
  const b = beforeStage || {};
  const a = afterStage || {};
  const keys = Array.from(new Set([...Object.keys(b), ...Object.keys(a)])).filter((key) => key !== 'fx');
  const parts = [];
  for (const key of keys) {
    if (canonical(b[key]) === canonical(a[key])) continue;
    parts.push(key + ' ' + (Object.prototype.hasOwnProperty.call(b, key) ? formatValue(b[key]) : 'default') + ' → ' + (Object.prototype.hasOwnProperty.call(a, key) ? formatValue(a[key]) : 'default'));
  }
  return parts.join(', ');
}

function chainText(stages) {
  return Array.isArray(stages) && stages.length ? stages.map((stage) => (stage && stage.fx) || 'effect').join(' → ') : 'none';
}

const KIND_TAG = { added: 'good', changed: 'busy', removed: 'bad' };

function reviewRow(proposal, row, locked) {
  const stage = row.kind === 'removed' ? proposal.before[row.beforeIndex] : proposal.after[row.afterIndex];
  const name = (stage && stage.fx) || 'effect';
  const decision = proposal.decisions.get(row.key);
  let detail;
  if (row.kind === 'added') detail = stageSummary(stage);
  else if (row.kind === 'removed') detail = 'was ' + stageSummary(stage);
  else detail = changedSummary(proposal.before[row.beforeIndex], proposal.after[row.afterIndex]);
  const node = h(
    'div',
    { class: 'fx-review-row' },
    h(
      'div',
      { class: 'fx-review-row-head' },
      h('span', { class: 'fxedit-name', text: name }),
      h('span', { class: 'tag ' + (KIND_TAG[row.kind] || ''), text: row.kind }),
      decision === 'accept' ? h('span', { class: 'tag good', text: 'Kept' }) : decision === 'reject' ? h('span', { class: 'tag bad', text: 'Reverted' }) : null,
    ),
    h('p', { class: 'muted fx-diff', text: detail || 'no parameter change' }),
  );
  if (!decision) {
    node.append(
      h(
        'div',
        { class: 'row' },
        h('button', {
          type: 'button',
          class: 'btn small',
          text: row.kind === 'removed' ? 'Keep removed' : 'Accept',
          'aria-label': 'Accept ' + row.kind + ' ' + name + ' on ' + proposal.trackId,
          disabled: locked,
          onclick: () => void decideRow(proposal.trackId, row.key, 'accept'),
        }),
        h('button', {
          type: 'button',
          class: 'btn small danger',
          text: 'Reject',
          'aria-label': 'Reject ' + row.kind + ' ' + name + ' on ' + proposal.trackId,
          disabled: locked,
          onclick: () => void decideRow(proposal.trackId, row.key, 'reject'),
        }),
      ),
    );
  }
  return node;
}

function reviewCard(proposal) {
  const id = proposal.trackId;
  const item = trackOf(id);
  const locked = Boolean(item && item.locked);
  const count = proposal.rows.length;
  const left = proposal.rows.filter((row) => !proposal.decisions.has(row.key)).length;
  const card = h(
    'div',
    { class: 'fx-review', 'data-track': id },
    h(
      'div',
      { class: 'fx-review-head' },
      h('h3', { text: 'Agent changed effects on ' + id }),
      h('span', { class: 'muted', text: left ? left + ' of ' + count + ' changes to review' : 'All changes reviewed' }),
    ),
    h('p', { class: 'fx-review-chain' }, h('span', { class: 'fxedit-chain-label', text: 'Before: ' }), h('span', { class: 'mono', text: chainText(proposal.before) })),
    h('p', { class: 'fx-review-chain' }, h('span', { class: 'fxedit-chain-label', text: 'After: ' }), h('span', { class: 'mono', text: chainText(proposal.after) })),
  );
  for (const row of proposal.rows) card.append(reviewRow(proposal, row, locked));
  if (locked) card.append(h('p', { class: 'muted', text: 'Unlock ' + id + ' to accept or reject changes.' }));
  card.append(
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'button', class: 'btn small', text: 'Keep all', 'aria-label': 'Keep all agent changes on ' + id, disabled: locked || !left, onclick: () => void resolveAll(id, 'accept') }),
      h('button', { type: 'button', class: 'btn small danger', text: 'Revert all', 'aria-label': 'Revert all agent changes on ' + id, disabled: locked || !left, onclick: () => void resolveAll(id, 'reject') }),
      typeof hooks.selectTrack === 'function' && state.selected !== id ? h('button', { type: 'button', class: 'btn small', text: 'Open track', onclick: () => hooks.selectTrack(id) }) : null,
    ),
  );
  return card;
}

// Drops proposals whose track disappeared or whose chain no longer matches what the
// agent's proposal plus the recorded decisions would produce (for example after undo).
export function renderFxReviews() {
  const nodes = [];
  if (!state.song || !state.song.song) return nodes;
  for (const pair of Array.from(proposals.entries())) {
    const id = pair[0];
    const proposal = pair[1];
    const item = trackOf(id);
    if (!item || proposal.songId !== state.songId || canonical(buildChain(proposal, proposal.decisions)) !== canonical(Array.isArray(item.fx) ? item.fx : [])) {
      proposals.delete(id);
      continue;
    }
    nodes.push(reviewCard(proposal));
  }
  return nodes;
}

export function clearFxProposals() {
  if (!proposals.size) return;
  proposals.clear();
  renderReviewDialog();
}

export async function decideRow(id, key, decision) {
  const proposal = proposals.get(id);
  if (!proposal) return;
  const row = proposal.rows.find((entry) => entry.key === key);
  if (!row || proposal.decisions.has(key)) return;
  const previous = proposal.decisions;
  const next = new Map(previous);
  next.set(key, decision);
  proposal.decisions = next;
  if (decision === 'reject') {
    const chain = buildChain(proposal, next);
    const item = trackOf(id);
    const current = item && Array.isArray(item.fx) ? item.fx : [];
    if (canonical(chain) !== canonical(current)) {
      const saved = await writeTrackFx(id, chain, { keepProposal: true });
      if (!saved) {
        proposal.decisions = previous;
        rerender();
        return;
      }
    }
  }
  if (proposal.rows.every((entry) => proposal.decisions.has(entry.key))) {
    proposals.delete(id);
    setStatus('Effects review finished for ' + id + '.', false);
  }
  rerender();
}

export async function resolveAll(id, decision) {
  const proposal = proposals.get(id);
  if (!proposal) return;
  if (decision === 'accept') {
    proposals.delete(id);
    setStatus("Kept the agent's effects on " + id + '.', false);
    rerender();
    return;
  }
  const previous = proposal.decisions;
  const all = new Map(previous);
  for (const row of proposal.rows) all.set(row.key, 'reject');
  proposal.decisions = all;
  const chain = buildChain(proposal, all);
  const item = trackOf(id);
  const current = item && Array.isArray(item.fx) ? item.fx : [];
  if (canonical(chain) !== canonical(current)) {
    const saved = await writeTrackFx(id, chain, { keepProposal: true });
    if (!saved) {
      proposal.decisions = previous;
      rerender();
      return;
    }
  }
  proposals.delete(id);
  setStatus("Reverted the agent's effects on " + id + '.', false);
  rerender();
}

function ensureReviewDialog() {
  if (reviewDialog) return reviewDialog;
  if (typeof document === 'undefined' || !document.body) return null;
  reviewDialog = document.createElement('dialog');
  reviewDialog.id = 'fx-review-dialog';
  reviewDialog.className = 'dialog fx-review-dialog';
  reviewDialog.setAttribute('aria-labelledby', 'fx-review-title');
  document.body.appendChild(reviewDialog);
  return reviewDialog;
}

function renderReviewDialog() {
  if (!reviewDialog) return;
  if (!proposals.size || !state.song || !state.song.song) {
    if (reviewDialog.open && typeof reviewDialog.close === 'function') reviewDialog.close();
    return;
  }
  clear(reviewDialog);
  reviewDialog.append(
    h('h2', { id: 'fx-review-title', text: 'Agent effect changes' }),
    h('p', { class: 'muted', text: 'The agent changed an effect chain through MCP. Accept or reject each stage; a rejected stage is written back to the track.' }),
  );
  for (const card of renderFxReviews()) reviewDialog.append(card);
  reviewDialog.append(
    h(
      'div',
      { class: 'dialog-actions' },
      h('button', {
        type: 'button',
        class: 'btn',
        text: 'Close',
        onclick: () => {
          if (typeof reviewDialog.close === 'function') reviewDialog.close();
        },
      }),
    ),
  );
}

function openReviewDialog() {
  // The follow view has no controls: the review waits for the editor.
  if (hooks.following?.()) return;
  const dialog = ensureReviewDialog();
  renderReviewDialog();
  if (!dialog) return;
  if (!dialog.open && typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  }
}

hooks.openPendingReview = () => { if (proposals.size) openReviewDialog(); };

// Turns captured agent journal entries into proposals against the freshly loaded song.
export function receiveAgentFx(entries) {
  if (!state.song || !state.song.song) return;
  const songId = state.songId;
  const grouped = new Map();
  for (const entry of entries || []) {
    if (!entry) continue;
    const id = entry.target;
    const item = trackOf(id);
    if (!id || !item) continue;
    const after = Array.isArray(item.fx) ? item.fx : [];
    const before = entry.before && Array.isArray(entry.before.fx) ? entry.before.fx : [];
    const stages = entry.after && Array.isArray(entry.after.stages) ? entry.after.stages : null;
    const existing = grouped.get(id);
    if (existing) {
      existing.after = after;
      existing.stages = stages;
    } else grouped.set(id, { seq: entry.seq, before, after, stages });
  }
  const names = [];
  for (const pair of grouped) {
    const id = pair[0];
    const info = pair[1];
    const proposal = makeProposal(id, info.seq, info.before, info.after);
    proposal.songId = songId;
    if (!proposal.rows.length) continue;
    if (Array.isArray(info.stages)) {
      const current = info.after.map((stage) => (stage && stage.fx) || '');
      if (canonical(info.stages) !== canonical(current)) continue;
    }
    proposals.set(id, proposal);
    names.push(id);
  }
  if (!names.length) return;
  setStatus('The agent changed effects on ' + names.join(', ') + '. Review the changes in the Inspector.', false);
  rerender();
  openReviewDialog();
}

async function captureAgentFx(id) {
  if (!id) return [];
  if (state.songId !== id) {
    clearFxProposals();
    return [];
  }
  if (!state.song) return [];
  let res;
  try {
    res = await getJson('/api/journal?id=' + enc(id) + '&since=' + state.journalSeq);
  } catch {
    return [];
  }
  const entries = [];
  for (const entry of (res && res.entries) || []) {
    if (!entry || entry.actor !== 'agent' || entry.kind !== 'track_fx') continue;
    if (handledSeqs.has(entry.seq)) continue;
    handledSeqs.add(entry.seq);
    entries.push(entry);
  }
  return entries;
}

function installReviewCapture() {
  const prior = hooks.loadSong;
  if (typeof prior !== 'function') return;
  hooks.loadSong = async (id, options) => {
    const entries = await captureAgentFx(id);
    await prior(id, options);
    if (entries.length && state.songId === id && state.song) receiveAgentFx(entries);
  };
}

let clearHookInstalled = false;

export function mount() {
  if (mounted) return;
  mounted = true;
  if (!clearHookInstalled) {
    clearHookInstalled = true;
    hooks.clearFxProposals = clearFxProposals;
  }
  installReviewCapture();
  ensureReviewDialog();
}
