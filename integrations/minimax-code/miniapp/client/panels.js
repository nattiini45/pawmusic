import { $, state } from '/state.js';
import { renderHeader, renderTracks, renderInspector } from '/tracks.js';
import { renderTimeline } from '/arrangement.js';
import { renderNotesInfo } from '/midi.js';
import { renderGenerate, refreshWorker, refreshModels } from '/generate.js';
import { renderJournal } from '/journal.js';
import { renderEngine } from '/engine.js';
import { hooks } from '/hooks.js';
import * as edits from '/edits.js';

const PANES = ['inspector', 'generate', 'journal', 'engine', 'master', 'check'];

export function renderAll() {
  if (edits.deferPaint('renderAll', renderAll)) return;
  const receipt = state.render?.receipt;
  const warning = $('partial-preview');
  const missing = Object.keys(receipt?.track_errors || {});
  warning.hidden = !receipt?.partial && !missing.length;
  const setup = [...new Set(Object.values(receipt?.track_errors || {}).filter((error) => String(error).includes('setup.cmd')))];
  warning.textContent = warning.hidden ? '' : ['Partial preview · Missing ' + missing.join(', ') + '.', ...setup, 'Repair the failed tracks before final export.'].join(' ');
  const hasSong = Boolean(state.song);
  $('welcome').hidden = hasSong;
  $('deck').hidden = !hasSong;
  $('workspace').hidden = !hasSong || state.view === 'mixer';
  $('mixer-view').hidden = !hasSong || state.view !== 'mixer';
  renderHeader();
  renderTracks();
  renderTimeline();
  renderNotesInfo();
  renderInspector();
  if (state.pane === 'generate') renderGenerate();
  if (state.pane === 'journal') renderJournal();
  if (state.pane === 'engine') renderEngine();
  if (state.pane === 'master') hooks.renderMaster?.();
  if (state.view === 'mixer') hooks.renderMixer?.();
  hooks.renderFollow?.();
  hooks.renderShelf?.();
  hooks.renderNoteCheck?.();
}

export function showPane(name) {
  state.pane = name;
  for (const other of PANES) {
    $('tab-' + other).setAttribute('aria-selected', String(other === name));
    $('tab-' + other).setAttribute('tabindex', other === name ? '0' : '-1');
    $('pane-' + other).hidden = other !== name;
  }
  if (name === 'generate') {
    void refreshWorker();
    renderGenerate();
    void refreshModels();
  }
  if (name === 'journal') renderJournal();
  if (name === 'engine') renderEngine();
  if (name === 'master') hooks.renderMaster?.();
  if (name === 'inspector') renderInspector();
  hooks.renderShelf?.();
  hooks.renderNoteCheck?.();
}

export function showView(name) {
  state.view = name;
  $('view-arrangement').setAttribute('aria-pressed', String(name === 'arrangement'));
  $('view-mixer').setAttribute('aria-pressed', String(name === 'mixer'));
  renderAll();
}
