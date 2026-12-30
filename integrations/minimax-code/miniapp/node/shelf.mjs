// The shelf as this computer can play it: the table of names, what of it is installed, and the
// instrument files in the trusted folders. Studio's shelf, its search and the agent read the same answer.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { where } from '../client/names.mjs';

const HOW = 'Run setup.cmd in your pawmusic folder: it installs pawmusic\'s sound banks and instruments.';
const STRINGS_WITHOUT = ' The modelled strings need no sound bank: Modelled guitar, Palm-muted guitar, Lead guitar and Modelled bass.';

export async function readNames() {
  return JSON.parse(await readFile(new URL('../client/names.json', import.meta.url), 'utf8')).entries;
}

const own = (type, group, file) => ({
  id: type + ':' + file.path, kind: 'instrument', name: file.name, group, line: type === 'vst3' ? 'VST3 plug-in' : 'SFZ instrument',
  also: [type, 'plug-in'], engine: { type, path: file.path }, installed: true,
});

export async function readMachines() {
  const { about, ...table } = JSON.parse(await readFile(new URL('../client/machines.json', import.meta.url), 'utf8'));
  return table;
}

/** The machine and strings settings saved for every song, which the engine keeps in the Studio's data folder. */
export async function ownSounds(dataDir) {
  const folder = join(dataDir, 'settings');
  const names = await readdir(folder).catch(() => []);
  const found = await Promise.all(names.filter((name) => /^s[0-9a-f]{12}\.json$/.test(name)).slice(0, 500).map(async (name) => {
    try {
      const kept = JSON.parse(await readFile(join(folder, name), 'utf8'));
      if (typeof kept.name !== 'string') return null;
      if (kept.what === 'instrument') return kept.engine?.type === 'strings' && typeof kept.engine.name === 'string' ? { id: kept.id, name: kept.name, engine: kept.engine } : null;
      return kept.what === 'machine' && typeof kept.machine?.name === 'string' ? { id: kept.id, name: kept.name, machine: kept.machine.name } : null;
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

// Each starting point of a machine, and each saved as his own, is an entry of the machine's entry: found by
// its name and added like any other, and listed under its machine instead of on the shelf itself.
function sounds(entries, machines, mine) {
  return entries.filter((entry) => entry.kind === 'machine' && machines[entry.machine]).flatMap((entry) => {
    const of = { kind: 'machine', of: entry.id, machine: entry.machine, ...(entry.only ? { only: entry.only } : {}) };
    return [
      ...mine.filter((kept) => kept.machine === entry.machine).map((kept) => (
        { ...of, id: entry.id + ':' + kept.id, setting: kept.id, name: kept.name, group: entry.name, line: 'Your ' + entry.name + ' sound', also: [entry.name + ' ' + kept.name] })),
      ...Object.entries(machines[entry.machine].characters).map(([key, character]) => (
        { ...of, id: entry.id + ':' + key, character: key, name: entry.name + ': ' + character.name, group: character.group || entry.name, line: character.line, also: [character.name + ' ' + entry.name] })),
    ];
  });
}

// His own strings setups are instruments of their own, listed with the strings and found by their names.
function ownStrings(listed, mine) {
  return mine.filter((kept) => kept.engine).flatMap((kept) => {
    const like = listed.find((entry) => entry.engine?.type === 'strings' && !entry.of && entry.engine.name === kept.engine.name);
    if (!like) return [];
    return [{ id: 'strings:' + kept.id, kind: 'instrument', of: like.id, own: true, name: kept.name, group: 'Yours', line: 'Your strings sound',
      also: ['strings ' + kept.name], engine: kept.engine, installed: like.installed, ...(like.installed ? {} : { how: like.how }), where: like.where }];
  });
}

export function shelfEntries(entries, here, machines = {}, mine = []) {
  const listed = entries.map((entry) => {
    if (entry.kind !== 'instrument') return entry;
    // A sound of an instrument is installed when that instrument is.
    const { type, bank, name, preset } = (entry.choice ? entries.find((other) => other.id === entry.of) : entry).engine;
    const installed = type === 'sfz' ? Boolean(here?.banks?.[bank]) : type === 'paw' ? Boolean(here?.paw?.[name])
      : type === 'strings' ? Boolean(here?.strings?.[preset || name]) : true;
    return { ...entry, installed, ...(installed ? {} : { how: type === 'strings' ? HOW + STRINGS_WITHOUT : HOW }) };
  });
  listed.push(...(here?.sfz || []).map((file) => own('sfz', 'Your SFZ files', file)));
  listed.push(...(here?.vst3 || []).map((file) => own('vst3', 'Plug-ins', file)));
  listed.push(...sounds(entries, machines, mine));
  listed.push(...ownStrings(listed, mine));
  return listed.map((entry) => ({ ...entry, where: where(entry) }));
}

/** A free track name after the instrument's own. */
export function trackNameFor(name, taken) {
  const stem = String(name).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\.\.+/g, '.').replace(/^[\s.-]+|[\s.]+$/g, '').slice(0, 70) || 'Track';
  const used = new Set(taken.map((item) => item.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? stem : stem + ' ' + n;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
