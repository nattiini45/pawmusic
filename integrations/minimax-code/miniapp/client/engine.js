import { $, state, enc, h, clear, facts, fmtBytes, fmtSeconds, fmtDb, masterFile, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { startRender } from '/jobs.js';

// The export path typed for each song. Export reads it when pressed and no song stores it, so a repaint fills it in again.
const exportPaths = new Map();
// What the last project export of each song had to say, kept so that a repaint shows it again.
const exportNotes = new Map();
let exportNote = null;

function showExportNote() {
  exportNote.textContent = exportNotes.get(state.songId) || '';
  exportNote.hidden = !exportNote.textContent;
}

export function renderEngine() {
  const pane = $('pane-engine');
  clear(pane);
  const doctor = state.doctor;
  if (doctor && !doctor.engine) {
    pane.append(h('div', { class: 'group' }, h('h3', { text: 'Engine' }), h('p', { class: 'muted', text: 'No engine is configured. Open Settings to choose the engine and song folders.' })));
    return;
  }
  if (doctor) {
    pane.append(
      h(
        'div',
        { class: 'group' },
        h('h3', { text: 'Engine' }),
        facts([
          ['Python', doctor.python.version],
          ['Engine', doctor.engine.path],
          ['Git', (doctor.engine.branch || '–') + '@' + (doctor.engine.commit || '–')],
          ['Rack runtime', doctor.engine.runtime_installed ? 'installed' : 'not installed (pawmusic and plug-in instruments cannot render)'],
          ['ffmpeg', doctor.ffmpeg.version || 'not found'],
          ['Colab', doctor.colab && doctor.colab.status ? doctor.colab.status : 'no session'],
        ]),
      ),
    );
  }
  if (state.song) {
    const format = h('select', { 'aria-label': 'Project format' },
      h('option', { value: 'dawproject', text: 'DAWproject' }), h('option', { value: 'mmp', text: 'LMMS (.mmp)' }));
    const songId = state.songId;
    const path = h('input', { type: 'text', placeholder: 'Optional full output path', 'aria-label': 'Export path', oninput: () => exportPaths.set(songId, path.value) });
    path.value = exportPaths.get(songId) || '';
    const button = h('button', { type: 'button', class: 'btn', text: 'Export DAW project', disabled: state.render?.receipt?.partial });
    button.addEventListener('click', async () => {
      button.disabled = true;
      exportNotes.delete(songId);
      showExportNote();
      try {
        const result = await postJson('/api/export', { id: state.songId, tag: state.tag || 'studio', format: format.value, output: path.value.trim() });
        exportNotes.set(songId, (result.warnings || []).join(' '));
        showExportNote();
        setStatus('Exported ' + result.output, false);
      } catch (error) { setStatus(error.message, true); }
      finally { button.disabled = false; }
    });
    exportNote = h('p', { class: 'muted export-note', role: 'status' });
    pane.append(h('div', { class: 'group' }, h('h3', { text: 'Project for another DAW' }), format, path, button,
      exportNote,
      h('p', { class: 'muted', text: 'Uses the selected render. Leave the path blank to save in its folder.' })));
    showExportNote();
  }
  const render = state.render;
  if (!render) {
    pane.append(h('div', { class: 'group' }, h('h3', { text: 'Render' }), h('p', { class: 'muted', text: 'No render loaded.' }),
      state.song && h('button', { type: 'button', class: 'btn', text: 'Render preview', onclick: () => void startRender(false) }),
      state.song && h('button', { type: 'button', class: 'btn', text: 'Export audio', onclick: () => void startRender(true) })));
    return;
  }
  const receipt = render.receipt;
  const loud = receipt.loudness || {};
  pane.append(
    h(
      'div',
      { class: 'group' },
      h('h3', { text: 'Render ' + render.tag }),
      facts([
        ['Length', fmtSeconds(receipt.seconds) + ' · ' + receipt.frames + ' frames'],
        ['Loudness', Number.isFinite(loud.lufs) ? loud.lufs.toFixed(1) + ' LUFS' : 'not measured'],
        ['True peak', fmtDb(loud.true_peak_dbfs)],
        ['Master peak', fmtDb(receipt.master_peak_dbfs)],
        ['Rendered', (receipt.rendered_tracks || []).join(', ') || 'nothing (all cached)'],
        ['Cached', (receipt.cached_tracks || []).join(', ') || 'none'],
        ['Loop seam', receipt.loop_seam ? 'step ' + receipt.loop_seam.seam_step_max_abs : 'not a loop'],
        ['Git', receipt.git_branch + '@' + receipt.git_commit],
      ]),
      h(
        'div',
        { class: 'row' },
        h('button', { type: 'button', class: 'btn', text: 'Render preview', onclick: () => void startRender(false) }),
        h('button', { type: 'button', class: 'btn', text: 'Export audio', onclick: () => void startRender(true) }),
      ),
      h('p', { class: 'muted', text: 'Export audio writes the song as a 24-bit FLAC master and measures its loudness. A preview writes WAV stems and the master only.' }),
    ),
  );
  const report = h('div', { class: 'group' }, h('h3', { text: 'Sound report' }), h('p', { class: 'muted', text: 'Level, frequency balance and stereo width of this render, measured on this computer.' }), h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', text: state.report ? 'Refresh report' : 'Sound report', onclick: () => void loadReport() })));
  if (state.report) renderReport(report);
  pane.append(report);
  const body = h('tbody');
  for (const file of render.files) {
    body.append(
      h(
        'tr',
        null,
        h('td', { text: file.kind }),
        h('td', { text: file.name }),
        h('td', { text: file.exists ? file.subtype + ' · ' + file.samplerate + ' Hz' : 'missing' }),
        h('td', { text: file.exists ? fmtBytes(file.bytes) : '–' }),
      ),
    );
  }
  pane.append(h('div', { class: 'group' }, h('h3', { text: 'Files' }), h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, h('th', { text: 'Kind' }), h('th', { text: 'Name' }), h('th', { text: 'Format' }), h('th', { text: 'Size' }))), body))));
}

export async function loadReport() {
  const file = masterFile();
  if (!file || !state.tag) return;
  // A report that lands after a render or song switch belongs to the old one.
  const songId = state.songId;
  const tag = state.tag;
  try {
    const report = await getJson('/api/analyze?id=' + enc(songId) + '&tag=' + enc(tag) + '&kind=master&name=' + enc(file.name) + '&fresh=1');
    if (state.songId !== songId || state.tag !== tag) return;
    state.report = report;
  } catch (error) {
    if (state.songId !== songId || state.tag !== tag) return;
    state.report = null;
    setStatus('The sound report failed: ' + error.message, true);
  }
  if (state.pane === 'engine') renderEngine();
}

export function drawSeries(canvas, values, low, high) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 320;
  const height = canvas.clientHeight || 90;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  ctx.clearRect(0, 0, width, height);
  if (!values.length) return;
  ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--mcode-accent').trim() || '#0094fc';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  values.forEach((value, index) => {
    const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * (width - 8) + 4;
    const y = height - 4 - ((value - low) / Math.max(high - low, 1e-6)) * (height - 8);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

export function drawBands(canvas, bands) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 320;
  const height = canvas.clientHeight || 90;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  ctx.clearRect(0, 0, width, height);
  const low = Math.min(...bands.map((band) => band.db), -48);
  const slot = width / bands.length;
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--mcode-accent').trim() || '#0094fc';
  bands.forEach((band, index) => {
    const value = (band.db - low) / Math.max(-low, 1e-6);
    const bar = Math.max(2, value * (height - 18));
    ctx.fillRect(index * slot + 4, height - 14 - bar, slot - 8, bar);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--mcode-text-muted').trim() || '#666666';
    ctx.font = '10px sans-serif';
    ctx.fillText(band.name, index * slot + 4, height - 2);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--mcode-accent').trim() || '#0094fc';
  });
}

export function renderReport(group) {
  const report = state.report;
  if (!report) return;
  group.append(
    facts([
      ['Length', fmtSeconds(report.seconds) + ' · ' + report.channels + ' ch · ' + report.samplerate + ' Hz'],
      ['Peak', report.peak_dbfs.toFixed(1) + ' dBFS at ' + fmtSeconds(report.peak_at)],
      ['Average level', report.rms_dbfs.toFixed(1) + ' dBFS · crest ' + report.crest_db.toFixed(1) + ' dB'],
      ['Stereo', 'correlation ' + report.stereo_correlation],
      ['Loudest section', fmtSeconds(report.loudest_at)],
    ]),
  );
  const bands = h('canvas', { role: 'img', 'aria-label': 'Frequency balance by band' });
  const loud = h('canvas', { role: 'img', 'aria-label': 'Loudness over time' });
  const width = h('canvas', { role: 'img', 'aria-label': 'Stereo width over time' });
  group.append(h('div', { class: 'report' }, h('p', { class: 'muted', text: 'Frequency balance (share of the energy, dB)' }), bands, h('p', { class: 'muted', text: 'Loudness over time (dBFS per ' + report.window_s + ' s)' }), loud, h('p', { class: 'muted', text: 'Stereo width over time (0 mono, 1 wide)' }), width));
  drawBands(bands, report.bands);
  drawSeries(loud, report.loudness, Math.min(...report.loudness, -48), Math.max(...report.loudness, -6));
  drawSeries(width, report.width, 0, 1);
}
