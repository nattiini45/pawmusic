// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/studio-editing.browser.mjs
// Editing while the song plays, with real input and Live's recorded output: a dragged note lands where the
// pointer lets go; an agent's change to the key, the length, the loop or the tempo does not stop the song
// or move the roll; Play pressed while such a change is read plays; a rebuilt Mixer is let go; and a song
// opens and plays before its waveforms are drawn. Every check runs with the page left open and again after
// the page is opened anew.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sleep, studioPage } from './_studio-page.mjs';

const failures = [];
const report = {};
const only = process.argv[2];
const rounds = ['page left open', 'opened again'];
const note = (beat, dur, pitch, vel = 90) => ({ beat, dur, pitch, vel, ch: 0, track: 0 });
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const check = async (name, body) => {
  try {
    await body();
    console.log('ok ' + name);
  } catch (error) {
    failures.push(name + ': ' + error.message.split('\n')[0]);
    console.log('FAIL ' + failures.at(-1));
  }
};
const scenario = async (label, options, body) => {
  if (only && !label.includes(only)) return;
  const page = await studioPage(options);
  try {
    await body(page);
    await check(label + ': no page errors', async () => assert.deepEqual(page.errors, []));
  } catch (error) {
    failures.push(label + ': ' + error.message.split('\n')[0]);
    console.log('FAIL ' + failures.at(-1));
  } finally {
    await page.close();
  }
};

const PARTS = {
  'bass line': [36, 38, 40, 41],
  'one octave': [60, 64, 67, 72],
  'seventeen semitones': [55, 60, 67, 72],
  'three octaves': [36, 48, 60, 72],
  'drum range': [36, 38, 42, 51],
};
// [what, which note from the start, rows up, or a place past an edge of the roll]
const DRAGS = [['top note up', 3, 1], ['top note down', 3, -1], ['bottom note down', 0, -1], ['bottom note up', 0, 1],
  ['middle note up five', 1, 5], ['top note past the top edge', 3, 'above'], ['bottom note past the bottom edge', 0, 'below']];

await scenario('note drag', { name: 'drags', bars: 4,
  tracks: Object.values(PARTS).map((pitches, k) => ({ id: 't' + k, engine: synth('pluck'), notes: pitches.map((pitch, i) => note(i * 4, 3, pitch)) })) },
async (page) => {
  await page.render();
  await page.open();
  const { run } = page;
  const roll = (code) => run("import('/midi.js').then(async (m) => { const { roll } = m; " + code + ' })');
  const saved = async (track) => {
    await roll('await m.flushSave();');
    const data = (await page.get('/api/midi?id=demo&track=' + track + '&fresh=1')).data;
    return data.to_json.notes.sort((a, b) => a.start_beat - b.start_beat).map((n) => n.pitch);
  };
  let worst = 0;
  const drag = async (track, index, rows) => {
    await roll("if (m.roll.getNotes().length === 0 || (await import('/state.js')).state.midiTrack !== '" + track + "') await m.loadMidi('" + track + "'); roll.setEditable(true);");
    await run("document.querySelector('#roll').scrollIntoView({ block: 'center' })");
    const at = await roll(`const c = document.querySelector('#roll').getBoundingClientRect(); const notes = [...roll.getNotes()].sort((a, b) => a.beat - b.beat);
      const p = notes.map((n) => n.pitch); let low = Math.min(...p) - 3, high = Math.max(...p) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
      const row = c.height / (high - low + 1); const n = notes[${index}]; return { from: n.pitch, x: c.x + (n.beat + 1.5) / 16 * c.width, y: c.y + (high - n.pitch + 0.5) * row, row, top: c.top, bottom: c.bottom };`);
    const to = rows === 'above' ? at.top - 1.5 * at.row : rows === 'below' ? at.bottom + 1.5 * at.row : at.y - rows * at.row;
    const want = Math.max(0, Math.min(127, at.from + Math.floor((at.y - at.top) / at.row) - Math.floor((to - at.top) / at.row)));
    await page.mouse('mouseMoved', at.x, at.y);
    await page.mouse('mousePressed', at.x, at.y);
    // A hand that trembles sideways by a pixel while it holds still.
    for (let i = 0; i < 15; i += 1) await page.mouse('mouseMoved', at.x + (i % 2), to, 1);
    await page.mouse('mouseReleased', at.x, to);
    const shown = (await roll("return [...roll.getNotes()].sort((a, b) => a.beat - b.beat)"))[index].pitch;
    const file = (await saved(track))[index];
    worst = Math.max(worst, Math.abs(file - want), Math.abs(shown - want));
    return { want, shown, file, from: at.from };
  };
  for (const round of rounds) {
    if (round === 'opened again') await page.open();
    const wrong = [];
    let k = 0;
    for (const part of Object.keys(PARTS)) {
      for (const [what, index, rows] of DRAGS) {
        const got = await drag('t' + k, index, rows);
        if (got.file !== got.want || got.shown !== got.want) wrong.push(part + ', ' + what + ': ' + got.from + ' wanted ' + got.want + ' got ' + got.file);
        await roll('roll.undo(); await m.flushSave();');
        await sleep(100);
      }
      k += 1;
    }
    await check('note drag, ' + round + ': ' + Object.keys(PARTS).length * DRAGS.length + ' drags end where the pointer lets go', async () => assert.deepEqual(wrong, [], wrong.length + ' wrong: ' + wrong.slice(0, 4).join('; ')));
  }
  const last = await drag('t0', 3, 2);
  await page.open();
  await check('note drag: the dragged note is there after opening again', async () => assert.equal((await saved('t0'))[3], last.want));
  report['worst drag, semitones off'] = worst;
});

// Sustained chords over every bar: the song never falls silent by itself.
const pad = (id, pitch, engine = 'sine') => ({ id, engine: synth(engine), gain_db: -12, notes: Array.from({ length: 16 }, (_, bar) => note(bar * 4, 4, pitch)) });

await scenario('agent change while playing', { name: 'agent', bars: 16, tracks: [pad('a', 57), pad('b', 64), pad('c', 69), pad('d', 52, 'triangle')] },
async (page) => {
  await page.render();
  await page.open();
  const { run, until } = page;
  const view = () => run("import('/midi.js').then(({ roll }) => { const z = roll.getZoom(); return [Math.round(z.visibleBeats * 100) / 100, Math.round(z.scrollBeat * 100) / 100]; })");
  const running = "import('/live.js').then(({ live }) => live.running && !live.priming)";
  const playing = async () => {
    await run("import('/playback.js').then((p) => { p.pause(); p.seek(0); })");
    await until("!document.querySelector('#play').disabled");
    await run("import('/playback.js').then((p) => { void p.playFrom(2); })");
    await until(running);
    await sleep(500);
  };
  let keys = 0;
  const CHANGES = [
    ['the key', { key: ['D', 'E', 'F', 'G'] }, (v) => "state.song.song.key === '" + v + "'"],
    ['the length', { bars: [20, 16, 24, 16] }, (v) => 'state.song.song.bars === ' + v],
    ['the loop', { loop: [{ enabled: true, start_bar: 0, end_bar: 8 }, { enabled: false, start_bar: 0, end_bar: 8 }, { enabled: true, start_bar: 0, end_bar: 12 }, { enabled: false, start_bar: 0, end_bar: 12 }] }, (v) => 'state.song.song.loop.enabled === ' + v.enabled],
    ['the tempo', { bpm: [121, 120, 122, 120] }, (v) => 'state.song.song.bpm === ' + v],
  ];
  const gaps = {};
  for (const round of rounds) {
    if (round === 'opened again') await page.open();
    for (const [what, patch, seen] of CHANGES) {
      await check('agent changes ' + what + ', ' + round + ': the song plays on and the roll stays', async () => {
        const [field, values] = Object.entries(patch)[0];
        const value = values[(keys += 1, rounds.indexOf(round) * 2)];
        await playing();
        await run("import('/midi.js').then(({ roll }) => { roll.setZoom(4); roll.setScroll(20); })");
        const before = await view();
        await run('window.__tap.start()');
        await sleep(200);
        await page.agent('/api/song/set', { [field]: value });
        await until("import('/state.js').then(({ state }) => Boolean(state.song) && " + seen(value) + ')');
        await sleep(2500);
        const heard = await run('window.__tap.report()');
        gaps[what] = Math.max(gaps[what] || 0, heard.gap);
        assert.ok(await run(running), 'Live stopped');
        assert.ok(heard.loud > 1, 'nothing was heard');
        assert.ok(heard.gap < 0.1, 'silent for ' + heard.gap.toFixed(2) + ' s');
        assert.deepEqual(await view(), before, 'the roll moved (beats on screen, first beat)');
      });
    }
    const gone = rounds.indexOf(round) ? 'c' : 'd';
    await check('agent removes a track, ' + round + ': the song plays on without it', async () => {
      await playing();
      await page.agent('/api/track/remove', { track: gone });
      await until("import('/state.js').then(({ state }) => Boolean(state.song) && !state.song.song.tracks." + gone + ')');
      await sleep(2500);
      assert.ok(await run(running), 'Live stopped');
      assert.ok(!(await run("import('/live.js').then(({ live }) => live.voices.filter((voice) => !voice.ending).map((voice) => voice.id))")).includes(gone), 'the removed track still has a voice');
    });
  }
  report['longest silence per agent change, s'] = Object.fromEntries(Object.entries(gaps).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));

  // Play pressed while the page still reads the change: the request for the song is held back.
  const waits = [];
  const PRESSES = [['the Play button', () => page.click('#play')], ['the Space key', async () => { await run('document.activeElement?.blur()'); await page.key(' ', 'Space', 32); }]];
  let tempo = 120;
  for (const round of rounds) {
    if (round === 'opened again') await page.open();
    for (const [what, patch] of [['the key', () => ({ key: 'A' + (tempo % 2 ? '' : 'm') })], ['the tempo', () => ({ bpm: (tempo += 1) })]]) {
      for (const [how, press] of PRESSES) {
        await check(how + ' while ' + what + ' is read, ' + round + ': the song plays', async () => {
          await run("import('/playback.js').then((p) => { p.pause(); p.seek(0); })");
          await until("!document.querySelector('#play').disabled");
          await page.hold('/api/song?', 2000);
          try {
            const asked = page.requests.length;
            await page.agent('/api/song/set', patch());
            for (let i = 0; !page.requests.slice(asked).some((url) => url.startsWith('/api/song?')); i += 1) {
              assert.ok(i < 400, 'the page did not read the change');
              await sleep(25);
            }
            const pressed = Date.now();
            await press();
            await until(running, 8000);
            await sleep(2600);
            waits.push(Date.now() - pressed - 2600);
            assert.ok(await run(running), 'the song stopped again');
            await run('window.__tap.start()');
            await sleep(600);
            assert.ok((await run('window.__tap.report()')).loud > 0.2, 'no sound');
          } finally {
            await page.release();
          }
        });
      }
    }
  }
  report['longest wait from Play to sound while a change was read, ms (the read was held 2000)'] = Math.max(0, ...waits);
  report['worst frame, agent changes, ms'] = Math.round(await run('window.__frames.worst'));
});

await scenario('rebuilt Mixer', { name: 'mixer', bars: 4, tracks: Array.from({ length: 8 }, (_, i) => ({ id: 't' + i, engine: synth('saw'), notes: [note(0, 2, 48 + i)] })) },
async (page) => {
  await page.render();
  await page.open();
  const { run, until, cdp } = page;
  const nodes = async () => {
    await cdp('HeapProfiler.collectGarbage');
    await cdp('HeapProfiler.collectGarbage');
    return (await cdp('Memory.getDOMCounters')).nodes;
  };
  for (const round of rounds) {
    if (round === 'opened again') await page.open();
    await page.click('#view-mixer');
    await until("document.querySelector('.tog.mute[title=\"Mute t1\"]')");
    await sleep(500);
    const mute = async () => {
      await page.click('.tog.mute[title="Mute t1"]');
      await sleep(60);
    };
    for (let i = 0; i < 4; i += 1) await mute();
    await sleep(800);
    const from = await nodes();
    for (let i = 0; i < 30; i += 1) await mute();
    await sleep(800);
    const to = await nodes();
    report['page nodes after 30 mutes, ' + round] = from + ' -> ' + to;
    await check('rebuilt Mixer, ' + round + ': 30 mutes leave no old panels behind', async () => assert.ok(to - from < 3000, 'nodes grew from ' + from + ' to ' + to));
  }
});

const MANY = Array.from({ length: 24 }, (_, i) => ({ id: 't' + String(i).padStart(2, '0'), engine: synth('sine'), gain_db: -20, notes: [note(0, 8, 45 + i)] }));

await scenario('waveforms', { name: 'waves', bars: 4, tracks: MANY }, async (page) => {
  await page.render();
  const { run, until } = page;
  const drawn = "import('/state.js').then(({ state, lanes }) => lanes().filter((lane) => state.peaks.get(lane.key)).length)";
  const asked = () => page.requests.filter((url) => url.startsWith('/api/peaks?')).map((url) => new URLSearchParams(url.slice(11)).get('name'));
  for (const round of rounds) {
    // Every waveform takes 700 ms to arrive.
    await page.hold('/api/peaks', 700);
    page.requests.length = 0;
    const started = Date.now();
    await page.open();
    const loaded = Date.now() - started;
    await check('waveforms, ' + round + ': the song opens before they are drawn', async () => assert.ok(await run(drawn) <= 1 && loaded < 5000, (await run(drawn)) + ' were in when Studio said Loaded, after ' + loaded + ' ms'));
    await check('waveforms, ' + round + ': it plays before they are drawn', async () => {
      const pressed = Date.now();
      await page.click('#play');
      await until("import('/live.js').then(({ live }) => live.running && !live.priming)", 10000);
      report['open and Play with waveforms held back, ' + round + ', ms'] = [loaded, Date.now() - pressed];
      await run('window.__tap.start()');
      await sleep(500);
      assert.ok((await run('window.__tap.report()')).loud > 0.2, 'no sound');
      assert.ok(await run(drawn) < 8, 'the waveforms were already in');
      await run("import('/playback.js').then((p) => p.pause())");
    });
    await check('waveforms, ' + round + ': the lanes on screen come first', async () => {
      await run("window.scrollTo(0, 0); document.querySelector('#timeline .lane[data-key=\"track:t23\"]').scrollIntoView({ block: 'end' })");
      const before = asked().length;
      const visible = await run("[...document.querySelectorAll('#timeline .lane[data-key]')].filter((row) => { const b = row.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; }).map((row) => row.dataset.key.replace('track:', ''))");
      await sleep(2300);
      const next = asked().slice(before, before + 2);
      assert.ok(next.length === 2 && next.every((name) => visible.includes(name) || name.startsWith('master')), 'on screen ' + visible.join(' ') + ', asked for ' + next.join(' '));
    });
    await page.release();
    await check('waveforms, ' + round + ': they all come in afterwards', async () => {
      await until(drawn + ".then((n) => n === 25)", 30000);
      await until("[...document.querySelectorAll('#timeline .lane[data-key] canvas')].every((canvas) => canvas.style.backgroundImage.startsWith('url('))", 10000);
    });
  }
});

// What can wait does while Play starts: waveforms, prints of tracks that already sound and the reread of the note files.
await scenario('play first', { name: 'first', bars: 4, tracks: MANY }, async (page) => {
  await page.render();
  const { run, until } = page;
  const drawn = "import('/state.js').then(({ state, lanes }) => lanes().filter((lane) => state.peaks.get(lane.key)).length)";
  const WAITS = { waveforms: '/api/peaks?', prints: '/api/live/print?', 'note files': '/api/midi?' };
  for (const round of rounds) {
    await page.hold('/api/peaks', 300);
    await page.hold('/api/live/print', 300);
    // Play takes long enough for the next look at the journal to fall inside it.
    await page.hold('/api/audio?', 4000);
    page.requests.length = 0;
    await page.open();
    await check('play first, ' + round + ': a song just opened is not printed again at once', async () => {
      await sleep(700);
      assert.equal(page.requests.filter((url) => url.startsWith('/api/live/print?')).length, 0);
    });
    await check('play first, ' + round + ': other reading waits until it sounds', async () => {
      await run("import('/live.js').then(({ live }) => { window.__begun = []; const send = window.fetch; window.fetch = (url, ...rest) => { if (!live.running) window.__begun.push(String(url)); return send(url, ...rest); }; return true; })");
      await page.click('#play');
      await until("import('/live.js').then(({ live }) => live.running && !live.priming)", 30000);
      const asked = await run('window.__begun');
      const begun = Object.entries(WAITS).map(([what, path]) => [what, asked.filter((url) => url.startsWith(path)).length]);
      report['begun while Play was starting, ' + round] = Object.fromEntries(begun);
      // One may leave between the watch and the click.
      assert.deepEqual(begun.filter(([, count]) => count > 1), []);
    });
    await check('play first, ' + round + ': the waveforms go on afterwards', async () => {
      await page.release();
      await until(drawn + '.then((n) => n === 25)', 40000);
    });
    await run("import('/playback.js').then((p) => p.pause())");
  }
});

// The song's own timeline. LOUD: how much of a recording is above silence, in seconds.
const run4 = (pitch, from, to) => Array.from({ length: to - from }, (_, i) => note(from + i, 0.9, pitch + (i % 5), 110));
const LIVE = "import('/live.js').then(({ live }) => live.running && !live.priming)";
const listen = async (page, from, ms = 800) => {
  await page.run("import('/playback.js').then((p) => { p.pause(); p.seek(" + from + "); void p.playFrom(" + from + '); })');
  await page.until(LIVE, 20000);
  await sleep(300);
  await page.run('window.__tap.start()');
  await sleep(ms);
  const heard = await page.run('window.__tap.report()');
  await page.run("import('/playback.js').then((p) => p.pause())");
  return heard.loud;
};
const at = (page) => page.run("import('/playback.js').then((p) => p.position())");

await scenario('new song', { name: 'fresh', bars: 4, tracks: [{ id: 'keys', engine: synth('saw'), gain_db: -10, notes: run4(60, 0, 16) }] }, async (page) => {
  for (const round of rounds) {
    await page.open();
    await check('new song, ' + round + ': it plays without a render', async () => {
      await page.until("!document.querySelector('#play').disabled", 5000);
      const pressed = Date.now();
      await page.click('#play');
      await page.until(LIVE, 10000);
      await page.run('window.__tap.start()');
      await page.until('window.__tap.report().loud > 0.3', 15000);
      report['Play to sound in a song never rendered, ' + round + ', ms'] = Date.now() - pressed;
      await page.run("import('/playback.js').then((p) => p.pause())");
    });
  }
});

await scenario('longer song', { name: 'longer', bars: 4, tracks: [{ id: 'keys', engine: synth('saw'), gain_db: -10, notes: run4(60, 0, 8) }, { id: 'pad', engine: synth('sine'), gain_db: -60, notes: [note(0, 16, 40)] }] }, async (page) => {
  await page.render();
  await page.open();
  const midi = async (track, notes) => {
    const data = (await page.get('/api/midi?id=demo&track=' + track + '&fresh=1')).data;
    await page.agent('/api/midi', { track, notes, cc: data.to_json.cc, wheel: data.to_json.wheel, ticks_per_beat: data.to_json.ticks_per_beat, base: data.file_sha, beforeNotes: data.to_json.notes.length });
  };
  // 4 bars at 120 BPM, rendered with bars 3 and 4 empty; then an agent writes there.
  await midi('keys', run4(60, 0, 16));
  for (const round of rounds) {
    await page.open();
    await check('notes saved after the last render, ' + round + ': they sound', async () => {
      await sleep(1500);
      const loud = await listen(page, 5);
      assert.ok(loud > 0.3, 'loud for ' + loud.toFixed(2) + ' s of 0.8 at 5 s');
    });
  }
  await page.agent('/api/song/set', { bars: 8 });
  await midi('keys', run4(60, 0, 32));
  for (const round of rounds) {
    if (round === 'opened again') await page.open();
    await page.until("import('/state.js').then(({ state }) => state.song?.song.bars === 8)", 30000);
    await check('song made longer, ' + round + ': it plays past the old end to the new one', async () => {
      await sleep(2000);
      const loud = await listen(page, 12);
      assert.ok(loud > 0.3, 'loud for ' + loud.toFixed(2) + ' s of 0.8 at 12 s; ' + await page.run("Promise.all([import('/live.js'), import('/state.js')]).then(([{ live }, { state }]) => JSON.stringify({ files: [...live.buffers].map(([k, v]) => k + ' ' + v.duration.toFixed(1)), raw: Object.values(state.raw.tracks).map((t) => t.raw), status: document.querySelector('#status').textContent }))"));
      await page.run("import('/playback.js').then((p) => { void p.playFrom(15); })");
      await page.until(LIVE, 10000);
      let ran = 0;
      for (const started = Date.now(); Date.now() - started < 20000;) {
        if (await page.run("document.querySelector('#play').textContent.trim() === 'Play'")) break;
        ran = Math.max(ran, await at(page));
        await sleep(40);
      }
      assert.ok(await at(page) < 0.1, 'it did not rewind at the end');
      assert.ok(ran > 17.8 && ran < 18.3, 'it ran to ' + ran.toFixed(2) + ' s');
      report['song of 16 s + 2 s tail ran to, ' + round + ', s'] = Math.round(ran * 100) / 100;
    });
    await check('song made longer, ' + round + ': the arrangement can be clicked at bar 7', async () => {
      const lane = await page.box('#timeline .lane[data-key="track:keys"] .lane-body');
      const want = 12;
      await page.mouse('mouseMoved', lane.x + (want / 18) * lane.w, lane.cy);
      await page.mouse('mousePressed', lane.x + (want / 18) * lane.w, lane.cy);
      await page.mouse('mouseReleased', lane.x + (want / 18) * lane.w, lane.cy);
      const got = await at(page);
      assert.ok(Math.abs(got - want) < 0.1, 'clicked at ' + want + ' s, went to ' + got.toFixed(2));
    });
    await check('automation point, ' + round + ': it is saved at the bar where it was clicked', async () => {
      await page.agent('/api/track/automation', { track: 'keys', automation: { gain_db: [[0, -12], [8, -12]] } });
      await page.until("document.querySelector('#timeline .auto-lane[data-track=\"keys\"] .auto-canvas')", 20000);
      await sleep(1500);
      const lane = await page.box('#timeline .auto-lane[data-track="keys"] .auto-canvas');
      // Bar 5 starts 8 s into a song of 8 bars at 120 BPM with its 2 s tail: 18 s across the lane.
      const x = lane.x + (8 / 18) * lane.w;
      const y = lane.y + lane.h * 0.3;
      await page.mouse('mouseMoved', x, y);
      await page.mouse('mousePressed', x, y);
      await page.mouse('mouseReleased', x, y);
      let points = [];
      for (let i = 0; i < 50 && points.length < 3; i += 1) {
        await sleep(100);
        points = (await page.get('/api/song?id=demo&fresh=1')).data.song.tracks.keys.automation.gain_db.map((point) => point[0]);
      }
      const added = points.filter((bar) => bar !== 0 && bar !== 8);
      assert.equal(added.length, 1, 'points at ' + points.join(' '));
      report['automation point clicked at bar 4 (from 0) saved at, ' + round] = added[0];
      assert.ok(Math.abs(added[0] - 4) < 0.13, 'saved at bar ' + added[0]);
    });
  }
});

await scenario('cannot be played', { name: 'broken', bars: 4, tracks: [{ id: 'keys', engine: synth('saw'), gain_db: -10, notes: run4(60, 0, 16) }, { id: 'lost', engine: { type: 'sfz', path: 'instruments/nothing-here.sfz' }, notes: run4(48, 0, 4) }] }, async (page) => {
  for (const round of rounds) {
    await page.open();
    await check('a track that cannot be played, ' + round + ': Studio says so in one line and plays the rest', async () => {
      await page.until("document.querySelector('#status').textContent.startsWith('Not heard as it is now: lost is silent')", 20000);
      const loud = await listen(page, 1);
      assert.ok(loud > 0.3, 'the other track was not heard');
    });
  }
});

// Automatic levels: eight tracks through built-in tools, the second one's compressor keyed from the first, a
// reverb return and the mix in the sound core.
const comp = (threshold, key) => ({ fx: 'paw:comp', id: 'c', params: { threshold_db: threshold, ratio: 3 }, ...(key ? { key: { track: key } } : {}) });
const LEVELLED = Array.from({ length: 8 }, (_, i) => ({ id: 't' + i, engine: synth('saw'), gain_db: -18, notes: run4(48 + 3 * i, 0, 64), sends: i < 2 ? { hall: -12 } : {}, fx: [comp(-26, i === 1 ? 't0' : null)] }));
const returns = async (dir) => {
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.returns = { hall: { chain: [{ fx: 'paw:reverb', id: 'r' }], gain_db: -9 } };
  song.master = { ...song.master, mix: 'core' };
  await writeFile(file, JSON.stringify(song, null, 2));
};

await scenario('automatic levels', { name: 'levels', bars: 16, tracks: LEVELLED, prepare: returns }, async (page) => {
  await page.render();
  const { run, until } = page;
  const measured = "import('/live.js').then(({ live }) => Boolean(live.core?.known) && !live.core.worker && live.core.levelsFrom !== null && JSON.stringify(live.core.known.song) === live.core.loaded)";
  // What each pass measured and when each set of values reached the sound.
  const watch = () => run(`import('/live.js').then(({ live }) => {
    window.__passes = [];
    const pass = live.core.pass.bind(live.core);
    live.core.pass = (buffers, use, only) => { const entry = { tracks: only ? [...only.ids].sort() : 'all', from: performance.now() }; window.__passes.push(entry); return pass(buffers, async (values) => { await use(values); entry.to = performance.now(); }, only); };
    return true;
  })`);
  const lanes = () => run("import('/live.js').then(({ live }) => JSON.stringify([...live.core.known.values.lanes].sort((a, b) => (a.name + a.lane).localeCompare(b.name + b.lane)).map((l) => [l.name, l.lane, l.corr, l.input, l.jumps])))");
  let threshold = -26;
  for (const round of rounds) {
    await page.open();
    await run("import('/playback.js').then((p) => { void p.playFrom(0); })");
    await until(measured, 120000);
    await watch();
    for (const [what, track, expected] of [['a compressor on one track', 't3', ['t3']], ['the source of a key', 't0', ['t0', 't1']]]) {
      await check('automatic levels, ' + round + ', ' + what + ': only what it can affect is measured, to the same values', async () => {
        await until(measured, 120000);
        await run('window.__passes.length = 0');
        threshold -= 2;
        const started = Date.now();
        await page.agent('/api/track/fx', { track, fx: [comp(threshold)] });
        await until("import('/live.js').then(({ live }) => JSON.parse(live.core.loaded).tracks." + track + '.fx[0].params.threshold_db === ' + threshold + ')', 30000);
        await until(measured, 120000);
        const took = Date.now() - started;
        const passes = await run('window.__passes.map((p) => ({ tracks: p.tracks, ms: Math.round(p.to - p.from) }))');
        assert.deepEqual(passes[0]?.tracks, expected, 'first pass over ' + JSON.stringify(passes));
        const part = await lanes();
        await run("import('/live.js').then(({ live }) => { live.core.known = null; live.core.measureKey = ''; void live.core.measure(live.buffers, live.revision, null); })");
        await until(measured, 120000);
        const whole = await run('window.__passes.at(-1)');
        assert.equal(whole.tracks, 'all');
        assert.ok(part === await lanes(), 'the values differ from a pass over the whole song');
        report['automatic levels after ' + what + ', ' + round + ', ms'] = { 'changed track heard right': passes[0].ms, 'all done, with the change seen': took, passes: passes.map((p) => (Array.isArray(p.tracks) ? p.tracks.join(' ') : p.tracks) + ': ' + p.ms), 'pass over the whole song': Math.round(whole.to - whole.from) };
      });
    }
    await check('automatic levels, ' + round + ', softer notes on a track: its correction follows the new print', async () => {
      await until(measured, 120000);
      await run("import('/live.js').then(({ live }) => { window.__stem = live.buffers.get('t2'); return true; })");
      const before = await lanes();
      const data = (await page.get('/api/midi?id=demo&track=t2&fresh=1')).data;
      const notes = run4(54, 0, 64).map((n) => ({ ...n, vel: round === rounds[0] ? 30 : 70 }));
      await page.agent('/api/midi', { track: 't2', notes, cc: data.to_json.cc, wheel: data.to_json.wheel, ticks_per_beat: data.to_json.ticks_per_beat, base: data.file_sha, beforeNotes: data.to_json.notes.length });
      await until("import('/live.js').then(({ live }) => live.buffers.get('t2') !== window.__stem)", 60000);
      await run("import('/live.js').then(({ live }) => live.refresh())");
      await until(measured, 120000);
      const part = await lanes();
      await run("import('/live.js').then(({ live }) => { live.core.known = null; live.core.measureKey = ''; void live.core.measure(live.buffers, live.revision, null); })");
      await until(measured, 120000);
      assert.ok(await lanes() !== before, 'softer notes should change the correction');
      assert.ok(part === await lanes(), 'the correction still follows the old print');
    });
    await run("import('/playback.js').then((p) => p.pause())");
  }
});

await scenario('other track and agent', { name: 'small', bars: 4, tracks: [{ id: 'a', engine: synth('pluck'), notes: run4(60, 0, 8) }, { id: 'b', engine: synth('pluck'), notes: run4(48, 0, 8) }] }, async (page) => {
  await page.render();
  const { run, until } = page;
  const pitches = () => run("import('/midi.js').then(({ roll }) => [...roll.getNotes()].sort((x, y) => x.beat - y.beat).map((n) => n.pitch).join(' '))");
  const show = (track) => run("import('/midi.js').then(async (m) => { await m.loadMidi('" + track + "'); })");
  let pan = 0;
  for (const round of rounds) {
    await page.open();
    await check('roll Undo, ' + round + ': it survives opening another track', async () => {
      await show('a');
      const before = await pitches();
      await run("import('/midi.js').then(async (m) => { m.roll.setEditable(true); const notes = m.roll.getNotes(); m.roll.selectExactly([notes[0]]); document.querySelector('#roll').focus(); })");
      await page.key('ArrowUp', 'ArrowUp', 38);
      await run("import('/midi.js').then((m) => m.flushSave())");
      const moved = await pitches();
      assert.notEqual(moved, before, 'the note did not move');
      await show('b');
      await show('a');
      assert.equal(await pitches(), moved);
      assert.ok(await run("import('/midi.js').then(({ roll }) => roll.undo())"), 'there was nothing to undo');
      assert.equal(await pitches(), before);
      await run("import('/midi.js').then((m) => m.flushSave())");
    });
    await check('an agent change, ' + round + ': it reaches the page at once', async () => {
      await sleep(1000);
      let worst = 0;
      for (let i = 0; i < 6; i += 1) {
        // Spread over the three seconds between two checks.
        await sleep(700);
        pan = (pan + 0.1) % 1;
        const value = Math.round(pan * 10) / 10 || 0.05;
        await page.agent('/api/track/update', { track: 'b', pan: value });
        const started = Date.now();
        await until("import('/state.js').then(({ state }) => state.mix.get('b')?.pan === " + value + ')', 10000);
        worst = Math.max(worst, Date.now() - started);
      }
      report['slowest agent change on screen after its save, ' + round + ', ms'] = worst;
      assert.ok(worst < 1500, 'the slowest took ' + worst + ' ms');
    });
  }
});

console.log(JSON.stringify(report, null, 1));
if (failures.length) {
  console.error('FAILED ' + failures.length + '\n' + failures.join('\n'));
  process.exit(1);
}
console.log('PASS studio editing');
process.exit(0);
