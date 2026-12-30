import { state, clamp, h, setStatus, trackIds, track } from '/state.js';
import { getJson, postJson } from '/api.js';
import { refreshJournal } from '/journal.js';
import { faderScale, fmtLevel } from '/controls.js';
import { queueReturnsWrite, queueTrackWrite } from '/songEdits.js';
import { live } from '/live.js';
import { stageName } from '/tools/store.js';
import { stripSlots, stagesOf, slotsOf } from '/tools/inserts.js';
import { listed, machineName } from '/tools/machine.js';

export const BUILTIN_CHAINS = ['builtin:room', 'builtin:hall', 'builtin:plate'];

// The new bus name typed for each song, until the bus is added: a repaint fills it in again.
const newNames = new Map();

let presets = null;
let presetsLoading = false;
let presetsFailed = false;

const pad2 = (value) => (value < 10 ? '0' + value : String(value));

const meterPct = (db) => (Number.isFinite(db) ? clamp((db + 60) / 60, 0, 1) * 100 : 0);

const formatPeak = (db) => (Number.isFinite(db) ? (db > 0 ? '+' : '') + db.toFixed(1) : '\u2013');

export function returnBuses() {
  if (!state.song || !state.song.song) return [];
  const buses = state.song.song.returns;
  return buses && typeof buses === 'object' ? Object.keys(buses) : [];
}

export function chainLabel(chain) {
  if (typeof chain !== 'string') return '';
  if (chain.startsWith('builtin:')) {
    const name = chain.slice(8);
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
  return chain;
}

export function chainNames(chain, bus) {
  if (typeof chain === 'string') return [chainLabel(chain)];
  if (Array.isArray(chain)) return listed('return:' + bus, chain).map(({ stage, record }) => (record ? machineName(record) : stageName('return:' + bus, stage)));
  return [];
}

export function returnPresetNames() {
  if (!Array.isArray(presets)) return [];
  return presets.map((item) => (item && item.name ? String(item.name) : '')).filter(Boolean);
}

export async function ensureReturnPresets(onUpdate) {
  if (presets || presetsLoading) return;
  presetsLoading = true;
  try {
    const data = await getJson('/api/fx/presets');
    presets = Array.isArray(data) ? data : [];
  } catch {
    presets = [];
    presetsFailed = true;
  } finally {
    presetsLoading = false;
    if (typeof onUpdate === 'function') onUpdate();
  }
}

function chainChoices(current) {
  const list = BUILTIN_CHAINS.map((value) => ({ value, label: value }));
  for (const name of returnPresetNames()) {
    if (!list.some((item) => item.value === name)) list.push({ value: name, label: name });
  }
  if (typeof current === 'string' && !list.some((item) => item.value === current)) list.push({ value: current, label: current });
  return list;
}

export async function writeReturns(payload, options, added) {
  const songId = state.songId;
  const entry = queueReturnsWrite(songId, payload, {
    onSuccess: async () => {
      if (added && newNames.get(songId)?.trim() === added) newNames.delete(songId);
      if (state.songId !== songId || !state.song) return;
      void live.syncReturns();
      if (options && typeof options.refresh === 'function') options.refresh();
    },
    onError: async (error) => {
      if (state.songId === songId) setStatus(error && error.message ? error.message : 'The return buses could not be saved.', true);
      if (options && typeof options.refresh === 'function') options.refresh();
    },
  });
  live.apply();
  await entry.done;
}

async function writeSends(trackId, sends, options) {
  const songId = state.songId;
  const entry = queueTrackWrite(songId, trackId, { sends }, {
    endpoint: '/api/track/sends',
    body: { id: songId, track: trackId, sends },
    key: 'track:' + trackId + ':sends',
    onSuccess: async () => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[trackId]) return;
      live.apply();
      if (options && typeof options.refresh === 'function') options.refresh();
    },
    onError: async (error) => {
      if (state.songId === songId) setStatus(error && error.message ? error.message : 'The send could not be saved.', true);
      if (options && typeof options.refresh === 'function') options.refresh();
    },
  });
  live.apply();
  await entry.done;
}

function returnMeter(spec) {
  const stats = state.render && state.render.receipt && state.render.receipt.return_stats;
  const entry = stats && typeof stats === 'object' ? stats[spec] : null;
  return entry && typeof entry === 'object' ? entry : null;
}

export function renderReturnStrip(bus, spec, options) {
  const busSpec = spec && typeof spec === 'object' ? spec : {};
  const gain = Number.isFinite(Number(busSpec.gain_db)) ? Number(busSpec.gain_db) : 0;
  const stats = returnMeter(bus);
  const peakDb = stats && Number.isFinite(stats.peak_dbfs) ? stats.peak_dbfs : null;
  const rmsDb = stats && Number.isFinite(stats.rms_dbfs) ? stats.rms_dbfs : null;
  const clip = peakDb !== null && peakDb >= 0;
  const count = stagesOf('return:' + bus) ? slotsOf('return:' + bus).length : '';
  const slots = stripSlots('return:' + bus);

  const val = h('span', { class: 'val', text: gain.toFixed(1) });
  const readVal = h('span', { text: fmtLevel(gain) });
  const read = h('div', { class: 'fader-read' }, readVal, ' ', h('small', { text: 'dB' }));
  const fader = h('input', {
    type: 'range',
    class: 'strip-fader',
    min: '-60',
    max: '12',
    step: '0.5',
    value: String(gain),
    'aria-label': bus + ' return gain in decibels',
    oninput: (event) => {
      const value = Number(event.target.value);
      const text = value.toFixed(1);
      val.textContent = text;
      readVal.textContent = fmtLevel(value);
      live.rack.preview('return', value, null, bus);
    },
    onchange: (event) => {
      void writeReturns({ [bus]: { chain: busSpec.chain, gain_db: Number(event.target.value) } }, options);
      live.rack.preview('return', undefined, null, bus);
    },
  });

  return h(
    'section',
    { class: 'strip ret narrow' + (options.selected ? ' selected' : ''), 'aria-label': bus + ' return strip' },
    h('div', { class: 'strip-head' }, h('div', { class: 'strip-meta' }, h('span', { text: 'RTN' }), h('span', { text: 'RETURN' })), h('button', { type: 'button', class: 'strip-name', title: 'Select ' + bus + ' return', text: bus, onclick: () => options.select(bus) })),
    h('div', { class: 'inserts' }, h('div', { class: 'sec-label' }, h('span', { text: 'Inserts' }), h('span', { class: 'micro', text: typeof busSpec.chain === 'string' ? chainLabel(busSpec.chain) : String(count) })), slots),
    h(
      'div',
      { class: 'routing' },
      h('div', { class: 'sec-label' }, h('span', { text: 'Out' }), h('span', { class: 'micro', text: 'post' })),
      h('div', { class: 'route-main', title: 'Return output goes to the master' }, h('span', { text: '\u2192 Master' })),
      h('div', { class: 'route-sub', text: 'post-fader' }),
    ),
    h(
      'div',
      { class: 'pan-block' },
      h('div', { class: 'pan-head' }, h('span', { text: 'Gain' }), val),
    ),
    h(
      'div',
      { class: 'fader-zone' },
      faderScale(-60, 12, [12, 6, 0, -6, -12, -24, -48, -60]),
      fader,
      h(
        'div',
        { class: 'meter-col', role: 'img', 'aria-label': bus + ' return render meter' },
        h('span', { class: 'clip' + (clip ? ' on' : ''), title: clip ? 'Return clipped in the last render' : 'Return clip clear in the last render' }),
        h('div', { class: 'meter', title: peakDb !== null ? 'Render peak ' + peakDb.toFixed(1) + ' dBFS' : 'No return level in this render' }, h('div', { class: 'meter-fill', style: 'clip-path:inset(' + (100 - meterPct(peakDb)).toFixed(1) + '% 0 0 0);' + (peakDb !== null && peakDb > -1 ? 'background:var(--mcode-danger)' : '') }), h('div', { class: 'peak-tick', style: 'translate:0 -' + meterPct(peakDb).toFixed(1) + 'cqh;' })),
        h('span', { class: 'peak-val' + (clip ? ' clip-text' : ''), text: peakDb !== null ? formatPeak(peakDb) : '\u2013' }),
      ),
    ),
    h('div', { class: 'strip-foot' }, read),
  );
}

function renderMatrix(options) {
  const buses = returnBuses();
  const ids = trackIds();
  const section = h('section', { class: 'routing-sec', 'aria-label': 'Routing matrix' });
  section.append(h('div', { class: 'routing-head' }, h('h3', { text: 'Routing matrix' }), h('span', { class: 'muted', text: 'Sends in dB, post-fader. Blank or \u221260 dB means no send.' })));
  if (!buses.length) {
    section.append(h('p', { class: 'muted', text: 'No return buses yet. Add one below, then tracks can send to it.' }));
    return section;
  }
  if (!ids.length) {
    section.append(h('p', { class: 'muted', text: 'No tracks in this song.' }));
    return section;
  }
  const headRow = h('tr', null, h('th', { text: 'Track' }), buses.map((bus) => h('th', { text: bus })));
  const body = h('tbody');
  for (const id of ids) {
    const item = track(id);
    const locked = Boolean(item.locked);
    const sends = item.sends && typeof item.sends === 'object' ? item.sends : {};
    const row = h('tr', null, h('th', { scope: 'row', text: id }));
    for (const bus of buses) {
      const current = Number.isFinite(Number(sends[bus])) ? Number(sends[bus]) : null;
      const cell = h('td', null,
        h('input', {
          type: 'number',
          class: 'routing-cell',
          min: '-60',
          max: '12',
          step: '0.5',
          value: current === null ? '' : String(current),
          placeholder: 'off',
          disabled: locked,
          'aria-label': id + ' send to ' + bus + ' in decibels',
          onchange: (event) => {
            const raw = String(event.target.value === undefined || event.target.value === null ? '' : event.target.value).trim();
            const target = track(id);
            if (!target) return;
            const next = { ...(target.sends || {}) };
            if (raw === '') delete next[bus];
            else {
              const value = Number(raw);
              if (!Number.isFinite(value)) delete next[bus];
              else next[bus] = value;
            }
            void writeSends(id, next, options);
          },
        }),
      );
      row.append(cell);
    }
    body.append(row);
  }
  section.append(h('div', { class: 'table-wrap' }, h('table', { class: 'routing-matrix' }, h('thead', null, headRow), body)));
  return section;
}

function renderReturnsEditor(options) {
  const buses = returnBuses();
  const section = h('section', { class: 'routing-sec', 'aria-label': 'Return buses' });
  section.append(h('div', { class: 'routing-head' }, h('h3', { text: 'Return buses' }), h('span', { class: 'muted', text: presetsLoading ? 'Loading chains\u2026' : 'Chain is a built-in chain or a preset name.' })));
  if (!buses.length) {
    section.append(h('p', { class: 'muted', text: 'No return buses in this song.' }));
  } else {
    const body = h('tbody');
    for (const bus of buses) {
      const spec = (state.song.song.returns && state.song.song.returns[bus]) || {};
      const users = trackIds().filter((id) => {
        const item = track(id);
        return item && item.sends && Object.prototype.hasOwnProperty.call(item.sends, bus);
      });
      const select = h('select', { 'aria-label': bus + ' return chain', onchange: (event) => {
        const value = event.target.value;
        if (value === '__custom__') return;
        void writeReturns({ [bus]: { chain: value, gain_db: Number(spec.gain_db) || 0 } }, options);
      } });
      if (Array.isArray(spec.chain)) {
        select.append(h('option', { value: '__custom__', text: 'custom: ' + chainNames(spec.chain, bus).join(' \u2192 ') }));
        select.value = '__custom__';
      } else {
        for (const choice of chainChoices(spec.chain)) select.append(h('option', { value: choice.value, text: choice.label }));
        select.value = typeof spec.chain === 'string' ? spec.chain : BUILTIN_CHAINS[0];
      }
      const remove = h('button', {
        type: 'button',
        class: 'btn small',
        text: 'Remove',
        disabled: users.length > 0,
        title: users.length ? 'Still used by: ' + users.join(', ') + '. Clear those sends first.' : 'Remove this return bus',
        onclick: () => void writeReturns({ [bus]: null }, options),
      });
      body.append(
        h('tr', null,
          h('th', { scope: 'row', text: bus }),
          h('td', null, select),
          h('td', { class: 'mono', text: (Number(spec.gain_db) || 0).toFixed(1) + ' dB' }),
          h('td', { class: 'muted', text: users.length ? users.join(', ') : 'no sends' }),
          h('td', null, remove),
        ),
      );
    }
    section.append(h('div', { class: 'table-wrap' }, h('table', { class: 'routing-returns' }, h('thead', null, h('tr', null, h('th', { text: 'Bus' }), h('th', { text: 'Chain' }), h('th', { text: 'Gain' }), h('th', { text: 'Used by' }), h('th', { text: '' }))), body)));
  }

  const songId = state.songId;
  const nameInput = h('input', { type: 'text', class: 'return-name', placeholder: 'New bus name', 'aria-label': 'New return bus name', autocomplete: 'off', spellcheck: 'false', oninput: () => newNames.set(songId, nameInput.value) });
  nameInput.value = newNames.get(songId) || '';
  const chainSelect = h('select', { 'aria-label': 'New return chain' });
  for (const choice of chainChoices(null)) chainSelect.append(h('option', { value: choice.value, text: choice.label }));
  chainSelect.value = BUILTIN_CHAINS[0];
  const add = h('button', {
    type: 'button',
    class: 'btn small',
    text: 'Add return',
    onclick: () => {
      const name = String(nameInput.value || '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        setStatus('Return bus names may use letters, digits, underscores and hyphens.', true);
        return;
      }
      if (buses.includes(name)) {
        setStatus('A return bus named ' + name + ' already exists.', true);
        return;
      }
      void writeReturns({ [name]: { chain: chainSelect.value || BUILTIN_CHAINS[0], gain_db: 0 } }, options, name);
    },
  });
  section.append(h('div', { class: 'row return-add' }, nameInput, chainSelect, add));
  if (presetsFailed) section.append(h('p', { class: 'muted', text: 'Effect presets could not be listed; built-in chains are still available.' }));
  return section;
}

export function renderRoutingView(options) {
  const opts = options || {};
  ensureReturnPresets(() => {
    if (typeof opts.refresh === 'function') opts.refresh();
  });
  const wrap = h('div', { class: 'mixer-routing-view' }, renderMatrix(opts), renderReturnsEditor(opts));
  return wrap;
}
