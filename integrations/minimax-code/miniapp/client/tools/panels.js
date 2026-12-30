// Tools that draw their own panel, by kind. Import a family's section here and add it to the map; its
// module must not import this file. A kind that isn't listed gets the generic panel made from tools.json.
//   section({ target, stage, def, locked, ui, phone, all, redraw }) returns a node or an array of nodes.
import { chorusSection, ringmodSection, chopSection } from './fx-move.js';
import { filterSection, cabinetSection, mediaSection, vocoderSection } from './fx-tone.js';

export const panels = {
  'paw:chorus': chorusSection,
  'paw:ringmod': ringmodSection,
  'paw:chop': chopSection,
  'paw:filter': filterSection,
  'paw:cabinet': cabinetSection,
  'paw:media': mediaSection,
  'paw:vocoder': vocoderSection,
};

// What the Channel asks about any tool; an answer of nothing leaves the Channel as it was.
//   arrange(cards, stages, { target }), menuItems({ target, stage, chain, at, locked }),
//   onMenu(action, the same) is true when it was its own, below(the section's argument), orderLine(target, chain).
export { arrange, menuItems, onMenu, below, orderLine } from './fx-layout.js';
