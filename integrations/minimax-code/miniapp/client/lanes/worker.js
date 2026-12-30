// A module worker that runs some of the song's tracks ahead of the playhead (engine.js).
import { Lanes } from './engine.js';
import { costOf } from './cost.js';

let lanes = null;
let module = null;
let port = null;

const channel = new MessageChannel();
let next = null;
channel.port1.onmessage = () => next();
// Without the delay a timer has, and after the messages already waiting.
const later = (fn) => {
  next = fn;
  channel.port2.postMessage(null);
};

globalThis.onmessage = (event) => {
  const message = event.data;
  try {
    if (message.type === 'init' && !message.port) module = new WebAssembly.Module(message.bytes);
    else if (message.type === 'cost') {
      let cost = null;
      try {
        cost = costOf(module, message.song, message.sounds);
      } catch (error) {
        console.warn('The song could not be measured:', error.message);
      }
      globalThis.postMessage({ type: 'cost', id: message.id, cost });
    } else if (message.type === 'init') {
      port = message.port;
      lanes = new Lanes(message.bytes, {
        send: (data, transfer) => port.postMessage(data, transfer),
        tell: (data) => globalThis.postMessage(data),
        later,
      });
      port.onmessage = ({ data }) => {
        if (data.type === 'at') lanes.at(data.gen, data.u, data.returned);
      };
    } else if (message.type === 'song') lanes.song(message.groups, message.sounds);
    else if (message.type === 'stem') lanes.stem(message.name, message.source);
    else if (message.type === 'levels') lanes.lanes(message.values);
    else if (message.type === 'set') lanes.set(message.track, message.tool, message.name, message.value);
    else if (message.type === 'fader') lanes.fader(message.track, message.gain_db, message.pan, message.on, message.read);
    else if (message.type === 'start') lanes.start(message.gen, message.from, message.loop, message.warm);
    else if (message.type === 'stop') lanes.stop();
  } catch (error) {
    globalThis.postMessage({ type: 'failed', reason: error.message });
  }
};
