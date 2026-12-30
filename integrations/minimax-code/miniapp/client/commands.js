import { $, state, h, clear } from '/state.js';
import { getJson, postJson } from '/api.js';
import { flushSave } from '/midi.js';
import { hooks } from '/hooks.js';
import { actions, endpoint } from '/actions.mjs';
import { control } from '/control.js';

function field(name, schema, required, value) {
  let input;
  if (schema.enum) {
    input = h('select', {}, h('option', { value: '', text: 'Choose…' }),
      schema.enum.map((key) => h('option', { value: key, text: key })));
  } else if (schema.type === 'array') {
    input = h('textarea', { rows: 3, placeholder: 'One item per line' });
  } else {
    const number = ['number', 'integer'].includes(schema.type);
    input = h('input', { type: schema.writeOnly ? 'password' : number ? 'number' : schema.type === 'boolean' ? 'checkbox' : 'text',
      step: number ? schema.type === 'integer' ? 1 : 'any' : null, pattern: schema.pattern, autocomplete: 'off',
      placeholder: schema.default == null ? '' : String(schema.default) });
  }
  input.name = name;
  input.required = required;
  if (value) input.value = value;
  const label = h('label', { class: 'field' }, name.replaceAll('_', ' ').replaceAll('-', ' ') + (required ? ' *' : ''),
    input, schema.description && h('span', { class: 'muted', text: schema.description }));
  return { label, read() {
    if (input.type === 'checkbox') return input.checked;
    if (input.value === '') return undefined;
    if (schema.type === 'array') return input.value.split(/\r?\n/).filter(Boolean);
    return input.type === 'number' ? input.valueAsNumber : input.value;
  } };
}

export function mountCommands() {
  const dialog = $('commands');
  const search = $('command-search');
  const picker = $('command-choice');
  const fields = $('command-fields');
  const output = $('command-result');
  const submit = $('command-submit');
  let registry = {};
  let inputs;
  let form;
  let text;
  const songPath = () => state.config?.songs?.find((item) => item.id === state.songId)?.dir;
  function show() {
    clear(fields);
    output.textContent = '';
    inputs = {};
    form = registry[picker.value];
    submit.disabled = !picker.value;
    if (!picker.value) return;
    if (form) {
      for (const [name, schema] of Object.entries(form.properties)) {
        const input = field(name, schema, form.required.includes(name), name === 'song_dir' && picker.value !== 'project.init' ? songPath() : '');
        fields.append(input.label);
        inputs[name] = input;
      }
    } else {
      const action = actions.find((entry) => 'studio/' + entry.name === picker.value);
      const defaults = {};
      if (action.fields.includes('id')) defaults.id = state.songId;
      if (action.fields.includes('track')) defaults.track = state.selected;
      if (action.fields.includes('tag')) defaults.tag = state.tag || 'studio';
      text = h('textarea', { rows: 6, spellcheck: 'false' });
      text.value = JSON.stringify(defaults, null, 2);
      fields.append(h('label', { class: 'field' }, 'Studio arguments (JSON)', text),
        h('p', { class: 'muted', text: action.fields.join(' · ') || 'No arguments needed.' }));
    }
    submit.textContent = 'Run ' + picker.selectedOptions[0].textContent;
  }
  function filter() {
    clear(picker);
    const query = search.value.toLowerCase().trim().split(/\s+/);
    const choices = [...Object.keys(registry), ...actions.map((entry) => 'studio/' + entry.name)];
    for (const key of choices.sort()) {
      const label = key.replace('studio/', 'Studio · ').replaceAll('.', ' ').replaceAll('-', ' ');
      if (query.every((word) => (label.toLowerCase() + ' ' + key).includes(word))) {
        picker.append(h('option', { value: key, text: label }));
      }
    }
    show();
  }
  picker.addEventListener('change', show);
  search.addEventListener('input', filter);
  $('commands-open').addEventListener('click', async () => {
    search.value = '';
    dialog.showModal();
    search.focus();
    filter();
    try { registry = await getJson('/api/commands'); filter(); }
    catch (error) { output.textContent = error.message; }
  });
  $('commands-close').addEventListener('click', () => dialog.close());
  $('command-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || !(await flushSave())) return;
    submit.disabled = picker.disabled = search.disabled = true;
    output.textContent = 'Running…';
    try {
      let result;
      let reload = false;
      if (form) {
        const operation = picker.value;
        const values = Object.fromEntries(Object.entries(inputs).map(([name, entry]) => [name, entry.read()]).filter(([, value]) => value !== undefined));
        const tied = values.song_dir && values.song_dir === songPath();
        result = await postJson('/api/command', { operation, fields: values, id: tied ? state.songId : undefined });
        reload = Boolean(tied);
      } else {
        const name = picker.value.slice('studio/'.length);
        const args = JSON.parse(text.value);
        if (name === 'transport' || name === 'compare') {
          if (name === 'compare') dialog.close();
          result = await control(name, args);
        } else {
          const request = endpoint(name, args);
          if (name === 'get.audio') {
            const audio = h('audio', { controls: true, src: request.path });
            clear(output);
            output.append(audio);
            return;
          }
          result = request.method === 'POST' ? await postJson(request.path, args) : await getJson(request.path);
          reload = request.method === 'POST' && args.id === state.songId;
        }
      }
      output.textContent = JSON.stringify(result, null, 2);
      if (reload) await hooks.loadSong(state.songId, { keepTag: true });
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = picker.disabled = search.disabled = false; }
  });
}
