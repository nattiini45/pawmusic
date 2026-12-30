// One proactive question after a save, asked through the host's own question surface.
//
// The engine's read-only snapshot script decides whether the song's history supports one specific
// question. If the client declared MCP elicitation, the host shows it natively and the answer comes
// back in this tool result. Otherwise the question travels in the result for the agent to ask with
// its own question tool or in chat. It is never both. Nothing here is stored: the only memory is which
// questions this connection already offered, so retries and repeated saves stay quiet.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { interpreterFor, pythonFor } from './lib.mjs';

// Codex advertises form elicitation but declines it without showing a form (openai/codex#60158).
const DECLINES_WITHOUT_ASKING = new Set(['codex-mcp-client']);
const SCRIPT = ['workflows', 'snapshot-lessons', 'snapshot_lessons.py'];
// Less time than this left in the budget: no form that would close at once; the question travels in the result.
const MIN_FORM_MS = 1000;
const HOW = 'Ask this once, in your own words if needed, with your own question tool if you have one '
  + '(for example AskUserQuestion, request_user_input, clarify or ask_user); otherwise ask it in one short chat message. '
  + 'Offer the options plus a free answer and allow skipping. Do not wait for an answer to carry on. '
  + 'If you ask it, also post it with studio_ask so Studio shows it. '
  + 'If no person is present, do not ask. Drop it if the song or version has changed since.';

// The save is already committed while the form is open, so the whole call must end before the host gives up on it:
// the MCP TypeScript SDK's default request timeout is 60 s. The budget counts from the start of the save call.
// Hosts that cancel the call close the form early.
export function createQuestions({ send, timeoutMs = Number(process.env.PAWMUSIC_QUESTION_TIMEOUT_MS) || 50000, run = checkpoint, report = async () => {} } = {}) {
  let client = { name: '', form: false };
  const offered = new Set();
  const quietSongs = new Set();
  const waiting = new Map();
  const sent = new Set();
  const saves = new Map();
  const byArgs = new WeakMap();
  const latest = new Map();
  const showing = new Set();
  const forms = new Map();
  const withheld = new Set();
  let next = 0;
  let turns = 0;

  function negotiate(params) {
    const caps = params && params.capabilities && params.capabilities.elicitation;
    const name = String((params && params.clientInfo && params.clientInfo.name) || '');
    const form = Boolean(caps && typeof caps === 'object' && (caps.form || !caps.url));
    client = { name, form: form && !DECLINES_WITHOUT_ASKING.has(name) };
  }

  // Responses to our own requests carry an id and no method. A late one is dropped, never answered.
  // A host that cancels a save while its form is open gets the form withdrawn and no reply to the cancelled call.
  // Each save call is remembered by its request id and by the arguments object the tool handler receives, with the
  // song id normalized as the handler does, its deadline, and its turn: only the newest save of a song may ask.
  function receive(message) {
    if (!message) return false;
    if (message.method === 'tools/call' && message.params && message.params.name === 'studio_snapshot') {
      const args = message.params.arguments;
      const songId = args && typeof args === 'object' && typeof args.songId === 'string' ? args.songId.trim() : '';
      if (songId && message.id !== undefined && message.id !== null) {
        const turn = ++turns;
        saves.set(message.id, { songId, deadline: Date.now() + timeoutMs, turn });
        latest.set(songId, turn);
        byArgs.set(args, message.id);
      }
      return false;
    }
    if (message.method === 'notifications/cancelled') {
      const callId = message.params && message.params.requestId;
      if (!saves.has(callId)) return false;
      withheld.add(callId);
      const close = forms.get(callId);
      if (close) close();
      return true;
    }
    if (message.method !== undefined || !sent.has(message.id)) return false;
    const settle = waiting.get(message.id);
    waiting.delete(message.id);
    if (settle) settle(message);
    return true;
  }

  // Every outgoing message passes here: the reply to a save call ends that call.
  function withhold(message) {
    if (!message || message.method !== undefined) return false;
    saves.delete(message.id);
    if (!withheld.has(message.id)) return false;
    withheld.delete(message.id);
    return true;
  }

  function elicit(found, callId, waitMs) {
    const id = 'pawmusic-question-' + ++next;
    // Four choices at most: some hosts (Hermes) only render short enums as choices and add their own "Other".
    const choices = [...found.options.map((o) => o.label), found.skip];
    const params = {
      message: found.question,
      requestedSchema: {
        type: 'object',
        properties: {
          purpose: { type: 'string', title: found.header, description: 'Pick the closest, or skip.', enum: choices },
          words: { type: 'string', title: found.free_text + ', in your words', maxLength: 300 },
        },
      },
    };
    return new Promise((resolve) => {
      const stop = (reason, outcome) => {
        clearTimeout(timer);
        waiting.delete(id);
        forms.delete(callId);
        send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } });
        resolve(outcome);
      };
      const timer = setTimeout(() => stop('No answer; carrying on.', { timeout: true }), waitMs);
      if (callId !== undefined) forms.set(callId, () => stop('The save call was cancelled.', { interrupted: true }));
      waiting.set(id, (message) => {
        clearTimeout(timer);
        forms.delete(callId);
        resolve(message);
      });
      sent.add(id);
      send({ jsonrpc: '2.0', id, method: 'elicitation/create', params });
    });
  }

  // Only a save that is the one open call for its song may ask; with two in flight the call cannot be told apart.
  // A save asks only while it is still the newest save of its song, no form for that song is on screen, its call was
  // not cancelled, and its deadline has not passed. The check itself stops at the same deadline.
  async function afterSave({ config, song, commit, args }) {
    if (process.env.PAWMUSIC_SNAPSHOT_QUESTIONS === 'off' || quietSongs.has(song.id)) return undefined;
    const callId = args && typeof args === 'object' ? byArgs.get(args) : undefined;
    const save = saves.get(callId) || { deadline: Date.now() + timeoutMs };
    const left = () => save.deadline - Date.now();
    const free = () => (save.turn === undefined || latest.get(song.id) === save.turn) && !showing.has(song.id) && !withheld.has(callId);
    if (!free() || left() <= 0) return undefined;
    const found = await run(config, song.dir, commit, left());
    if (!found || found.ask !== true || offered.has(found.key) || !free()) return undefined;
    offered.add(found.key);
    const base = { songId: song.id, commit, why: found.why, evidence: found.evidence, use: found.use };
    const waitMs = left();
    if (client.form && waitMs >= MIN_FORM_MS) {
      showing.add(song.id);
      let reply;
      // The follow view shows the question while the host's form is open. It never holds the form up.
      const shown = Promise.resolve(report('/api/follow/ask', { id: song.id, question: String(found.question).slice(0, 200), choices: found.options.map((o) => String(o.label)).slice(0, 4) })).catch(() => {});
      try {
        reply = await elicit(found, callId, waitMs);
      } finally {
        showing.delete(song.id);
        const picked = reply?.result?.action === 'accept' ? reply.result.content?.words || reply.result.content?.purpose : '';
        void shown.then(() => report('/api/follow/ask', { id: song.id, answered: String(picked || 'No answer').slice(0, 120) })).catch(() => {});
      }
      if (!reply.error) {
        const result = reply.result || {};
        const asked = { ...base, asked: 'once, through the host question form (MCP elicitation)', question: found.question };
        if (reply.timeout || reply.interrupted || result.action !== 'accept') {
          quietSongs.add(song.id);
          const outcome = reply.timeout ? 'no answer' : reply.interrupted ? 'interrupted'
            : result.action === 'decline' ? 'declined' : 'dismissed';
          return { ...asked, outcome, note: 'Carry on. Do not ask it again. This says nothing about the music, and the '
            + 'host may have answered on the person\'s behalf.' };
        }
        const content = result.content && typeof result.content === 'object' ? result.content : {};
        const answer = {};
        if (typeof content.purpose === 'string' && content.purpose !== found.skip) answer.choice = content.purpose.slice(0, 120);
        if (typeof content.words === 'string' && content.words.trim()) answer.words = content.words.trim().slice(0, 300);
        return { ...asked, outcome: Object.keys(answer).length ? 'answered' : 'skipped', answer,
          note: 'Do not ask it again. Use the reply in this conversation only; it is not a stored preference.' };
      }
    }
    return { ...base, ask_the_person: { question: found.question, header: found.header, options: found.options,
      free_text: found.free_text, skip: found.skip }, how: HOW };
  }

  return { negotiate, receive, withhold, afterSave, get client() { return { ...client }; } };
}

// Run the engine's read-only snapshot script. Any failure means no question, never a failed save.
export async function checkpoint(config, songDir, commit, limitMs = 30000) {
  const script = join(config.engine || '', ...SCRIPT);
  if (!config.engine || !existsSync(script)) return undefined;
  const { command, env } = await interpreterFor(pythonFor(config));
  const args = ['-B', script, songDir, '--checkpoint', '--json', ...(commit ? ['--at', String(commit)] : [])];
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => child.kill(), Math.max(0, Math.min(30000, limitMs)));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve(undefined); });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(code === 0 ? JSON.parse(out) : undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}
