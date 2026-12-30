// "Many files": the same work on every sound file of a folder. The dialog builds one job
// and calls batch.run one file at a time, so it can show progress and stop between files;
// agents call the same two actions with the same fields.
import { $, state } from '/state.js';
import { getJson, postJson } from '/api.js';

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
};

// The folders Start was last pressed on, kept in this browser.
const RECENT = 'pawmusic-batch-folders';
const MOST_RECENT = 4;

let repairs = null;
let settings = [];
let own = [];
let running = false;
let stop = false;
// Start waits until the folder as typed has been looked at and can be done.
let ready = false;
let looking = 0;
let soon = 0;
// The job last looked at: leaving a field that did not change asks nothing again.
let asked = '';

const say = (text) => { $('batch-status').textContent = text; };

function control(tool, spec) {
  const id = 'batch-' + tool.tool + '-' + spec.name;
  if (typeof spec.default === 'boolean') {
    return el('label', { className: 'batch-check', title: spec.help }, el('input', { id, type: 'checkbox', checked: spec.default }), spec.label);
  }
  const input = spec.values
    ? el('select', { id }, ...spec.values.map((value) => el('option', { value, textContent: value })))
    : el('input', { id, type: 'number', step: 'any', min: spec.min, max: spec.max });
  input.value = String(spec.default);
  return el('label', { className: 'field', title: spec.help }, spec.label + (spec.unit ? ', ' + spec.unit : ''), input);
}

// The tools that need no other recording and no area marked by hand.
function repairList() {
  $('batch-repair-list').replaceChildren(...repairs.filter((tool) => !tool.reference && tool.tool !== 'paint').map((tool) => {
    const on = el('input', { type: 'checkbox', id: 'batch-on-' + tool.tool, value: tool.tool });
    const body = el('div', { className: 'batch-settings', hidden: true }, ...tool.controls.map((spec) => control(tool, spec)));
    on.addEventListener('change', () => { body.hidden = !on.checked; });
    return el('div', {}, el('label', { className: 'batch-check', title: tool.help }, on, tool.label), body);
  }));
}

function chosenRepairs() {
  return (repairs || []).filter((tool) => $('batch-on-' + tool.tool)?.checked).map((tool) => {
    const params = {};
    for (const spec of tool.controls) {
      const input = $('batch-' + tool.tool + '-' + spec.name);
      const value = typeof spec.default === 'boolean' ? input.checked : spec.values ? input.value : Number(input.value);
      if (value !== spec.default && input.value !== '') params[spec.name] = value;
    }
    return { tool: tool.tool, params };
  });
}

function keysNeeded() {
  const found = settings.find((entry) => entry.id === $('batch-setting').value);
  const needs = found?.needs || [];
  $('batch-keys').hidden = !needs.length;
  $('batch-without-keys').checked = false;
  $('batch-keys-text').textContent = needs.length ? 'This setting listens to ' + needs.join(', ') + ', which loose files do not have. Run it without.' : '';
}

function job() {
  const out = { folder: $('batch-folder').value.trim() };
  if (state.songId) out.id = state.songId;
  if ($('batch-out').value.trim()) out.out = $('batch-out').value.trim();
  if ($('batch-setting').value) out.setting = $('batch-setting').value;
  if ($('batch-without-keys').checked) out.without_keys = true;
  const chosen = chosenRepairs();
  if (chosen.length) out.repairs = chosen;
  if ($('batch-level').value) out.target = { mode: $('batch-level').value, value: Number($('batch-target').value), ceiling_db: Number($('batch-ceiling').value) };
  if ($('batch-name').value.trim() && $('batch-name').value.trim() !== '{name}') out.name = $('batch-name').value.trim();
  if ($('batch-format').value !== 'same') out.format = $('batch-format').value;
  const bits = $('batch-bits').value;
  if (bits !== 'same') out.bits = bits === 'float' ? bits : Number(bits);
  if (Number($('batch-tail').value) > 0) out.tail_s = Number($('batch-tail').value);
  if ($('batch-together').checked) out.together = true;
  return out;
}

function recent() {
  try {
    const kept = JSON.parse(globalThis.localStorage?.getItem(RECENT) || '[]');
    return Array.isArray(kept) ? kept.filter((path) => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

function remember(folder) {
  try {
    globalThis.localStorage?.setItem(RECENT, JSON.stringify([folder, ...recent().filter((path) => path !== folder)].slice(0, MOST_RECENT)));
  } catch {
    // Kept for this visit only.
  }
}

// The song's own folders and the recent ones, each one press. Typing a path stays possible below.
function folderList() {
  const typed = $('batch-folder').value.trim();
  const choice = (path, name, note) => {
    const radio = el('input', { type: 'radio', name: 'batch-folder-choice', value: path, checked: path === typed });
    radio.addEventListener('change', () => {
      $('batch-folder').value = path;
      void look();
    });
    return el('label', { className: 'batch-folder', title: path }, radio, el('span', { className: 'batch-folder-name', textContent: name }), el('span', { className: 'batch-folder-note', textContent: note }));
  };
  const songs = own.map((entry) => choice(entry.path, entry.name, 'this song \u00b7 ' + entry.files + (entry.files === 1 ? ' file' : ' files')));
  const used = recent().filter((path) => !own.some((entry) => entry.path === path))
    .map((path) => choice(path, path.split(/[\\/]/).filter(Boolean).slice(-2).join('/'), 'recent'));
  $('batch-folders').replaceChildren(...songs, ...used);
}

function startable(on) {
  ready = on;
  if (running) return;
  $('batch-run').disabled = !on;
  // Check says what is wrong, so it needs only something to look at.
  $('batch-check').disabled = !$('batch-folder').value.trim();
}

// Looks at the folder with the job as it stands, writing nothing.
async function look() {
  const turn = ++looking;
  clearTimeout(soon);
  startable(false);
  const work = job();
  asked = JSON.stringify(work);
  if (!work.folder || running) return null;
  try {
    const report = await postJson('/api/batch/plan', work);
    if (turn !== looking) return null;
    startable(true);
    say(report.files.length + (report.files.length === 1 ? ' sound file.' : ' sound files.'));
    return report;
  } catch (error) {
    if (turn === looking) say(error.message);
    return null;
  }
}

function changed(event) {
  if (running || event.target.name === 'batch-folder-choice' || JSON.stringify(job()) === asked) return;
  if (event.target.id === 'batch-folder') {
    for (const radio of $('batch-folders').querySelectorAll('input')) radio.checked = radio.value === event.target.value.trim();
  }
  looking += 1;
  startable(false);
  say('');
  clearTimeout(soon);
  soon = setTimeout(() => void look(), 400);
}

const STATES = { waiting: 'To do', done: 'Done', failed: 'Failed' };

function show(report) {
  $('batch-files').replaceChildren(...report.files.map((entry) => {
    const why = entry.reason || (entry.notes || []).join(' ');
    return el('li', { 'data-status': entry.status },
      el('span', { textContent: entry.file === entry.output ? entry.file : entry.file + ' → ' + entry.output }),
      el('span', { className: 'batch-state', textContent: STATES[entry.status] }),
      why ? el('span', { className: 'batch-why', textContent: why }) : null);
  }));
}

function told(report) {
  const total = report.files.length;
  if (report.ok) return 'All ' + total + ' files are done, in ' + report.job.out + '.';
  if (report.complete) return report.failed + ' of ' + total + ' files failed. The rest are in ' + report.job.out + '.';
  return report.done + ' of ' + total + ' files done. Start again to carry on.';
}

function busy(on) {
  running = on;
  for (const element of $('batch').elements) {
    if (element.id !== 'batch-run' && element.id !== 'batch-close') element.disabled = on;
  }
  $('batch-run').textContent = on ? 'Stop' : 'Start';
  if (!on) startable(ready);
}

async function run() {
  const work = job();
  remember(work.folder);
  stop = false;
  busy(true);
  try {
    say('Looking at the folder…');
    let report = await postJson('/api/batch/plan', work);
    show(report);
    do {
      say('Working: ' + report.done + ' of ' + report.files.length + ' done…');
      report = await postJson('/api/batch/run', { ...work, limit: 1 });
      show(report);
    } while (!report.complete && !stop);
    say(told(report));
  } catch (error) {
    say(error.message);
  } finally {
    busy(false);
  }
}

async function open() {
  $('batch-dialog').showModal();
  if (running) return;
  say('');
  folderList();
  try {
    if (!repairs) {
      repairs = (await getJson('/api/clip/repairs')).tools;
      repairList();
    }
    const chosen = $('batch-setting').value;
    const found = await getJson('/api/batch/settings' + (state.songId ? '?id=' + encodeURIComponent(state.songId) : ''));
    settings = found.settings;
    own = found.folders;
    folderList();
    // With folders to press, the path field does not take the focus (nor raise a phone's keyboard).
    if (document.activeElement === $('batch-folder') && !$('batch-folder').value) $('batch-folders').querySelector('input')?.focus();
    $('batch-setting').replaceChildren(el('option', { value: '', textContent: settings.length ? 'None' : 'None saved yet' }),
      ...settings.map((entry) => el('option', { value: entry.id, textContent: (entry.folder ? entry.folder + ' / ' : '') + entry.name })));
    if (settings.some((entry) => entry.id === chosen)) $('batch-setting').value = chosen;
    keysNeeded();
    // The folder left from last time may have changed since.
    await look();
  } catch (error) {
    say(error.message);
  }
}

export function mount() {
  $('batch-open').addEventListener('click', () => void open());
  $('batch-close').addEventListener('click', () => $('batch-dialog').close());
  // Closing lets the file in hand finish and starts no other.
  $('batch-dialog').addEventListener('close', () => { stop = true; });
  $('batch-setting').addEventListener('change', keysNeeded);
  $('batch').addEventListener('input', changed);
  $('batch').addEventListener('change', changed);
  $('batch-check').addEventListener('click', async () => {
    if (!$('batch').reportValidity()) return;
    say('Looking at the folder…');
    const report = await look();
    if (!report) return;
    show(report);
    say(report.files.length + ' files: ' + report.waiting + ' to do, ' + report.done + ' done, ' + report.failed + ' would fail.');
  });
  $('batch').addEventListener('submit', (event) => {
    event.preventDefault();
    if (running) {
      stop = true;
      say('Stopping after this file…');
    } else void run();
  });
}
