// Which step Learn Mode shows, and whether it follows the agent. A small reducer so ordering is testable.

export const initial = { song: null, following: true, cursor: null, shown: false, busy: null, unseen: 0, keys: [] };

export function reduce(state, action) {
  switch (action.type) {
    case 'steps': {
      const keys = action.keys || [];
      if (action.song !== state.song) return { ...initial, song: action.song, keys, following: state.following, cursor: state.following ? keys.at(-1) ?? null : null, shown: state.following && keys.length > 0 && Boolean(action.live) };
      const fresh = keys.filter((key) => !state.keys.includes(key));
      if (state.following) {
        const cursor = fresh.length ? keys.at(-1) : state.cursor && keys.includes(state.cursor) ? state.cursor : keys.at(-1) ?? null;
        return { ...state, keys, cursor, shown: fresh.length ? true : state.shown, unseen: 0 };
      }
      return { ...state, keys, cursor: state.cursor && keys.includes(state.cursor) ? state.cursor : null, unseen: state.unseen + fresh.length };
    }
    case 'inspect':
      if (!state.keys.includes(action.key)) return state;
      return { ...state, cursor: action.key, following: action.key === state.keys.at(-1) ? state.following : false, shown: true };
    case 'next':
    case 'prev': {
      if (!state.keys.length) return state;
      const index = state.keys.indexOf(state.cursor);
      const next = action.type === 'next' ? Math.min(state.keys.length - 1, index + 1) : Math.max(0, index < 0 ? state.keys.length - 1 : index - 1);
      return { ...state, cursor: state.keys[next], following: false, shown: true };
    }
    case 'pause':
      return { ...state, following: false };
    case 'follow':
      return { ...state, following: true, cursor: state.keys.at(-1) ?? null, unseen: 0, shown: state.keys.length > 0 };
    case 'busy':
      return { ...state, busy: action.kind };
    case 'idle':
      return { ...state, busy: null };
    case 'return':
      return { ...state, shown: false };
    case 'reset':
      return { ...initial, following: state.following };
    default:
      return state;
  }
}
