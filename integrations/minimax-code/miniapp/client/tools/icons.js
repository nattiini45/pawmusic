// The line icons of the picked design.
const PATHS = {
  power: ['M12 4v7', 'M7.6 6.8a7 7 0 1 0 8.8 0'],
  diff: ['M12 5 20 18.5H4z'],
  solo: ['M4.5 15v-3a7.5 7.5 0 0 1 15 0v3', 'M3.5 15.6a1.6 1.6 0 0 1 1.6-1.6h.8A1.6 1.6 0 0 1 7.5 15.6v2.8A1.6 1.6 0 0 1 5.9 20h-.8a1.6 1.6 0 0 1-1.6-1.6z', 'M16.5 15.6a1.6 1.6 0 0 1 1.6-1.6h.8a1.6 1.6 0 0 1 1.6 1.6v2.8a1.6 1.6 0 0 1-1.6 1.6h-.8a1.6 1.6 0 0 1-1.6-1.6z'],
  auto: ['M3.5 17 9 9.5l5.5 5L20.5 6', 'M9 7.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 1 0 0-3.4z', 'M14.5 12.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 1 0 0-3.4z'],
  more: ['M5.5 11.9v.2', 'M12 11.9v.2', 'M18.5 11.9v.2'],
  plus: ['M12 5.5v13M5.5 12h13'],
  minus: ['M5.5 12h13'],
  lock: ['M5 12.7a2.2 2.2 0 0 1 2.2-2.2h9.6a2.2 2.2 0 0 1 2.2 2.2v5.1a2.2 2.2 0 0 1-2.2 2.2H7.2A2.2 2.2 0 0 1 5 17.8z', 'M8 10.5V8a4 4 0 0 1 8 0v2.5'],
  agent: ['M11 4.5c.7 4 2.3 5.6 6.3 6.3-4 .7-5.6 2.3-6.3 6.3-.7-4-2.3-5.6-6.3-6.3 4-.7 5.6-2.3 6.3-6.3z'],
  reset: ['M5 12a7 7 0 1 0 2.2-5.1', 'M5 4.5V9h4.5'],
  chev: ['m7 10 5 5 5-5'],
  chevR: ['m10 7 5 5-5 5'],
  wait: ['M12 4a8 8 0 1 0 0 16 8 8 0 1 0 0-16z', 'M12 7.5V12l3 2'],
  suggest: ['M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2 2M16 16l2 2M6 18l2-2M16 8l2-2'],
  sliders: ['M4 7h10M18 7h2M4 17h2M10 17h10', 'M16 5a2 2 0 1 0 0 4 2 2 0 1 0 0-4z', 'M8 15a2 2 0 1 0 0 4 2 2 0 1 0 0-4z'],
  highpass: ['M4 20C7 20 8 9 12 8.5h8'],
  lowpass: ['M4 8.5h8C16 9 17 20 20 20'],
  bell: ['M3 16h4c2.5 0 2.8-9 5-9s2.5 9 5 9h4'],
  prop_bell: ['M3 16h3c3 0 3.5-9 6-9s3 9 6 9h3'],
  low_shelf: ['M3 8h4c4 0 5 8 9 8h5'],
  high_shelf: ['M3 16h5c4 0 5-8 9-8h4'],
  band_shelf: ['M3 16h3c2 0 2-8 4-8h4c2 0 2 8 4 8h3'],
  low_pair: ['M3 7h4c3 0 3 8 6 8s2-4 4-4h4'],
  high_pair: ['M3 11h4c2 0 1 4 4 4s3-8 6-8h4'],
  notch: ['M3 9h6c2 0 2 10 3 10s1-10 3-10h6'],
  tilt: ['M3 16 21 8', 'M12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3z'],
  link: ['M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z', 'M18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z', 'M8.5 6H12c3 0 2 12 3.5 12'],
  eq: ['M3 15c3 0 3-7 6-7s3 8 6 8 3-6 6-6'],
  comp: ['M4 20 12 12l8-3.5', 'M4 4v16h16'],
  gate: ['M4 18h5l2-12h9'],
  strip: ['M6 4v16M12 4v16M18 4v16', 'M4 9h4M10 15h4M16 7h4'],
  space: ['M4 12a8 8 0 0 1 16 0', 'M7.5 12a4.5 4.5 0 0 1 9 0', 'M11 12h2'],
  colour: ['M12 4c3 4.5 5.5 7.2 5.5 10.2a5.5 5.5 0 0 1-11 0C6.500 11.200 9 8.500 12 4z'],
  clean: ['M5 19 19 5', 'M6 6h.1M12 4v2M4 12h2M18 18h.1M20 12h-2'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  star: ['m12 4 2.4 5 5.400.7-4 3.8 1 5.4-4.8-2.6-4.8 2.6 1-5.4-4-3.8 5.400-.7z'],
  x: ['M6 6l12 12M18 6 6 18'],
  play: ['M8 5.5v13l10.5-6.5z'],
  pause: ['M9 5.5v13M15 5.5v13'],
};

const NS = 'http://www.w3.org/2000/svg';

export function icon(name, cls = '') {
  if (typeof document.createElementNS !== 'function') return document.createElement('span');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ic ' + cls);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] || []) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
