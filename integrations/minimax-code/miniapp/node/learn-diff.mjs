// Learn Mode reads what an agent action changed from the files themselves, so an explanation never depends on a caller describing its own edit.

const round = (value) => Math.round(value * 1e6) / 1e6;

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

export const same = (a, b) => canonical(a) === canonical(b);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function diffSong(before, after, { limit = 200 } = {}) {
  if (!isObject(before) || !isObject(after)) return [];
  const changes = [];
  const walk = (a, b, path) => {
    if (isObject(a) && isObject(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        // The file format number moves with a change that needs it; it is not a change of its own.
        if (path.length || key !== 'schema_version') walk(a[key], b[key], [...path, key]);
      }
      return;
    }
    if (!same(a, b)) changes.push({ path, before: a, after: b });
  };
  walk(before, after, []);
  if (changes.length <= limit) return changes;
  return [...changes.slice(0, limit), { path: [], truncated: changes.length - limit }];
}

function readVarLen(bytes, at, end) {
  let value = 0;
  for (let i = 0; i < 4; i++) {
    if (at >= end) return null;
    const byte = bytes[at++];
    value = (value << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) return { value, at };
  }
  return null;
}

const text = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
const u32 = (bytes, at) => ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];

export function readMidiNotes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  if (bytes.length < 14 || text(bytes, 0) !== 'MThd') return null;
  const headerLength = u32(bytes, 4);
  const tracks = (bytes[10] << 8) | bytes[11];
  const division = (bytes[12] << 8) | bytes[13];
  if (headerLength < 6 || division & 0x8000 || division === 0) return null;
  const notes = [];
  let at = 8 + headerLength;
  for (let t = 0; t < tracks; t++) {
    if (at + 8 > bytes.length || text(bytes, at) !== 'MTrk') return null;
    const end = at + 8 + u32(bytes, at + 4);
    if (end > bytes.length) return null;
    at += 8;
    let tick = 0;
    let status = 0;
    const open = new Map();
    while (at < end) {
      const delta = readVarLen(bytes, at, end);
      if (!delta) return null;
      tick += delta.value;
      at = delta.at;
      if (at >= end) return null;
      let byte = bytes[at];
      if (byte === 0xff) {
        const length = readVarLen(bytes, at + 2, end);
        if (!length) return null;
        at = length.at + length.value;
        continue;
      }
      if (byte === 0xf0 || byte === 0xf7) {
        const length = readVarLen(bytes, at + 1, end);
        if (!length) return null;
        at = length.at + length.value;
        continue;
      }
      if (byte & 0x80) {
        status = byte;
        at += 1;
      } else if (!status) return null;
      const kind = status & 0xf0;
      const size = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
      if (at + size > end) return null;
      const pitch = bytes[at];
      const velocity = bytes[at + 1];
      at += size;
      const key = (status & 0x0f) * 128 + pitch;
      if (kind === 0x90 && velocity > 0) {
        if (!open.has(key)) open.set(key, []);
        open.get(key).push({ tick, vel: velocity });
      } else if (kind === 0x80 || (kind === 0x90 && velocity === 0)) {
        const start = open.get(key)?.shift();
        if (start) notes.push({ beat: round(start.tick / division), dur: round((tick - start.tick) / division), pitch, vel: start.vel });
      }
    }
    at = end;
  }
  return notes.sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
}

function writeVarLen(value) {
  const out = [value & 0x7f];
  for (let rest = value >> 7; rest > 0; rest >>= 7) out.unshift((rest & 0x7f) | 0x80);
  return out;
}

export function encodeMidiForTest(notes, division = 480) {
  const events = [];
  for (const note of notes) {
    events.push({ tick: Math.round(note.beat * division), bytes: [0x90, note.pitch, note.vel], order: 1 });
    events.push({ tick: Math.round((note.beat + note.dur) * division), bytes: [0x80, note.pitch, 0], order: 0 });
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body = [];
  let last = 0;
  for (const event of events) {
    body.push(...writeVarLen(event.tick - last), ...event.bytes);
    last = event.tick;
  }
  body.push(0, 0xff, 0x2f, 0);
  const length = [body.length >>> 24, (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff];
  return Uint8Array.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, division >> 8, division & 0xff, 0x4d, 0x54, 0x72, 0x6b, ...length, ...body]);
}

const noteKey = (note, fields) => fields.map((field) => round(note[field])).join('|');

function pair(before, after, fields) {
  const pairs = [];
  const pool = new Map();
  for (const note of after) {
    const key = noteKey(note, fields);
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push(note);
  }
  const rest = [];
  for (const note of before) {
    const match = pool.get(noteKey(note, fields))?.shift();
    if (match) pairs.push({ before: note, after: match });
    else rest.push(note);
  }
  const used = new Set(pairs.map((item) => item.after));
  return { pairs, before: rest, after: after.filter((note) => !used.has(note)) };
}

export function diffNotes(before, after) {
  const exact = pair(before || [], after || [], ['beat', 'dur', 'pitch', 'vel']);
  const velocity = pair(exact.before, exact.after, ['beat', 'dur', 'pitch']);
  const resized = pair(velocity.before, velocity.after, ['beat', 'pitch']);
  const transposed = pair(resized.before, resized.after, ['beat', 'dur']);
  const moved = pair(transposed.before, transposed.after, ['pitch', 'dur']);
  const result = {
    unchanged: exact.pairs.length,
    added: moved.after,
    removed: moved.before,
    moved: moved.pairs,
    transposed: transposed.pairs,
    velocity: velocity.pairs,
    resized: resized.pairs,
    beforeCount: (before || []).length,
    afterCount: (after || []).length,
  };
  const touched = [...result.added, ...result.removed];
  for (const key of ['moved', 'transposed', 'velocity', 'resized']) for (const item of result[key]) touched.push(item.before, item.after);
  result.span = touched.length
    ? {
        firstBeat: Math.min(...touched.map((note) => note.beat)),
        lastBeat: round(Math.max(...touched.map((note) => note.beat + note.dur))),
        low: Math.min(...touched.map((note) => note.pitch)),
        high: Math.max(...touched.map((note) => note.pitch)),
      }
    : null;
  return result;
}
