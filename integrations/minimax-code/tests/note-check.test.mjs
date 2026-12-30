import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, findPython, get, makeSong, pluginRoot, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

// A made-up line with four mistakes written into it, checked with a stand-in for the transcriber that
// hears exactly what was played, so no download is needed. The signal check and the model are real.
const PLAY_AND_CHECK = `
import json, sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, midi_ops, project, note_check, note_check_song
line = [52, 55, 57, 59, 62, 59, 57, 55, 52, 55, 57, 64, 62, 59, 57, 52]
played = [(p, i * 0.5, 0.4) for i, p in enumerate(line)]
x = note_check_song.tones(played, 16.0)
x = 0.5 * x / np.abs(x).max()
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), 48000, subtype="FLOAT")
project.add_track(root, "Take", "stem", "stems/take.wav")
written = [{"start_beat": float(i), "dur_beat": 0.75, "pitch": p, "velocity": 90, "channel": 0, "track": 0} for i, p in enumerate(line)]
written[3]["pitch"] += 12
written[6]["pitch"] += 1
del written[10]
written.append({"start_beat": 14.0, "dur_beat": 0.75, "pitch": 69, "velocity": 90, "channel": 0, "track": 0})
written.append({"start_beat": 22.0, "dur_beat": 0.75, "pitch": 61, "velocity": 90, "channel": 0, "track": 0})
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": written,
                    "cc": [{"beat": 1.5, "ch": 0, "track": 0, "control": 64, "value": 127}],
                    "wheel": [{"beat": 2.5, "ch": 0, "track": 0, "pitch": 1200}]}, root / "midi" / "lead.mid")

def heard(audio):
    onset = np.zeros((int(len(audio) / note_check.RATE * note_check.FPS) + 1, 88), np.float32)
    frame = onset.copy()
    for pitch, start, length in played:
        i = int(round(start * note_check.FPS))
        onset[max(0, i - 2):i + 3, pitch - 21] = 0.9
        onset[i, pitch - 21] = 0.95
        frame[i:i + int(length * note_check.FPS), pitch - 21] = 0.9
    return onset, frame

note_check.basic_pitch = heard
sys.path.insert(0, sys.argv[3])
import pawmusic_helper
found = pawmusic_helper.cmd_note_check({"engine": str(Path(sys.argv[2]).parent), "song": str(root), "track": "lead", "recording": "Take", "instrument": "guitar"})
(root / "found.json").write_text(json.dumps({"check": found["check"], "notes": found["notes"], "proposals": found["proposals"]}), encoding="utf-8")
`;

// A MIDI part moved by its clip, a recording with sound before the song starts, and a save that lands mid-check.
const PLACE_AND_CHECK = `
import hashlib, json, sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, midi_ops, project, note_check, note_check_song
sys.path.insert(0, sys.argv[3])
import pawmusic_helper

line = [52, 55, 57, 59, 62, 59, 57, 55]
written = [{"start_beat": float(i), "dur_beat": 0.75, "pitch": p, "velocity": 90, "channel": 0, "track": 0} for i, p in enumerate(line)]
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": written}, root / "midi" / "lead.mid")

def take(name, played, seconds):
    x = note_check_song.tones(played, seconds)
    sf.write(root / "stems" / name, 0.5 * x / np.abs(x).max(), 48000, subtype="FLOAT")
    def heard(audio):
        onset = np.zeros((int(len(audio) / note_check.RATE * note_check.FPS) + 1, 88), np.float32)
        frame = onset.copy()
        for pitch, start, length in played:
            i = int(round(start * note_check.FPS))
            onset[max(0, i - 2):i + 3, pitch - 21] = 0.9
            onset[i, pitch - 21] = 0.95
            frame[i:i + int(length * note_check.FPS), pitch - 21] = 0.9
        return onset, frame
    note_check.basic_pitch = heard

def run(recording, **more):
    return pawmusic_helper.cmd_note_check({"engine": str(Path(sys.argv[2]).parent), "song": str(root), "track": "lead", "recording": recording, "instrument": "guitar", **more})

def brief(found):
    return {"verdicts": [n["verdict"] for n in found["notes"]], "proposals": [[p["kind"], p["to_pitch"] if "to_pitch" in p else None, p.get("to_beat")] for p in found["proposals"]], "warnings": found["warnings"]}

out = {}
take("late.wav", [(p, 2.0 + i * 0.5, 0.4) for i, p in enumerate(line)], 7.0)
project.add_track(root, "Late", "stem", "stems/late.wav")
project.update_track(root, "lead", clips=[{"start_bar": 1.0}])
out["moved"] = brief(run("Late"))
filed = run(str(root / "stems" / "late.wav"))
again = run(str(root / "stems" / "late.wav"), offset_s=filed["offset_s"])
out["round"] = {"offset": [round(filed["offset_s"], 1) + 0.0, round(again["offset_s"], 1) + 0.0], "verdicts": brief(again)["verdicts"]}
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{**n, "pitch": 60} if i == 3 else n for i, n in enumerate(written)]}, root / "midi" / "lead.mid")
wrong = run(str(root / "stems" / "late.wav"), offset_s=0.0)
clips = note_check_song.listen(root, wrong["check"], "lead", "n3")["files"]
audio, rate = sf.read(root / ".paw_cache" / "notecheck" / clips["recording"])
piece = audio[int(0.55 * rate):int(0.85 * rate)]
spectrum = np.abs(np.fft.rfft(piece * np.hanning(len(piece))))
out["heard_hz"] = round(float(np.argmax(spectrum) * rate / len(piece)))
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": written}, root / "midi" / "lead.mid")
project.update_track(root, "lead", clips=[{"start_bar": 1.0}, {"start_bar": 4.0}])
try:
    run("Late")
    out["twice"] = "checked"
except pawmusic_helper.BridgeError as exc:
    out["twice"] = str(exc)
project.update_track(root, "lead", clips=None)

take("preroll.wav", [(64, 0.25, 0.4)] + [(p, 1.0 + i * 0.5, 0.4) for i, p in enumerate(line)], 6.0)
out["preroll"] = brief(run(str(root / "stems" / "preroll.wav"), offset_s=1.0))

take("take.wav", [(p, i * 0.5, 0.4) for i, p in enumerate(line)], 5.0)
project.add_track(root, "Take", "stem", "stems/take.wav")
source = root / "midi" / "lead.mid"
before = source.read_bytes()
read = midi_ops.to_json_dict
def saved_meanwhile(path):
    midi_ops.to_json_dict = read
    midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{**n, "pitch": n["pitch"] + 1} for n in written]}, source)
    return read(path)
midi_ops.to_json_dict = saved_meanwhile
found = run("Take")
kept = json.loads((root / ".paw_cache" / "notecheck" / (found["check"] + ".json")).read_text(encoding="utf-8"))
out["race"] = {"base": [n["pitch"] for n in kept["base"]], "of": found["file_sha"] == hashlib.sha256(before).hexdigest(), "replaced": source.read_bytes() != before}
(root / "placed.json").write_text(json.dumps(out), encoding="utf-8")
`;

test('note check: a moved clip, sound before the song starts and a save mid-check are read for what they are', async () => {
  const temp = await tempDir('paw-notecheck-place-');
  const root = join(temp, 'song');
  const python = findPython();
  try {
    await makeSong({ python, root, bars: 8, tracks: [{ id: 'lead', notes: [] }] });
    execFileSync(python, ['-B', '-c', PLACE_AND_CHECK, root, join(repoRoot, 'Tools'), join(pluginRoot, 'miniapp', 'node')], { timeout: 180000, windowsHide: true });
    const out = JSON.parse(await readFile(join(root, 'placed.json'), 'utf8'));
    assert.deepEqual(out.moved, { verdicts: Array(8).fill('supported'), proposals: [], warnings: [] });
    assert.deepEqual(out.round, { offset: [0, 0], verdicts: Array(8).fill('supported') });
    assert.ok(Math.abs(out.heard_hz - 247) < 8, 'the recording clip is the moved note, B3, not ' + out.heard_hz + ' Hz');
    assert.match(out.twice, /more than one clip/);
    assert.deepEqual(out.preroll, { verdicts: Array(8).fill('supported'), proposals: [], warnings: [] });
    assert.deepEqual(out.race, { base: [52, 55, 57, 59, 62, 59, 57, 55], of: true, replaced: true });
  } finally {
    await cleanup(temp);
  }
});

test('note check: verdicts and proposals change nothing until accepted, and one Undo takes them back', async () => {
  const temp = await tempDir('paw-notecheck-');
  const root = join(temp, 'song');
  const home = join(temp, 'checker');
  const python = findPython();
  const before = process.env.PAWMUSIC_NOTECHECK_HOME;
  process.env.PAWMUSIC_NOTECHECK_HOME = home;
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 8, tracks: [{ id: 'lead', notes: [] }] });
    execFileSync(python, ['-B', '-c', PLAY_AND_CHECK, root, join(repoRoot, 'Tools'), join(pluginRoot, 'miniapp', 'node')], { timeout: 120000, windowsHide: true });
    const found = JSON.parse(await readFile(join(root, 'found.json'), 'utf8'));
    const { check } = found;
    assert.deepEqual(found.proposals.map((p) => [p.id, p.kind, p.to_pitch]), [['n3', 'repitch', 59], ['n6', 'repitch', 57], ['n16', 'remove', undefined], ['a57@10', 'add', 57]]);
    const doubled = found.notes.find((note) => note.beat === 14 && note.pitch === 69);
    assert.equal(doubled.verdict, 'open', 'an octave above a sounding note cannot be called wrong');
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const midi = async () => (await get(studio.base, '/api/midi?id=demo&track=lead')).data;
    const rows = async () => (await midi()).to_json.notes.map((n) => [n.start_beat, n.pitch]);
    const original = await midi();

    const status = (await get(studio.base, '/api/midi/check')).data;
    assert.deepEqual(status.instruments, ['guitar', 'bass', 'keys', 'melody']);
    assert.equal(status.installed, false);
    const unconfirmed = await post(studio.base, '/api/midi/check/download', { confirm_bytes: status.to_download - 1 });
    assert.equal(unconfirmed.status, 400);
    assert.match(unconfirmed.data.error.message, new RegExp(String(status.to_download)));
    assert.deepEqual(await readdir(home).catch(() => []), []);
    const missing = await post(studio.base, '/api/midi/check', { id: 'demo', track: 'lead', recording: 'Take', instrument: 'guitar' });
    assert.equal(missing.status, 409);
    assert.equal(missing.data.error.code, 'note_check_missing');

    const listen = await post(studio.base, '/api/midi/check/listen', { id: 'demo', track: 'lead', check, proposal: 'n3' });
    assert.equal(listen.status, 200, JSON.stringify(listen.data));
    for (const name of ['recording', 'yours', 'proposed']) {
      const clip = await studio.fetch(studio.base + '/api/midi/check/audio?id=demo&track=lead&file=' + listen.data.files[name]);
      assert.equal(clip.status, 200);
      assert.equal(clip.headers.get('content-type'), 'audio/wav');
      assert.ok((await clip.arrayBuffer()).byteLength > 1000);
    }
    const undecided = found.notes.find((note) => note.verdict === 'open');
    const compare = await post(studio.base, '/api/midi/check/listen', { id: 'demo', track: 'lead', check, proposal: 'u' + undecided.note });
    assert.equal(compare.status, 200, JSON.stringify(compare.data));
    assert.deepEqual(Object.keys(compare.data.files), ['recording', 'yours']);
    const outside = await get(studio.base, '/api/midi/check/audio?id=demo&track=lead&file=..%2F..%2Fsong.json');
    assert.notEqual(outside.status, 200);
    assert.deepEqual(await rows(), original.to_json.notes.map((n) => [n.start_beat, n.pitch]));
    assert.equal((await midi()).file_sha, original.file_sha);

    const unknown = await post(studio.base, '/api/midi/check/apply', { id: 'demo', track: 'lead', check, accept: ['n99'] });
    assert.equal(unknown.status, 400);
    const locked = await post(studio.base, '/api/track/lock', { id: 'demo', track: 'lead', locked: true });
    assert.equal(locked.status, 200, JSON.stringify(locked.data));
    const refused = await post(studio.base, '/api/midi/check/apply', { id: 'demo', track: 'lead', check, accept: ['n3'] });
    assert.equal(refused.data.error.code, 'track_locked');
    await post(studio.base, '/api/track/lock', { id: 'demo', track: 'lead', locked: false });

    mcp = startMcp({ mcpData: join(temp, 'data') });
    const act = async (action, args) => {
      const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
      assert.equal(reply.result.isError, false, reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    };
    const heard = await act('midi.check.listen', { id: 'demo', track: 'lead', check, proposal: 'n3' });
    const clip = await act('get.midi.check.audio', { id: 'demo', track: 'lead', file: heard.files.proposed });
    assert.equal((await readFile(clip.path)).subarray(0, 4).toString(), 'RIFF');
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'midi.check.apply', args: { id: 'demo', track: 'lead', check, accept: ['n3', 'n6', 'a57@10', 'n16'], why: 'What the take plays.' } } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    const line = [52, 55, 57, 59, 62, 59, 57, 55, 52, 55, 57, 64, 62, 59, 57, 52];
    assert.deepEqual(await rows(), [...line.map((pitch, beat) => [beat, pitch]), [14, 69]].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    const after = await midi();
    assert.deepEqual(after.to_json.cc, original.to_json.cc);
    assert.deepEqual(after.to_json.wheel, original.to_json.wheel);
    const journal = (await get(studio.base, '/api/journal?id=demo')).data;
    assert.match(JSON.stringify(journal), /What the take plays\./);

    const undone = await post(studio.base, '/api/undo', { id: 'demo' });
    assert.equal(undone.status, 200, JSON.stringify(undone.data));
    assert.equal((await midi()).file_sha, original.file_sha);

    // One spot, then two more from the same check: each accept is its own Undo.
    const apply = (accept) => post(studio.base, '/api/midi/check/apply', { id: 'demo', track: 'lead', check, accept });
    const one = await apply(['n3']);
    assert.equal(one.data.written, true, JSON.stringify(one.data));
    const afterOne = await rows();
    const two = await apply(['n6', 'a57@10']);
    assert.equal(two.data.written, true, JSON.stringify(two.data));
    const afterTwo = await rows();
    assert.deepEqual(afterTwo.filter(([beat]) => [3, 6, 10].includes(beat)), [[3, 59], [6, 57], [10, 57]]);
    assert.equal((await post(studio.base, '/api/undo', { id: 'demo' })).status, 200);
    assert.deepEqual(await rows(), afterOne);
    assert.equal((await post(studio.base, '/api/undo', { id: 'demo' })).status, 200);
    assert.equal((await midi()).file_sha, original.file_sha);
  } finally {
    mcp?.close();
    await studio?.close();
    if (before === undefined) delete process.env.PAWMUSIC_NOTECHECK_HOME;
    else process.env.PAWMUSIC_NOTECHECK_HOME = before;
    await cleanup(temp);
  }
});

test('note check: an agent reads the notes that need a decision, within the limit', async () => {
  const { shorten, LIMIT } = await import('../miniapp/node/answers.mjs');
  const notes = Array.from({ length: 900 }, (_, i) => ({ note: i, beat: i / 4, pitch: 60, dur: 0.25, verdict: i % 3 ? 'supported' : 'open', score: 0.4 }));
  const proposals = Array.from({ length: 400 }, (_, i) => ({ id: 'n' + i, kind: 'remove', confidence: i / 400 }));
  const full = { counts: { supported: 600, open: 300 }, notes, proposals };
  const short = shorten('midi.check', {}, full);
  assert.ok(JSON.stringify(short).length <= LIMIT);
  assert.equal(short.notes, undefined);
  assert.ok(short.not_supported.every((row) => row[3] === 'open'));
  assert.equal(short.not_supported.length + short.not_listed, 300);
  assert.equal(short.proposals.length + short.proposals_not_listed, 400);
  assert.equal(short.proposals[0].id, 'n399');
  assert.equal(shorten('midi.check', { detail: true }, full).notes.length, 900);
});
