// Every save draws the Channel again. The keyboard stays on the control it was on; a mouse or a finger leaves
// nothing to restore, so Space goes on playing.

// A menu's key also says what is chosen, which is what changes: "Slope: 24" is the same key as "Slope: 12".
const labelOf = (el) => (el.classList.contains('mn-trigger') ? el.getAttribute('aria-label')?.replace(/: [^:›]*$/, '') : el.getAttribute('aria-label'));

// A tool is called by what it is set up as, so choosing a pattern can rename its card and every control on it.
const nameOf = (el) => {
  const card = el.closest('[data-tool]');
  const title = card?.getAttribute('aria-label');
  const label = labelOf(el);
  return [
    (title && label?.startsWith(title) ? label.slice(title.length) : label) || el.getAttribute('value') || el.textContent.trim(),
    el.type || '',
    card?.dataset.tool || '',
    el.closest('[data-control]')?.dataset.control || '',
  ].join('|');
};

const same = (root, tag, name) => [...root.querySelectorAll(tag)].filter((el) => nameOf(el) === name);

// A redraw leaves focus on the page, on the sheet or on what was just taken out.
const nowhere = (el) => !el || !el.isConnected || el === document.body || el.localName === 'ui-drawer-content';

const held = new WeakSet();

/** A redraw would take an open menu from under the pointer: true while one is open, and `again` runs once it closes. */
export function holdForMenu(root, again) {
  const menu = root?.querySelector?.('button.mn-trigger[aria-expanded="true"]')?.closest('ui-menu');
  if (!menu) return false;
  if (!held.has(menu)) {
    held.add(menu);
    const closed = (event) => {
      if (event.target !== menu || menu.open) return;
      menu.removeEventListener('openchangecomplete', closed);
      held.delete(menu);
      again();
    };
    menu.addEventListener('openchangecomplete', closed);
  }
  return true;
}

/** Call before `root` is emptied; call what it returns once the new controls are in it. */
export function keepFocus(root) {
  const el = typeof document === 'undefined' ? null : document.activeElement;
  if (!el || el === root || !root?.contains?.(el) || !el.matches?.(':focus-visible')) return () => {};
  // A choice just made in a menu leaves the keyboard on the menu's own key.
  const back = el.closest('ui-menu-content') ? el.closest('ui-menu')?.querySelector('button.mn-trigger') || el : el;
  const tag = back.localName;
  const name = nameOf(back);
  const at = Math.max(0, same(root, tag, name).indexOf(back));
  const put = () => {
    if (!nowhere(document.activeElement)) return true;
    const next = same(root, tag, name)[at];
    next?.focus({ preventScroll: true });
    return Boolean(next) && document.activeElement === next;
  };
  // The new controls set themselves up a moment after they are placed: until then a switch cannot take focus,
  // and a slider's input is not yet a range, so a phone would take it for a text field and bring up its keyboard.
  return () => { if (!put()) requestAnimationFrame(put); };
}
