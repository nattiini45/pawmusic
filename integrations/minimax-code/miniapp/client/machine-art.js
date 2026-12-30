// The picture on a machine's tile and face: flat geometry on a dark faceplate, one hue per machine, each
// showing what the machine does. Vibrance's is a spectrum that gets brighter as it is turned up.
const SVG = 'http://www.w3.org/2000/svg';

const node = (tag, attributes) => {
  const made = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) made.setAttribute(key, value);
  return made;
};

const seq = (n, draw) => Array.from({ length: n }, (_, i) => draw(i)).join('');
const knob = (x, y, r, turn) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#cfd3da"/><circle cx="${x}" cy="${y}" r="${r - 2.5}" fill="#aeb5bf"/><path d="M${x} ${y}l0 ${1.5 - r}" stroke="#161b24" stroke-width="2.4" transform="rotate(${turn} ${x} ${y})"/>`;

// Each picture, by the machine's name, over a faceplate tinted with its hue.
const PICTURES = {
  // A guitar amp: a row of knobs over a speaker cloth.
  guitar: ['#e59a3c', (h) => `<rect x="20" y="14" width="200" height="34" rx="6" fill="#0d1017" stroke="${h}" stroke-width="2"/>${seq(5, (i) => knob(50 + i * 35, 31, 10, -100 + i * 50))}<rect x="20" y="56" width="200" height="60" rx="6" fill="#0d1017" stroke="${h}" stroke-width="2"/><g stroke="#8b93a3" stroke-width="1" opacity=".55">${seq(22, (i) => `<path d="M${28 + i * 9} 58l44 56M${212 - i * 9} 58l-44 56"/>`)}</g><rect x="20" y="56" width="200" height="60" rx="6" fill="none" stroke="#171b25" stroke-width="5"/>`],
  // A bass cabinet: two large speakers.
  bass: ['#6b8cff', (h) => `<rect x="30" y="10" width="180" height="108" rx="10" fill="#0d1017" stroke="${h}" stroke-width="2"/>${[80, 160].map((x) => `<circle cx="${x}" cy="64" r="36" fill="#232a3a" stroke="#c3c8cf" stroke-width="3"/><circle cx="${x}" cy="64" r="24" fill="none" stroke="${h}" stroke-width="1.5"/><circle cx="${x}" cy="64" r="11" fill="#c3c8cf"/>`).join('')}`],
  // A microphone.
  vocal: ['#ff7a90', (h) => `<rect x="96" y="14" width="48" height="74" rx="24" fill="#c9ced6"/><g stroke="#3a4150" stroke-width="1.2">${seq(9, (i) => `<path d="M${99 + i * 5.3} 18v66"/>`)}${seq(9, (i) => `<path d="M98 ${22 + i * 8}h44"/>`)}</g><path d="M84 64a36 36 0 0 0 72 0M120 100v16M98 116h44" stroke="#e8ecf2" stroke-width="4" fill="none" stroke-linecap="round"/>${[1, 2, 3].map((i) => `<path d="M${76 - i * 16} 34q-10 22 0 44M${164 + i * 16} 34q10 22 0 44" fill="none" stroke="${h}" stroke-width="3" opacity="${1 - i * 0.24}" stroke-linecap="round"/>`).join('')}`],
  // A drum kit from above.
  drums: ['#f0794a', (h) => [[66, 70, 38], [132, 44, 26], [180, 82, 33]].map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#e9e5dc"/><circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${h}" stroke-width="6"/>${seq(8, (i) => `<circle cx="${x + Math.cos((i / 8) * 6.283) * r}" cy="${y + Math.sin((i / 8) * 6.283) * r}" r="3" fill="#c3c8cf"/>`)}<circle cx="${x}" cy="${y}" r="${r * 0.35}" fill="none" stroke="#9aa0aa" stroke-width="1.5"/>`).join('')],
  // Piano keys.
  keys: ['#e8d9b0', (h) => `<rect x="14" y="26" width="212" height="90" rx="6" fill="#0d1017"/><rect x="14" y="14" width="212" height="8" rx="4" fill="${h}"/>${seq(12, (i) => `<rect x="${20 + i * 17}" y="34" width="15" height="76" rx="2" fill="#f2efe6"/>`)}${[0, 1, 3, 4, 5, 7, 8, 10].map((i) => `<rect x="${31 + i * 17}" y="34" width="10" height="46" rx="1.5" fill="#141821"/>`).join('')}`],
  // A saw wave on a screen over knobs.
  synth: ['#43d0b3', (h) => `<rect x="18" y="14" width="204" height="66" rx="6" fill="#07110f" stroke="${h}" stroke-width="2"/><path d="M26 68L58 28V68L90 28V68L122 28V68L154 28V68L186 28V68L214 34" fill="none" stroke="${h}" stroke-width="3" stroke-linejoin="round"/>${seq(6, (i) => knob(36 + i * 34, 104, 12, -90 + i * 36))}`],
  // Waves drifting against each other.
  movement: ['#a98bff', (h) => [0, 1, 2].map((k) => `<path d="M0 ${64 + k * 6}${seq(24, (i) => `L${i * 10.5} ${64 + Math.sin(i / 2.2 + k * 1.4) * (30 - k * 6)}`)}" fill="none" stroke="${k ? '#e8ecf2' : h}" stroke-width="${3 - k * 0.7}" opacity="${1 - k * 0.3}"/>`).join('')],
  // A source and its reflections, growing and fading.
  space: ['#5cc6ff', (h) => seq(7, (i) => `<path d="M${64 - i * 4} ${54 - i * 8}a${16 + i * 12} ${16 + i * 9} 0 0 1 ${i * 8} ${20 + i * 16}" transform="translate(${i * 16} 0)" fill="none" stroke="${h}" stroke-width="${4 - i * 0.4}" opacity="${1 - i * 0.12}" stroke-linecap="round"/>`) + '<circle cx="42" cy="64" r="9" fill="#e8ecf2"/>'],
  // A level that dips on every beat.
  ducking: ['#37c2d9', (h) => `<path d="M12 40${seq(4, (i) => `L${24 + i * 54} 40C${30 + i * 54} 40 ${28 + i * 54} 100 ${36 + i * 54} 100S${56 + i * 54} 42 ${70 + i * 54} 40`)}L232 40" fill="none" stroke="${h}" stroke-width="4" stroke-linejoin="round"/>${seq(4, (i) => `<rect x="${26 + i * 54}" y="106" width="14" height="12" rx="3" fill="#e8ecf2"/>`)}`],
  // Faders around one line.
  balance: ['#6fd08a', (h) => [62, 40, 78, 52, 88, 66].map((y, i) => `<rect x="${34 + i * 33}" y="14" width="5" height="100" rx="2.5" fill="#05070b"/><rect x="${25 + i * 33}" y="${y - 10}" width="23" height="20" rx="3" fill="#cfd3da"/><rect x="${25 + i * 33}" y="${y - 1}" width="23" height="2" fill="#161b24"/>`).join('') + `<path d="M16 62H224" stroke="${h}" stroke-width="2" stroke-dasharray="5 5"/>`],
  // Noise and hum, with a clean patch ticked off.
  repair: ['#9fb0c8', (h) => seq(150, (i) => `<rect x="${((i * 47) % 232) + 4}" y="${((i * 29) % 118) + 5}" width="3" height="3" fill="#aab3c2" opacity="${0.2 + (i % 5) * 0.12}"/>`) + [40, 56, 72].map((y) => `<path d="M10 ${y}H230" stroke="${h}" stroke-width="4" opacity=".85"/>`).join('') + '<rect x="96" y="26" width="64" height="70" rx="5" fill="#171b25" stroke="#7ee2a3" stroke-width="2.5"/><path d="M112 60l11 11 21-24" stroke="#7ee2a3" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>'],
  // A level meter with its red zone.
  master: ['#e2c268', (h) => `<rect x="28" y="12" width="184" height="104" rx="10" fill="#efe9da"/><path d="M52 92a78 78 0 0 1 136 0" fill="none" stroke="#2b3038" stroke-width="3"/><path d="M158 45a78 78 0 0 1 30 47" fill="none" stroke="#c2352b" stroke-width="6"/>${seq(11, (i) => `<path d="M120 44v8" stroke="#2b3038" stroke-width="2" transform="rotate(${-55 + i * 11} 120 112)"/>`)}<path d="M120 112L148 48" stroke="#161b24" stroke-width="3"/><circle cx="120" cy="112" r="8" fill="${h}"/>`],
};

function spectrum(amount) {
  const v = amount / 100;
  const art = node('svg', { viewBox: '0 0 240 128', preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': 'true', focusable: 'false' });
  art.append(node('rect', { width: 240, height: 128, fill: '#171b25' }));
  for (let i = 0; i < 18; i += 1) {
    const t = i / 17;
    const height = 26 + 34 * Math.sin(t * 3.1) ** 2 + (t > 0.55 ? v * 92 * (t - 0.55) : 0) + 6 * Math.sin(i * 2.3);
    art.append(node('rect', { x: 16 + i * 11.8, y: 112 - height, width: 8, height, rx: 3, fill: 'hsl(' + (205 + t * 190) + ' ' + Math.round(v * 100) + '% ' + (48 + v * 18) + '%)' }));
  }
  return art;
}

/** The picture of one machine; `amount` is Vibrance's. */
export function machineArt(machine, amount = 60) {
  const found = PICTURES[machine];
  if (!found) return spectrum(amount);
  const [hue, draw] = found;
  // Only the drawings above go in here.
  const holder = document.createElement('span');
  holder.innerHTML = `<svg viewBox="0 0 240 128" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false" data-art="${machine}"><rect width="240" height="128" fill="#171b25"/><rect width="240" height="128" fill="${hue}" opacity=".13"/>${draw(hue)}<rect width="240" height="1.5" fill="#fff" opacity=".18"/></svg>`;
  return holder.firstElementChild;
}
