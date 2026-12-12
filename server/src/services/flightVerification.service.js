// Flight verification for Page 3.
//
// What is checked, and what each check can and cannot prove:
//   1. File check (inspectDocument): the upload is a real JPG/PNG/WebP/PDF of
//      at most 3 MB - by its first bytes, not its declared type.
//   2. Readability (ticketReader.service.js): the file decodes completely and
//      is not blank, tiny, damaged or a protected / overlong PDF.
//   3. Boarding-pass barcode (ticketReader.service.js, boardingPass.js): a
//      PDF417, Aztec or QR code is found and decoded, and its content has the
//      structure of an airline boarding pass (IATA BCBP). Any other barcode -
//      a link, random text, a payment QR code - is refused.
//   The printed text is not read, and NOTHING on the document is compared with
//   the trip or the account: not the passenger name, flight number, date,
//   airline, airports or terminal.
//   4. Authenticity: NOT ESTABLISHED. Nothing here contacts the airline, and a
//      boarding-pass barcode can be copied or made up, so results are stored
//      with method "demo" and labelled "demo verification - not confirmed with
//      the airline" in the apps.
//
// FLIGHT_VERIFICATION_MODE (config/env.js):
//   "demo" - steps 1-4. A file being uploaded is never enough on its own.
//   "off"  - verification is refused with a clear 503 error.
// To connect a real airline / flight-data provider, register it with
// registerFlightVerifier("name", fn) and set FLIGHT_VERIFICATION_MODE=name.
// It gets the same input as demoVerifier and must return the same shape.
import { AppError } from '../utils/AppError.js';
import { parseFlightNumber } from '../data/airlines.js';
import { env } from '../config/env.js';

// 3 MB: base64 makes it ~4 MB, under the ~4.5 MB request limit of serverless hosts (Vercel)
export const MAX_DOCUMENT_BYTES = 3 * 1024 * 1024;

// The first bytes ("magic numbers") of each allowed file type
const FILE_SIGNATURES = {
  'image/jpeg': { kind: 'image', matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { kind: 'image', matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': {
    kind: 'image',
    matches: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
  'application/pdf': { kind: 'pdf', matches: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
};

export const ALLOWED_DOCUMENT_TYPES = Object.keys(FILE_SIGNATURES);

// Checks an uploaded document's encoding, size and real file type.
// Returns { facts: { kind, sizeBytes }, bytes } - the bytes stay in memory only.
// Throws a 400 error if it is empty, too large, or not really a JPG/PNG/WebP/PDF.
export function inspectDocument({ mimeType, dataBase64 }) {
  const fail = (message) => {
    throw new AppError(400, 'INVALID_DOCUMENT', message, [{ field: 'document', message }]);
  };

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) fail('The document could not be read. Please choose the file again.');
  const bytes = Buffer.from(dataBase64, 'base64');

  if (bytes.length === 0) fail('The document is empty.');
  if (bytes.length > MAX_DOCUMENT_BYTES) fail('The document is larger than 3 MB.');
  if (!FILE_SIGNATURES[mimeType]?.matches(bytes)) {
    fail('This file is not a valid JPG, PNG, WebP or PDF document.');
  }

  return { facts: { kind: FILE_SIGNATURES[mimeType].kind, sizeBytes: bytes.length }, bytes };
}

// Why a document couldn't be read (ticketReader.service.js "problem")
const UNREADABLE = {
  blank: 'Your document looks blank (a single colour, e.g. all black or all white). Upload a clear photo, screenshot or PDF of your boarding pass.',
  too_small: 'Your image is too small to read. Upload a larger, clearer photo or screenshot of your boarding pass.',
  pdf_protected: 'This PDF is password-protected. Upload an unprotected copy, or a screenshot of your boarding pass.',
  pdf_too_long: 'This PDF has more than 10 pages. Upload just your boarding pass.',
};

// Why no boarding-pass barcode was accepted (ticketReader.service.js "barcodeProblem")
const NO_BOARDING_PASS = {
  no_barcode:
    'We couldn’t find a boarding-pass barcode (PDF417, Aztec or QR code) on your document. Upload your boarding pass - you get it after web check-in - as a photo, screenshot or PDF with the whole barcode visible.',
  barcode_unreadable:
    'We found a barcode on your document but couldn’t read it - it may be blurred, cut off, covered or too small. Upload a sharper photo or screenshot with the whole barcode visible.',
  not_boarding_pass:
    'The barcode on your document isn’t an airline boarding-pass barcode. Upload your boarding pass - the one with the barcode the airport scans.',
};

const MUMBAI_AIRPORTS = ['BOM', 'NMI'];

// What was read, to store with the result - flight facts only: never the
// decoded barcode, the passenger's name or the booking reference
function extractionFacts(document) {
  const pass = document.boardingPass;
  const first = pass?.flights[0];
  return {
    status: 'read',
    source: document.source,
    boardingPassBarcode: Boolean(pass),
    ...(pass ? { barcodeFormat: document.barcodeFormat, barcodeLegs: pass.legs } : { problem: document.barcodeProblem }),
    // airline: the name for the barcode's airline code, null for a code FlyPool doesn't list
    details: first
      ? { airline: parseFlightNumber(first.flightNumber)?.airline?.name ?? null, flightNumber: first.flightNumber, departureAirport: first.from, arrivalAirport: first.to }
      : undefined,
  };
}

// Demo verification: the document must hold a boarding-pass barcode -
// nothing on it is compared with the trip (see the top of this file).
// input: { airline, flightNumber, travelDate, today, document }
//   airline: as typed - only stored when the flight code isn't a known airline
//   flightNumber: as typed by the passenger - stored with the trip, not compared
//   document: from readTicketDocument()
// Returns { passed, checks: [{ name, passed, message }], flight, extraction }
export function demoVerifier({ airline, flightNumber, travelDate, today, document }) {
  const checks = [];
  const add = (name, passed, message) => checks.push({ name, passed, message });

  // Readable at all? If not, nothing can be checked.
  if (!document?.readable) {
    add('document_readable', false, UNREADABLE[document?.problem] ?? 'We couldn’t read your document. Upload a clear photo, screenshot or PDF of your boarding pass.');
    return { passed: false, checks, flight: null, extraction: { status: 'unreadable', problem: document?.problem ?? 'unknown' } };
  }
  add('document_readable', true, 'Your document was opened.');

  // The boarding-pass barcode
  const pass = document.boardingPass;
  if (pass) {
    add('boarding_pass_barcode', true, `A boarding-pass barcode (${document.barcodeFormat === 'QRCode' ? 'QR code' : document.barcodeFormat}) was read from your document.`);
  } else {
    add('boarding_pass_barcode', false, NO_BOARDING_PASS[document.barcodeProblem] ?? NO_BOARDING_PASS.no_barcode);
  }

  // The flight number as typed must be a flight number (it is saved with the trip)
  const parsed = parseFlightNumber(flightNumber);
  if (!parsed) add('flight_number', false, `"${flightNumber}" is not a valid flight number.`);

  // A trip rule, not a ticket comparison: a trip whose date has passed can't be verified
  add('flight_date', travelDate >= today, travelDate >= today ? 'Flight date is today or later.' : 'The flight date has already passed.');

  return {
    passed: checks.every((c) => c.passed),
    checks,
    // airline: from the flight code, or as typed for a code FlyPool doesn't know.
    // arrivalAirport: a Mumbai airport (BOM / NMI) a flight in the barcode arrives at, or null
    flight: parsed
      ? {
          airline: parsed.airline?.name ?? (String(airline ?? '').trim() || null),
          flightNumber: parsed.normalized,
          arrivalAirport: pass?.flights.map((f) => f.to).find((code) => MUMBAI_AIRPORTS.includes(code)) ?? null,
        }
      : null,
    extraction: extractionFacts(document),
  };
}

// The five separate questions a verification answers - never merged into one:
//   fileAccepted          a real JPG/PNG/WebP/PDF within the size limit
//   documentReadable      decoded, not blank, not damaged
//   detailsExtracted      a boarding-pass barcode was decoded from it
//   detailsMatched        every check passed (nothing on the document is
//                         compared with the trip - the name is kept for old records)
//   authenticityConfirmed a TRUSTED source (airline / booking system) confirmed
//                         the booking. Never true in demo mode: reading a
//                         document can't prove it's genuine.
export function verificationLevels(method, result) {
  const extraction = result.extraction ?? {};
  const confirmed = method !== 'demo' && result.authenticity?.confirmed === true;
  return {
    levels: {
      fileAccepted: true, // anything that reaches a verifier passed inspectDocument
      documentReadable: extraction.status === 'read',
      detailsExtracted: extraction.boardingPassBarcode === true,
      detailsMatched: result.passed === true,
      authenticityConfirmed: confirmed,
    },
    authenticity: confirmed
      ? { confirmed: true, source: String(result.authenticity.source ?? method), reference: result.authenticity.reference ?? null }
      : { confirmed: false, source: null, reference: null },
  };
}

const verifiers = { demo: demoVerifier };

export function registerFlightVerifier(name, verifier) {
  verifiers[name] = verifier;
}

// Throws 503 when verification is switched off, before any document is read
export function requireVerificationAvailable() {
  const method = env.flightVerificationMode;
  if (method === 'off' || !verifiers[method]) {
    throw new AppError(503, 'VERIFICATION_UNAVAILABLE', 'Flight verification isn’t available right now. Please try again later.');
  }
  return method;
}

// Runs the configured verifier. Never reports success it didn't get:
// unconfigured -> 503, provider error or timeout -> 503 (the trip is untouched).
// Returns { method, passed, checks, flight, extraction }.
export async function verifyFlightDetails(input) {
  const method = requireVerificationAvailable();

  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => verifiers[method](input)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Flight verification timed out')), env.verificationTimeoutMs);
      }),
    ]);
    if (typeof result?.passed !== 'boolean' || !Array.isArray(result.checks)) {
      throw new Error('Flight verifier returned an unexpected result');
    }
    return { method, ...result, ...verificationLevels(method, result) };
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error(`[verification] ${method} verifier failed: ${err.message}`);
    throw new AppError(
      503,
      'VERIFICATION_SERVICE_ERROR',
      'We couldn’t check your flight right now. Your trip is saved - please try again in a few minutes.',
    );
  } finally {
    clearTimeout(timer);
  }
}
