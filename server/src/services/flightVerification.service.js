// Flight verification for Page 3.
//
// What is checked, and what each check can and cannot prove:
//   1. File check (inspectDocument): the upload is a real JPG/PNG/WebP/PDF of
//      at most 3 MB - by its first bytes, not its declared type.
//   2. Readability (ticketReader.service.js): the file decodes completely and
//      is not blank, tiny, damaged or a PDF without text.
//   3. Extraction: boarding-pass barcode (IATA BCBP) and/or the printed text
//      (OCR for images, the text layer for PDFs).
//   4. Consistency (demoVerifier below): the document must show the SAME
//      flight number, travel date and passenger name (the account holder's
//      full name - passengerName.js) as the trip. Nothing else on the ticket
//      (airline name, airports, terminal, times, seat, gate, PNR) is compared.
//      A detail that differs is refused; one that can't be read asks for a
//      clearer copy.
//   5. Authenticity: NOT ESTABLISHED. Nothing here contacts the airline. A
//      fabricated document that contains the right text passes the checks
//      above, so results are stored with method "demo" and labelled "demo
//      verification - not confirmed with the airline" in the apps.
//
// FLIGHT_VERIFICATION_MODE (config/env.js):
//   "demo" - steps 1-4. A file being uploaded is never enough on its own.
//   "off"  - verification is refused with a clear 503 error.
// To connect a real airline / flight-data provider, register it with
// registerFlightVerifier("name", fn) and set FLIGHT_VERIFICATION_MODE=name.
// It gets the same input as demoVerifier and must return the same shape.
import { AppError } from '../utils/AppError.js';
import { parseFlightNumber } from '../data/airlines.js';
import { analyzeTicket, extractFlightDetails } from './ticketAnalysis.js';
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

// OCR confidence (0-100) below which an image counts as hard to read: clear
// screenshots score 70-95, blurred or busy images less
const LOW_OCR_CONFIDENCE = 60;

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
  blank: 'Your document looks blank (a single colour, e.g. all black or all white). Upload a clear photo or screenshot of your boarding pass or e-ticket.',
  too_small: 'Your image is too small to read. Upload a larger, clearer photo or screenshot of your boarding pass or e-ticket.',
  no_text: 'We couldn’t find any text in this PDF (it may be a scan). Upload the e-ticket PDF from your airline, or a clear photo or screenshot of it.',
  pdf_protected: 'This PDF is password-protected. Upload an unprotected copy, or a screenshot of your e-ticket.',
  pdf_too_long: 'This PDF has more than 10 pages. Upload just your e-ticket or boarding pass.',
};

const formatDate = (iso) =>
  new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
const showFlight = (n) => n.replace(/^([A-Z0-9]{2})(\d)/, '$1 $2'); // "6E2134" -> "6E 2134"

// What was read, to store with the result - facts only: never the document's
// text or the passenger's name
const extractionFacts = (document, facts, flightNumber) => ({
  status: 'read',
  // airline, flight number, departure / arrival airport, date, departure time - null when not found
  details: extractFlightDetails(document, facts, { flightNumber }),
  source: document.source,
  confidence: document.confidence ?? null,
  flightNumbers: facts.flightNumbers.slice(0, 10),
  flightMatched: facts.flightMatched,
  dates: facts.dates.slice(0, 10),
  airportFound: facts.airportFound,
  nameMatched: facts.nameMatched,
  boardingPassBarcode: facts.boardingPassBarcode,
});

// Demo verification: the document must be readable and show the SAME three
// details as the trip - nothing else on the ticket is compared:
//   1. flight number   (spaces, hyphens, case, leading zeros and common OCR
//                       look-alikes are tolerated - ticketAnalysis.js)
//   2. travel date     (any format tickets use; the day before also counts:
//                       an overnight flight's ticket shows its departure date)
//   3. passenger name  (the passenger-name field, the account holder's full
//                       name - passengerName.js)
// Each one is either found and matching (passes), found and different (a
// real mismatch: refused), or not found (refused with "upload a clearer
// copy" - never for an unrelated detail). The airline name, airports,
// terminal, times, seat, gate and PNR are not compared.
// input: { airline, flightNumber, travelDate, today, passengerName, airport, document }
//   airline: as typed - only stored when the flight code isn't a known airline
//   airport: the trip's airport code ("BOM" / "NMI") - only used to record which
//            airport the ticket shows, never to refuse it
//   document: from readTicketDocument() - { readable, problem } or { readable, source, text, barcodes, confidence }
// Returns { passed, checks: [{ name, passed, message }], flight, extraction }
export function demoVerifier({ airline, flightNumber, travelDate, today, passengerName, airport = null, document }) {
  const checks = [];
  const add = (name, passed, message) => checks.push({ name, passed, message });

  // Readable at all? If not, nothing can be checked.
  if (!document?.readable) {
    add('document_readable', false, UNREADABLE[document?.problem] ?? 'We couldn’t read your document. Upload a clear photo, screenshot or PDF of your ticket.');
    return { passed: false, checks, flight: null, extraction: { status: 'unreadable', problem: document?.problem ?? 'unknown' } };
  }

  // An image OCR could only partly read: say so with anything not found or not matching
  const hardToRead = /ocr/.test(document.source ?? '') && document.confidence != null && document.confidence < LOW_OCR_CONFIDENCE;
  const readHint = hardToRead ? ' Parts of this image were hard to read - the e-ticket PDF or a sharper, straight-on screenshot usually works better.' : '';
  const clearer = `Upload a clearer photo, screenshot or PDF of your ticket.${readHint}`;

  const parsed = parseFlightNumber(flightNumber);
  const facts = analyzeTicket(document, { travelDate, passengerName, airport, flightNumber: parsed?.normalized ?? null });
  add(
    'document_readable',
    true,
    facts.boardingPassBarcode ? 'Boarding-pass barcode and text read from your document.' : 'Text read from your document.',
  );

  // 1. Flight number
  if (!parsed) {
    add('flight_number', false, `"${flightNumber}" is not a valid flight number.`);
  } else if (facts.flightMatched) {
    add('document_flight_number', true, `Flight ${showFlight(parsed.normalized)} appears on your document.`);
  } else if (facts.flightUncertain) {
    add(
      'document_flight_number',
      false,
      `We couldn’t read the flight number on your document with confidence - marks, blur or the angle of the photo make it hard to read. ${clearer}`,
    );
  } else if (facts.flightNumbers.length) {
    add(
      'document_flight_number',
      false,
      `Your document shows flight ${facts.flightNumbers.map(showFlight).join(', ')}, not ${showFlight(parsed.normalized)}. Check the flight number.${readHint}`,
    );
  } else {
    add('document_flight_number', false, `We couldn’t find a flight number on your document. ${clearer}`);
  }

  // 2. Travel date (or the day before: an overnight flight's departure date)
  if (facts.dates.some((d) => facts.acceptedDates.includes(d))) {
    add('document_date', true, `Your travel date (${formatDate(travelDate)}) appears on your document.`);
  } else if (facts.dates.length) {
    add(
      'document_date',
      false,
      `Your document shows ${facts.dates.map(formatDate).join(', ')}, but your trip is on ${formatDate(travelDate)}. Check the travel date.${readHint}`,
    );
  } else {
    add('document_date', false, `We couldn’t find your travel date on your document. ${clearer}`);
  }

  // 3. The account holder's name, compared with the document's PASSENGER NAME
  //    only (passengerName.js) - never with the rest of the text. The name read
  //    off the document is never shown, stored or logged.
  let nameMessage = 'The passenger name on your document matches your FlyPool account.';
  if (!facts.nameMatched) {
    nameMessage = facts.nameFieldFound
      ? `The passenger name on your document doesn’t match the name on your FlyPool account. The ticket must be in your full name, as on your account.${readHint}`
      : `We couldn’t find the passenger name on your document. ${clearer}`;
  }
  add('passenger_name', facts.nameMatched, nameMessage);

  // A trip rule, not a ticket comparison: a trip whose date has passed can't be verified
  add('flight_date', travelDate >= today, travelDate >= today ? 'Flight date is today or later.' : 'The flight date has already passed.');

  return {
    passed: checks.every((c) => c.passed),
    checks,
    // airline: from the flight code, or as typed for a code FlyPool doesn't know.
    // arrivalAirport: the Mumbai airport (BOM / NMI) the document shows the flight arriving at, or null
    flight: parsed
      ? { airline: parsed.airline?.name ?? (String(airline ?? '').trim() || null), flightNumber: parsed.normalized, arrivalAirport: facts.arrivalAirport }
      : null,
    extraction: extractionFacts(document, facts, parsed?.normalized ?? null),
  };
}

// The five separate questions a verification answers - never merged into one:
//   fileAccepted          a real JPG/PNG/WebP/PDF within the size limit
//   documentReadable      decoded, not blank, text or a barcode could be read
//   detailsExtracted      the essential flight details were found on it
//                         (flight number and date)
//   detailsMatched        they agree with the trip and the passenger
//   authenticityConfirmed a TRUSTED source (airline / booking system) confirmed
//                         the booking. Never true in demo mode: reading a
//                         document can't prove it's genuine.
export function verificationLevels(method, result) {
  const extraction = result.extraction ?? {};
  const details = extraction.details ?? {};
  const confirmed = method !== 'demo' && result.authenticity?.confirmed === true;
  return {
    levels: {
      fileAccepted: true, // anything that reaches a verifier passed inspectDocument
      documentReadable: extraction.status === 'read',
      detailsExtracted: Boolean(details.flightNumber && details.date),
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
