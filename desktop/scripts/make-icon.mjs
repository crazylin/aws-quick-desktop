// Generates a simple 1024x1024 placeholder icon (no external deps) -> build/icon-source.png
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "../build");
fs.mkdirSync(outDir, { recursive: true });

const N = 1024;
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) {
  const row = y * (N * 4 + 1);
  raw[row] = 0;
  for (let x = 0; x < N; x++) {
    const dx = x - N / 2, dy = y - N / 2;
    const d = Math.sqrt(dx * dx + dy * dy);
    // rounded-square mask
    const rx = Math.max(Math.abs(dx) - (N / 2 - 180), 0), ry = Math.max(Math.abs(dy) - (N / 2 - 180), 0);
    const inSquare = Math.sqrt(rx * rx + ry * ry) <= 180;
    const o = row + 1 + x * 4;
    if (!inSquare) { raw[o + 3] = 0; continue; }
    const t = y / N;
    let r = 15 + 20 * t, g = 23 + 90 * t, b = 42 + 170 * t;
    if (d < 250 && d > 170) { r = 56; g = 189; b = 248; }   // ring
    if (d < 90) { r = 56; g = 189; b = 248; }               // dot
    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
  }
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
fs.writeFileSync(path.join(outDir, "icon-source.png"), png);
console.log("wrote", path.join(outDir, "icon-source.png"), png.length, "bytes");
