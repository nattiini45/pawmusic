// The studio, command line and connector use the same endpoint names and argument hints.
const catalog = `
GET config
GET doctor
GET songs
GET song id
GET tags id
GET raw id tag
GET live/returns id tag
GET live/same id tag
GET live/print id track stop
GET render id tag
GET peaks id tag kind name buckets file
GET midi id track bars
GET midi/all id
GET journal id since track detail
GET jobs jobId detail
POST jobs/cancel jobId
GET worker
GET audio id tag kind name offset data file
GET take id track
GET clip id track notes
GET clip/parts id track wait
GET clip/audio id file
GET clip/repairs
GET clip/problems id track clip tools
GET clip/listen id track clip hear step add from to
POST clip/edit id track ops base why
GET clip/words
POST clip/words id track clip language model lyrics why
POST clip/words/download model confirm_bytes
GET midi/check
POST midi/check id track recording instrument offset_s
POST midi/check/download confirm_bytes
POST midi/check/listen id track check proposal
GET midi/check/audio id track file
POST midi/check/apply id track check accept why
GET analyze id tag kind name file
GET abc id track
POST abc id track abc expect_revision
GET models role
POST models/install model confirm
POST models/runtime enabled
GET plugins only
GET instruments
GET shelf id q
POST shelf/add id entry target track amount character expect_revision
POST track/engine id track type name preset path params bank tuning settings branch expect_revision
GET track/print id track
POST track/fx id track fx stageOrder expect_revision
POST track/sends id track sends expect_revision
POST song/returns id returns expect_revision
POST track/update id track gain_db pan mute solo track_engine plugin_print expect_revision
POST track/add id track synth gain_db pan expect_revision
POST track/remove id track expect_revision
POST track/lock id track locked expect_revision
POST midi id track notes bars cc wheel ticks_per_beat beforeNotes base expect_file_sha choice live keep_controls expect_revision
POST song/set id bpm bars key loop master expect_revision
POST recover source destination bpm
GET batch/settings id
GET batch/report out
POST batch/plan id folder files out repairs stages setting target together name format bits bpm tail_s without_keys limit
POST batch/run id folder files out repairs stages setting target together name format bits bpm tail_s without_keys limit
POST version/prepare id ref
POST snapshot id message
POST render id tag final bars start_bar end_bar preroll_s loudness
POST generate id track role engine prompt where seed steps synth instrument duration start_s end_s confirm
POST worker/local/start
POST worker/local/stop
POST worker/colab/start confirm session gpu
POST worker/colab/stop
GET track/automation id track
POST track/automation id track automation expect_revision
GET song/sections id
POST song/sections id sections expect_revision
POST song/master id master expect_revision
POST song/loop id loop expect_revision
GET master/reference id
POST master/reference id path match amount expect_revision
GET master/candidates id tag
POST master/candidates id tag strategies
GET master/ai id tag
POST master/ai id tag prompt confirm
GET measure id tag
GET fx/schema
GET fx/presets
POST midi/ops id track op args expect_revision
POST midi/review id track notes base
POST undo id expect_revision
POST redo id expect_revision
GET history id limit
POST history/take-back id steps since agent expect_revision
GET snapshots id
POST snapshot/restore id ref expect_revision
POST export id tag format output
GET storage id
POST storage id action plan drop limit_gb tag
GET compare id
POST compare id action ref mode matched listen muted replay passage seconds slot tracks context local
GET versions/list id
POST versions/snapshot id tracks message name
POST versions/prepare id ref tracks context bpm
POST versions/restore id ref tracks expect_revision
POST transport id action seconds track tag mode pane view loop
GET commands
POST command operation fields id confirm live expect_revision
GET context id
GET tools id kind target detail
POST tools/edit id target ops base browse why
GET tools/measure id target bars start_bar end_bar compare
POST tools/try id target proposals bars start_bar end_bar why
POST tools/masters id names proposals target_lufs strength reference tools bars start_bar end_bar
POST tools/keep id proposal drop why
GET tools/settings id setting query folder tag tool role target scope machine
POST tools/settings/save id target tool machine instrument name folder notes tags scope role replace
POST tools/settings/apply id setting target tool keys role kind base why
POST tools/settings/rename id setting name folder notes tags role machine start
POST tools/settings/delete id setting
POST tools/state id target tool state base why
POST levels id data stems lanes
POST tools/suggest id kind target lead roles from targets amount_db target_db range_db max_db first full references reference amount smoothing phase target_lufs strength tools prepare bars start_bar end_bar
`;

// The list an action replaces, or null. Such a write names the revision its sender read (expect_revision),
// so a change made to the list since then is not lost. Notes saved with the file they came from are
// merged note by note instead.
export function listPart(action, args = {}) {
  switch (action) {
    case 'track.fx': return 'fx:' + args.track;
    case 'track.sends': return 'sends:' + args.track;
    case 'track.automation': return args.automation === undefined ? null : 'automation:' + args.track;
    case 'song.returns': return 'returns';
    case 'song.sections': return args.sections === undefined ? null : 'sections';
    case 'song.master': return args.master && args.master.fx !== undefined ? 'master.fx' : null;
    case 'abc': return 'notes:' + args.track;
    case 'midi': return args.base || args.expect_file_sha || args.live ? null : 'notes:' + args.track;
    default: return null;
  }
}

export const actions = catalog.trim().split('\n').map((line) => {
  const [method, path, ...fields] = line.split(' ');
  return { name: (method === 'GET' ? 'get.' : '') + path.replaceAll('/', '.'), path: '/api/' + path, method, fields };
});

export const controls = {
  compare: ['open', 'status', 'pin', 'unpin', 'assign', 'switch', 'seek', 'play', 'pause', 'settings', 'close'],
  transport: ['status', 'play', 'pause', 'stop', 'seek', 'select', 'mode', 'loop', 'ab', 'flush'],
  context: ['read'],
};

// Names that belong to a selection binding. Only midi and command take one, inside live; anywhere else
// these would be ignored and the request would run unbound, so they are refused. A route or action that
// takes one of these names as its own argument (compare takes passage and context, versions/prepare
// takes context) keeps it: the guard only refuses names the route does not declare.
export const BINDING_FIELDS = ['tab', 'startBeat', 'endBeat', 'startBar', 'endBar', 'revision', 'binding', 'bind', 'selection', 'passage', 'context'];

const FIELDS_BY_ACTION = new Map(actions.map((action) => [action.name, action.fields]));
const FIELDS_BY_ROUTE = new Map(actions.map((action) => [action.path, action.fields]));
export const actionFields = (name) => FIELDS_BY_ACTION.get(name) ?? [];
export const routeFields = (path) => FIELDS_BY_ROUTE.get(path) ?? [];
export function bindingStray(value, taken = []) {
  return ['live', ...BINDING_FIELDS.filter((key) => !taken.includes(key))].filter((key) => Object.hasOwn(value, key));
}

// How an agent edits exactly what the musician has selected in the open Studio. Everything a caller needs
// is here or in get.context's answer; the server re-checks the selection, the disk and the payload.
export const selection = {
  read: 'get.context',
  binding: 'live',
  unavailable: 'liveUnavailable',
  steps: [
    'Call get.context with args.id. If its live is an object, the musician has a usable selection: live.track and live.startBeat to live.endBeat (zero-based beats, end exclusive; live.startBar and live.endBar are zero-based, fractional, never rounded). live.notes lists the highlighted notes; [] means a loop, which covers every note that starts inside it.',
    'If live is null, do not edit: liveUnavailable says why (for example studio-not-open, nothing-selected, track-not-chosen, another-studio-tab, view-behind-disk, unsaved-notes). Tell the musician and ask them to select again. Never fall back to an unbound edit.',
    'To edit notes: call get.midi with args.id and args.track = live.track. Send midi with every note of to_json.notes (fields mapped as in edit.noteFields), changing only notes in live.notes: each entry has exactly the numbers to_json gives that note, so compare them with exact equality, and each entry stands for one note (of two identical notes, one entry binds one), or for a loop only notes that start inside it; new notes may only start inside. Copy cc, wheel and ticks_per_beat from to_json, set beforeNotes to the number of notes you read, and put live unchanged in args.live. Anything left out is deleted, and the server refuses a payload that changes anything outside the selection.',
    'One read, one write: after any refusal or any other change, call get.context again and use its new live. Never resend without live.',
    'studio_write_midi replaces a whole track, or the bars it names, and is never bound to the selection.',
    'undo with args.id takes back your own last change, including a bound edit; other writers\' changes stay.',
  ],
  edit: { action: 'midi', read: 'get.midi', noteFields: { beat: 'start_beat', dur: 'dur_beat', pitch: 'pitch', vel: 'velocity', ch: 'channel', track: 'track' },
    keep: { cc: 'cc', wheel: 'wheel', ticks_per_beat: 'ticks_per_beat' }, count: 'beforeNotes' },
  commands: {
    requires: ['track', 'start-bar', 'end-bar'],
    how: 'A command can be bound only if get.commands lists its operation with properties track, start-bar and end-bar. Call command with fields track = live.track, start-bar = live.startBar, end-bar = live.endBar (exactly, unrounded) and args.live = live. A take that bound command made can be used by a later command with fields.take and the same live. If no listed operation has those properties, there is no selection-bound command in this Studio: tell the musician instead of running one unbound.',
  },
  undo: 'undo',
  refusals: {
    live_binding_invalid: 'Your live is not the object get.context returned (or names another song or track). Read get.context again and copy live unchanged. The musician did nothing.',
    live_binding_misplaced: 'Binding fields were sent outside args.live, or to studio_write_midi. Put live in args.live of midi or command.',
    live_unsupported: 'That action or operation cannot be bound to the selection (only midi and command take live). Do not run it unbound; tell the musician.',
    live_selection_changed: 'The musician changed the selection (or another tab answered) after your read. Read get.context again and confirm with the musician before editing.',
    stale_context: 'The song changed after your read. Read get.context again; do not reuse the old live.',
    live_context_ambiguous: 'Studio cannot say which selection is meant right now (see liveUnavailable on a new read). Ask the musician.',
    live_view_unavailable: 'Studio is not open, so the selection cannot be checked. Ask the musician to open it.',
    live_payload_outside: 'Your payload changed notes, controllers or bends outside the selection. Send every event outside it unchanged.',
    live_target_mismatch: 'The command names other bars or another track than live. Use live.track, live.startBar and live.endBar exactly.',
    live_take_unbound: 'That take was not made by a bound command for this selection.',
  },
};

// The working loop for mixing with pawmusic's own tools, for people's buttons and agents alike.
export const mixing = {
  channels: 'A target is track:<name>, return:<name> or master.',
  bars: 'Bar numbers count from 1, as Studio shows them: pass bars as a number or [first, last], last included, and automation points as {bar, beat, value}. The older start_bar, end_bar and [position, value] pairs count from 0 and still work.',
  answers: 'Answers to an agent are short. args.detail true gives the full one.',
  masters: 'tools.masters makes three masters as named, lasting files in one call (names, target_lufs, strength, reference, or your own proposals) and leaves the song as it is; tools.keep puts one on the song.',
  loop: [
    'get.tools with id: every built tool in a line, the edit operations, and every channel with its version (base) and locks. Add kind for one tool\'s controls, ranges, units, defaults and help, target for one channel in full.',
    'get.tools.measure for the passage and the whole song before deciding anything; target all reads every channel from one render.',
    'Say what is wrong in one sentence with a number from a measurement.',
    'tools.try with up to three proposals that differ in idea; untouched is always one of them, and all are level-matched.',
    'tools.keep the chosen proposal, or keep nothing. A small direct request is one tools.edit without proposals.',
    'Measure the whole mix again. If it got worse, undo.',
  ],
  edit: 'tools.edit takes ops and base (the channel\'s base, or the song\'s base when several channels change). One call is one Undo step. undo with args.id reverts it. To bring a track, clip or the export to a target level: an op {op:\'level\', target, to, mode?, ceiling_db?, tolerance?, clip?}; the reply\'s levels report before and after.',
  settings: 'Saved settings are the musician\'s own sounds. get.tools.settings with id finds them (query, folder, tag, tool, role, target; setting for one with its values). tools.settings.save keeps one tool (args.tool), one machine as it stands (args.machine, its name), a track\'s strings instrument (args.instrument true) or the whole channel under args.name, with folder, notes, tags, scope song or user, and role to make it the default for a kind of track. tools.settings.apply puts one on args.target as one Undo step (setting is an id, a name or default; needs base); when it listens to a track this song lacks, the refusal names it: pass args.keys to replace it or null to go without. rename changes name, folder, notes, tags or role; with args.machine and args.start (a starting point, a saved setting of that machine kept for every song, or empty) it chooses what a new machine of that kind begins with. delete sets the file aside. tools.state switches a tool (or without tool the channel) between the lettered states A to D, one Undo step each.',
  suggest: 'tools.suggest kind check (check this mix: the worst problems with place, size and confidence, the passages, the stereo lows and one line of facts per track; it changes nothing) and levels. Without args.first both only check the balance that is there, which may be meant: no fader moves and no tool is proposed. In a song of 13 tracks or more, a level fault that shows within it (a track far louder than any in the released mixes measured, a core part that is all but hidden, a passage that jumps out or falls away) is named with its place and a suggested move; what merely differs from the usual, and every level in a song with fewer tracks, comes back in questions with no suggested move. Every answer says which job was done (job, faders). Pass first only when the musician asks for a first balance of a rough mix, which brings it only a little nearer to a finished one; levels then moves what is clearly outside what is usual for its job, or a voice buried in one passage; doubtful cases are questions; no fader moves more than args.max_db, 6 by default, and a larger gap comes back as a question: ask the musician, then name the track in args.full; trim_db is a separate overall trim against clipping. Other kinds: rider (args.target: phrase-by-phrase volume), duck (who should lower whom, only in the range that covers and only while it plays), tone, comp, smooth, deess, transient, align or breath (findings), low (args.references: the range your own references keep their low end in). Also master (three masters at one loudness; target_lufs, strength, tools, reference) or match (an EQ towards reference; amount, smoothing, range_db). It saves nothing; keep a proposal with tools.keep, and pass drop (track names) to keep it without the fixes on those tracks. For a balance or a mix check, start from check, not from scratch. A suggested fix is not a verdict (quiet layers and loud solos are often meant): apply one with tools.edit only with a number, a listen or the musician\'s yes, and say what you changed and why. These are fixed rules on measurements; for a track\'s job and for tone faults our own small model judges too.',
  honesty: 'A claim about sound cites a measurement or says by ear and names who listened.',
};

// How clips on an audio track are edited. Studio's clip view writes through the same call.
export const clips = {
  read: 'get.clip with id and track; methods says per clip what makes its length and pitch (chosen, plays, and kept true where it was stretched or transposed before there was a choice and still sounds as it did); notes "1" adds what is sung in each clip: notes (index order, seconds of the recording, MIDI pitch), the likely key and suggest (cents off and the correction amount, speed_ms, key and scale Studio would propose); notes "curves" adds the pitch every 5 ms as sung and as the clip now sings it (long).',
  write: 'clip.edit with id, track, base (from get.clip) and ops, a list of steps. One call is one Undo and is refused if the clips changed since base or the track is locked. The recording is never changed. why: one sentence for the musician.',
  ops: {
    set: 'clip, any of gain_db, fade_in_s, fade_out_s, fade_in_shape, fade_out_shape (equal_gain, equal_power, linear, slow, fast), start_bar, trim_start_s, trim_end_s',
    level: 'clip, points [[seconds of the recording, dB], ...]; [] removes the line',
    copy_level: 'clip, from (another clip), at_s',
    crossfade: 'clip, with, seconds, shape',
    split: 'clip, at_s',
    remove: 'clip',
    tune: 'clip, any of amount (0-1), speed_ms, vibrato (1 as sung), drift (1 as sung), transpose (semitones), formant, key, scale (chromatic, major, minor, harmonic_minor, melodic_minor, dorian, mixolydian, major_pentatonic, minor_pentatonic)',
    note: 'clip, note (index), any of to (MIDI pitch), start, end (seconds), amount, speed_ms, vibrato, drift, formant; reset true undoes that note',
    stretch: 'clip, factor (0.5-2, length against the recording)',
    method: 'clip, method: auto (the default: chosen by what the recording is), chords (chords and whole mixes: smooth chords, tight drums; drum attacks keep their pitch when transposed, a kick\u2019s or tom\u2019s ringing body moves with the chords; to move the drums with the pitch too, use smooth or waveform), smooth (held sound, softer attacks), waveform (exact attacks, simple material; chords can waver), drums (hits as recorded on the new grid), voice (one sung line; the only one that does correction, note changes, formants and harmonies). Leave auto unless the musician hears a problem; picking any also moves a clip that kept its old sound to the new methods',
    harmony: 'clip and either add {steps (scale steps, 2 is a third), or track (a MIDI track whose notes the voice sings, copied as they are now), or notes [{a, b, pitch}], level_db, pan, formant, delay_ms, detune_cents, vibrato, mute}, or index with set {...} or remove true',
    pitch_line: 'clip, points [[seconds of the recording, semitones -24..24], ...] added to what is sung, straight between points and level beyond them; [] removes it',
    stretch_line: 'clip, points [[seconds of the recording, factor 0.5-2], ...]: how much longer that part gets, on top of stretch; [] removes it',
    repair: 'clip and either add {tool, params, from (bleed: the track leaking in)}, or id with set {params, on, from}, remove true or to (position). Steps change the whole recording before trim, pitch and level, in order. get.clip.repairs lists the tools and settings; get.clip.problems lists faults, each with a step ready to add (with a noise repair already on the clip its noise item, last, says what is left as left_db below full scale; a second noise repair is rarely needed); get.clip.listen writes what a step leaves or removes.',
    words: 'clip, words [{a, b, text}] in seconds of the recording: replaces the words kept on the clip; [] removes them',
    word: 'clip, index and either set {text, a, b, db (-36..12), fx {echo, reverb, reverse, drive 0-1, pitch -12..12, double 0-1, harmony -14..14 scale steps; 0 takes one away}} or remove true; same true gives db or fx to every time that word is sung',
    reset: 'clip: removes every edit, keeps trim and place',
  },
  words: 'To find the words: get.clip.words says whether the finder is downloaded, what each model still needs (to_download bytes) and the languages. Downloading needs the musician\'s yes to that size: then clip.words.download with model and confirm_bytes equal to to_download. clip.words with id, track, clip, language and model finds the words and keeps them on the clip (one Undo); with lyrics it places the typed words instead, which works without any download. Words marked unsure are guesses: check them with the musician. Most wrong words carry no mark: get.clip.words expect says how often each model mishears each language. Everything runs on this computer.',
};

// Checking a track's notes against the recording they came from, for the Studio's piano roll and agents alike.
export const noteCheck = {
  when: 'Before refining or humanising a performance built from a transcription, and whenever notes may be wrong, check them against the recording of that part. A wrong note played beautifully is still wrong.',
  ready: 'get.midi.check says whether the checker is downloaded (to_download bytes) and, per instrument, how often it was wrong on made-up songs (measured). Downloading needs the musician\'s yes to that size: midi.check.download with confirm_bytes equal to to_download. Everything runs on this computer.',
  check: 'midi.check with id, track, recording (an audio track of the song, or a sound file), instrument guitar, bass, keys or melody, and for a sound file offset_s (its seconds at the song\'s first beat; leave it out to have it found). It changes nothing. Each note comes back supported, contradicted or open; proposals are remove, repitch, move or add, each with an id and a confidence. Drums are not covered.',
  trust: 'Supported is not proof and contradicted is not proof: read measured for the instrument and say it with the verdicts. The part alone (a separated stem) is judged better than a full mix. Octaves, doubled parts, heavy drive and echoes are the usual traps.',
  hear: 'midi.check.listen with id, track, check and proposal writes three short clips of that place: recording, yours and proposed. Fetch one with get.midi.check.audio and file. Hearing them is how an open note is settled; say who listened.',
  accept: 'midi.check.apply with id, track, check, accept (proposal ids) and why writes only those, as one Undo step, keeping controllers and pitch bends. Accept nothing the musician has not asked for or that you cannot support with the measured rates or a listen.',
};

// The same work on many files, for the Studio's dialog and agents alike.
export const batch = {
  run: 'batch.run does one job on every sound file of folder (a full path, not its subfolders) or on the named files: repairs [{tool, params}] first (get.clip.repairs lists them), then setting (a saved channel or tool by id or name, from get.batch.settings; give id to include that song\'s own, and the folders its recordings stand in) or stages, then target {mode loudness or peak, value, ceiling_db}. New files go to out (folder/processed when left out); nothing is written over, the originals included. Options: together true for microphones of one take (shared detectors, one level change), name with {name} {n} {ext}, format same, wav, flac or aiff, bits same, 16, 24 or float, tail_s for reverb or delay tails, bpm for synced delays.',
  check: 'batch.plan with the same fields says what would happen without writing. For many or long files pass limit (files per call) and call again until waiting is 0. ok is true only when every file was processed and its result is on disk; say which failed and why. get.batch.report reads the report in out. A setting that listens to another track is refused unless without_keys is true: ask the musician first.',
};

export function describe() {
  return { actions, controls, selection, mixing, clips, noteCheck, batch, help: 'get.shelf with id and q finds a machine, effect, instrument or action by any name a musician uses and says where Studio keeps it; answer "where is the phaser?" from it. shelf.add puts one on the song by that name: an effect or machine needs target, an instrument without target makes a new track. To change a few notes, read get.midi with args.bars (a bar or first,last from 1) and write them with studio_write_midi bars. Use id for configured song, ref for current or a commit, mode beats or seconds for compare, listen switch (one version in stereo) or together (A left, B both ears, C right, each folded to mono) and muted panes, replay true to play passage [first bar, end bar] in A, then B, then C one at a time. get.commands describes native operations. command takes operation and a typed fields object. Anything that spends Colab compute (worker.colab.start, generate with where colab, and command remote.start, remote.generate, remote.midi-gen, remote.lego, remote.repaint, remote.transcribe and remote.load unless fields.state-file names the local worker) needs confirm set to START. To edit what the musician selected in the open Studio, follow selection: get.context returns a ready live binding to pass unchanged in args.live of midi or command. To check notes against a recording, follow noteCheck.' };
}

// A name an action does not take is refused, never dropped: the caller would believe it had been used.
// detail only says how long the answer is, so every action takes it.
export function refuseUnknown(name, args) {
  const item = actions.find((entry) => entry.name === name);
  if (!item) throw new Error('Unknown studio action. Use list to see available operations.');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an object of arguments.');
  // A selection binding sent outside live goes on to Studio, which refuses it and says where it belongs.
  if (['midi', 'command'].includes(name) && args.live === undefined && BINDING_FIELDS.some((key) => Object.hasOwn(args, key))) return item;
  const taken = new Set([...item.fields, 'detail', ...(item.method === 'GET' ? ['fresh'] : [])]);
  const unknown = Object.keys(args).filter((key) => args[key] !== undefined && !taken.has(key));
  if (unknown.length) {
    throw Object.assign(new Error(name + ' takes ' + (item.fields.join(', ') || 'no arguments') + '. Unknown: ' + unknown.join(', ') + '. Nothing was run.'
      + (unknown.some((key) => key === 'why' || key === 'title') ? ' why and title go beside action and args, not inside args.' : '')), { code: 'unknown_argument' });
  }
  return item;
}

export function endpoint(name, args) {
  const item = refuseUnknown(name, args);
  if (item.method === 'GET') {
    const query = { ...args, fresh: '1' };
    delete query.detail;
    return { method: item.method, path: item.path + '?' + new URLSearchParams(query) };
  }
  return { method: item.method, path: item.path, body: JSON.stringify(args) };
}
