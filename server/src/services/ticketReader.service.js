// Reads an uploaded boarding pass / e-ticket: is it a readable document, and
// what does it say? Everything happens in memory - the file and the text read
// from it are never written to disk, the database or the logs.
//
//   Images (JPG/PNG/WebP): fully decoded (a corrupted or truncated file is
//     refused), too-small and blank images (all black, all white, one colour)
//     are reported as unreadable. Then boarding-pass barcodes (PDF417, Aztec,
//     QR, Data Matrix) are decoded and the text is read with OCR.
//   PDFs: opened and their text extracted. Scanned PDFs with no text layer
//     are reported as unreadable (upload a photo/screenshot instead).
//
// Free, local libraries only: sharp (images), zxing-wasm (barcodes),
// tesseract.js (OCR, English model bundled - no downloads) and unpdf (PDF).
// Reading text does NOT prove a ticket is genuine; see flightVerification.service.js.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createWorker } from 'tesseract.js';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { extractText, getDocumentProxy } from 'unpdf';
import { AppError } from '../utils/AppError.js';
import { env } from '../config/env.js';
import { analyzeTicket, findAirlineName, ticketTermsIn } from './ticketAnalysis.js';
import { adaptiveThreshold, estimateSkew, flattenBackground, inkRemovedGrey, luminance, removeThinLines } from './ticketImagePrep.js';
import { parseFlightNumber } from '../data/airlines.js';

const require = createRequire(import.meta.url);

// Data files the libraries load by path at runtime. They are written as
// new URL('<relative path>', import.meta.url) because that is the form
// Vercel's file tracing (@vercel/nft) follows: it deploys these files with the
// function - otherwise OCR has no language data on the server. (Both packages
// are direct dependencies, so npm puts them in server/node_modules; the
// require.resolve fallback covers any other layout.)
function dataFile(url, packagePath) {
  const file = fileURLToPath(url);
  return fs.existsSync(file) ? file : require.resolve(packagePath);
}
const ENG_TRAINEDDATA = dataFile(
  new URL('../../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', import.meta.url),
  '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
);
const ZXING_READER_WASM = dataFile(
  new URL('../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
  'zxing-wasm/reader/zxing_reader.wasm',
);

// The OCR engine itself: tesseract.js's worker loads ONE of these WebAssembly
// files by path at runtime - which one depends on the CPU (relaxed SIMD / SIMD /
// neither) and the OCR mode - so Vercel's file tracing cannot see them. Listed
// here (not read by this module) so every variant is deployed. Without them the
// OCR worker crashes on start (ENOENT ...relaxedsimd.wasm) and every image read
// times out.
export const OCR_ENGINE_FILES = [
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core-relaxedsimd.wasm', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core-simd.wasm', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core.wasm', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/tesseract.js-core/tesseract-core-lstm.wasm', import.meta.url)),
];

// The barcode engine comes from the local file. (By default zxing-wasm
// downloads it from the jsDelivr CDN on first use.) Read on first use, so a
// problem only skips barcodes - the printed text is still read.
let barcodeEngineReady = false;
function prepareBarcodeEngine() {
  if (barcodeEngineReady) return;
  prepareZXingModule({ overrides: { wasmBinary: fs.readFileSync(ZXING_READER_WASM) } });
  barcodeEngineReady = true;
}

const MIN_IMAGE_SIDE = 200; // px: smaller can't hold a readable ticket
const MAX_IMAGE_PIXELS = 40_000_000; // refuses "decompression bombs"
const BLANK_STDEV = 6; // brightness spread (0-255) below this = blank / one colour
const OCR_WIDTH = 1600; // px: images are scaled to this width for OCR (wider: much slower on photos, no better on tickets)
const QUICK_OCR_WIDTH = 800; // px: first, cheap pass - is there readable text at all?
const MIN_QUICK_CONFIDENCE = 40; // documents score 80-95 here, photos with no text about 15-20
const MIN_QUICK_CONFIDENCE_MARKED = 30; // a ticket covered in pen marks can score 30-40; photos still well below
const CLEAR_QUICK_CONFIDENCE = 60; // below this, the image may be turned sideways or upside down
const DEADLINE_SHARE = 0.75; // extra OCR passes only start if they can end within this share of the read time limit
const MIN_FULL_PASS_MS = 2000; // time kept for one full OCR pass after the turn checks
const DARK_MEAN = 110; // average brightness below this = light text on dark (dark mode): inverted for OCR
const MAX_PDF_PAGES = 10;
const MIN_TEXT_CHARS = 20; // letters/digits needed to count as "has text"

sharp.cache(false); // never keep uploaded images in sharp's memory cache

const invalid = (message) => new AppError(400, 'INVALID_DOCUMENT', message, [{ field: 'document', message }]);

// ---- timings: one log line per document - sizes and milliseconds only, never
// the document or any text read from it (operators need to see where time goes)
const logTimings = !env.isTest;
const since = (start) => Math.round(performance.now() - start);

// ---- OCR worker: started on first use, shared, stopped when idle -----------
let workerPromise = null;
let idleTimer = null;
const IDLE_MS = 60_000;

function ocrWorker(trace) {
  if (!workerPromise) {
    const started = performance.now();
    if (trace) trace.workerStart = 'starting';
    workerPromise = createWorker('eng', 1, {
      langPath: path.dirname(ENG_TRAINEDDATA),
      gzip: true,
      cacheMethod: 'none', // nothing written to disk
    })
      .then(async (worker) => {
        // Don't re-read every unclear line inverted: on photos that doubles the time.
        // Dark-mode documents are inverted before OCR instead (readImage).
        await worker.setParameters({ tessedit_do_invert: '0' });
        if (trace) trace.workerStart = since(started);
        return worker;
      })
      .catch((err) => {
        workerPromise = null;
        throw err;
      });
  }
  return workerPromise;
}

// Tesseract's own default page layout mode (one block of text); SPARSE_TEXT
// finds text scattered anywhere - single fields between pen marks
const PSM_DEFAULT = '6';
const PSM_SPARSE_TEXT = '11';

async function ocr(png, trace, stage, { psm = null } = {}) {
  clearTimeout(idleTimer);
  const started = performance.now();
  if (trace) trace.stage = stage;
  const worker = await ocrWorker(trace);
  try {
    if (psm) await worker.setParameters({ tessedit_pageseg_mode: psm });
    const { data } = await worker.recognize(png);
    if (trace) trace[stage] = since(started);
    return { text: data.text ?? '', confidence: Math.round(data.confidence ?? 0) };
  } finally {
    if (psm) await worker.setParameters({ tessedit_pageseg_mode: PSM_DEFAULT }).catch(() => {});
    idleTimer = setTimeout(stopTicketReader, IDLE_MS);
    idleTimer.unref();
  }
}

// Stops the OCR worker (tests and server shutdown)
export async function stopTicketReader() {
  clearTimeout(idleTimer);
  const pending = workerPromise;
  workerPromise = null;
  if (pending) await (await pending.catch(() => null))?.terminate();
}

// ---- images --------------------------------------------------------------------
const SHARP_FORMAT = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

// Have the trip's three details been read? (fields: { flightNumber, travelDate,
// passengerName, airport } - see readTicketDocument)
function fieldsRead(passes, barcodes, fields) {
  const facts = analyzeTicket(
    { text: passes.map((p) => p.text).join('\n\n'), barcodes, variants: passes },
    { ...fields, flightNumber: parseFlightNumber(fields.flightNumber)?.normalized ?? null },
  );
  return facts.flightMatched && facts.dates.some((d) => facts.acceptedDates.includes(d)) && facts.nameMatched;
}

// A greyscale pixel buffer as an image
const rawGrey = (data, width, height) => sharp(data, { raw: { width, height, channels: 1 } });
// An image for OCR, marked 300 dpi (OCR warns about, and misjudges text size
// on, images without a resolution - as images built from pixels are)
const ocrPng = (image) => image.withMetadata({ density: 300 }).png().toBuffer();

async function readImage(bytes, mimeType, trace = {}, { fields = null, deadline = Infinity, control = { abandoned: false } } = {}) {
  // A read that took too long is abandoned (readTicketDocument): it must not go
  // on using the shared OCR engine in the background, slowing the next upload
  const stillWanted = () => {
    if (control.abandoned) throw new Error('reading abandoned after the time limit');
  };
  const input = () => sharp(bytes, { failOn: 'truncated', limitInputPixels: MAX_IMAGE_PIXELS });
  let meta;
  let grey;
  let colour = null;
  let started = performance.now();
  trace.stage = 'decode';
  try {
    meta = await input().metadata();
    if (meta.format !== SHARP_FORMAT[mimeType]) throw new Error('format mismatch');
    // Full decode (catches corrupted / truncated data), upright, greyscale
    grey = await input().rotate().greyscale().resize({ width: OCR_WIDTH, withoutEnlargement: true }).png().toBuffer();
    // In colour too, for removing pen ink in the alternative passes
    if (fields) {
      colour = await input().rotate().removeAlpha().toColourspace('srgb').resize({ width: OCR_WIDTH, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    }
  } catch {
    throw invalid('This image is damaged or not a real JPG, PNG or WebP file. Please choose it again.');
  }

  const width = meta.autoOrient?.width ?? meta.width;
  const height = meta.autoOrient?.height ?? meta.height;
  trace.size = `${width}x${height}`;
  trace.decode = since(started);
  if (Math.min(width, height) < MIN_IMAGE_SIDE) return { readable: false, problem: 'too_small' };

  const { channels } = await sharp(grey).stats();
  if (channels[0].stdev < BLANK_STDEV) return { readable: false, problem: 'blank' };
  const dark = channels[0].mean < DARK_MEAN;

  // Boarding-pass barcodes first (structured data), then the printed text
  let barcodes = [];
  started = performance.now();
  trace.stage = 'barcode';
  try {
    prepareBarcodeEngine();
    const results = await readBarcodes(new Uint8Array(grey), {
      formats: ['PDF417', 'Aztec', 'QRCode', 'DataMatrix'],
      tryHarder: true,
      maxNumberOfSymbols: 4,
    });
    barcodes = results.filter((r) => r.isValid && r.text).map((r) => r.text);
  } catch {
    // no barcode reader result - the text alone is used
  }
  trace.barcode = since(started);
  trace.barcodes = barcodes.length;

  // For OCR: scaled, dark mode inverted, camera grain removed (a 3px median
  // keeps text strokes but makes noisy photos about twice as fast), contrast stretched
  let base = grey;
  const prepare = (width, source = base) => {
    let image = sharp(source).resize({ width, withoutEnlargement: width < OCR_WIDTH });
    if (dark) image = image.negate({ alpha: false });
    return image.median(3).normalise().png().toBuffer();
  };
  const looksLikeTicket = (q, minConfidence) => q.confidence >= minConfidence || ticketTermsIn(q.text) > 0 || Boolean(findAirlineName(q.text));
  // A quick pass on a small copy first: an image with no readable text (a
  // photo) stops here instead of spending ~10 s of OCR on its texture. A
  // ticket with coloured bands or a watermark can score low on the small copy
  // too, so the full pass also runs whenever the quick text already shows a
  // ticket word or an airline name.
  let quick = await ocr(await prepare(QUICK_OCR_WIDTH), trace, 'ocrQuick');
  trace.quickConfidence = quick.confidence;
  // Turned sideways or upside down (a phone photo): the quick pass reads
  // poorly. Try the other three ways up and keep one that reads clearly better.
  let turn = 0;
  if (fields && quick.confidence < CLEAR_QUICK_CONFIDENCE && ticketTermsIn(quick.text) < 2) {
    let quickMs = trace.ocrQuick ?? 0;
    for (const angle of [90, 270, 180]) {
      stillWanted();
      // leave time for the full read afterwards (slower servers)
      if (performance.now() + quickMs * 1.3 + MIN_FULL_PASS_MS > deadline) break;
      const turned = await sharp(grey).rotate(angle).png().toBuffer();
      const t0 = performance.now();
      // the text at the same size as in the quick pass (a wide image turned on
      // its side, scaled to the quick width, would be ~6x the pixels to read)
      const quickWidth = angle === 180 ? QUICK_OCR_WIDTH : Math.min(OCR_WIDTH, Math.round((QUICK_OCR_WIDTH * height) / width));
      const q = await ocr(await prepare(quickWidth, turned), trace, `ocrTurn${angle}`);
      quickMs = performance.now() - t0;
      if (q.confidence >= Math.max(quick.confidence + 15, MIN_QUICK_CONFIDENCE)) [quick, turn, base] = [q, angle, turned];
      // this way up reads clearly: no need to try the others
      if (turn && quick.confidence >= CLEAR_QUICK_CONFIDENCE) break;
    }
    if (turn) trace.turned = turn;
  }
  // Someone wrote on the ticket: marks lower the quick score, so with the trip's
  // details to look for, a lower score still gets a full read
  if (!looksLikeTicket(quick, fields ? MIN_QUICK_CONFIDENCE_MARKED : MIN_QUICK_CONFIDENCE)) {
    return { readable: true, source: barcodes.length ? 'barcode+ocr' : 'ocr', text: quick.text, barcodes, confidence: quick.confidence };
  }

  // Full passes. With the trip's details (fields), alternative clean-ups are
  // tried one by one until its flight number, travel date and passenger name
  // are all read - or time runs out (a pass only starts if it can finish
  // before the deadline). Every pass's text is kept; the verifier reads them together.
  const passes = [];
  let lastPassMs = 0;
  let cut = false; // a reading was stopped at the deadline: no more readings
  const run = async (stage, png, options) => {
    if (cut) return;
    const image = await png;
    stillWanted();
    // Only OCR is timed and compared: the image is ready by now, so counting
    // its preparation would skip passes that had time to run (seen in
    // Production)
    if (passes.length && performance.now() + lastPassMs * 1.3 > deadline) {
      trace.skipped = (trace.skipped ? `${trace.skipped},` : '') + stage;
      return;
    }
    const t0 = performance.now();
    const reading = ocr(image, trace, stage, options);
    let result = null;
    if (passes.length && Number.isFinite(deadline)) {
      // An extra reading can take far longer than the last one (a photo's wood
      // or fabric background turned into noise): stop it at the deadline, so
      // the passenger gets an answer from the readings so far instead of a
      // timeout. (The first reading always finishes - on a slow server it
      // may be all there is.)
      let timer;
      const atDeadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now()));
      });
      reading.catch(() => {}); // rejects once the stopped engine shuts down
      result = await Promise.race([reading, atDeadline]);
      clearTimeout(timer);
      if (!result) {
        cut = true;
        trace.cut = stage;
        stopTicketReader().catch(() => {}); // the next upload starts a fresh engine
        return;
      }
    } else {
      result = await reading;
    }
    lastPassMs = performance.now() - t0;
    passes.push({ variant: stage, ...result });
  };
  const done = () => fields && fieldsRead(passes, barcodes, fields);
  // Is there time for another pass (before spending time preparing its image)?
  const timeForAnother = (stages) => {
    if (cut) return false;
    if (performance.now() + lastPassMs * 1.3 <= deadline) return true;
    trace.skipped = (trace.skipped ? `${trace.skipped},` : '') + stages;
    return false;
  };

  const fullPng = prepare(OCR_WIDTH);
  await run('ocrFull', fullPng);
  // 2. The same image read as scattered text: app screens and e-ticket tables
  //    put labels and values in columns, which a block-by-block reading mixes
  //    up. Needs no extra image work, so it comes before the clean-ups.
  if (fields && !done()) await run('ocrLayout', fullPng, { psm: PSM_SPARSE_TEXT });
  if (fields && !done() && timeForAnother('ocrClean,ocrBinary,ocrSparse')) {
    // 3. Coloured pen ink removed, straightened, uneven light evened out, sharpened
    let prepStarted = performance.now();
    let info = colour.info;
    let pixels = colour.data;
    if (turn || dark) {
      let image = sharp(pixels, { raw: { width: info.width, height: info.height, channels: info.channels } });
      if (turn) image = image.rotate(turn);
      if (dark) image = image.negate({ alpha: false });
      ({ data: pixels, info } = await image.raw().toBuffer({ resolveWithObject: true }));
    }
    const pixelInfo = { data: pixels, width: info.width, height: info.height, channels: info.channels };
    const inkFree = inkRemovedGrey(pixelInfo);
    const skew = estimateSkew(inkFree, info.width, info.height);
    if (skew) trace.skew = skew;
    // Straightened, OCR width, one grey channel (rotating adds colour channels back)
    const straighten = (grey1) =>
      rawGrey(grey1, info.width, info.height).rotate(skew, { background: '#ffffff' }).resize({ width: OCR_WIDTH }).extractChannel(0);
    const { data: straight, info: st } = await straighten(inkFree).raw().toBuffer({ resolveWithObject: true });
    if (st.channels !== 1) throw new Error(`expected one grey channel, got ${st.channels}`);
    const cleanPng = await ocrPng(rawGrey(flattenBackground(straight, st.width, st.height), st.width, st.height).median(3).sharpen({ sigma: 1 }));
    trace.prepClean = since(prepStarted);
    await run('ocrClean', cleanPng);

    if (!done() && timeForAnother('ocrBinary,ocrSparse')) {
      // 4. Black and white by local brightness, with every mark kept (black pen
      //    too), then long thin lines erased - underlines and strike-throughs
      //    go, the letter strokes they cross stay
      prepStarted = performance.now();
      const { data, info: s } = await straighten(luminance(pixelInfo)).median(3).raw().toBuffer({ resolveWithObject: true });
      if (s.channels !== 1) throw new Error(`expected one grey channel, got ${s.channels}`);
      const bw = removeThinLines(adaptiveThreshold(data, s.width, s.height), s.width, s.height);
      const bwPng = await ocrPng(rawGrey(bw, s.width, s.height));
      trace.prepBinary = since(prepStarted);
      await run('ocrBinary', bwPng);
      // 5. The same, read as scattered text (fields between marks)
      if (!done()) await run('ocrSparse', bwPng, { psm: PSM_SPARSE_TEXT });
    }
  }
  trace.passes = passes.length;
  return {
    readable: true,
    source: barcodes.length ? 'barcode+ocr' : 'ocr',
    text: passes.map((p) => p.text).join('\n\n'),
    barcodes,
    // the clearest pass
    confidence: passes.length ? Math.max(...passes.map((p) => p.confidence)) : 0,
    // each pass separately (in memory only, like the text): lets the verifier
    // notice passes that disagree about the flight number
    variants: passes.map(({ variant, text, confidence }) => ({ variant, text, confidence })),
  };
}

// ---- PDFs ------------------------------------------------------------------------
async function readPdf(bytes) {
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, isEvalSupported: false, stopAtErrors: true });
  } catch (err) {
    if (err?.name === 'PasswordException') return { readable: false, problem: 'pdf_protected' };
    throw invalid('This PDF is damaged and can’t be opened. Please choose it again.');
  }
  try {
    if (doc.numPages > MAX_PDF_PAGES) return { readable: false, problem: 'pdf_too_long' };
    const { text } = await extractText(doc, { mergePages: true });
    if ((text.match(/[A-Za-z0-9]/g) ?? []).length < MIN_TEXT_CHARS) return { readable: false, problem: 'no_text' };
    return { readable: true, source: 'pdf_text', text, barcodes: [], confidence: null };
  } catch {
    throw invalid('This PDF is damaged and can’t be read. Please choose it again.');
  } finally {
    await Promise.resolve(doc.destroy?.()).catch(() => {});
  }
}

// { kind: 'image'|'pdf', mimeType, bytes, fields? } ->
//   { readable: false, problem } | { readable: true, source, text, barcodes, confidence, variants? }
// fields (optional): the trip's { flightNumber, travelDate, passengerName, airport }.
//   With them, an image that is hard to read (pen marks, tilt, blur) gets
//   alternative OCR passes until those three details are read; they only
//   steer the reading - the verifier still compares everything itself.
// Throws 400 INVALID_DOCUMENT for corrupted files, 503 if reading takes too long.
export async function readTicketDocument({ kind, mimeType, bytes, fields = null }) {
  const trace = { kind, kb: Math.round(bytes.length / 1024), stage: 'start' };
  const started = performance.now();
  let outcome = 'error';
  let timer;
  const control = { abandoned: false };
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      outcome = `timeout during ${trace.stage}`;
      control.abandoned = true;
      // Stop the OCR still working on this image, so the next upload isn't stuck behind it
      stopTicketReader().catch(() => {});
      reject(new AppError(503, 'DOCUMENT_READ_TIMEOUT', 'Reading your document took too long. Please try again, or upload a clearer, smaller image.'));
    }, env.documentReadTimeoutMs);
  });
  try {
    const deadline = started + env.documentReadTimeoutMs * DEADLINE_SHARE;
    const result = await Promise.race([kind === 'pdf' ? readPdf(bytes) : readImage(bytes, mimeType, trace, { fields, deadline, control }), timeout]);
    outcome = result.readable ? `read (${result.source})` : `unreadable (${result.problem})`;
    return result;
  } finally {
    clearTimeout(timer);
    if (logTimings) {
      const { stage, ...facts } = trace;
      const parts = Object.entries(facts).map(([k, v]) => `${k}=${typeof v === 'number' && !['kb', 'barcodes', 'quickConfidence', 'passes', 'skew', 'turned'].includes(k) ? `${v}ms` : v}`);
      console.log(`[ticket-reader] ${outcome} in ${since(started)}ms: ${parts.join(' ')}`);
    }
  }
}
