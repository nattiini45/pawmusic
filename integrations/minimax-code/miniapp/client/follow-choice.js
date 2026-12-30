// A small choice kept in this browser. A cookie, because Studio listens on a new port each session and
// storage tied to the address would forget it.
export function readChoice(name) {
  const match = String(globalThis.document?.cookie || '').split('; ').find((item) => item.startsWith(name + '='));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

export function keepChoice(name, value) {
  if (globalThis.document) globalThis.document.cookie = name + '=' + encodeURIComponent(value) + '; Max-Age=31536000; Path=/; SameSite=Strict';
}
