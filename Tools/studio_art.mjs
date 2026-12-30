// Original pawmusic Studio artwork. No imported bitmap, font, design or network input.
// A fixed-size PNG encoder with stored DEFLATE blocks keeps the bytes independent of zlib.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bytes = (...xs) => Buffer.from(xs);
const int = value => { const data = Buffer.alloc(4); data.writeUInt32BE(value >>> 0); return data; };
function chunk(kind, raw) {
  const block = Buffer.concat([Buffer.from(kind), raw]);
  let crc = 0xffffffff;
  for (const byte of block) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return Buffer.concat([int(raw.length), block, int(~crc)]);
}
function png(size, draw) {
  const raster = Buffer.alloc(size * (4 * size + 1));
  let i = 0;
  for (let y = 0; y < size; y++) {
    raster[i++] = 0;
    for (let x = 0; x < size; x++) for (const value of draw(x, y)) raster[i++] = value;
  }
  let a = 1, b = 0;
  for (const byte of raster) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const blocks = [bytes(120, 1)];
  for (let offset = 0; offset < raster.length; offset += 65535) {
    const part = raster.subarray(offset, offset + 65535);
    const n = part.length;
    blocks.push(bytes(+(offset + n === raster.length), n, n >>> 8, ~n, ~n >>> 8), part);
  }
  blocks.push(int(b * 65536 + a));
  return Buffer.concat([
    bytes(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', Buffer.concat([int(size), int(size), bytes(8, 6, 0, 0, 0)])),
    chunk('IDAT', Buffer.concat(blocks)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function colour(x, y) {
  const dx = Math.max(0, Math.abs(x - 64) - 33), dy = Math.max(0, Math.abs(y - 64) - 33);
  if (dx * dx + dy * dy > 29 * 29) return null;
  const depth = (x + 2 * y) / 384;
  const ground = [22 - 12 * depth, 69 - 32 * depth, 130 - 46 * depth];
  const oval = (cx, cy, rx, ry, slant = 0) => ((x - cx + slant * (y - cy)) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1;
  const toe = oval(30, 55, 9.1, 13, -0.34) || oval(51, 36, 10, 15, -0.12)
    || oval(77, 36, 10, 15, 0.12) || oval(98, 55, 9.1, 13, 0.34);
  const pad = oval(64, 77, 25, 23) || oval(47, 88, 16, 16) || oval(81, 88, 16, 16);
  if (!toe && !pad) return ground;
  if (pad) {
    const peaks = [3, 7, 12, 6, 3];
    for (let i = 0; i < peaks.length; i++) {
      const px = x - 48 - 8 * i, py = Math.max(0, Math.abs(y - 80) - peaks[i]);
      if (px * px + py * py < 5.3) return ground;
    }
  }
  return [228 - 109 * depth, 254 - 8 * depth, 252 - 28 * depth];
}
function mark(x, y) {
  const sum = [0, 0, 0];
  let count = 0;
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const rgb = colour(x + (i + 0.5) / 4, y + (j + 0.5) / 4);
    if (rgb) {
      count++;
      for (let k = 0; k < 3; k++) sum[k] += rgb[k];
    }
  }
  return [...sum.map(v => Math.round(v / Math.max(1, count))), Math.round(255 * count / 16)];
}
function grain(x, y) {
  let n = Math.imul(x + y * 96 + 713, 0x45d9f3b);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  const v = (n & 128) ? 255 : 0;
  return [v, v, v, n & 7];
}

for (const [file, data] of [['icon.png', png(128, mark)], ['miniapp/client/grain.png', png(96, grain)]]) {
  const path = fileURLToPath(new URL('../integrations/minimax-code/' + file, import.meta.url));
  if (process.argv[2] === '--write') writeFileSync(path, data);
  else if (!readFileSync(path).equals(data)) throw Error('Regenerate ' + file + ' with --write');
}
