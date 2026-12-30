import { $ } from '/state.js';

export function askDialog(options) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = options.title;
  $('confirm-text').textContent = options.text;
  $('confirm-ok').textContent = options.confirmLabel || 'Confirm';
  const wrap = $('confirm-input-wrap');
  const input = $('confirm-input');
  wrap.hidden = !options.word && !options.label;
  input.removeAttribute('aria-invalid');
  input.maxLength = options.label ? 200 : 1024;
  $('confirm-label').hidden = !options.label;
  $('confirm-label').textContent = options.label || '';
  $('confirm-instruction').hidden = !options.word;
  $('confirm-word').textContent = options.word || '';
  input.value = options.initial || '';
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      $('confirm').removeEventListener('submit', onSubmit);
      $('confirm-cancel').removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      cleanup();
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const onSubmit = (event) => {
      event.preventDefault();
      if ((options.word && input.value.trim() !== options.word) || (options.label && !input.value.trim())) {
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      finish(options.label || options.word ? input.value.trim() : true);
    };
    const onCancel = () => finish(null);
    $('confirm').addEventListener('submit', onSubmit);
    $('confirm-cancel').addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
    if (!wrap.hidden) input.select();
  });
}
