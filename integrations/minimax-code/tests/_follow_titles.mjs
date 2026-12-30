// Every title the follow view can show, each as recorded events and the words it must give. All data is made up.
import { diffNotes } from '../miniapp/node/learn-diff.mjs';

export const IDS = ['Kick', 'Bass', 'Keys', 'Pads', 'Voice', 'Piano', 'Bells'];
export const OPTIONS = { trackIds: IDS, faders: { Kick: -7, Bass: -7, Keys: -7, Pads: -7, Voice: -7, Piano: -7, Bells: -7 } };

const at = (seq, gap = 10000) => new Date(1000 + seq * gap).toISOString();
export const step = (changes, extra = {}, seq = 1) => ({ seq, kind: 'action', source: 'studio', phase: 'finished', ok: true, txn: 't' + seq, songId: 'demo', action: 'track.update', at: at(seq, extra.gap), args: {}, changes, notes: {}, before: 'b' + seq, after: 'a' + seq, ...extra });
export const say = (doing, extra = {}, seq = 1) => ({ seq, kind: 'say', songId: 'demo', at: at(seq, 100), doing, why: null, tracks: [], ...extra });
const tr = (track, field, before, after) => ({ path: ['tracks', track, ...field.split('.')], before, after });
const master = (field, before, after) => ({ path: ['master', ...field.split('.')], before, after });
const song = (field, before, after) => ({ path: field.split('.'), before, after });
const fader = (track, before, after) => tr(track, 'gain_db', before, after);
const chain = (track, before, after) => tr(track, 'fx', before, after);
const tool = (fx, params = {}, extra = {}) => ({ fx: 'paw:' + fx, id: fx + '1', params, ...extra });
const added = (fx, track = 'Bass') => step([chain(track, [], [tool(fx)])], { action: 'tools.edit' });
const lane = (track, before, after) => step([tr(track, 'automation.gain_db', before, after)], { action: 'track.automation' });

const note = (beat, pitch = 40, vel = 90, dur = 0.5) => ({ beat, pitch, vel, dur, ch: 0 });
const part = [8, 9, 10, 11].map((beat) => note(beat));
const notes = (before, after, track = 'Bass') => {
  const diff = diffNotes(before, after);
  for (const key of ['added', 'removed', 'moved', 'transposed', 'velocity', 'resized']) diff[key + 'Count'] = diff[key].length;
  return step([], { action: 'midi', notes: { [track]: diff } });
};

const journal = (kind, text, changes = [], target = 'Bass') => step(changes, { kind: 'journal', source: 'journal', action: undefined, journalKind: kind, journalSeq: 1, target, text });
const down = step([fader('Bass', -7, -10)], {}, 1);
const whole = (action, extra = {}) => step([], { action, ...extra });

/** [what happened, events, the title, options] */
export const CARDS = [
  // Volume, place between the speakers, silence.
  ['volume down', [down], 'Bass gets quieter by 3 dB'],
  ['volume up', [step([fader('Pads', -7, -5.5)])], 'Pads get louder by 1.5 dB'],
  ['volume with no earlier value', [step([fader('Bass', undefined, -7)])], 'Bass’s volume changes'],
  ['volume slider moved under a volume curve', [down], 'Bass sounds the same, as a curve sets its volume', { laned: ['Bass'] }],
  ['moved left', [step([tr('Piano', 'pan', 0, -0.35)])], 'Piano moves to the left'],
  ['moved right', [step([tr('Piano', 'pan', 0, 0.35)])], 'Piano moves to the right'],
  ['back to the middle', [step([tr('Piano', 'pan', -0.35, 0)])], 'Piano moves back to the middle'],
  ['further left', [step([tr('Piano', 'pan', -0.2, -0.6)])], 'Piano moves further left'],
  ['less far right', [step([tr('Keys', 'pan', 0.6, 0.2)])], 'Keys move nearer the middle'],
  ['mute', [step([tr('Bass', 'mute', false, true)])], 'Bass goes silent'],
  ['unmute', [step([tr('Pads', 'mute', true, false)])], 'Pads come back'],
  ['solo', [step([tr('Voice', 'solo', false, true)])], 'Voice plays on its own'],
  ['solo off', [step([tr('Keys', 'solo', true, false)])], 'Keys no longer play on their own'],
  // Shared effects.
  ['send added', [step([tr('Voice', 'sends.room', undefined, -12)], { action: 'track.sends' })], 'Voice gets some of the room effect'],
  ['send removed', [step([tr('Pads', 'sends.hall', -12, undefined)], { action: 'track.sends' })], 'Pads no longer get the hall effect'],
  ['send up', [step([tr('Voice', 'sends.room', -18, -12)], { action: 'track.sends' })], 'Voice gets more of the room effect'],
  ['send down', [step([tr('Voice', 'sends.room', -12, -18)], { action: 'track.sends' })], 'Voice gets less of the room effect'],
  ['shared effect level up', [step([{ path: ['returns', 'room', 'gain_db'], before: -10, after: -8 }], { action: 'song.returns' })], 'The room effect gets louder by 2 dB'],
  ['shared effect level down', [step([{ path: ['returns', 'room', 'gain_db'], before: -8, after: -10.5 }], { action: 'song.returns' })], 'The room effect gets quieter by 2.5 dB'],
  ['shared effect added', [step([{ path: ['returns', 'hall'], before: undefined, after: { chain: [] } }], { action: 'song.returns' })], 'The hall effect is added'],
  ['shared effect removed', [step([{ path: ['returns', 'hall'], before: { chain: [] }, after: undefined }], { action: 'song.returns' })], 'The hall effect is removed'],
  ['shared effect changed', [step([{ path: ['returns', 'room', 'chain'], before: [{ fx: 'reverb', size: 0.2 }], after: [{ fx: 'reverb', size: 0.8 }] }], { action: 'song.returns' })], 'The room effect sounds different'],
  // Sound of a part.
  ['older effects changed', [step([chain('Bass', [{ fx: 'comp', ratio: 2 }], [{ fx: 'comp', ratio: 4 }])], { action: 'track.fx' })], 'Bass sounds different'],
  ['instrument', [step([tr('Keys', 'engine.name', 'pluck', 'sine')], { action: 'track.engine' })], 'Keys get a new sound'],
  ['made to dip under another part', [step([chain('Bass', [], [tool('comp', { range_db: 6 }, { key: { track: 'Kick' } })])], { action: 'tools.edit' })], 'Bass gives way to the kick by up to 6 dB'],
  ['how far it dips changed', [step([chain('Bass', [tool('comp', { range_db: 6 }, { key: { track: 'Kick' } })], [tool('comp', { range_db: 4 }, { key: { track: 'Kick' } })])], { action: 'tools.edit' })], 'Bass gives way to the kick by up to 4 dB'],
  ['two parts made to dip', [step([chain('Bass', [], [tool('comp', { range_db: 4 }, { key: { track: 'Kick' } })]), chain('Pads', [], [tool('comp', { range_db: 4 }, { key: { track: 'Kick' } })])], { action: 'tools.edit' })], 'Bass and pads give way to the kick by up to 4 dB'],
  ['EQ added', [added('eq')], 'Bass gets tone shaping'],
  ['compressor added', [added('comp', 'Pads')], 'Pads are evened out'],
  ['multiband compressor added', [added('multiband')], 'Bass is evened out'],
  ['gate added', [added('gate', 'Voice')], 'Voice goes quiet between notes'],
  ['limiter added', [added('limit')], 'Bass has its loudest moments held back'],
  ['trim added', [added('trim')], 'Bass is set to a new volume'],
  ['channel strip added', [added('strip')], 'Bass sounds different'],
  ['drive added', [added('drive')], 'Bass gets some grit'],
  ['reverb added', [added('reverb', 'Voice')], 'Voice gets reverb'],
  ['delay added', [added('delay', 'Voice')], 'Voice gets an echo'],
  ['room added', [added('room', 'Keys')], 'Keys are placed in a room'],
  ['tool removed', [step([chain('Pads', [tool('reverb')], [])], { action: 'tools.edit' })], 'Pads lose their reverb'],
  ['tool setting changed', [step([chain('Bass', [tool('eq', { out_db: 0 })], [tool('eq', { out_db: -2 })])], { action: 'tools.edit' })], 'Bass’s tone shaping is adjusted'],
  ['tool switched off', [step([chain('Voice', [tool('delay')], [tool('delay', {}, { bypass: true })])], { action: 'tools.state' })], 'Voice’s echo is switched off'],
  ['tool switched on again', [step([chain('Voice', [tool('delay', {}, { bypass: true })], [tool('delay', {}, { bypass: false })])], { action: 'tools.state' })], 'Voice’s echo is switched back on'],
  ['tool on the whole mix', [step([master('fx', [], [tool('eq')])], { action: 'tools.edit' })], 'The whole mix gets tone shaping'],
  ['tool on a shared effect', [step([{ path: ['returns', 'room', 'chain'], before: [], after: [tool('eq')] }], { action: 'tools.edit' })], 'The room effect gets tone shaping'],
  ['tool setting over time', [step([tr('Bass', 'automation.fx', [], [{ tool: 'eq1', param: 'out_db', points: [[8, 0], [12, -4]] }])], { action: 'tools.edit' })], 'Bass’s sound changes from bar 9 to 12'],
  // Volume curves. The captain's two examples come first.
  ['curve louder for a stretch', [lane('Pads', [], [[18, -7], [18.5, -3], [21.5, -3], [22, -7]])], 'Pads get louder from bar 19 to 22'],
  ['curve quieter for a stretch', [lane('Pads', undefined, [[8, -7], [8.5, -12], [11.5, -12], [12, -7]])], 'Pads get quieter from bar 9 to 12'],
  ['curve quieter in one bar', [lane('Bass', [], [[8, -7], [8.25, -12], [9, -7]])], 'Bass gets quieter in bar 9'],
  ['curve quieter everywhere', [lane('Pads', [], [[0, -12]])], 'Pads get quieter all the way through'],
  ['curve louder to the end', [lane('Keys', [], [[8, -7], [9, -4]])], 'Keys get louder from bar 9 to the end'],
  ['curve quieter from the start', [lane('Voice', [], [[0, -12], [4, -12], [4.5, -7]])], 'Voice gets quieter from the start to bar 5'],
  ['curve both ways', [lane('Pads', [], [[8, -7], [9, -3], [10, -7], [11, -12], [12, -7]])], 'Pads get louder and quieter from bar 9 to 12'],
  ['curve compared with the earlier curve', [lane('Pads', [[8, -20], [12, -20]], [[8, -14], [12, -14]])], 'Pads get louder all the way through'],
  ['curve that changes nothing heard', [lane('Pads', [], [[0, -7], [8, -7]])], 'Pads sound as loud as before'],
  ['curve taken away', [lane('Bass', [[0, -12]], [])], 'Bass gets louder all the way through'],
  ['left-right curve', [step([tr('Piano', 'automation.pan', [], [[4, -0.5], [8, 0.5]])], { action: 'track.automation' })], 'Piano moves between left and right from bar 5 to 8'],
  ['another setting over time', [step([tr('Voice', 'automation.sends.room', [], [[4, -20], [8, -10]])], { action: 'track.automation' })], 'Voice’s sound changes from bar 5 to 8'],
  // Notes.
  ['first notes', [notes([], part)], 'Bass gets notes to play in bar 3'],
  ['all notes removed', [notes(part, [])], 'Bass has no notes left'],
  ['notes added', [notes(part, [...part, note(12)])], 'Bass plays more notes in bar 4'],
  ['notes removed', [notes(part, part.slice(0, 3))], 'Bass plays fewer notes in bar 3'],
  ['notes higher', [notes(part, part.map((n) => note(n.beat, 42)))], 'Bass plays higher in bar 3'],
  ['notes lower', [notes(part, part.map((n) => note(n.beat, 38)))], 'Bass plays lower in bar 3'],
  ['notes up and down', [notes(part, part.map((n, i) => note(n.beat, i % 2 ? 42 : 38)))], 'Bass plays something new in bar 3'],
  ['notes later', [notes(part, part.map((n) => note(n.beat + 0.25)))], 'Bass plays some notes later in bar 3'],
  ['notes earlier', [notes(part, part.map((n) => note(n.beat - 0.25)))], 'Bass plays some notes earlier from bar 2 to 3'],
  ['notes softer', [notes(part, part.map((n) => note(n.beat, 40, 60)))], 'Bass plays softer in bar 3'],
  ['notes harder', [notes(part, part.map((n) => note(n.beat, 40, 120)))], 'Bass plays harder in bar 3'],
  ['notes longer', [notes(part, part.map((n) => note(n.beat, 40, 90, 1)))], 'Bass holds notes longer in bar 3'],
  ['notes shorter', [notes(part, part.map((n) => note(n.beat, 40, 90, 0.25)))], 'Bass plays shorter notes in bar 3'],
  // Parts and the song.
  ['part added', [step([{ path: ['tracks', 'Bells'], before: undefined, after: { kind: 'midi' } }], { action: 'track.add' })], 'Bells join the song'],
  ['part removed', [step([{ path: ['tracks', 'Voice'], before: { kind: 'audio' }, after: undefined }], { action: 'track.remove' })], 'Voice leaves the song'],
  ['part locked', [step([tr('Bass', 'locked', false, true)], { action: 'track.lock' })], 'Bass is locked against changes'],
  ['part unlocked', [step([tr('Bass', 'locked', true, false)], { action: 'track.lock' })], 'Bass can be changed again'],
  ['audio clips', [step([tr('Voice', 'clips', [], [{}])], { action: 'command' })], 'Voice’s recordings change'],
  ['audio file', [step([tr('Voice', 'source', 'a.wav', 'b.wav')], { action: 'command' })], 'Voice sounds different'],
  ['sections', [step([song('sections', [], [{ name: 'Verse', start_bar: 0, end_bar: 8 }])], { action: 'song.sections' })], 'The song’s sections are marked differently'],
  ['loop on', [step([song('loop.enabled', false, true)], { action: 'song.loop' })], 'The repeat loop is switched on'],
  ['loop off', [step([song('loop.enabled', true, false)], { action: 'song.loop' })], 'The repeat loop is switched off'],
  ['loop moved', [step([song('loop.start_bar', 0, 4)], { action: 'song.loop' })], 'The repeat loop moves'],
  ['faster', [step([song('bpm', 120, 126)], { action: 'song.set' })], 'The song gets faster, now 126 beats a minute'],
  ['slower', [step([song('bpm', 120, 110)], { action: 'song.set' })], 'The song gets slower, now 110 beats a minute'],
  ['longer', [step([song('bars', 32, 40)], { action: 'song.set' })], 'The song gets longer, now 40 bars'],
  ['shorter', [step([song('bars', 32, 24)], { action: 'song.set' })], 'The song gets shorter, now 24 bars'],
  ['key', [step([song('key', 'C major', 'A minor')], { action: 'song.set' })], 'The song moves to the key of A minor'],
  ['beat', [step([song('time_signature', [4, 4], [3, 4])], { action: 'song.set' })], 'The song changes its beat to 3/4'],
  ['name', [step([song('name', 'Paper', 'Paper Lanterns')], { action: 'song.set' })], 'The song is renamed to Paper Lanterns'],
  // The whole mix.
  ['mix louder', [step([master('gain_db', -2, 0)], { action: 'song.master' })], 'The whole mix gets louder by 2 dB'],
  ['mix quieter', [step([master('gain_db', 0, -1.5)], { action: 'song.master' })], 'The whole mix gets quieter by 1.5 dB'],
  ['loudness target', [step([master('loudness_target_lufs', -16, -12)], { action: 'song.master' })], 'The whole mix is aimed louder'],
  ['peak ceiling', [step([master('ceiling_db', -1, -2)], { action: 'song.master' })], 'The whole mix gets a new limit for its loudest moments'],
  ['limiter on', [step([master('limiter', false, true)], { action: 'song.master' })], 'The whole mix has its loudest moments held back'],
  ['limiter off', [step([master('limiter', true, false)], { action: 'song.master' })], 'The whole mix no longer has its loudest moments held back'],
  ['normalise', [step([master('normalize', false, true)], { action: 'song.master' })], 'The whole mix is brought up to full volume'],
  ['ending', [step([master('tail_pad_s', 1, 3)], { action: 'song.master' })], 'The ending rings out longer'],
  ['mix effects', [step([master('fx', [{ fx: 'reverb', size: 0.1 }], [{ fx: 'reverb', size: 0.5 }])], { action: 'song.master' })], 'The whole mix sounds different'],
  ['how parts make room', [step([master('sidechain', undefined, { depth: 4 })], { action: 'song.master' })], 'The whole mix sounds different'],
  ['reference song', [step([master('reference', undefined, { path: 'ref.wav' })], { action: 'master.reference' })], 'A reference song is picked to compare with'],
  ['mix curve', [step([master('automation.gain_db', [], [[0, -3]])], { action: 'song.master' })], 'The whole mix changes over the course of the song'],
  // Several things at once.
  ['two parts the same way', [step([fader('Kick', -7, -9), fader('Bass', -7, -9)])], 'Kick and bass get quieter by 2 dB'],
  ['different things in one change', [step([fader('Bass', -7, -10), tr('Piano', 'pan', 0, -0.35)])], 'Bass gets quieter by 3 dB, and more'],
  ['quick changes, one direction', [step([fader('Kick', -7, -8)], { gap: 100 }, 1), step([fader('Bass', -7, -9)], { gap: 100 }, 2), step([fader('Keys', -7, -10)], { gap: 100 }, 3)], 'Kick, bass and keys get quieter'],
  ['quick changes, five parts', ['Kick', 'Bass', 'Keys', 'Pads', 'Voice'].map((id, i) => step([fader(id, -7, -8)], { gap: 100 }, i + 1)), '5 parts get quieter by 1 dB'],
  ['quick mixed balance changes', [step([fader('Kick', -7, -8)], { gap: 100 }, 1), step([fader('Bass', -7, -5)], { gap: 100 }, 2), step([tr('Keys', 'pan', 0, 0.3)], { gap: 100 }, 3)], '3 small changes to the balance'],
  ['quick changes of several kinds', [0, 1, 2].map((i) => step([tr(IDS[i], 'engine.name', 'a', 'b'), fader(IDS[i], -7, -8)], { gap: 100 }, i + 1)), '3 changes to the song'],
  // Work that leaves the song file as it is.
  ['mix made', [whole('render', { args: { tag: 'mix-v2' } })], 'A new mix of the song is ready'],
  ['exported', [whole('export')], 'The song is saved as a sound file'],
  ['part generated', [whole('generate')], 'A new part is ready'],
  ['version saved', [whole('snapshot')], 'This version of the song is saved'],
  ['back to a saved version', [step([fader('Bass', -10, -7)], { action: 'snapshot.restore' })], 'The song goes back to a saved version'],
  ['parts back to a saved version', [whole('versions.restore')], 'Parts go back to a saved version'],
  ['rebuilt from stems', [step([{ path: ['tracks', 'Bells'], before: undefined, after: { kind: 'audio' } }], { action: 'recover' })], 'The song is rebuilt from its separate parts'],
  ['Undo', [down, step([fader('Bass', -10, -7)], { action: 'undo' }, 2)], 'Took back: Bass gets quieter by 3 dB'],
  ['Redo', [down, step([fader('Bass', -10, -7)], { action: 'undo' }, 2), step([fader('Bass', -7, -10)], { action: 'redo' }, 3)], 'Put back: Bass gets quieter by 3 dB'],
  ['Undo of something no longer listed', [step([fader('Bass', -10, -7)], { action: 'undo' })], 'Took back a change: Bass gets louder by 3 dB'],
  ['Redo of something no longer listed', [step([fader('Bass', -7, -10)], { action: 'redo' })], 'Put back a change: Bass gets quieter by 3 dB'],
  ['Undo with nothing to show', [whole('undo')], 'The last change is taken back'],
  ['Redo with nothing to show', [whole('redo')], 'A change is put back'],
  ['answer', [{ seq: 1, kind: 'answer', txn: 'q', at: at(1), answered: 'Keep it', question: { text: 'Keep the echo?' } }], 'You answered: Keep it'],
  // Made while Studio was closed.
  ['closed: with values', [journal('track_update', 'Set bass gain -10 dB', [fader('Bass', -7, -10)])], 'Bass gets quieter by 3 dB'],
  ['closed: Undo', [journal('undo', 'Undid: Set bass gain', [fader('Bass', -10, -7)])], 'Took back a change: Bass gets louder by 3 dB'],
  ['closed: notes, no values', [journal('midi_edit', 'Wrote notes on Bass')], 'Bass plays something new'],
  ['closed: track, no values', [journal('track_sends', 'Set sends on Keys', [], 'Keys')], 'Keys change'],
  ['closed: saved version', [journal('snapshot', 'Saved a snapshot', [], '')], 'This version of the song is saved'],
  ['closed: anything else', [journal('song_set', 'Changed song settings', [], '')], 'The song changes'],
];

const running = (action) => ({ seq: 1, kind: 'job', source: 'job', phase: 'started', txn: 'job:1', jobId: '1', jobKind: action, jobStatus: 'running', songId: 'demo', at: at(1) });

/** [what is going on, page, events, the title at the top] */
export const NOW = [
  ['question', { question: { text: 'Keep the echo?', choices: ['Yes', 'No'] } }, [], 'Keep the echo?'],
  ['announced, not started', { say: say('Making room for the kick in the bass') }, [say('Making room for the kick in the bass')], 'Making room for the kick in the bass'],
  ['mix under way', {}, [running('render_song')], 'Making a new mix of the song'],
  ['part being generated', {}, [running('generate')], 'Making a new part'],
  ['export under way', { doing: [{ action: 'export', readOnly: false, args: {} }] }, [], 'Saving the song as a sound file'],
  ['one track changing', { doing: [{ action: 'track.update', readOnly: false, args: { track: 'Bass' } }] }, [], 'Working on Bass'],
  ['the song changing', { doing: [{ action: 'song.set', readOnly: false, args: {} }] }, [], 'Changing the song'],
  ...[['get.song', 'Looking at the song'], ['get.midi', 'Looking at the notes'], ['get.journal', 'Looking at what changed so far'], ['get.snapshots', 'Looking at saved versions'], ['get.measure', 'Measuring the sound'], ['get.audio', 'Listening'], ['compare', 'Comparing two versions'], ['transport', 'Playing the song'], ['tools.try', 'Trying out a few ideas'], ['tools.suggest', 'Looking for ideas'], ['get.fx.schema', 'Looking at the song']]
    .map(([action, title]) => ['reading: ' + action, { doing: [{ action, readOnly: true, args: {} }] }, [], title]),
  ['just done', {}, [down], 'Bass gets quieter by 3 dB'],
  ['quiet for a while', {}, [], 'Nothing changing right now'],
];
