// PDF raster mark-count analysis for the filled-print E2E (issue #27
// review loop 1 rework). ZERO project dependencies: rasterization uses the
// environment's poppler `pdftoppm` (the same environment tool family as
// Chrome and `pdftotext`), and the PPM parsing / connected-component
// labeling / PNG export below use only node core (`zlib`).
//
// Why this exists: the strategist's dense-dot approval (issue #27 comment
// 7246160377) is conditional on proof that the ACTUAL generated PDF,
// rasterized at 300 dpi, shows 300 individually SEPARATED marks in the
// concentrated cell — DOM rectangle non-overlap alone is not evidence of
// print legibility. This module turns a pdftoppm raster of the PDF page
// into that proof: it binarizes the crop, labels the connected dark
// components (8-connectivity), counts the ones at real mark size, and
// exports the crop (plus a zoom) so a human can inspect the same pixels.

import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

/** Luminance threshold that keeps pure-black marks and drops the light
 * gray row watermark (#777 at 50% opacity ≈ 187) and white background. */
export const DEFAULT_DARK_THRESHOLD = 128;

/** Smallest connected component (px area) counted as a real mark. A 0.36 mm
 * dot at 300 dpi is ~4.25 px across (≈14 px area); antialiasing may shrink
 * the below-threshold core, so 6 px safely separates marks from specks. */
export const DEFAULT_MIN_AREA_PX = 6;

/**
 * Rasterizes one PDF page to a PPM (P6) file via environment poppler and
 * returns the parsed image. Throws loudly when pdftoppm is missing — the
 * 300 dpi separation proof is a REQUIRED gate, not an optional extra.
 */
export function rasterizePdfPage(pdfPath, page, dpi, outBase) {
  execFileSync("pdftoppm", [
    "-r",
    String(dpi),
    "-f",
    String(page),
    "-l",
    String(page),
    pdfPath,
    outBase,
  ]);
  // pdftoppm appends the page number, zero-padded to the document's page
  // digits ("probe-1.ppm", "probe-01.ppm", …). Resolve whatever it wrote.
  const separator = outBase.lastIndexOf("/");
  const directory = separator === -1 ? "." : outBase.slice(0, separator);
  const stem = outBase.slice(separator + 1);
  const written = readdirSync(directory).filter(
    (name) =>
      name.startsWith(`${stem}-`) &&
      name.endsWith(".ppm") &&
      /^-0*\d+\.ppm$/.test(name.slice(stem.length)),
  );
  if (written.length !== 1) {
    throw new Error(
      `pdftoppm wrote ${written.length} expected PPM files: ${written.join(", ")}`,
    );
  }
  return parsePpm(readFileSync(`${directory}/${written[0]}`));
}

/** Parses a binary PPM (P6) buffer into { width, height, data: RGB bytes }. */
export function parsePpm(buffer) {
  let offset = 0;
  const token = () => {
    // Skip whitespace and #-comments per the netpbm header rules.
    for (;;) {
      const byte = buffer[offset];
      if (byte === 0x23) {
        while (offset < buffer.length && buffer[offset] !== 0x0a) offset += 1;
      } else if (byte === undefined || !/\s/.test(String.fromCharCode(byte))) {
        break;
      } else {
        offset += 1;
      }
    }
    const start = offset;
    while (offset < buffer.length && !/\s/.test(String.fromCharCode(buffer[offset]))) {
      offset += 1;
    }
    return buffer.toString("ascii", start, offset);
  };
  if (token() !== "P6") throw new Error("not a binary PPM (P6)");
  const width = Number(token());
  const height = Number(token());
  const maxval = Number(token());
  if (!Number.isInteger(width) || !Number.isInteger(height) || maxval !== 255) {
    throw new Error(`unsupported PPM header ${width}x${height} max ${maxval}`);
  }
  offset += 1; // exactly one whitespace byte after maxval
  const expected = width * height * 3;
  const data = buffer.subarray(offset, offset + expected);
  if (data.length !== expected) throw new Error("PPM pixel data truncated");
  return { width, height, data: new Uint8Array(data) };
}

/** Extracts a sub-rectangle ({x, y, width|w, height|h} in raster px) with
 * optional nearest-neighbor zoom. */
export function cropImage(image, rect, zoom = 1) {
  const rectWidth = rect.width ?? rect.w;
  const rectHeight = rect.height ?? rect.h;
  const x0 = Math.max(0, Math.round(rect.x));
  const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(image.width, Math.round(rect.x + rectWidth));
  const y1 = Math.min(image.height, Math.round(rect.y + rectHeight));
  const width = x1 - x0;
  const height = y1 - y0;
  const data = new Uint8Array(width * zoom * height * zoom * 3);
  for (let y = 0; y < height * zoom; y += 1) {
    const sourceY = y0 + Math.floor(y / zoom);
    for (let x = 0; x < width * zoom; x += 1) {
      const sourceX = x0 + Math.floor(x / zoom);
      const source = (sourceY * image.width + sourceX) * 3;
      const target = (y * width * zoom + x) * 3;
      data[target] = image.data[source];
      data[target + 1] = image.data[source + 1];
      data[target + 2] = image.data[source + 2];
    }
  }
  return { width: width * zoom, height: height * zoom, data };
}

/**
 * Binarizes the image at `threshold` and counts 8-connected dark components
 * of at least `minAreaPx`. Also returns the area distribution so the
 * evidence shows the marks are uniform real dots (not one merged blob plus
 * specks, and not a solid patch).
 */
export function countDarkComponents(image, options = {}) {
  const threshold = options.threshold ?? DEFAULT_DARK_THRESHOLD;
  const minAreaPx = options.minAreaPx ?? DEFAULT_MIN_AREA_PX;
  const { width, height, data } = image;
  const dark = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    dark[i] = luminance < threshold ? 1 : 0;
  }
  const label = new Int32Array(width * height); // 0 = unlabeled
  const areas = [];
  const queue = new Int32Array(width * height);
  let nextLabel = 0;
  for (let start = 0; start < dark.length; start += 1) {
    if (!dark[start] || label[start]) continue;
    nextLabel += 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    label[start] = nextLabel;
    let area = 0;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    while (head < tail) {
      const index = queue[head++];
      const y = (index / width) | 0;
      const x = index - y * width;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const neighbor = ny * width + nx;
          if (dark[neighbor] && !label[neighbor]) {
            label[neighbor] = nextLabel;
            queue[tail++] = neighbor;
          }
        }
      }
    }
    areas.push({ area, minX, maxX, minY, maxY });
  }
  const marks = areas.filter((component) => component.area >= minAreaPx);
  const markAreas = marks.map((component) => component.area).sort((a, b) => a - b);
  return {
    components: areas.length,
    marks: marks.length,
    minAreaPx,
    threshold,
    markAreaMin: markAreas[0] ?? 0,
    markAreaMax: markAreas[markAreas.length - 1] ?? 0,
    markAreaMedian: markAreas.length
      ? markAreas[Math.floor(markAreas.length / 2)]
      : 0,
    markBoxes: marks,
  };
}

/* --- Minimal PNG export (truecolor, filter 0) for the evidence crop ------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Writes an RGB image as a PNG (8-bit truecolor, no interlace). */
export function writePng(path, image) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  const raw = Buffer.alloc((image.width * 3 + 1) * image.height);
  let offset = 0;
  for (let y = 0; y < image.height; y += 1) {
    raw[offset++] = 0; // filter: none
    const row = y * image.width * 3;
    raw.set(image.data.subarray(row, row + image.width * 3), offset);
    offset += image.width * 3;
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  writeFileSync(path, png);
}
