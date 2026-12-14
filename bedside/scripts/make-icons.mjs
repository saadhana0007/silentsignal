// Generates the PWA icons (PNG) with no dependencies: a night-blue rounded tile with
// the SilentSignal trace. Run once: node scripts/make-icons.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
mkdirSync(out, { recursive: true });

const BG = [14, 24, 34];
const FG = [124, 201, 165];
// Trace in a 32-unit box (same path as the favicon).
const PTS = [[4, 18], [10, 18], [13, 10], [17, 24], [20, 15], [22, 18], [28, 18]];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function segDist(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function icon(size, { maskable }) {
  const pad = maskable ? 0.2 : 0.06; // maskable icons need a safe zone
  const radius = maskable ? 0 : 0.22 * size;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const half = 1.35; // stroke half-width in 32-unit space
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      // rounded-rect alpha
      const cx = Math.min(x + 0.5, size - x - 0.5), cy = Math.min(y + 0.5, size - y - 0.5);
      let a = 1;
      if (radius && cx < radius && cy < radius) a = Math.max(0, Math.min(1, radius - Math.hypot(radius - cx, radius - cy) + 0.5));
      // map pixel into the 32-unit art box inside the padding
      const u = ((x + 0.5) / size - pad) / (1 - 2 * pad) * 32;
      const v = ((y + 0.5) / size - pad) / (1 - 2 * pad) * 32;
      let d = Infinity;
      for (let i = 0; i < PTS.length - 1; i++) d = Math.min(d, segDist(u, v, PTS[i], PTS[i + 1]));
      const pxUnit = 32 / (size * (1 - 2 * pad));
      const ink = Math.max(0, Math.min(1, (half - d) / pxUnit + 0.5));
      const o = y * (size * 4 + 1) + 1 + x * 4;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] + (FG[c] - BG[c]) * ink);
      raw[o + 3] = Math.round(a * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [192, 512]) {
  writeFileSync(join(out, `icon-${size}.png`), icon(size, { maskable: false }));
  writeFileSync(join(out, `maskable-${size}.png`), icon(size, { maskable: true }));
}
writeFileSync(join(out, "apple-touch-icon.png"), icon(180, { maskable: true }));
console.log("icons written to public/icons");
