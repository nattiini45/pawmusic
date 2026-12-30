// The follow view changes nothing. While it is up, this page sends no request that could write: the check
// sits on fetch itself, so a shortcut, a timer or a control that is only hidden is stopped the same way.

// Requests that write nothing to a song: answering the agent's question about this page, saying this page
// is closing, reading kept levels (keeping new ones names `lanes`), and the note review, which only reads.
function allowed(path, body) {
  if (path === '/api/session/reply' || path === '/api/session/bye' || path === '/api/midi/review') return true;
  if (path !== '/api/levels') return false;
  try {
    return JSON.parse(body).lanes === undefined;
  } catch {
    return false;
  }
}

export function installGuard(scope = globalThis) {
  const send = scope.fetch.bind(scope);
  const guard = { on: false, refused: [] };
  scope.fetch = (input, init) => {
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    if (guard.on && method !== 'GET' && method !== 'HEAD') {
      const path = new URL(typeof input === 'string' ? input : input.url || String(input), scope.location?.href || 'http://studio.local').pathname;
      if (!allowed(path, init?.body)) {
        guard.refused.push(path);
        return Promise.reject(Object.assign(new Error('The follow view does not change anything. Switch to Edit first.'), { code: 'follow_view' }));
      }
    }
    return send(input, init);
  };
  const beacon = scope.navigator?.sendBeacon?.bind(scope.navigator);
  if (beacon) scope.navigator.sendBeacon = (url, data) => (guard.on ? false : beacon(url, data));
  return guard;
}
