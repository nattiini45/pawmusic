// Piano-roll editor: draw, move, resize and erase notes on a beat grid, with
// multi-select, marquee selection, copy/paste/duplicate, horizontal zoom and
// scroll, a velocity lane that edits every selected note, undo and redo. The
// module owns the working note list and calls onCommit whenever a gesture or
// command ends with a change, and onAudition with the notes a gesture should
// sound: a pressed, inserted or repitched note, or a velocity change.

import { slide } from '/frame.js';

// The engine's note names (Tools/midi_ops.py NOTE_NAMES), so labels match the note summary.
const PITCH_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const pitchName = (pitch) => PITCH_NAMES[pitch % 12] + (Math.floor(pitch / 12) - 1);

// The label of one note of a conflicting pair under review: its pitch, then its velocity or channel
// when that is where the pair differs, then whose version it is.
export const reviewLabel = (note, other, side) => pitchName(note.pitch)
  + (other && other.vel !== note.vel ? ' vel ' + note.vel : '')
  + (other && other.ch !== note.ch ? ' ch ' + (note.ch + 1) : '')
  + (side < 0 ? ' saved' : ' yours');

export function createRoll({ canvas, velocityCanvas, onCommit, onSelect, onAudition = () => {} }) {
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 64;
  const model = {
    notes: [],
    selected: new Set(),
    editable: false,
    snap: 0.25,
    tool: 'draw',
    bpm: 120,
    beatsPerBar: 4,
    totalBeats: 16,
    playhead: null,
    zoom: 1,
    scrollBeat: 0,
    clipboard: null,
    past: [],
    future: [],
    ghost: null,
    kept: [],
    marks: [],
    // Highlighted notes an edit from outside changed or removed: highlighted again if they come back.
    dropped: [],
  };
  let drag = null;
  let drawn = null;
  let velocityDrag = null;
  let marqueeRect = null;
  let scrollDrag = null;

  const wrap = document.createElement('div');
  wrap.className = 'roll-wrap';
  canvas.parentNode.insertBefore(wrap, canvas);
  wrap.appendChild(canvas);
  const playheadEl = document.createElement('div');
  playheadEl.className = 'playhead';
  playheadEl.hidden = true;
  wrap.appendChild(playheadEl);

  const zoomBar = document.createElement('div');
  zoomBar.className = 'roll-zoom';
  zoomBar.setAttribute('role', 'group');
  zoomBar.setAttribute('aria-label', 'Roll zoom and scroll');
  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.type = 'button';
  zoomOutBtn.className = 'btn small';
  zoomOutBtn.id = 'roll-zoom-out';
  zoomOutBtn.textContent = '−';
  zoomOutBtn.title = 'Zoom out';
  zoomOutBtn.setAttribute('aria-label', 'Zoom out');
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'roll-zoom-label';
  zoomLabel.textContent = 'Fit';
  const zoomInBtn = document.createElement('button');
  zoomInBtn.type = 'button';
  zoomInBtn.className = 'btn small';
  zoomInBtn.id = 'roll-zoom-in';
  zoomInBtn.textContent = '+';
  zoomInBtn.title = 'Zoom in';
  zoomInBtn.setAttribute('aria-label', 'Zoom in');
  const fitBtn = document.createElement('button');
  fitBtn.type = 'button';
  fitBtn.className = 'btn small';
  fitBtn.id = 'roll-zoom-fit';
  fitBtn.textContent = 'Fit';
  fitBtn.title = 'Fit the whole song in the roll';
  zoomBar.append(zoomOutBtn, zoomLabel, zoomInBtn, fitBtn);
  wrap.parentNode.insertBefore(zoomBar, wrap);

  const scrollEl = document.createElement('div');
  scrollEl.className = 'roll-scroll';
  scrollEl.id = 'roll-scroll';
  scrollEl.tabIndex = 0;
  scrollEl.setAttribute('role', 'scrollbar');
  scrollEl.setAttribute('aria-orientation', 'horizontal');
  scrollEl.setAttribute('aria-label', 'Roll horizontal scroll');
  const thumb = document.createElement('div');
  thumb.className = 'roll-thumb';
  scrollEl.appendChild(thumb);
  wrap.parentNode.insertBefore(scrollEl, wrap.nextSibling);

  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const snapTo = (value) => Math.round(value / model.snap) * model.snap;
  const snapshot = () => JSON.stringify(model.notes);
  // Undo history is bounded by steps and by bytes, and every dropped step is
  // counted so the studio can say that older steps are gone.
  const MAX_HISTORY_STEPS = 100;
  const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
  let droppedSteps = 0;
  const historyBytes = () => model.past.reduce((total, entry) => total + entry.length, 0);
  function pushPast(entry) {
    model.past.push(entry);
    while (model.past.length > 1 && (model.past.length > MAX_HISTORY_STEPS || historyBytes() > MAX_HISTORY_BYTES)) {
      model.past.shift();
      droppedSteps += 1;
    }
  }
  const styles = () => getComputedStyle(document.documentElement);
  const selectedNotes = () => model.notes.filter((note) => model.selected.has(note));

  const clampBeat = (note) => {
    note.beat = clamp(note.beat, 0, Math.max(0, model.totalBeats - note.dur));
  };

  function visibleBeats() {
    return Math.max(1e-6, model.totalBeats / model.zoom);
  }

  function clampScroll() {
    const max = Math.max(0, model.totalBeats - visibleBeats());
    model.scrollBeat = clamp(Number.isFinite(model.scrollBeat) ? model.scrollBeat : 0, 0, max);
  }

  function pitchRange() {
    const pitches = model.notes.concat(model.ghost || [], model.marks).map((note) => note.pitch);
    let low = pitches.length ? Math.min(...pitches) - 3 : 48;
    let high = pitches.length ? Math.max(...pitches) + 3 : 72;
    if (high - low < 23) {
      const pad = Math.ceil((24 - (high - low)) / 2);
      low -= pad;
      high += pad;
    }
    return [clamp(low, 0, 127), clamp(high, 0, 127)];
  }

  function geometry() {
    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    // While a pointer is held the rows stay where the gesture found them: rows that follow the dragged
    // note move under a resting pointer and take the note with them.
    const [low, high] = drag?.range || pitchRange();
    const rows = Math.max(1, high - low + 1);
    clampScroll();
    const visible = visibleBeats();
    return {
      width,
      height,
      low,
      high,
      rows,
      rowHeight: height / rows,
      pxPerBeat: width / visible,
      firstBeat: model.scrollBeat,
      visibleBeats: visible,
    };
  }

  function prepare(target) {
    const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const width = target.clientWidth || 1;
    const height = target.clientHeight || 1;
    target.width = Math.floor(width * ratio);
    target.height = Math.floor(height * ratio);
    const ctx = target.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height };
  }

  function noteX(note, g) {
    return (note.beat - g.firstBeat) * g.pxPerBeat;
  }

  function locate(x, y) {
    const g = geometry();
    const beat = g.firstBeat + x / g.pxPerBeat;
    const pitch = g.high - Math.floor(y / g.rowHeight);
    let note = null;
    let edge = false;
    for (let i = model.notes.length - 1; i >= 0; i -= 1) {
      const item = model.notes[i];
      const x0 = noteX(item, g);
      const x1 = (item.beat + item.dur - g.firstBeat) * g.pxPerBeat;
      const drawn = Math.max(3, x1 - x0);
      const y0 = (g.high - item.pitch) * g.rowHeight;
      if (x >= x0 && x <= x0 + drawn && y >= y0 && y < y0 + g.rowHeight) {
        note = item;
        edge = x1 - x0 > 12 && x1 - x <= 6;
        break;
      }
    }
    return { beat, pitch, note, edge };
  }

  function notifySelection() {
    const list = selectedNotes();
    onSelect(list.length ? list : null);
  }

  function setSelection(notes) {
    model.selected = new Set(notes);
    notifySelection();
  }

  const AUDITION_LIMIT = 8;
  function audition(notes) {
    const list = notes.slice(0, AUDITION_LIMIT).map((note) => ({ ...note }));
    if (list.length) onAudition(list);
  }

  function commit(before) {
    if (snapshot() === before) return;
    pushPast(before);
    model.future = [];
    onCommit(model.notes);
  }

  function placePlayhead() {
    if (model.playhead === null) {
      playheadEl.hidden = true;
      return;
    }
    // The last drawn grid: asking layout in every frame costs more than the line.
    const g = drawn && drawn.width > 1 ? drawn : geometry();
    const beat = (model.playhead * model.bpm) / 60;
    const x = (beat - g.firstBeat) * g.pxPerBeat;
    const off = x < 0 || x > g.width;
    if (playheadEl.hidden !== off) playheadEl.hidden = off;
    slide(playheadEl, x);
  }

  function draw() {
    const g = geometry();
    drawn = g;
    const { ctx, width, height } = prepare(canvas);
    const css = styles();
    const grid = css.getPropertyValue('--mcode-grid').trim() || '#8883';
    const muted = css.getPropertyValue('--mcode-surface-muted').trim() || '#222';
    const noteColour = css.getPropertyValue('--mcode-note').trim() || '#09f';
    const strong = css.getPropertyValue('--mcode-border-strong').trim() || '#888';
    const accent = css.getPropertyValue('--mcode-accent').trim() || '#09f';
    const textMuted = css.getPropertyValue('--mcode-text-muted').trim() || '#888';
    ctx.fillStyle = 'rgba(128, 128, 128, 0.14)';
    for (let pitch = g.low; pitch <= g.high; pitch += 1) {
      if ([1, 3, 6, 8, 10].includes(pitch % 12)) {
        ctx.fillRect(0, (g.high - pitch) * g.rowHeight, width, g.rowHeight);
      }
    }
    const lastBeat = g.firstBeat + g.visibleBeats;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (let pitch = g.low; pitch <= g.high; pitch += 1) {
      if (pitch % 12 === 0) {
        const y = Math.round((g.high - pitch) * g.rowHeight) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
    }
    if (g.pxPerBeat >= 28) {
      const firstBeat = Math.floor(g.firstBeat);
      for (let beat = firstBeat; beat <= lastBeat + 0.001; beat += 1) {
        if (beat % model.beatsPerBar === 0) continue;
        const x = Math.round((beat - g.firstBeat) * g.pxPerBeat) + 0.5;
        if (x < 0 || x > width) continue;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
    }
    const barStep = Math.max(1e-6, model.beatsPerBar);
    const firstBar = Math.floor(g.firstBeat / barStep) * barStep;
    for (let beat = firstBar; beat <= lastBeat + 0.001; beat += barStep) {
      const x = Math.round((beat - g.firstBeat) * g.pxPerBeat) + 0.5;
      if (x < -1 || x > width + 1) continue;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
      const barNumber = Math.round(beat / barStep) + 1;
      ctx.fillStyle = textMuted;
      ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText('Bar ' + barNumber, x + 4, 12);
    }
    for (const note of model.notes) {
      const x = noteX(note, g);
      const w = Math.max(3, note.dur * g.pxPerBeat);
      if (x > width || x + w < 0) continue;
      const y = (g.high - note.pitch) * g.rowHeight;
      ctx.globalAlpha = 0.4 + 0.6 * clamp(note.vel / 127, 0, 1);
      ctx.fillStyle = noteColour;
      ctx.fillRect(x, y + 0.5, w, Math.max(2, g.rowHeight - 1));
      ctx.globalAlpha = 1;
      if (model.selected.has(note)) {
        ctx.strokeStyle = strong;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x + 0.75, y + 0.75, w - 1.5, Math.max(2, g.rowHeight - 1.5));
        ctx.lineWidth = 1;
      }
    }
    if (model.marks.length) drawMarks(ctx, g, css);
    if (model.ghost) drawGhost(ctx, g, css);
    if (marqueeRect) {
      const x = Math.min(marqueeRect.x0, marqueeRect.x1);
      const y = Math.min(marqueeRect.y0, marqueeRect.y1);
      const w = Math.abs(marqueeRect.x1 - marqueeRect.x0);
      const h = Math.abs(marqueeRect.y1 - marqueeRect.y0);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
      ctx.globalAlpha = 1;
    }
    drawVelocity(g, noteColour, strong);
    placePlayhead();
    updateBar();
    if (!model.editable) return;
    if (model.tool === 'erase') canvas.style.cursor = 'cell';
    else canvas.style.cursor = 'crosshair';
  }

  // What a note check says about the notes. Each kind has its own line style as well as its colour:
  // contradicted is outlined and struck through, open is dotted, a proposed note is hollow and dashed.
  function drawMarks(ctx, g, css) {
    const colour = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    const style = {
      contradicted: { stroke: colour('--mcode-danger', '#e5484d'), dash: [] },
      open: { stroke: colour('--mcode-warning', '#d98a00'), dash: [2, 2] },
      proposed: { stroke: colour('--mcode-success', '#2a9d55'), dash: [4, 3] },
      focus: { stroke: colour('--mcode-text', '#111'), dash: [] },
    };
    ctx.save();
    for (const mark of model.marks) {
      const look = style[mark.kind];
      const x = noteX(mark, g);
      const w = Math.max(5, mark.dur * g.pxPerBeat);
      if (!look || x > g.width || x + w < 0) continue;
      const y = (g.high - mark.pitch) * g.rowHeight;
      const h = Math.max(4, g.rowHeight);
      const grow = mark.kind === 'focus' ? 2.5 : 0.5;
      ctx.strokeStyle = look.stroke;
      ctx.lineWidth = mark.kind === 'focus' ? 1.5 : 2;
      ctx.setLineDash(look.dash);
      ctx.strokeRect(x - grow, y - grow, w + 2 * grow, h + 2 * grow);
      if (mark.kind !== 'contradicted') continue;
      ctx.beginPath();
      ctx.moveTo(x - 0.5, y + h + 0.5);
      ctx.lineTo(x + w + 0.5, y - 0.5);
      ctx.stroke();
    }
    ctx.restore();
  }

  // The saved version under review: notes it has that the draft lacks are drawn dashed on the same
  // rows and beats, and each differing pair is labelled with its pitch while there is room.
  function drawGhost(ctx, g, css) {
    const saved = css.getPropertyValue('--mcode-danger').trim() || '#e5484d';
    const text = css.getPropertyValue('--mcode-text').trim() || '#ddd';
    const key = (note) => [note.beat, note.dur, note.pitch, note.vel, note.ch, note.track].join('|');
    const count = (list) => list.reduce((map, note) => map.set(key(note), (map.get(key(note)) || 0) + 1), new Map());
    const only = (list, other) => {
      const left = count(other);
      return list.filter((note) => {
        const n = left.get(key(note)) || 0;
        if (n) left.set(key(note), n - 1);
        return !n;
      });
    };
    const savedOnly = only(model.ghost, model.notes);
    const draftOnly = only(model.notes, model.ghost);
    const box = (note) => ({ x: noteX(note, g), y: (g.high - note.pitch) * g.rowHeight, w: Math.max(3, note.dur * g.pxPerBeat), h: Math.max(2, g.rowHeight - 1) });
    ctx.save();
    ctx.strokeStyle = saved;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    for (const note of savedOnly) {
      const b = box(note);
      if (b.x > g.width || b.x + b.w < 0) continue;
      ctx.strokeRect(b.x + 0.75, b.y + 0.75, b.w - 1.5, b.h - 0.5);
    }
    ctx.setLineDash([]);
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    const overlaps = (a, b) => a.beat < b.beat + b.dur && b.beat < a.beat + a.dur;
    const label = (note, other, side, colour) => {
      const b = box(note);
      const full = reviewLabel(note, other, side);
      const words = [full, pitchName(note.pitch)].find((text) => b.w >= ctx.measureText(text).width + 4);
      if (!words || b.x > g.width || b.x + b.w < 0) return;
      const y = side < 0 ? b.y - 3 : b.y + b.h + 11;
      if (y < 22 || y > g.height - 1) return;
      ctx.fillStyle = colour;
      ctx.fillText(words, Math.max(2, b.x + 1), y);
    };
    for (const note of savedOnly) {
      const mine = draftOnly.find((other) => overlaps(note, other));
      if (!mine) continue;
      const up = note.pitch >= mine.pitch;
      label(note, mine, up ? -1 : 1, saved);
      label(mine, note, up ? 1 : -1, text);
    }
    // Separate edits are already in both results: each is named under its note, whoever made it.
    ctx.globalAlpha = 0.8;
    for (const note of model.kept) {
      const b = box(note);
      const words = [pitchName(note.pitch) + ' ' + note.who + ', kept', pitchName(note.pitch) + ' kept', pitchName(note.pitch)].find((text) => b.w >= ctx.measureText(text).width + 4);
      const y = b.y + b.h + 11;
      if (!words || b.x > g.width || b.x + b.w < 0 || y > g.height - 1) continue;
      ctx.fillStyle = text;
      ctx.fillText(words, Math.max(2, b.x + 1), y);
    }
    ctx.restore();
  }

  function drawVelocity(g, noteColour, strong) {
    const { ctx, width, height } = prepare(velocityCanvas);
    for (const note of model.notes) {
      const x = noteX(note, g);
      const w = Math.max(3, note.dur * g.pxPerBeat);
      if (x > width || x + w < 0) continue;
      const bar = (clamp(note.vel, 0, 127) / 127) * (height - 4);
      const active = model.selected.has(note);
      ctx.fillStyle = active ? strong : noteColour;
      ctx.globalAlpha = active ? 0.9 : 0.55;
      ctx.fillRect(x, height - bar, w, bar);
    }
    ctx.globalAlpha = 1;
  }

  function noteAtX(x, g) {
    let best = null;
    let bestDistance = Infinity;
    for (const note of model.notes) {
      const x0 = noteX(note, g);
      const x1 = (note.beat + note.dur - g.firstBeat) * g.pxPerBeat;
      const distance = x >= x0 && x <= x1 ? 0 : Math.min(Math.abs(x - x0), Math.abs(x - x1));
      if (distance < bestDistance) {
        best = note;
        bestDistance = distance;
      }
    }
    return bestDistance <= 12 ? best : null;
  }

  function updateScrollbar() {
    const track = scrollEl.clientWidth || 0;
    const total = Math.max(model.totalBeats, 1e-6);
    const visible = Math.min(model.totalBeats, visibleBeats());
    const ratio = clamp(visible / total, 0, 1);
    const thumbWidth = Math.max(24, track * ratio);
    const span = Math.max(1, track - thumbWidth);
    const maxScroll = Math.max(0, model.totalBeats - visibleBeats());
    const left = maxScroll > 0 ? (clamp(model.scrollBeat, 0, maxScroll) / maxScroll) * span : 0;
    thumb.style.width = thumbWidth.toFixed(1) + 'px';
    thumb.style.left = left.toFixed(1) + 'px';
    scrollEl.setAttribute('aria-valuemin', '0');
    scrollEl.setAttribute('aria-valuemax', String(Math.round(maxScroll * 1000) / 1000));
    scrollEl.setAttribute('aria-valuenow', String(Math.round(clamp(model.scrollBeat, 0, maxScroll) * 1000) / 1000));
    scrollEl.setAttribute('aria-valuetext', 'From beat ' + (clamp(model.scrollBeat, 0, maxScroll) + 1).toFixed(1));
  }

  function updateBar() {
    const fit = model.zoom <= MIN_ZOOM + 1e-9;
    zoomLabel.textContent = fit ? 'Fit' : (model.zoom < 10 ? model.zoom.toFixed(1) : String(Math.round(model.zoom))) + '×';
    zoomOutBtn.disabled = fit;
    zoomInBtn.disabled = model.zoom >= MAX_ZOOM - 1e-9;
    fitBtn.disabled = fit && model.scrollBeat <= 1e-9;
    updateScrollbar();
  }

  function setZoom(value, anchorBeat, anchorFraction) {
    const next = clamp(Number(value) || 1, MIN_ZOOM, MAX_ZOOM);
    const oldVisible = visibleBeats();
    const hasAnchor = typeof anchorBeat === 'number' && Number.isFinite(anchorBeat);
    const anchor = hasAnchor ? anchorBeat : model.scrollBeat + oldVisible / 2;
    const fraction = typeof anchorFraction === 'number' && Number.isFinite(anchorFraction)
      ? clamp(anchorFraction, 0, 1)
      : hasAnchor
        ? clamp((anchor - model.scrollBeat) / oldVisible, 0, 1)
        : 0.5;
    model.zoom = next;
    model.scrollBeat = anchor - fraction * visibleBeats();
    clampScroll();
    draw();
    return model.zoom;
  }

  function setScroll(beat) {
    model.scrollBeat = Number(beat) || 0;
    clampScroll();
    draw();
    return model.scrollBeat;
  }

  function removeNotes(notes) {
    const list = notes.filter((note) => model.selected.has(note) || model.notes.includes(note));
    if (!list.length) return;
    const before = snapshot();
    const drop = new Set(list);
    model.notes = model.notes.filter((item) => !drop.has(item));
    for (const item of drop) model.selected.delete(item);
    notifySelection();
    draw();
    commit(before);
  }

  function removeNote(note) {
    removeNotes([note]);
  }

  function selectedSpan(list) {
    const base = Math.min(...list.map((note) => note.beat));
    const end = Math.max(...list.map((note) => note.beat + note.dur));
    const span = Math.max(model.snap, Math.ceil((end - base - 1e-6) / model.snap) * model.snap);
    return { base, end, span };
  }

  function addNotes(rawNotes) {
    if (!rawNotes.length) return 0;
    const before = snapshot();
    const added = [];
    const maxDur = Math.max(model.snap, model.totalBeats);
    for (const raw of rawNotes) {
      const note = {
        beat: Math.max(0, Number(raw.beat) || 0),
        dur: clamp(Number(raw.dur) || model.snap, model.snap, maxDur),
        pitch: clamp(Math.round(Number(raw.pitch) || 0), 0, 127),
        vel: clamp(Math.round(Number(raw.vel) || 96), 1, 127),
        ch: raw.ch ?? 0,
        track: raw.track ?? 0,
      };
      clampBeat(note);
      model.notes.push(note);
      added.push(note);
    }
    setSelection(added);
    draw();
    commit(before);
    return added.length;
  }

  function copySelection() {
    const list = selectedNotes();
    if (!list.length) return 0;
    const base = Math.min(...list.map((note) => note.beat));
    model.clipboard = {
      base,
      notes: list.map((note) => ({
        beat: note.beat - base,
        dur: note.dur,
        pitch: note.pitch,
        vel: note.vel,
        ch: note.ch ?? 0,
        track: note.track ?? 0,
      })),
    };
    return list.length;
  }

  function pasteClipboard() {
    const clip = model.clipboard;
    if (!clip || !clip.notes.length) return 0;
    let target;
    if (model.playhead !== null) {
      const beat = Math.max(0, snapTo((model.playhead * model.bpm) / 60));
      target = beat;
    } else {
      const span = Math.max(0, ...clip.notes.map((note) => note.beat + note.dur));
      const shift = Math.max(model.snap, Math.ceil((span - 1e-6) / model.snap) * model.snap);
      target = clip.base + shift;
    }
    return addNotes(clip.notes.map((note) => ({ ...note, beat: target + note.beat })));
  }

  function duplicateSelection() {
    const list = selectedNotes();
    if (!list.length) return 0;
    const { span } = selectedSpan(list);
    return addNotes(list.map((note) => ({
      beat: note.beat + span,
      dur: note.dur,
      pitch: note.pitch,
      vel: note.vel,
      ch: note.ch ?? 0,
      track: note.track ?? 0,
    })));
  }

  function applyMarquee(active) {
    const g = geometry();
    const x0 = Math.min(active.x0, active.x);
    const x1 = Math.max(active.x0, active.x);
    const y0 = Math.min(active.y0, active.y);
    const y1 = Math.max(active.y0, active.y);
    const beat0 = g.firstBeat + x0 / g.pxPerBeat;
    const beat1 = g.firstBeat + x1 / g.pxPerBeat;
    const pitchHigh = g.high - Math.floor(y0 / g.rowHeight);
    const pitchLow = g.high - Math.floor(y1 / g.rowHeight);
    const next = new Set(active.base);
    for (const note of model.notes) {
      if (note.beat < beat1 && note.beat + note.dur > beat0 && note.pitch >= pitchLow && note.pitch <= pitchHigh) next.add(note);
    }
    model.selected = next;
    notifySelection();
  }

  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  function pointerPosition(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (!model.editable) return;
    if (typeof canvas.focus === 'function') canvas.focus();
    model.dropped = [];
    const { x, y } = pointerPosition(event);
    const hit = locate(x, y);
    if (model.tool === 'erase' || event.button === 2) {
      if (hit.note) removeNote(hit.note);
      return;
    }
    if (event.button !== 0) return;
    const before = snapshot();
    const range = pitchRange();
    if (hit.note) {
      if (event.shiftKey) {
        if (model.selected.has(hit.note)) model.selected.delete(hit.note);
        else model.selected.add(hit.note);
        notifySelection();
        draw();
        return;
      }
      const already = model.selected.has(hit.note);
      const collapseTo = already && model.selected.size > 1 ? hit.note : null;
      if (!already) setSelection([hit.note]);
      if (hit.edge) {
        drag = { mode: 'resize', note: hit.note, dur0: hit.note.dur, xBeat: hit.beat, before, range, pointerId: event.pointerId, moved: false };
      } else {
        const items = selectedNotes().map((note) => ({ note, beat0: note.beat, pitch0: note.pitch, dur0: note.dur }));
        drag = { mode: 'move', items, xBeat: hit.beat, pitch: hit.pitch, before, range, pointerId: event.pointerId, moved: false, collapseTo, heardPitch: 0 };
      }
      audition([hit.note]);
      if (typeof canvas.setPointerCapture === 'function') canvas.setPointerCapture(event.pointerId);
      draw();
      return;
    }
    drag = {
      mode: 'pending',
      x0: x,
      y0: y,
      x,
      y,
      beat: hit.beat,
      pitch: hit.pitch,
      before,
      range,
      pointerId: event.pointerId,
      additive: Boolean(event.shiftKey),
      base: event.shiftKey ? selectedNotes() : [],
    };
    if (typeof canvas.setPointerCapture === 'function') canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { x: px, y: py } = pointerPosition(event);
    const g = geometry();
    const beat = g.firstBeat + px / g.pxPerBeat;
    const pitch = g.high - Math.floor(py / g.rowHeight);
    if (drag.mode === 'pending') {
      if (Math.abs(px - drag.x0) < 4 && Math.abs(py - drag.y0) < 4) return;
      drag.mode = 'marquee';
    }
    if (drag.mode === 'marquee') {
      drag.x = px;
      drag.y = py;
      marqueeRect = { x0: drag.x0, y0: drag.y0, x1: px, y1: py };
      applyMarquee(drag);
      draw();
      return;
    }
    if (drag.mode === 'move') {
      const raw = beat - drag.xBeat;
      let dBeat = snapTo(raw);
      let dPitch = pitch - drag.pitch;
      let minBeat = Infinity;
      let maxEnd = -Infinity;
      let minPitch = Infinity;
      let maxPitch = -Infinity;
      for (const item of drag.items) {
        minBeat = Math.min(minBeat, item.beat0);
        maxEnd = Math.max(maxEnd, item.beat0 + item.dur0);
        minPitch = Math.min(minPitch, item.pitch0);
        maxPitch = Math.max(maxPitch, item.pitch0);
      }
      dBeat = Math.max(dBeat, -minBeat);
      dBeat = Math.min(dBeat, Math.max(0, model.totalBeats - maxEnd));
      dPitch = clamp(dPitch, -minPitch, 127 - maxPitch);
      if (dBeat !== 0 || dPitch !== 0) drag.moved = true;
      for (const item of drag.items) {
        item.note.beat = item.beat0 + dBeat;
        clampBeat(item.note);
        item.note.pitch = clamp(item.pitch0 + dPitch, 0, 127);
      }
      draw();
      if (dPitch !== drag.heardPitch) {
        drag.heardPitch = dPitch;
        audition(drag.items.map((item) => item.note));
      }
      return;
    }
    if (drag.mode === 'resize') {
      const dur = clamp(snapTo(drag.dur0 + (beat - drag.xBeat)), model.snap, Math.max(model.snap, model.totalBeats - drag.note.beat));
      if (dur !== drag.dur0) drag.moved = true;
      drag.note.dur = dur;
      draw();
    }
  });

  const endDrag = (event) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const active = drag;
    drag = null;
    if (active.mode === 'pending') {
      if (!active.additive) {
        const fresh = {
          beat: Math.max(0, Math.floor(active.beat / model.snap) * model.snap),
          dur: model.snap,
          pitch: clamp(active.pitch, 0, 127),
          vel: 96,
          ch: 0,
          track: 0,
        };
        clampBeat(fresh);
        model.notes.push(fresh);
        setSelection([fresh]);
        draw();
        commit(active.before);
        audition([fresh]);
      } else {
        draw();
      }
      return;
    }
    if (active.mode === 'marquee') {
      marqueeRect = null;
      draw();
      return;
    }
    if (active.mode === 'move' && !active.moved && active.collapseTo) setSelection([active.collapseTo]);
    draw();
    commit(active.before);
  };

  const cancelDrag = () => {
    if (!drag) return;
    model.notes = JSON.parse(drag.before);
    model.selected = new Set();
    drag = null;
    marqueeRect = null;
    notifySelection();
    draw();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', cancelDrag);

  canvas.addEventListener('wheel', (event) => {
    const rect = canvas.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) {
      const g = geometry();
      const x = clamp(event.clientX - rect.left, 0, g.width);
      const anchorBeat = g.firstBeat + x / g.pxPerBeat;
      const factor = Math.exp(-(event.deltaY || 0) * 0.0015);
      setZoom(model.zoom * factor, anchorBeat, x / g.width);
      event.preventDefault();
      return;
    }
    if (model.zoom <= 1) return;
    const g = geometry();
    const dominant = Math.abs(event.deltaX || 0) > Math.abs(event.deltaY || 0) ? event.deltaX : event.deltaY;
    if (!dominant) return;
    setScroll(model.scrollBeat + dominant / g.pxPerBeat);
    event.preventDefault();
  }, { passive: false });

  zoomOutBtn.addEventListener('click', () => setZoom(model.zoom / 1.5));
  zoomInBtn.addEventListener('click', () => setZoom(model.zoom * 1.5));
  fitBtn.addEventListener('click', () => {
    model.zoom = 1;
    model.scrollBeat = 0;
    clampScroll();
    draw();
  });

  scrollEl.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const rect = scrollEl.getBoundingClientRect();
    const width = rect.width || scrollEl.clientWidth || 1;
    const visible = Math.min(model.totalBeats, visibleBeats());
    const thumbWidth = Math.max(24, width * clamp(visible / Math.max(model.totalBeats, 1e-6), 0, 1));
    const span = Math.max(1, width - thumbWidth);
    const maxScroll = Math.max(0, model.totalBeats - visibleBeats());
    if (maxScroll <= 0) return;
    const x = (event.clientX || 0) - (rect.left || 0);
    if (event.target === thumb) {
      scrollDrag = { pointerId: event.pointerId, offset: x - parseFloat(thumb.style.left || '0') };
    } else {
      scrollDrag = { pointerId: event.pointerId, offset: thumbWidth / 2 };
      model.scrollBeat = (clamp(x - thumbWidth / 2, 0, span) / span) * maxScroll;
      clampScroll();
      draw();
    }
    if (typeof scrollEl.setPointerCapture === 'function') scrollEl.setPointerCapture(event.pointerId);
  });
  scrollEl.addEventListener('pointermove', (event) => {
    if (!scrollDrag || event.pointerId !== scrollDrag.pointerId) return;
    const rect = scrollEl.getBoundingClientRect();
    const width = rect.width || scrollEl.clientWidth || 1;
    const visible = Math.min(model.totalBeats, visibleBeats());
    const thumbWidth = Math.max(24, width * clamp(visible / Math.max(model.totalBeats, 1e-6), 0, 1));
    const span = Math.max(1, width - thumbWidth);
    const maxScroll = Math.max(0, model.totalBeats - visibleBeats());
    const x = (event.clientX || 0) - (rect.left || 0) - (scrollDrag.offset || 0);
    model.scrollBeat = (clamp(x, 0, span) / span) * maxScroll;
    clampScroll();
    draw();
  });
  const endScroll = (event) => {
    if (!scrollDrag || (event && event.pointerId !== scrollDrag.pointerId)) return;
    scrollDrag = null;
  };
  scrollEl.addEventListener('pointerup', endScroll);
  scrollEl.addEventListener('pointercancel', endScroll);
  scrollEl.addEventListener('keydown', (event) => {
    const step = visibleBeats() / 8;
    if (event.key === 'ArrowLeft') setScroll(model.scrollBeat - step);
    else if (event.key === 'ArrowRight') setScroll(model.scrollBeat + step);
    else if (event.key === 'Home') setScroll(0);
    else if (event.key === 'End') setScroll(model.totalBeats);
    else return;
    event.preventDefault();
  });

  velocityCanvas.addEventListener('pointerdown', (event) => {
    if (!model.editable) return;
    const rect = velocityCanvas.getBoundingClientRect();
    const g = geometry();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const note = noteAtX(x, g);
    if (!note) return;
    const height = rect.height || velocityCanvas.clientHeight || 1;
    const ratio0 = 1 - clamp(y / height, 0, 1);
    const multi = model.selected.has(note) && model.selected.size > 1;
    if (!model.selected.has(note)) setSelection([note]);
    const group = multi ? selectedNotes() : [note];
    velocityDrag = {
      note,
      group: group.map((item) => ({ note: item, vel0: item.vel })),
      single: !multi,
      ratio0,
      before: snapshot(),
      pointerId: event.pointerId,
      moved: false,
    };
    if (typeof velocityCanvas.setPointerCapture === 'function') velocityCanvas.setPointerCapture(event.pointerId);
    draw();
  });

  velocityCanvas.addEventListener('pointermove', (event) => {
    if (!velocityDrag || event.pointerId !== velocityDrag.pointerId) return;
    const rect = velocityCanvas.getBoundingClientRect();
    const height = rect.height || velocityCanvas.clientHeight || 1;
    const ratio = 1 - clamp((event.clientY - rect.top) / height, 0, 1);
    if (velocityDrag.single) {
      const next = clamp(Math.round(ratio * 127), 1, 127);
      if (next !== velocityDrag.group[0].vel0) velocityDrag.moved = true;
      velocityDrag.note.vel = next;
    } else {
      const delta = Math.round((ratio - velocityDrag.ratio0) * 127);
      for (const item of velocityDrag.group) item.note.vel = clamp(item.vel0 + delta, 1, 127);
      if (delta !== 0) velocityDrag.moved = true;
    }
    draw();
  });

  const endVelocity = (event) => {
    if (!velocityDrag || (event && event.pointerId !== velocityDrag.pointerId)) return;
    const before = velocityDrag.before;
    const group = velocityDrag.moved ? velocityDrag.group.map((item) => item.note) : [];
    velocityDrag = null;
    draw();
    commit(before);
    audition(group);
  };
  const cancelVelocity = () => {
    if (!velocityDrag) return;
    model.notes = JSON.parse(velocityDrag.before);
    model.selected = new Set();
    velocityDrag = null;
    notifySelection();
    draw();
  };
  velocityCanvas.addEventListener('pointerup', endVelocity);
  velocityCanvas.addEventListener('pointercancel', cancelVelocity);

  canvas.addEventListener('keydown', (event) => {
    if (!model.editable) return;
    const key = event.key;
    const mod = event.ctrlKey || event.metaKey;
    const lower = key.toLowerCase();
    if (mod && lower === 'z') {
      if (event.shiftKey) api.redo();
      else api.undo();
      event.preventDefault();
      return;
    }
    if (mod && lower === 'y') {
      api.redo();
      event.preventDefault();
      return;
    }
    if (mod && lower === 'c') {
      if (copySelection()) event.preventDefault();
      return;
    }
    if (mod && lower === 'v') {
      if (api.paste()) event.preventDefault();
      return;
    }
    if (mod && lower === 'd') {
      if (api.duplicateSelection()) event.preventDefault();
      return;
    }
    if (mod && lower === 'a') {
      api.selectAll();
      event.preventDefault();
      return;
    }
    if (key === 'Delete' || key === 'Backspace') {
      const list = selectedNotes();
      if (list.length) removeNotes(list);
      event.preventDefault();
      return;
    }
    const selected = selectedNotes();
    if (key !== 'n' && key !== 'Insert' && !selected.length) return;
    const before = snapshot();
    let changed = true;
    if (key === 'n' || key === 'Insert') {
      const at = model.playhead === null ? 0 : (model.playhead * model.bpm) / 60;
      const ref = selected[0];
      const fresh = {
        beat: Math.max(0, snapTo(at)),
        dur: model.snap,
        pitch: ref ? ref.pitch : 60,
        vel: ref ? ref.vel : 96,
        ch: 0,
        track: 0,
      };
      clampBeat(fresh);
      model.notes.push(fresh);
      setSelection([fresh]);
    } else if (key === '+' || key === '=') {
      for (const note of selected) note.vel = clamp(note.vel + 5, 1, 127);
    } else if (key === '-') {
      for (const note of selected) note.vel = clamp(note.vel - 5, 1, 127);
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const dir = key === 'ArrowLeft' ? -1 : 1;
      const minBeat = Math.min(...selected.map((note) => note.beat));
      const maxEnd = Math.max(...selected.map((note) => note.beat + note.dur));
      const move = dir < 0 ? -Math.min(model.snap, minBeat) : Math.min(model.snap, Math.max(0, model.totalBeats - maxEnd));
      for (const note of selected) {
        note.beat = Math.max(0, note.beat + move);
        clampBeat(note);
      }
    } else if (key === 'ArrowUp') {
      for (const note of selected) note.pitch = clamp(note.pitch + 1, 0, 127);
    } else if (key === 'ArrowDown') {
      for (const note of selected) note.pitch = clamp(note.pitch - 1, 0, 127);
    } else {
      changed = false;
    }
    if (changed) {
      event.preventDefault();
      draw();
      commit(before);
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') audition(selectedNotes());
    }
  });

  const api = {
    model,
    wrap,
    zoomBar,
    scrollEl,
    setData(notes, options) {
      drag = null;
      velocityDrag = null;
      marqueeRect = null;
      model.notes = notes.map((note) => ({ ...note }));
      model.selected = new Set();
      model.clipboard = null;
      model.dropped = [];
      model.past = [];
      droppedSteps = 0;
      model.future = [];
      model.playhead = null;
      model.zoom = 1;
      model.scrollBeat = 0;
      if (options) {
        if (typeof options.bpm === 'number') model.bpm = options.bpm;
        if (typeof options.beatsPerBar === 'number') model.beatsPerBar = options.beatsPerBar;
        if (typeof options.totalBeats === 'number') model.totalBeats = options.totalBeats;
        if (typeof options.editable === 'boolean') model.editable = options.editable;
      }
      clampScroll();
      onSelect(null);
      draw();
    },
    // The saved version under review, and the separate edits both results keep ({ ...note, who }).
    setGhost(notes, kept = []) {
      model.ghost = notes ? notes.map((note) => ({ ...note })) : null;
      model.kept = notes ? kept.map((note) => ({ ...note })) : [];
      draw();
    },
    // A note check's findings ({ beat, dur, pitch, kind }), drawn over the notes without changing them.
    setMarks(marks) {
      model.marks = (marks || []).map((mark) => ({ ...mark }));
      draw();
    },
    getGhost() {
      return model.ghost ? model.ghost.map((note) => ({ ...note })) : null;
    },
    editing() {
      return Boolean(drag || velocityDrag);
    },
    // Show the saved notes in place: the view stays where it is, a highlighted note stays highlighted
    // only while an identical note is still there, and the undo history restarts from these notes.
    replaceNotes(notes) {
      drag = null;
      velocityDrag = null;
      marqueeRect = null;
      // The same identity midi.js uses: beat and duration rounded to 0.1 ms, so a round trip through
      // the saved file does not drop a highlighted note while it is still the same note.
      const key = (note) => [Math.round(note.beat * 1e4), Math.round(note.dur * 1e4), note.pitch, note.vel, note.ch, note.track].join('|');
      const wanted = new Map();
      for (const note of model.notes) if (model.selected.has(note)) wanted.set(key(note), (wanted.get(key(note)) || 0) + 1);
      model.notes = notes.map((note) => ({ ...note }));
      model.selected = new Set();
      for (const note of model.notes) {
        const left = wanted.get(key(note)) || 0;
        if (!left) continue;
        wanted.set(key(note), left - 1);
        model.selected.add(note);
      }
      model.past = [];
      droppedSteps = 0;
      model.future = [];
      clampScroll();
      notifySelection();
      draw();
    },
    setEditable(value) {
      if (!value) {
        endDrag();
        endVelocity();
      }
      model.editable = Boolean(value);
      draw();
    },
    setSnap(value) {
      model.snap = value;
    },
    setTool(value) {
      model.tool = value;
      draw();
    },
    setPlayhead(seconds) {
      model.playhead = seconds;
      if (seconds === null) {
        playheadEl.hidden = true;
        return;
      }
      placePlayhead();
    },
    setZoom(value, anchorBeat, anchorFraction) {
      return setZoom(value, anchorBeat, anchorFraction);
    },
    setScroll(beat) {
      return setScroll(beat);
    },
    getZoom() {
      const g = geometry();
      return { zoom: model.zoom, scrollBeat: model.scrollBeat, pxPerBeat: g.pxPerBeat, visibleBeats: g.visibleBeats };
    },
    // The song's length in beats; what is on screen stays where it is.
    setSpan(totalBeats) {
      if (totalBeats === model.totalBeats) return;
      const view = { zoom: model.zoom, visibleBeats: visibleBeats(), scrollBeat: model.scrollBeat };
      model.totalBeats = totalBeats;
      api.setView(view);
    },
    // Puts back a view read with getZoom, also after the notes or the length changed. Fit stays Fit.
    setView(view) {
      model.zoom = view.zoom <= MIN_ZOOM ? MIN_ZOOM : clamp(model.totalBeats / view.visibleBeats, MIN_ZOOM, MAX_ZOOM);
      model.scrollBeat = view.scrollBeat;
      draw();
    },
    getSelected() {
      return selectedNotes().map((note) => ({ ...note }));
    },
    selectAll() {
      model.selected = new Set(model.notes);
      notifySelection();
      draw();
    },
    // Highlights exactly these notes (position, length, pitch, velocity, channel, MIDI track), or none if any is missing.
    selectExactly(list) {
      const pool = [...model.notes];
      const picked = [];
      for (const want of list) {
        const i = pool.findIndex((n) => Math.abs(n.beat - want.beat) < 1e-6 && Math.abs(n.dur - want.dur) < 1e-6 && n.pitch === want.pitch && n.vel === want.vel
          && (n.ch ?? 0) === (want.ch ?? 0) && (n.track ?? 0) === (want.track ?? 0));
        if (i < 0) return false;
        picked.push(pool.splice(i, 1)[0]);
      }
      setSelection(picked);
      draw();
      return true;
    },
    drop(list) {
      model.dropped = list.map((note) => ({ ...note }));
    },
    dropped() {
      return model.dropped.map((note) => ({ ...note }));
    },
    clearSelection() {
      model.dropped = [];
      model.selected = new Set();
      notifySelection();
      draw();
    },
    isBusy() {
      return Boolean(drag || velocityDrag);
    },
    // Highlights exactly these notes (beat and duration rounded to 0.1 ms, as the review keeps them),
    // or none when any one is missing. A restored view uses this when Studio has no selectExactly.
    selectNotes(list) {
      if (!Array.isArray(list) || !list.length) {
        model.selected = new Set();
        notifySelection();
        draw();
        return true;
      }
      const key = (note) => [Math.round((note.beat || 0) * 1e4), Math.round((note.dur || 0) * 1e4), note.pitch, note.vel ?? 0, note.ch ?? 0, note.track ?? 0].join('|');
      const pool = new Map();
      for (const note of model.notes) {
        const id = key(note);
        const bucket = pool.get(id);
        if (bucket) bucket.push(note);
        else pool.set(id, [note]);
      }
      const picked = [];
      for (const want of list) {
        const bucket = pool.get(key(want));
        if (!bucket?.length) {
          model.selected = new Set();
          notifySelection();
          draw();
          return false;
        }
        picked.push(bucket.shift());
      }
      model.selected = new Set(picked);
      notifySelection();
      draw();
      return true;
    },
    copySelection() {
      return copySelection();
    },
    paste() {
      if (!model.editable) return 0;
      return pasteClipboard();
    },
    duplicateSelection() {
      if (!model.editable) return 0;
      return duplicateSelection();
    },
    getNotes() {
      return model.notes.map((note) => ({ ...note }));
    },
    // What Undo and Redo hold, to be given back when the roll shows these notes again.
    keepHistory() {
      return { notes: snapshot(), past: model.past.slice(), future: model.future.slice(), dropped: droppedSteps };
    },
    restoreHistory(held) {
      const key = (note) => [Math.round(note.beat * 1e4), Math.round(note.dur * 1e4), note.pitch, note.vel, note.ch, note.track].join('|');
      const all = (notes) => notes.map(key).sort().join(' ');
      if (all(JSON.parse(held.notes)) !== all(model.notes)) return false;
      model.past = held.past.slice();
      model.future = held.future.slice();
      droppedSteps = held.dropped;
      return true;
    },
    history() {
      return { steps: model.past.length, dropped: droppedSteps, bytes: historyBytes(), maxSteps: MAX_HISTORY_STEPS, maxBytes: MAX_HISTORY_BYTES };
    },
    undo() {
      if (!model.editable || !model.past.length) return false;
      model.future.push(snapshot());
      model.notes = JSON.parse(model.past.pop());
      model.selected = new Set();
      notifySelection();
      draw();
      onCommit(model.notes);
      return true;
    },
    redo() {
      if (!model.editable || !model.future.length) return false;
      pushPast(snapshot());
      model.notes = JSON.parse(model.future.pop());
      model.selected = new Set();
      notifySelection();
      draw();
      onCommit(model.notes);
      return true;
    },
    deleteSelected() {
      if (model.editable) removeNotes(selectedNotes());
    },
    draw,
  };
  return api;
}
