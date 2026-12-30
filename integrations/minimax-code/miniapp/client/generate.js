import { $, state, h, clear, facts, trackIds, track, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { askDialog } from '/dialogs.js';
import { cancelJob, pollJobs } from '/jobs.js';

export function workerModels(role) {
  if (!state.worker) return [];
  const where = state.worker.where === 'colab' ? 'colab' : 'local';
  const models = where === 'colab' ? [] : state.worker.local.models || [];
  return models.filter((model) => !role || (model.roles || []).includes(role));
}

export function renderGenerate() {
  const pane = $('pane-generate');
  clear(pane);
  const worker = state.worker || { local: { running: false, models: [] }, colab: {} };
  const where = state.worker ? state.worker.where : 'local';
  const running = where === 'local' ? worker.local.running : worker.colab.status === 'running';
  const localRadio = h('input', { type: 'radio', name: 'where', value: 'local', onchange: () => setWhere('local') });
  localRadio.checked = where === 'local';
  const colabRadio = h('input', { type: 'radio', name: 'where', value: 'colab', onchange: () => setWhere('colab') });
  colabRadio.checked = where === 'colab';
  pane.append(
    h(
      'div',
      { class: 'group' },
      h('h3', { text: 'Where' }),
      h('div', { class: 'row' }, h('label', { class: 'check' }, localRadio, 'This computer'), h('label', { class: 'check' }, colabRadio, 'Colab GPU (billed)')),
      h('p', {
        class: 'muted',
        text: where === 'local' ? 'Runs the engine worker on this machine. Install a model runtime to generate music locally.' : 'Runs the engine worker on a Colab GPU. Compute units are billed while the VM runs.',
      }),
    ),
  );
  const statusTag = h('span', { class: 'tag ' + (running ? 'good' : ''), text: running ? 'Running' : 'Stopped' });
  const buttons = h('div', { class: 'row' });
  if (where === 'local') {
    buttons.append(
      h('button', { type: 'button', class: 'btn', text: 'Start local worker', disabled: running, onclick: () => void workerAction('/api/worker/local/start', {}) }),
      h('button', { type: 'button', class: 'btn', text: 'Stop', disabled: !running, onclick: () => void workerAction('/api/worker/local/stop', {}) }),
    );
  } else {
    buttons.append(
      h('button', {
        type: 'button',
        class: 'btn',
        text: 'Start GPU',
        disabled: running,
        onclick: async () => {
          const confirm = await askDialog({
            title: 'Start a Colab GPU?',
            text: 'This allocates a GPU VM in your Colab account and bills compute units until you stop it. The studio never stops it automatically.',
            word: 'START',
            confirmLabel: 'Start GPU',
          });
          if (confirm) void workerAction('/api/worker/colab/start', { session: 'pawmusic', gpu: 'auto', policy: 'commercial', confirm });
        },
      }),
      h('button', { type: 'button', class: 'btn', text: 'Stop GPU', disabled: !running, onclick: () => void workerAction('/api/worker/colab/stop', {}) }),
    );
  }
  pane.append(h('div', { class: 'group' }, h('h3', { text: 'Worker' }), h('div', { class: 'row' }, statusTag, buttons), h('p', { class: 'muted', text: where === 'local' ? (worker.local.endpoint ? 'Endpoint ' + worker.local.endpoint : 'Not started.') : 'Colab state: ' + (worker.colab.status || 'no session') + (worker.colab.gpu ? ' · ' + worker.colab.gpu : '') })));

  const roleSelect = h(
    'select',
    { id: 'gen-role', 'aria-label': 'What to generate' },
    h('option', { value: 'generate', text: 'New audio stem from text' }),
    h('option', { value: 'midi_generate', text: 'MIDI track from text' }),
    h('option', { value: 'lego', text: 'Isolated stem locked to the mix' }),
    h('option', { value: 'repaint', text: 'Repaint a span of a stem' }),
  );
  roleSelect.value = state.genForm.role;
  roleSelect.addEventListener('change', (event) => {
    state.genForm.role = event.target.value;
  });
  const used = trackIds().map((id) => /^ai(\d+)$/.exec(id)).filter(Boolean).map((match) => Number(match[1]));
  const keep = (key) => (event) => {
    state.genForm[key] = event.target.value;
  };
  const nameInput = h('input', { id: 'gen-name', type: 'text', value: state.genForm.name || 'ai' + ((used.length ? Math.max(...used) : 0) + 1), autocomplete: 'off', oninput: keep('name') });
  const promptInput = h('textarea', { id: 'gen-prompt', rows: '3', placeholder: 'Describe the part: instrument, feel, rhythm.', oninput: keep('prompt') });
  promptInput.value = state.genForm.prompt;
  const engineSelect = h('select', { id: 'gen-engine', 'aria-label': 'Model', onchange: keep('engine') });
  const seedInput = h('input', { id: 'gen-seed', type: 'text', value: state.genForm.seed, autocomplete: 'off', oninput: keep('seed') });
  const stemSelect = h('select', { id: 'gen-stem', 'aria-label': 'Stem to repaint', onchange: keep('stem') }, trackIds().filter((id) => track(id).kind === 'stem').map((id) => h('option', { value: id, text: id })));
  if (state.genForm.stem && trackIds().indexOf(state.genForm.stem) >= 0) stemSelect.value = state.genForm.stem;
  const startInput = h('input', { id: 'gen-start', type: 'text', value: state.genForm.start, autocomplete: 'off', oninput: keep('start') });
  const endInput = h('input', { id: 'gen-end', type: 'text', value: state.genForm.end, autocomplete: 'off', oninput: keep('end') });
  const classSelect = h('select', { id: 'gen-class', 'aria-label': 'Instrument class', onchange: keep('klass') }, ['drums', 'bass', 'guitar', 'keyboard', 'strings', 'synth', 'percussion', 'vocals', 'fx'].map((name) => h('option', { value: name, text: name })));
  classSelect.value = state.genForm.klass;
  const durationInput = h('input', { id: 'gen-duration', type: 'text', value: state.genForm.duration, autocomplete: 'off', oninput: keep('duration') });
  const nameField = h('label', { class: 'field' }, 'Track name', nameInput);
  const stemField = h('label', { class: 'field' }, 'Stem to repaint', stemSelect);
  const spanField = h('div', { class: 'row' }, h('label', { class: 'field' }, 'Start (s)', startInput), h('label', { class: 'field' }, 'End (s)', endInput));
  const classField = h('label', { class: 'field' }, 'Instrument class', classSelect);
  const durationField = h('label', { class: 'field' }, 'Duration (s)', durationInput);
  const syncFields = () => {
    const role = roleSelect.value;
    // A repaint around a field being typed in keeps the labels that were on screen.
    const show = (label, on) => { (label.keptAs || label).hidden = !on; };
    show(nameField, role !== 'repaint');
    show(stemField, role === 'repaint');
    show(spanField, role === 'repaint');
    show(classField, role === 'lego');
    show(durationField, role === 'generate');
  };
  const fillEngines = () => {
    clear(engineSelect);
    const role = roleSelect.value;
    const models = workerModels(role === 'midi_generate' ? 'midi_generate' : role);
    for (const model of models) engineSelect.append(h('option', { value: model.name, text: model.name + (model.commercial_ok === 'yes' ? '' : ' · ' + model.commercial_ok) }));
    if (!models.length) engineSelect.append(h('option', { value: '', text: running ? 'No model for this role' : 'Start the worker first' }));
    engineSelect.disabled = !models.length;
    if (state.genForm.engine && models.some((model) => model.name === state.genForm.engine)) engineSelect.value = state.genForm.engine;
    if (models.length) state.genForm.engine = engineSelect.value;
  };
  roleSelect.addEventListener('change', fillEngines);
  roleSelect.addEventListener('change', syncFields);
  fillEngines();
  syncFields();
  const generate = h('button', {
    type: 'button',
    class: 'btn primary',
    text: 'Generate',
    disabled: !running || !state.song,
    onclick: async () => {
      const role = roleSelect.value;
      const payload = {
        id: state.songId,
        track: role === 'repaint' ? stemSelect.value : nameInput.value.trim(),
        role,
        where,
        engine: engineSelect.value,
        prompt: promptInput.value.trim(),
        seed: Number(seedInput.value) || 42,
        synth: 'pluck',
      };
      if (role === 'generate') payload.duration = Number(durationInput.value) || 8;
      if (role === 'lego') payload.instrument = classSelect.value;
      if (role === 'repaint') {
        payload.start_s = Number(startInput.value) || 0;
        payload.end_s = Number(endInput.value) || -1;
      }
      if (!payload.track || !payload.prompt || !payload.engine) {
        setStatus('A track name, a model and a prompt are required.', true);
        return;
      }
      if (where === 'colab') {
        payload.confirm = await askDialog({ word: 'START', title: 'Generate on Colab?', text: 'This runs a model on your billed Colab GPU.', confirmLabel: 'Generate' });
        if (!payload.confirm) return;
      }
      try {
        await postJson('/api/generate', payload);
        state.genForm.name = '';
        state.genForm.prompt = '';
        setStatus('Generation started for ' + payload.track + '.', false);
        pollJobs();
      } catch (error) {
        setStatus(error.message, true);
      }
    },
  });
  pane.append(
    h(
      'div',
      { class: 'group' },
      h('h3', { text: 'Request' }),
      h('label', { class: 'field' }, 'What', roleSelect),
      nameField,
      stemField,
      spanField,
      classField,
      durationField,
      h('label', { class: 'field' }, 'Model', engineSelect),
      h('label', { class: 'field' }, 'Prompt', promptInput),
      h('label', { class: 'field' }, 'Seed', seedInput),
      h('div', { class: 'row' }, generate),
    ),
  );
  const jobs = h('ul', { class: 'list', id: 'gen-jobs' });
  pane.append(h('div', { class: 'group' }, h('div', { class: 'row' }, h('h3', { text: 'Jobs' }), h('button', { type: 'button', class: 'btn small', text: 'Refresh jobs', onclick: () => void pollJobs() })), jobs));
  renderJobsList();
  pane.append(h('div', { class: 'group' }, h('h3', { text: 'Local models' }), h('div', { id: 'models-box' })));
  renderModels();
}

export function renderJobsList() {
  const jobs = $('gen-jobs');
  if (!jobs) return;
  clear(jobs);
  if (!state.jobs.length) jobs.append(h('li', null, h('span', { class: 'muted', text: 'No jobs yet.' })));
  for (const job of state.jobs.slice(0, 8)) {
    const tone = job.status === 'done' ? 'good' : job.status === 'running' ? 'busy' : 'bad';
    jobs.append(
      h(
        'li',
        null,
        h('div', { class: 'row' }, h('span', { class: 'tag ' + tone, text: job.status }), h('span', { text: job.summary || job.kind }),
          job.status === 'running' && job.kind !== 'colab_stop' && h('button', { type: 'button', class: 'btn small', text: 'Cancel', onclick: () => void cancelJob(job.id) })),
        h('span', { class: 'who', text: job.error ? job.error.message : job.status === 'running' && job.progress ? job.progress : new Date(job.startedAt).toLocaleTimeString() }),
      ),
    );
  }
}

export async function refreshWorker() {
  try {
    const info = await getJson('/api/worker');
    state.worker = { ...info, where: state.worker ? state.worker.where : 'local' };
  } catch {
    state.worker = null;
  }
  if (state.pane === 'generate') renderGenerate();
}

export function setWhere(where) {
  state.worker = state.worker ? { ...state.worker, where } : { local: { running: false, models: [] }, colab: {}, where };
  renderGenerate();
}

export async function workerAction(url, body) {
  try {
    if (url.indexOf('/colab/') >= 0) {
      await postJson(url, body);
      pollJobs();
      return;
    }
    const info = await postJson(url, body);
    state.worker = { ...info, where: state.worker ? state.worker.where : 'local' };
    renderGenerate();
  } catch (error) {
    setStatus(error.message, true);
  }
}

export async function refreshModels() {
  try {
    const query = new URLSearchParams({ fresh: '1' });
    state.models = await getJson('/api/models?' + query.toString());
    state.modelsError = '';
  } catch (error) {
    state.modelsError = error.message;
  }
  renderModels();
}

export function modelStatus(model, gpu) {
  if (!model.engine_ready) return 'the engine cannot run it yet';
  if (!model.allowed) return 'blocked by its licence under the saved licence setting';
  if (!model.fits) return gpu && gpu.total_gb > 0 ? 'needs ' + model.default_vram_gb + ' GB of video memory' : 'needs a GPU with ' + model.default_vram_gb + ' GB';
  if (model.ready) return 'ready';
  if (model.setup === 'automatic') return 'fits; can be set up here';
  if (model.setup === 'manual') return 'fits; set up by hand';
  return 'fits; no setup recipe';
}

export function renderModels() {
  const box = $('models-box');
  if (!box) return;
  clear(box);
  if (state.modelsError) {
    box.append(h('p', { class: 'status error', text: 'The model list could not be read: ' + state.modelsError }));
    return;
  }
  const data = state.models;
  if (!data) {
    box.append(h('p', { class: 'muted', text: 'Reading the model list…' }));
    return;
  }
  const gpu = data.gpu || {};
  box.append(h('p', { class: 'muted', text: gpu.total_gb > 0 ? 'Graphics card: ' + gpu.name + ', ' + gpu.total_gb + ' GB (' + gpu.free_gb + ' GB free). Free disk: ' + data.free_gb + ' GB.' : 'No CUDA graphics card was found, so only models that run on the CPU can be used here. Free disk: ' + data.free_gb + ' GB.' + (gpu.error ? ' (' + gpu.error + ')' : '') }));
  const recommended = (data.models || []).find((model) => model.name === data.recommended);
  if (recommended) {
    const group = h('div', { class: 'group' }, h('h3', { text: 'Recommended here: ' + recommended.title }), h('p', { class: 'muted', text: recommended.summary }), facts([['Licence', recommended.license + ' · commercial ' + recommended.commercial_ok], ['Video memory', recommended.default_vram_gb + ' GB'], ['Download', 'about ' + recommended.need_gb + ' GB']]));
    if (recommended.ready) {
      group.append(h('p', { class: 'muted', text: 'It is set up. Start the local worker to use it.' }));
    } else if (recommended.setup === 'automatic') {
      const enough = data.free_gb >= recommended.need_gb;
      group.append(h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', text: 'Set up ' + recommended.title, disabled: !enough, onclick: () => void setupModel(recommended.name) })), h('p', { class: 'muted', text: enough ? 'The studio asks before anything is downloaded.' : 'Not enough free disk space: about ' + recommended.need_gb + ' GB are needed.' }));
    } else {
      group.append(h('p', { class: 'muted', text: recommended.manual_why }), h('ol', null, recommended.manual_steps.map((step) => h('li', { text: step }))));
      if (recommended.env) {
        const input = h('input', { type: 'text', value: recommended.command || '', 'aria-label': 'Program path for ' + recommended.title, autocomplete: 'off', spellcheck: 'false' });
        group.append(h('label', { class: 'field' }, 'Program', input), h('p', { class: 'muted', text: 'Full path to the runtime executable. The studio passes only its own options and the paths of files it writes; write a wrapper script that reads the prompt file for different arguments.' }), h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', text: 'Save program', onclick: () => void saveModelCommand(recommended.name, input.value) })));
      }
    }
    box.append(group);
  }
  const list = h('ul', { class: 'list' });
  for (const model of data.models || []) {
    const tone = model.ready ? 'good' : model.allowed && model.fits && model.engine_ready ? '' : 'bad';
    list.append(h('li', null, h('div', { class: 'row' }, h('span', { class: 'tag ' + tone, text: model.family || model.name }), h('span', { text: model.title })), h('span', { class: 'who', text: model.roles.join(', ') + ' · ' + model.license + ' · ' + modelStatus(model, gpu) })));
  }
  box.append(list);
  const runtime = data.runtime || {};
  if (runtime.installed) {
    const use = h('input', { type: 'checkbox', onchange: (event) => void setRuntime(event.target.checked) });
    use.checked = Boolean(runtime.enabled);
    box.append(h('label', { class: 'check' }, use, 'Use the installed runtime for the local worker'));
  }
}

export async function setupModel(name) {
  const model = ((state.models || {}).models || []).find((item) => item.name === name);
  if (!model) return;
  const ok = await askDialog({
    title: 'Set up ' + model.title + '?',
    text: 'This downloads about ' + model.need_gb + ' GB into the studio\'s own worker folder (' + model.weights_gb + ' GB of weights and about ' + model.setup_gb + ' GB of runtime). It does not change the engine\'s environment. The recipe has not been run on this computer yet, so it may need a fix. Licence: ' + model.license + '.',
    confirmLabel: 'Set up',
  });
  if (!ok) return;
  try {
    await postJson('/api/models/install', { model: name, confirm: true });
    setStatus('Setting up ' + model.title + '…', false);
    pollJobs();
  } catch (error) {
    setStatus(error.message, true);
  }
}

export async function saveModelCommand(name, command) {
  const confirm = await askDialog({
    title: 'Change the program for ' + name + '?',
    text: command ? 'The local worker will run ' + command : 'This clears the configured program.',
    word: 'COMMAND',
    confirmLabel: 'Save',
  });
  if (!confirm) return;
  try {
    await postJson('/api/models/command', { model: name, command, confirm });
    setStatus('Program saved for ' + name + '. Start the local worker to use it.', false);
    await refreshModels();
  } catch (error) {
    setStatus(error.message, true);
  }
}

export async function setRuntime(enabled) {
  try {
    await postJson('/api/models/runtime', { enabled });
    await refreshModels();
    await refreshWorker();
  } catch (error) {
    setStatus(error.message, true);
  }
}
