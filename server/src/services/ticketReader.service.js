// Reads an uploaded boarding pass: finds its barcode, decodes it and checks
// that it holds airline boarding-pass data (IATA BCBP - boardingPass.js).
// Everything happens in memory - the file and the decoded barcode are never
// written to disk, the database or the logs.
//
//   Images (JPG/PNG/WebP): fully decoded (a corrupted or truncated file is
//     refused); too-small and blank images (all black, all white, one colour)
//     are reported as unreadable.
//   PDFs: each page is drawn as an image (up to 10 pages).
//   Then barcodes (PDF417, Aztec, QR code) are searched for, several ways -
//   turned (sideways, upside down, slightly tilted), blurred and pen-marked
//   documents included - until a boarding-pass barcode is found or every way
//   has been tried.
//
// The printed text is NOT read: verification rests on the barcode alone.
// Free, local libraries only: sharp (images), zxing-wasm (barcodes), unpdf +
// @napi-rs/canvas (drawing PDF pages). A boarding-pass barcode does not prove
// a ticket is genuine; see flightVerification.service.js.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import { AppError } from '../utils/AppError.js';
import { env } from '../config/env.js';
import { parseBoardingPass } from './boardingPass.js';

const require = createRequire(import.meta.url);

// The barcode engine is loaded from the local file (by default zxing-wasm
// downloads it from a CDN). Written as new URL('<relative path>',
// import.meta.url) because that is the form Vercel's file tracing follows: it
// deploys the file with the function. (The require.resolve fallback covers
// any other node_modules layout.)
function dataFile(url, packagePath) {
  const file = fileURLToPath(url);
  return fs.existsSync(file) ? file : require.resolve(packagePath);
}
export const ZXING_READER_WASM = dataFile(
  new URL('../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
  'zxing-wasm/reader/zxing_reader.wasm',
);

let barcodeEngineReady = false;
function prepareBarcodeEngine() {
  if (barcodeEngineReady) return;
  prepareZXingModule({ overrides: { wasmBinary: fs.readFileSync(ZXING_READER_WASM) } });
  barcodeEngineReady = true;
}

// Boarding passes use PDF417 (paper and PDF), Aztec (mobile) or QR codes
export const BARCODE_FORMATS = ['PDF417', 'Aztec', 'QRCode'];

const MIN_IMAGE_SIDE = 200; // px: smaller can't hold a readable barcode
const MAX_IMAGE_PIXELS = 40_000_000; // refuses "decompression bombs"
const BLANK_STDEV = 6; // brightness spread (0-255) below this = blank / one colour
const DARK_MEAN = 110; // average brightness below this = light on dark (an app in dark mode)
const SCAN_WIDTH = 2400; // px: larger images are scaled down to this width first
const SMALL_WIDTH = 1000; // px: a smaller copy (a large, coarse barcode in a photo)
const ENLARGED_WIDTH = 2000; // px: small screenshots are also enlarged to this
const PDF_PAGE_WIDTH = 2000; // px: a PDF page is drawn this wide
const MAX_PDF_PAGES = 10;
const DEADLINE_SHARE = 0.75; // new attempts only start before this share of the read time limit

// ---- image clean-ups, on the raw grey pixels (plain loops: sharp's own
// filters take seconds on a one-CPU server) ---------------------------------
const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// Contrast stretched: the darkest 1% become black, the lightest 1% white;
// gain > 1 then pushes greys further apart around the middle
function stretch(pixels, gain = 1) {
  const { data } = pixels;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 1) histogram[data[i]] += 1;
  const cut = data.length * 0.01;
  let low = 0;
  for (let n = 0; low < 255 && n + histogram[low] <= cut; low += 1) n += histogram[low];
  let high = 255;
  for (let n = 0; high > low && n + histogram[high] <= cut; high -= 1) n += histogram[high];
  const scale = 255 / Math.max(1, high - low);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = clamp(((data[i] - low) * scale - 128) * gain + 128);
  return { ...pixels, data: out };
}

// Each pixel's neighbourhood average (box of (2r+1)^2), by running sums
function boxBlur({ data, width, height }, r) {
  const rows = new Float32Array(data.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let x = -r; x <= r; x += 1) sum += data[row + Math.min(width - 1, Math.max(0, x))];
    for (let x = 0; x < width; x += 1) {
      rows[row + x] = sum / (2 * r + 1);
      sum += data[row + Math.min(width - 1, x + r + 1)] - data[row + Math.max(0, x - r)];
    }
  }
  const out = new Float32Array(data.length);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -r; y <= r; y += 1) sum += rows[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y += 1) {
      out[y * width + x] = sum / (2 * r + 1);
      sum += rows[Math.min(height - 1, y + r + 1) * width + x] - rows[Math.max(0, y - r) * width + x];
    }
  }
  return out;
}

// Unsharp mask: edges made steeper again (a slightly blurred photo)
function sharpen(pixels, r, amount) {
  const blurred = boxBlur(pixels, r);
  const { data } = pixels;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = clamp(data[i] + amount * (data[i] - blurred[i]));
  return stretch({ ...pixels, data: out });
}

// The ways an image is searched, in order - the first that finds a
// boarding-pass barcode wins. Each pairs an image clean-up with a binarizer
// (how grey pixels are split into black and white):
//   GlobalHistogram - one threshold for the whole image: copes with camera
//                     photos of paper (it read both real photos tested)
//   LocalAverage    - threshold by neighbourhood: copes with uneven light
// Every attempt also tries the image turned by 90/180/270 degrees and
// inverted (light on dark), and allows for small tilts.
const IMAGE_ATTEMPTS = [
  { name: 'global', binarizer: 'GlobalHistogram' },
  { name: 'local', binarizer: 'LocalAverage' },
  // slightly blurred: edges sharpened
  { name: 'sharpened', prep: (p) => sharpen(p, 2, 1.5), binarizer: 'GlobalHistogram' },
  // faded, low contrast or unevenly lit
  { name: 'contrast', prep: (p) => stretch(p, 1.8), binarizer: 'LocalAverage' },
  // more tilted than the reader allows for by itself
  { name: 'tiltLeft', rotate: -8, binarizer: 'GlobalHistogram' },
  { name: 'tiltRight', rotate: 8, binarizer: 'GlobalHistogram' },
  // pen strokes and camera grain: small specks and gaps closed after splitting
  { name: 'denoised', denoise: true, binarizer: 'LocalAverage' },
  { name: 'sharpenedMore', prep: (p) => sharpen(p, 4, 2), binarizer: 'LocalAverage' },
  // a large, coarse barcode in a big photo
  { name: 'smaller', width: SMALL_WIDTH, binarizer: 'GlobalHistogram' },
  // a small barcode in a small screenshot
  { name: 'enlarged', width: ENLARGED_WIDTH, enlarge: true, binarizer: 'LocalAverage' },
  { name: 'tiltMoreLeft', rotate: -16, binarizer: 'GlobalHistogram' },
  { name: 'tiltMoreRight', rotate: 16, binarizer: 'GlobalHistogram' },
];
// For mostly dark images: light on dark made dark on light first
const DARK_ATTEMPTS = [
  { name: 'invertedGlobal', prep: (p) => invert(p), binarizer: 'GlobalHistogram' },
  { name: 'invertedLocal', prep: (p) => invert(p), binarizer: 'LocalAverage' },
];
// A drawn PDF page is sharp and straight: fewer ways are needed
const PDF_ATTEMPTS = IMAGE_ATTEMPTS.filter((a) => ['global', 'local', 'smaller', 'enlarged'].includes(a.name));

sharp.cache(false); // never keep uploaded images in sharp's memory cache

const invalid = (message) => new AppError(400, 'INVALID_DOCUMENT', message, [{ field: 'document', message }]);

// ---- timings: one log line per document - sizes, counts and milliseconds
// only, never the document or anything decoded from it
const logTimings = !env.isTest;
const since = (start) => Math.round(performance.now() - start);

// Grey pixels { data (one byte per pixel), width, height } from a sharp image
async function greyPixels(image) {
  // one channel (rotating adds colour channels back)
  const { data, info } = await image.extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 1) throw new Error(`expected one grey channel, got ${info.channels}`);
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

// Average brightness and its standard deviation (0-255): spread near 0 = one flat colour
function brightness({ data }) {
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < data.length; i += 1) {
    sum += data[i];
    squares += data[i] * data[i];
  }
  const mean = sum / data.length;
  return { mean, spread: Math.sqrt(Math.max(0, squares / data.length - mean * mean)) };
}

// Light on dark turned into dark on light (the reader can't invert every format itself)
function invert(pixels) {
  const out = new Uint8Array(pixels.data.length);
  for (let i = 0; i < out.length; i += 1) out[i] = 255 - pixels.data[i];
  return { ...pixels, data: out };
}

// An attempt's copy of the image, as the RGBA pixels the barcode reader takes
async function scanPixels(grey, attempt) {
  let pixels = grey;
  if (attempt.rotate || attempt.width) {
    let image = sharp(grey.data, { raw: { width: grey.width, height: grey.height, channels: 1 } });
    if (attempt.rotate) image = image.rotate(attempt.rotate, { background: '#ffffff' });
    if (attempt.width) image = image.resize({ width: attempt.width, withoutEnlargement: !attempt.enlarge });
    pixels = await greyPixels(image);
  }
  if (attempt.prep) pixels = attempt.prep(pixels);
  const { data } = pixels;
  const rgba = new Uint8ClampedArray(data.length * 4);
  for (let i = 0, j = 0; i < data.length; i += 1, j += 4) {
    rgba[j] = data[i];
    rgba[j + 1] = data[i];
    rgba[j + 2] = data[i];
    rgba[j + 3] = 255;
  }
  return { data: rgba, width: pixels.width, height: pixels.height };
}

// Searches one image the given ways until a boarding-pass barcode is found.
// Returns { boardingPass, format } on success, otherwise what was seen:
// { seen: { other, unreadable } } - other: decoded barcodes that are not
// boarding passes; unreadable: a barcode found but too damaged to decode, by
// at least two different ways (one alone can be a phantom: sharpened text or
// a pattern can look like part of a QR code).
async function scanImage(grey, attempts, trace, deadline, stillWanted) {
  prepareBarcodeEngine();
  let other = 0;
  const unreadableIn = new Set(); // the ways that found an undecodable barcode
  for (const attempt of attempts) {
    stillWanted();
    if (trace.tries && performance.now() > deadline) {
      trace.skipped = attempt.name;
      break;
    }
    trace.stage = `scan:${attempt.name}`;
    trace.tries = (trace.tries ?? 0) + 1;
    const pixels = await scanPixels(grey, attempt);
    const results = await readBarcodes(pixels, {
      formats: BARCODE_FORMATS,
      binarizer: attempt.binarizer,
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      tryDownscale: true,
      tryDenoise: Boolean(attempt.denoise),
      maxNumberOfSymbols: 4,
      returnErrors: true, // barcodes found but not decodable are reported too
    });
    for (const r of results) {
      if (!r.isValid) {
        unreadableIn.add(attempt.name);
        continue;
      }
      const parsed = parseBoardingPass(r.text);
      if (parsed.ok) {
        trace.found = attempt.name;
        return { boardingPass: parsed, format: r.format };
      }
      other += 1;
    }
  }
  return { seen: { other, unreadable: unreadableIn.size >= 2 } };
}

// What was found -> the reader's result
function scanResult(scans, source) {
  const found = scans.find((s) => s.boardingPass);
  if (found) return { readable: true, source, barcodeFormat: found.format, boardingPass: found.boardingPass };
  const other = scans.some((s) => s.seen?.other);
  const unreadable = scans.some((s) => s.seen?.unreadable);
  // A decoded barcode that isn't a boarding pass says more than a damaged one
  return { readable: true, source, boardingPass: null, barcodeProblem: other ? 'not_boarding_pass' : unreadable ? 'barcode_unreadable' : 'no_barcode' };
}

// ---- images --------------------------------------------------------------------
const SHARP_FORMAT = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

async function readImage(bytes, mimeType, trace, { deadline, stillWanted }) {
  const input = () => sharp(bytes, { failOn: 'truncated', limitInputPixels: MAX_IMAGE_PIXELS });
  let meta;
  let grey;
  const started = performance.now();
  trace.stage = 'decode';
  try {
    meta = await input().metadata();
    if (meta.format !== SHARP_FORMAT[mimeType]) throw new Error('format mismatch');
    // Full decode (catches corrupted / truncated data), upright, greyscale
    grey = await greyPixels(input().rotate().greyscale().resize({ width: SCAN_WIDTH, withoutEnlargement: true }));
  } catch {
    throw invalid('This image is damaged or not a real JPG, PNG or WebP file. Please choose it again.');
  }
  const width = meta.autoOrient?.width ?? meta.width;
  const height = meta.autoOrient?.height ?? meta.height;
  trace.size = `${width}x${height}`;
  trace.decode = since(started);
  if (Math.min(width, height) < MIN_IMAGE_SIDE) return { readable: false, problem: 'too_small' };
  const { mean, spread } = brightness(grey);
  if (spread < BLANK_STDEV) return { readable: false, problem: 'blank' };
  // Mostly dark: an app in dark mode (light barcode on dark) - or a paper
  // pass photographed on a dark table, so the usual ways are tried after
  const attempts = mean < DARK_MEAN ? [...DARK_ATTEMPTS, ...IMAGE_ATTEMPTS] : IMAGE_ATTEMPTS;

  const scanStarted = performance.now();
  const scan = await scanImage(grey, attempts, trace, deadline, stillWanted);
  trace.scan = since(scanStarted);
  return scanResult([scan], 'barcode');
}

// ---- PDFs ------------------------------------------------------------------------
async function readPdf(bytes, trace, { deadline, stillWanted }) {
  let doc;
  trace.stage = 'open';
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, isEvalSupported: false, stopAtErrors: true });
  } catch (err) {
    if (err?.name === 'PasswordException') return { readable: false, problem: 'pdf_protected' };
    throw invalid('This PDF is damaged and can’t be opened. Please choose it again.');
  }
  try {
    if (doc.numPages > MAX_PDF_PAGES) return { readable: false, problem: 'pdf_too_long' };
    trace.pages = doc.numPages;
    const scans = [];
    for (let page = 1; page <= doc.numPages; page += 1) {
      stillWanted();
      if (page > 1 && performance.now() > deadline) break;
      trace.stage = `render:${page}`;
      const renderStarted = performance.now();
      let grey;
      try {
        // Drawn on a white background (a PDF page is transparent), greyscale.
        // As a high-quality JPEG: encoding the page as PNG takes ~4x longer
        const drawn = await renderPageAsImage(doc, page, { canvasImport: () => import('@napi-rs/canvas'), width: PDF_PAGE_WIDTH, format: 'jpeg', quality: 0.95 });
        grey = await greyPixels(sharp(drawn).flatten({ background: '#ffffff' }).greyscale());
      } catch {
        throw invalid('This PDF is damaged and can’t be read. Please choose it again.');
      }
      trace.render = (trace.render ?? 0) + since(renderStarted);
      if (brightness(grey).spread < BLANK_STDEV) continue; // an empty page: nothing to search
      const scanStarted = performance.now();
      const scan = await scanImage(grey, PDF_ATTEMPTS, trace, deadline, stillWanted);
      trace.scan = (trace.scan ?? 0) + since(scanStarted);
      scans.push(scan);
      if (scan.boardingPass) break;
    }
    return scanResult(scans, 'pdf_barcode');
  } finally {
    await Promise.resolve(doc.destroy?.()).catch(() => {});
  }
}

// { kind: 'image'|'pdf', mimeType, bytes } ->
//   { readable: false, problem }   blank | too_small | pdf_protected | pdf_too_long
//   { readable: true, source, barcodeFormat, boardingPass }        a boarding-pass barcode (boardingPass.js)
//   { readable: true, source, boardingPass: null, barcodeProblem } no_barcode | barcode_unreadable | not_boarding_pass
// Throws 400 INVALID_DOCUMENT for corrupted files, 503 if reading takes too long.
export async function readTicketDocument({ kind, mimeType, bytes }) {
  const trace = { kind, kb: Math.round(bytes.length / 1024), stage: 'start' };
  const started = performance.now();
  let outcome = 'error';
  let timer;
  let abandoned = false;
  // A read that took too long is abandoned: it stops at its next step
  const stillWanted = () => {
    if (abandoned) throw new Error('reading abandoned after the time limit');
  };
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      outcome = `timeout during ${trace.stage}`;
      abandoned = true;
      reject(new AppError(503, 'DOCUMENT_READ_TIMEOUT', 'Reading your document took too long. Please try again, or upload a clearer, smaller image.'));
    }, env.documentReadTimeoutMs);
  });
  try {
    const options = { deadline: started + env.documentReadTimeoutMs * DEADLINE_SHARE, stillWanted };
    const reading = kind === 'pdf' ? readPdf(bytes, trace, options) : readImage(bytes, mimeType, trace, options);
    reading.catch(() => {}); // an abandoned read may still fail later
    const result = await Promise.race([reading, timeout]);
    outcome = !result.readable ? `unreadable (${result.problem})` : result.boardingPass ? `boarding pass (${result.barcodeFormat})` : `no boarding pass (${result.barcodeProblem})`;
    return result;
  } finally {
    clearTimeout(timer);
    if (logTimings) {
      const { stage, ...facts } = trace;
      const parts = Object.entries(facts).map(([k, v]) => `${k}=${typeof v === 'number' && ['decode', 'render', 'scan'].includes(k) ? `${v}ms` : v}`);
      console.log(`[ticket-reader] ${outcome} in ${since(started)}ms: ${parts.join(' ')}`);
    }
  }
}
