import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { actions } from '../miniapp/client/actions.mjs';
import { ACTIONS, TOOLS, barSpan, buildSteps, cleanIntent, coverage, fmtDb, fmtPan, pitchName, toolInfo } from '../miniapp/client/learn-steps.mjs';

let seq = 0;
const at = (ms) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + ms).toISOString();
const action = (over) => ({ kind: 'action', source: 'studio', surface: 'connector', songId: 'demo', args: { id: 'demo' }, readOnly: false, ...over, seq: over.seq ?? ++seq, at: over.at ?? at(seq * 100) });
const pair = (txn, over, finishedOver = {}) => [action({ txn, phase: 'started', ...over }), action({ txn, phase: 'finished', ok: true, ...over, ...finishedOver })];

test('a started and finished pair is one applied step with exact values and a labelled general explanation', () => {
  const steps = buildSteps(pair('t1', { action: 'track.update', args: { id: 'demo', track: 'keys', gain_db: -11 } }, { changes: [{ path: ['tracks', 'keys', 'gain_db'], before: -8, after: -11 }] }));
  assert.equal(steps.length, 1);
  const [step] = steps;
  assert.equal(step.outcome, 'applied');
  assert.equal(step.what, 'keys fader −8.0 dB → −11.0 dB (−3.0 dB)');
  assert.equal(step.title, 'Lowered keys by 3.0 dB');
  assert.deepEqual(step.targets, [{ kind: 'fader', track: 'keys' }]);
  assert.equal(step.why.kind, 'general');
  assert.match(step.why.text, /fader sets how loud/);
  assert.deepEqual(step.listen, { kind: 'general', text: 'Listen for keys sitting further back against the other tracks.' });
});

test('the agent’s stated intent is kept as the agent’s words', () => {
  const [step] = buildSteps(pair('t2', { action: 'track.update', intent: 'Make room for the vocal' }, { changes: [{ path: ['tracks', 'keys', 'pan'], before: 0, after: -0.3 }] }));
  assert.deepEqual(step.why, { kind: 'agent', text: 'Make room for the vocal' });
  assert.equal(step.what, 'keys pan C → L30');
});

test('failed, unchanged, read and running steps are reported honestly', () => {
  const failed = buildSteps(pair('f', { action: 'track.update', args: { track: 'nope' } }, { ok: false, error: { code: 'unknown_track', message: 'Unknown track.' } }))[0];
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.title, /^Tried: /);
  assert.match(failed.what, /refused it: Unknown track\. Nothing in the song changed\./);
  assert.equal(failed.listen, null);
  const same = buildSteps(pair('s', { action: 'track.update' }, { changes: [] }))[0];
  assert.equal(same.outcome, 'no-change');
  assert.match(same.what, /Nothing changed/);
  const read = buildSteps([action({ txn: 'r', phase: 'finished', ok: true, action: 'get.measure', readOnly: true })])[0];
  assert.equal(read.outcome, 'read');
  assert.equal(read.title, 'Read loudness measurement');
  const running = buildSteps([action({ txn: 'g', phase: 'started', action: 'track.fx' })])[0];
  assert.equal(running.outcome, 'running');
  assert.equal(running.what, 'The agent is still working on this step.', 'a running step claims no visible result yet');
});

test('duplicate and out-of-order events give the same steps as the clean stream', () => {
  seq = 100;
  const events = [
    ...pair('a', { action: 'track.update' }, { changes: [{ path: ['tracks', 'keys', 'gain_db'], before: -8, after: -9 }] }),
    ...pair('b', { action: 'track.update' }, { changes: [{ path: ['tracks', 'bass', 'gain_db'], before: -4, after: -6 }] }),
  ];
  const clean = buildSteps(events);
  const messy = buildSteps([events[3], events[1], events[0], events[1], events[2], events[3]]);
  assert.deepEqual(messy, clean);
  assert.deepEqual(clean.map((step) => step.key), ['a', 'b']);
});

test('a send change links the send to its return', () => {
  const [step] = buildSteps(pair('s1', { action: 'track.sends' }, { changes: [{ path: ['tracks', 'keys', 'sends', 'room'], before: undefined, after: -12 }] }));
  assert.deepEqual(step.targets, [{ kind: 'send', track: 'keys', bus: 'room' }, { kind: 'return', bus: 'room' }]);
  assert.deepEqual(step.links, [[0, 1]]);
  assert.equal(step.what, 'keys send to room off → −12.0 dB');
});

test('a note edit names the bars and pitches and marks a small target', () => {
  const diff = { added: [{ beat: 9, dur: 0.5, pitch: 67, vel: 100 }], removed: [], moved: [], transposed: [], velocity: [], resized: [], addedCount: 1, removedCount: 0, movedCount: 0, transposedCount: 0, velocityCount: 0, resizedCount: 0, beforeCount: 2, afterCount: 3, span: { firstBeat: 9, lastBeat: 9.5, low: 67, high: 67 } };
  const [step] = buildSteps(pair('n', { action: 'midi', args: { track: 'keys' } }, { notes: { keys: diff } }));
  assert.equal(step.what, 'keys notes · bar 3: added 1 note');
  assert.deepEqual(step.changes[0].detail, ['new G4 at 3.2']);
  assert.equal(step.changes[0].bars, 'bar 3, G4');
  assert.deepEqual(step.targets, [{ kind: 'notes', track: 'keys', beats: [9, 9.5], pitches: [67, 67], small: true }]);
});

test('an undo that reverses the previous step marks it undone', () => {
  const edit = pair('e', { action: 'track.update' }, { changes: [{ path: ['tracks', 'keys', 'gain_db'], before: -8, after: -14 }] });
  const undo = pair('u', { action: 'undo' }, { changes: [{ path: ['tracks', 'keys', 'gain_db'], before: -14, after: -8 }] });
  const steps = buildSteps([...edit, ...undo]);
  assert.equal(steps[0].undoneBy, 'u');
  assert.equal(steps[1].undoes, 'e');
  const unrelated = buildSteps([...edit, ...pair('u2', { action: 'undo' }, { changes: [{ path: ['tracks', 'bass', 'gain_db'], before: -1, after: -2 }] })]);
  assert.equal(unrelated[0].undoneBy, undefined);
  const noteDiff = (added, removed) => ({ added: [], removed: [], moved: [], transposed: [], velocity: [], resized: [], addedCount: added, removedCount: removed, movedCount: 0, transposedCount: 0, velocityCount: 0, resizedCount: 0, beforeCount: 2, afterCount: 2 + added - removed, span: { firstBeat: 0, lastBeat: 1, low: 60, high: 60 } });
  const notes = buildSteps([...pair('ne', { action: 'midi' }, { changes: [], notes: { keys: noteDiff(1, 0) } }), ...pair('nu', { action: 'undo' }, { changes: [], notes: { keys: noteDiff(0, 1) } })]);
  assert.equal(notes[0].undoneBy, 'nu');
});

test('rapid edits are grouped without losing the individual steps', () => {
  const base = 1000;
  const events = [];
  for (let i = 0; i < 4; i++) events.push(...pair('q' + i, { action: 'track.update', at: at(base * 10 + i * 400) }, { at: at(base * 10 + i * 400 + 50), changes: [{ path: ['tracks', 'keys', 'gain_db'], before: -8 - i, after: -9 - i }] }));
  events.push(...pair('late', { action: 'track.update', at: at(base * 10 + 9000) }, { changes: [{ path: ['tracks', 'keys', 'pan'], before: 0, after: 0.2 }] }));
  const steps = buildSteps(events);
  assert.equal(steps.length, 5);
  assert.deepEqual(steps.slice(0, 4).map((step) => [step.group, step.groupSize]), Array(4).fill(['q0', 4]));
  assert.equal(steps[4].group, undefined);
});

test('a render job follows the step that started it to running, partial or failed', () => {
  const started = pair('r1', { action: 'render', args: { id: 'demo', tag: 'studio' } }, { result: { job: { id: 'job-1', kind: 'render_song', status: 'running' } } });
  const running = { kind: 'job', source: 'job', txn: 'job:job-1', jobId: 'job-1', jobKind: 'render_song', jobStatus: 'running', songId: 'demo', phase: 'started', seq: ++seq, at: at(seq * 100) };
  assert.equal(buildSteps([...started, running])[0].outcome, 'running');
  const partial = { ...running, seq: ++seq, jobStatus: 'done', phase: 'finished', ok: true, result: { partial: true, tag: 'studio' } };
  const steps = buildSteps([...started, running, partial]);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].outcome, 'partial');
  const failed = { ...running, seq: ++seq, jobStatus: 'failed', phase: 'finished', ok: false, error: { code: 'render_failed', message: 'Render failed.' } };
  assert.equal(buildSteps([...started, running, failed])[0].outcome, 'failed');
});

test('an MCP studio_action and the Studio request it made are one step', () => {
  const txn = '11111111-2222-4333-8444-555555555555';
  const events = [
    ...pair(txn, { action: 'track.update', surface: 'mcp' }, { changes: [{ path: ['tracks', 'keys', 'mute'], before: false, after: true }] }),
    { kind: 'action', source: 'mcp', surface: 'mcp', txn, tool: 'studio_action', action: 'studio.action', nested: true, phase: 'finished', ok: true, songId: 'demo', seq: ++seq, at: at(seq * 100) },
  ];
  const steps = buildSteps(events);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].surface, 'mcp');
  assert.equal(steps[0].action, 'track.update');
  assert.deepEqual(steps[0].sources, ['mcp', 'studio']);
});

test('an unknown action gets an honest text-only fallback', () => {
  const [step] = buildSteps(pair('x', { action: 'unknown', route: 'POST /api/plugin/kit' }, { changes: [] }));
  assert.equal(step.family, 'unknown');
  assert.equal(step.visual, false);
  assert.equal(step.title, 'Ran POST /api/plugin/kit');
  assert.equal(step.what, 'Studio shows no visible change for this action.');
  const tool = buildSteps([{ kind: 'action', source: 'mcp', txn: 'm', tool: 'studio_kit_build', action: 'mcp.studio_kit_build', phase: 'finished', ok: true, songId: null, seq: ++seq, at: at(seq * 100) }])[0];
  assert.equal(tool.title, 'Ran studio_kit_build');
});

test('journal history before Learn Mode is shown as applied text', () => {
  const [step] = buildSteps([{ kind: 'journal', source: 'journal', backfill: true, txn: 'journal:demo:3', songId: 'demo', journalKind: 'track_add', text: 'Added MIDI track lead', phase: 'finished', ok: true, seq: ++seq, at: at(1) }]);
  assert.equal(step.outcome, 'applied');
  assert.equal(step.title, 'Added MIDI track lead');
  assert.equal(step.backfill, true);
});

test('automation, transport and master changes read as music', () => {
  const [auto] = buildSteps(pair('au', { action: 'track.automation' }, { changes: [{ path: ['tracks', 'pad', 'automation', 'gain_db'], before: [], after: [[8, -6], [12, -18]] }] }));
  assert.equal(auto.what, 'pad gain automation 0 points → 2 points');
  assert.equal(auto.changes[0].bars, 'bars 9–12', 'points at bars 8.0 and 12.0 move the level through ruler bars 9 to 12');
  assert.equal(auto.title, 'Faded pad down to −18.0 dB over bars 9–12');
  const [dip] = buildSteps(pair('dp', { action: 'track.automation' }, { changes: [{ path: ['tracks', 'keys', 'automation', 'gain_db'], before: [], after: [[4, 0], [5, -9], [7, -9], [8, 0]] }] }));
  assert.equal(dip.title, 'Dipped keys to −9.0 dB in bars 5–8');
  const [lift] = buildSteps(pair('lf', { action: 'track.automation' }, { changes: [{ path: ['tracks', 'keys', 'automation', 'gain_db'], before: [], after: [[2.5, -6], [3, -2], [3.5, -6]] }] }));
  assert.equal(lift.title, 'Lifted keys to −2.0 dB in bars 3–4');
  const [seek] = buildSteps([action({ txn: 'tp', phase: 'finished', ok: true, action: 'transport', args: { id: 'demo', action: 'seek', seconds: 12.5 } })]);
  assert.equal(seek.title, 'Moved the playhead to 12.5 s');
  assert.deepEqual(seek.targets, [{ kind: 'transport', control: 'position' }]);
  const [master] = buildSteps(pair('m', { action: 'song.master' }, { changes: [{ path: ['master', 'ceiling_db'], before: -1, after: -0.3 }] }));
  assert.equal(master.what, 'Limiter ceiling −1.0 dB → −0.3 dB (+0.7 dB)');
});

test('a gain lane is read against the fader it replaces, as that fader stood after the step', () => {
  const lane = (key, track, after) => pair(key, { action: 'track.automation' }, { changes: [{ path: ['tracks', track, 'automation', 'gain_db'], before: [], after }] });
  const fader = (key, track, before, after) => pair(key, { action: 'track.update' }, { changes: [{ path: ['tracks', track, 'gain_db'], before, after }] });
  const old = buildSteps([...fader('f1', 'keys', -8, -11), ...lane('l1', 'keys', [[4, 0], [5, -9], [7, -9], [8, 0]])], { faders: { keys: -11 } });
  assert.equal(old[1].title, 'Raised keys 11.0 dB above its −11.0 dB fader', 'a 0 dB lane over a −11 dB fader is louder everywhere, not a dip');
  assert.deepEqual(old[1].changes[0].detail, ['replaces the −11.0 dB fader while it has points', 'plays 0.0 dB before its first point and 0.0 dB after its last']);
  const duck = buildSteps([...fader('f2', 'keys', -8, -11), ...lane('l2', 'keys', [[7.5, -11], [8, -14], [16, -14]]), ...fader('f3', 'keys', -11, -6)], { faders: { keys: -6 } });
  assert.equal(duck[1].title, 'Ducked keys 3.0 dB under its −11.0 dB fader from bar 9 to the end', 'the fader moved later, so the lane is read against −11 dB');
  const inner = buildSteps(lane('l3', 'pad', [[3, -12], [4, -18], [6, -18], [7, -12]]), { faders: { pad: -12 } });
  assert.equal(inner[0].title, 'Ducked pad 6.0 dB under its −12.0 dB fader in bars 5–6');
  const mixed = buildSteps(lane('l4', 'pad', [[0, -6], [4, -18]]), { faders: { pad: -12 } });
  assert.equal(mixed[0].title, 'Set pad’s gain lane to −18.0 dB … −6.0 dB, replacing its −12.0 dB fader');
});

test('formatters use musical conventions', () => {
  assert.equal(fmtDb(0), '0.0 dB');
  assert.equal(fmtDb(2.25), '+2.3 dB');
  assert.equal(fmtPan(-0.25), 'L25');
  assert.equal(fmtPan(0), 'C');
  assert.equal(pitchName(60), 'C4');
  assert.equal(pitchName(61), 'C♯4');
  assert.equal(barSpan(0, 4), 'bar 1');
  assert.equal(barSpan(4, 12), 'bars 2–3');
});

test('intent text is bounded, stripped of hidden characters and withholds sensitive material', () => {
  assert.equal(cleanIntent('  Lower\u0007 the\u202e keys\u200b  '), 'Lower the keys');
  assert.equal(cleanIntent('use token=abc123 and D:\\Projects\\take.wav'), 'use [withheld] and [withheld]');
  assert.equal(cleanIntent('mail me at someone@example.com'), 'mail me at [withheld]');
  assert.equal(cleanIntent(42), '');
  const long = cleanIntent('🎹'.repeat(400));
  assert.equal(Array.from(long).length, 280);
  assert.ok(long.endsWith('…'));
  assert.ok(!/[\ud800-\udbff]$/.test(long.slice(0, -1)));
});

test('every Studio action and every MCP tool has coverage', async () => {
  const missing = actions.map((entry) => entry.name).filter((name) => !ACTIONS[name]);
  assert.deepEqual(missing, []);
  const source = await readFile(new URL('../miniapp/node/pawmusic-mcp.mjs', import.meta.url), 'utf8');
  const tools = [...source.matchAll(/^\s+name: '(studio_[a-z_]+)'/gm)].map((match) => match[1]);
  assert.ok(tools.length > 20);
  assert.deepEqual(tools.filter((name) => !TOOLS[name]), []);
  assert.equal(toolInfo('studio_brand_new').unknown, true);
  assert.equal(toolInfo('../x'), null);
  const rows = coverage(actions);
  assert.equal(rows.length, actions.length + Object.keys(TOOLS).length);
  assert.equal(rows.find((row) => row.name === 'get.song').readOnly, true);
  assert.equal(rows.find((row) => row.name === 'transport').readOnly, false);
});

test('Learn knows the review action from #52 is a read, and the selection read from #49', () => {
  assert.equal(ACTIONS['midi.review'].family, 'read');
  assert.equal(ACTIONS['midi.review'].readOnly({}), true);
  assert.equal(ACTIONS['get.context'].family, 'read');
  assert.equal(ACTIONS['get.context'].readOnly({}), true);
  const [step] = buildSteps([action({ txn: 'rev', phase: 'finished', ok: true, action: 'midi.review', readOnly: true, args: { id: 'demo', track: 'keys' } })]);
  assert.equal(step.outcome, 'read');
  assert.equal(step.title, 'Read review of notes for keys');
  assert.deepEqual(step.changes, []);
  assert.equal(step.what, 'Nothing changed. Reading leaves the song as it is.');
  assert.equal(step.listen, null);
  const rows = coverage([{ name: 'midi.review' }, { name: 'get.context' }]);
  assert.deepEqual(rows.filter((row) => row.surface !== 'MCP tool').map(({ name, family, known, readOnly }) => ({ name, family, known, readOnly })), [
    { name: 'midi.review', family: 'read', known: true, readOnly: true },
    { name: 'get.context', family: 'read', known: true, readOnly: true },
  ]);
});

const transposeDiff = (items) => ({ added: [], removed: [], moved: [], transposed: items, velocity: [], resized: [], addedCount: 0, removedCount: 0, movedCount: 0, transposedCount: items.length, velocityCount: 0, resizedCount: 0, beforeCount: 16, afterCount: 16,
  span: { firstBeat: Math.min(...items.map((i) => i.before.beat)), lastBeat: Math.max(...items.map((i) => i.before.beat + i.before.dur)), low: Math.min(...items.map((i) => i.before.pitch)), high: Math.max(...items.map((i) => i.after.pitch)) } });
const note = (beat, pitch, dur = 0.5) => ({ beat, pitch, dur, vel: 96 });

test('a note edit is told in musical words: which notes, by what interval, and exactly where', () => {
  const one = transposeDiff([{ before: note(8, 58), after: note(8, 60) }]);
  const [step] = buildSteps(pair('n1', { action: 'midi', args: { track: 'keys' } }, { notes: { keys: one } }));
  assert.equal(step.title, 'Raised one keys note a whole step');
  assert.equal(step.changes[0].label, 'keys note · bar 3, beat 1');
  assert.deepEqual([step.changes[0].before, step.changes[0].after], ['A♯3', 'C4']);
  assert.equal(step.listen, null, 'no generic listening advice for notes: the bar and beat are the fact');

  const four = transposeDiff([8, 9, 10, 11].map((beat) => ({ before: note(beat, 60), after: note(beat, 60 - 12) })));
  const [down] = buildSteps(pair('n4', { action: 'midi', args: { track: 'keys' } }, { notes: { keys: four } }));
  assert.equal(down.title, 'Lowered 4 keys notes an octave');
  assert.equal(down.changes[0].label, 'keys notes · bar 3');

  const half = transposeDiff([{ before: note(0, 64), after: note(0, 65) }, { before: note(2, 64), after: note(2, 67) }]);
  const [mixed] = buildSteps(pair('n2', { action: 'midi', args: { track: 'keys' } }, { notes: { keys: half } }));
  assert.equal(mixed.title, 'Raised 2 keys notes');
});

test('a send step names the changed send, calls the linked return unchanged, and never promises Live mix plays returns', () => {
  const [step] = buildSteps(pair('s', { action: 'track.sends' }, { changes: [{ path: ['tracks', 'keys', 'sends', 'room'], before: undefined, after: -12 }] }));
  assert.equal(step.related, 'The room return receives this send. Its own level did not change.');
  assert.match(step.listen.text, /Live mix does not play returns/);
});

test('a repair on a clip is named: added, adjusted, switched off, moved and taken away', () => {
  const hum = { id: 'r1', v: 1, tool: 'hum', on: true, params: {} };
  const noise = { id: 'r2', v: 1, tool: 'denoise', on: true, params: {} };
  const clips = (repair) => [{ start_bar: 0, id: 'c1', ...(repair ? { repair } : {}) }];
  const said = (before, after) => buildSteps(pair('rp', { action: 'clip.edit' }, { changes: [{ path: ['tracks', 'guitar', 'clips'], before, after }] }))[0]
    .changes.flatMap((c) => [c.label, ...(c.detail ?? [])]);
  assert.deepEqual(said(null, clips([hum])), ['Hum removal added to guitar']);
  assert.deepEqual(said(clips([hum]), clips([{ ...hum, params: { strength: 1 } }])), ['Hum removal changed on guitar']);
  assert.deepEqual(said(clips([hum]), clips([{ ...hum, on: false }])), ['Hum removal switched off on guitar']);
  assert.deepEqual(said(clips([{ ...hum, on: false }]), clips([hum])), ['Hum removal switched back on for guitar']);
  assert.deepEqual(said(clips([hum, noise]), clips([noise, hum])), ['Repair order changed on guitar']);
  assert.deepEqual(said(clips([hum, noise]), clips([noise])), ['Hum removal removed from guitar']);
  assert.deepEqual(said(clips([hum, noise]), clips()), ['Hum removal removed from guitar', 'Noise clean-up removed from guitar']);
  // The card's own line is that sentence, with no before and after around it.
  const step = buildSteps(pair('rp', { action: 'clip.edit' }, { changes: [{ path: ['tracks', 'guitar', 'clips'], before: null, after: clips([hum]) }] }))[0];
  assert.equal(step.what, 'Hum removal added to guitar');
});
