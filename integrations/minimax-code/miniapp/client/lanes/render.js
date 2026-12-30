// One group of tracks in its own core, run ahead of the playhead with the same core file and the
// same blocks as the export. Each track's output is the sound after its tools, as the audio
// thread's core takes it with that track held (paw_tap, paw_hold).
import { Core, BLOCK } from '../core-host.js';

// Frames rendered and sent at a time.
export const CHUNK = BLOCK * 8;

// The song frame the unwrapped frame u plays: past the end of a loop it goes round it.
export const wrap = (u, loop) => (loop && loop[1] > loop[0] && u >= loop[1] ? loop[0] + ((u - loop[0]) % (loop[1] - loop[0])) : u);

export class Group {
  constructor(bytes) {
    this.core = new Core(bytes);
    this.layout = null;
    this.members = [];
    this.expected = null;
    this.pointers = null;
  }

  load(song, sounds = []) {
    this.layout = this.core.load(song, sounds);
    this.members = this.layout.inputs.filter((input) => input.kind === 'track').map((input) => input.name);
    this.metered = this.members.map((name) => this.layout.tools.filter((tool) => tool.meters.length && tool.name.startsWith('track:') && tool.name.slice(6, tool.name.lastIndexOf('/')) === name));
    this.pointers = null;
  }

  loadLevels(values) {
    const tools = new Set(this.layout.tools.map((tool) => tool.name));
    const lanes = values.lanes.filter((lane) => tools.has(lane.name));
    if (lanes.length) this.core.loadLanes({ hop: values.hop, lanes, peaks: [] });
    return lanes.length;
  }

  // The next block rendered is the first after a jump.
  restart() {
    this.expected = null;
  }

  bind() {
    const w = this.core.w;
    const inputs = this.members.map((_, i) => w.paw_input(i));
    const taps = this.members.map((_, i) => w.paw_tap(i));
    this.pointers = { buffer: w.memory.buffer, inputs: inputs.map((p) => this.core.view(p)), taps: taps.map((p) => this.core.view(p)) };
  }

  // Renders the block at unwrapped frame u. read(name, frame, count, left, right, at) puts the stem of
  // a track there. out, when given, takes [left, right] of each member from frame 'at' on.
  block(u, loop, read, out, at) {
    const w = this.core.w;
    const position = wrap(u, loop);
    if (this.expected === null) {
      w.paw_seek(position);
      w.paw_loop(loop?.[0] ?? 0, loop?.[1] ?? 0);
    } else if (position !== this.expected) w.paw_jump(position);
    this.expected = position + BLOCK;
    if (!this.pointers || this.pointers.buffer !== w.memory.buffer) this.bind();
    for (let i = 0; i < this.members.length; i += 1) {
      const [left, right] = this.pointers.inputs[i];
      // A loop can turn inside the block: the stems go round sample for sample.
      let done = 0;
      while (done < BLOCK) {
        const frame = wrap(u + done, loop);
        const count = loop && loop[1] > loop[0] && frame < loop[1] ? Math.min(BLOCK - done, loop[1] - frame) : BLOCK - done;
        read(this.members[i], frame, count, left, right, done, u + done);
        done += count;
      }
    }
    w.paw_run();
    if (this.pointers.buffer !== w.memory.buffer) this.bind();
    if (!out) return;
    for (let i = 0; i < this.members.length; i += 1) {
      const [left, right] = this.pointers.taps[i];
      out[i][0].set(left, at);
      out[i][1].set(right, at);
    }
  }

  set(track, tool, control, value) {
    const found = this.layout.tools.find((t) => t.name === 'track:' + track + '/' + tool);
    if (found) this.core.set(found.node, control, value);
  }

  fader(track, gain_db, pan, on, read) {
    const input = this.members.indexOf(track);
    if (input >= 0) this.core.w.paw_fader(input, gain_db, pan, on ? 1 : 0, read);
  }

  // Writes the meters of one member's tools into values from 'at' on. Returns where the next start.
  meters(member, values, at) {
    const tools = this.metered[member];
    if (!tools.length) return at;
    const all = new Float32Array(this.core.w.memory.buffer, this.core.w.paw_meters(), this.layout.meter_count);
    for (const tool of tools) {
      for (let i = 0; i < tool.meters.length; i += 1) values[at + i] = all[tool.meter_at + i];
      at += tool.meters.length;
    }
    return at;
  }

  get meterCount() {
    return this.metered.reduce((sum, tools) => tools.reduce((n, tool) => n + tool.meters.length, sum), 0);
  }
}
