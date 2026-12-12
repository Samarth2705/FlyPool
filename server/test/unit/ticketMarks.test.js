// Tickets people have written on: handwritten notes, pen marks, circles,
// underlining, strike-throughs, scribbles, blur, tilt and turned photos - and
// different layouts. Every case runs the real pipeline (file check -> reader with
// the trip's details -> verifier). Synthetic tickets and marks only.
//
// What is promised: marks NEAR or ACROSS the printed details don't stop them
// being read. What is not: text a mark completely covers can't be recovered -
// those tickets are refused with "upload a clearer copy", never approved.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'unit-test-secret-that-is-long-enough-123';
process.env.FLIGHT_VERIFICATION_MODE = 'demo';

const { inspectDocument, demoVerifier } = await import('../../src/services/flightVerification.service.js');
const { readTicketDocument, stopTicketReader } = await import('../../src/services/ticketReader.service.js');
const { adaptiveThreshold, estimateSkew, inkRemovedGrey, removeThinLines } = await import('../../src/services/ticketImagePrep.js');
const T = await import('../helpers/tickets.js');

after(() => stopTicketReader());

const TRIP = { airline: 'IndiGo', flightNumber: '6E 2134', travelDate: '2027-01-20', today: '2026-12-11', passengerName: 'Asha Verma', airport: 'BOM' };
const DEMO_TRIP = { airline: 'IndiGo', flightNumber: '6E 9100', travelDate: '2027-01-15', today: '2026-12-11', passengerName: 'Samarth Verma', airport: 'BOM' };
const fieldsOf = (trip) => ({ flightNumber: trip.flightNumber, travelDate: trip.travelDate, passengerName: trip.passengerName, airport: trip.airport });

// The server's flow for one upload, as trip.service.js runs it (the reader gets the trip's details)
async function verifyUpload(bytes, trip = TRIP) {
  const mimeType = bytes.subarray(0, 4).toString('latin1') === '%PDF' ? 'application/pdf' : bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
  const { facts, bytes: decoded } = inspectDocument(T.asDocument(bytes, mimeType));
  const document = await readTicketDocument({ kind: facts.kind, mimeType, bytes: decoded, fields: fieldsOf(trip) });
  return { ...demoVerifier({ ...trip, document }), passes: (document.variants ?? []).map((v) => v.variant) };
}
const failedChecks = (r) => r.checks.filter((c) => !c.passed).map((c) => c.name);
const why = (r) => JSON.stringify({ failed: r.checks.filter((c) => !c.passed).map((c) => c.message), passes: r.passes });

const M = T.penMarks;
const baseline = (i) => 90 + 64 * i; // ticketImage line i
const LINES = T.ticketLines({ name: 'MS ASHA VERMA', date: TRIP.travelDate }); // 1 passenger, 2 flight, 3 date
const clean = await T.ticketImage(LINES);

test('a clean ticket is read in ONE pass - the extra clean-ups only run when something is missing', async () => {
  const r = await verifyUpload(clean);
  assert.equal(r.passed, true, why(r));
  assert.deepEqual(r.passes, ['ocrFull']);
});

test('handwriting and pen marks AROUND or ACROSS the three details: still read and accepted', async () => {
  const random = T.seededRandom(7);
  const cases = [
    ['scribbles in the margin + a note', [M.scribble(random, 760, 60, 380, 200, 'blue'), M.scribble(random, 800, 300, 350, 160, 'black', 3), M.note(760, 330, 'pick up at gate 4!')]],
    ['scribbles over other lines', [M.scribble(random, 40, 330, 500, 60, 'black', 3), M.scribble(random, 40, 450, 600, 50, 'blue')]],
    ['circles around flight and date, name underlined', [M.circle(random, 25, baseline(2) - 34, 360, 50, 'red'), M.circle(random, 25, baseline(3) - 34, 420, 50, 'blue'), M.line(random, 40, baseline(1) + 10, 520, 'blue')]],
    ['strike-throughs through the name and the date', [M.line(random, 30, baseline(1) - 13, 540, 'blue', 3), M.line(random, 30, baseline(3) - 13, 400, 'blue', 3)]],
    ['handwritten notes on the same lines as the details', [M.note(520, baseline(3), '15/2 return?'), M.note(420, baseline(2), 'call 9876543210', 'red', 30), M.note(560, baseline(1), 'Asha - window seat')]],
  ];
  for (const [label, marks] of cases) {
    const r = await verifyUpload(await T.annotate(clean, marks));
    assert.equal(r.passed, true, `${label}: ${why(r)}`);
  }
});

test('blurred, compressed, tilted and turned photos are read', async () => {
  for (const [label, options] of [
    ['blurred + JPEG 60%', { blur: 1.5, jpeg: 60 }],
    ['tilted 4°', { rotate: 4 }],
    ['tilted -8°', { rotate: -8 }],
    ['sideways (90°)', { rotate: 90 }],
    ['upside down (180°)', { rotate: 180 }],
  ]) {
    const r = await verifyUpload(await T.annotate(clean, [], options));
    assert.equal(r.passed, true, `${label}: ${why(r)}`);
  }
  // Everything at once: marks, blur, tilt, JPEG
  const random = T.seededRandom(11);
  const messy = await T.annotate(
    clean,
    [M.circle(random, 25, baseline(2) - 34, 360, 50, 'red'), M.line(random, 40, baseline(1) + 10, 520), M.scribble(random, 760, 60, 380, 300, 'blue'), M.note(520, baseline(3), 'confirm!')],
    { blur: 1, rotate: 3, jpeg: 70 },
  );
  const r = await verifyUpload(messy);
  assert.equal(r.passed, true, `everything at once: ${why(r)}`);
});

test('different layouts, with and without marks: a two-column boarding pass and an e-ticket table', async () => {
  const random = T.seededRandom(3);
  const pass = await T.demoBoardingPassImage({ name: 'SAMARTH VERMA' });
  const markedPass = await T.annotate(pass, [M.circle(random, 360, 605, 220, 50, 'red'), M.circle(random, 680, 605, 260, 50, 'blue'), M.scribble(random, 900, 160, 380, 200, 'blue'), M.note(60, 545, 'Mumbai pickup T2!')]);
  const table = await T.tableTicketImage({ name: 'ASHA VERMA', flightNumber: '6E 2134', date: '20 Jan 2027' });
  const markedTable = await T.annotate(table, [M.line(random, 40, 262, 380, 'blue'), M.circle(random, 550, 215, 200, 50, 'red'), M.circle(random, 850, 215, 230, 50, 'blue'), M.scribble(random, 900, 320, 400, 140, 'black', 3)]);
  for (const [label, bytes, trip] of [
    ['boarding pass', pass, DEMO_TRIP],
    ['boarding pass with marks', markedPass, DEMO_TRIP],
    ['e-ticket table', table, TRIP],
    ['e-ticket table with marks', markedTable, TRIP],
  ]) {
    const r = await verifyUpload(bytes, trip);
    assert.equal(r.passed, true, `${label}: ${why(r)}`);
  }
});

test('the marks never make a ticket pass that shouldn’t: other details are still refused', async () => {
  const random = T.seededRandom(5);
  const marks = [M.circle(random, 25, baseline(2) - 34, 360, 50, 'red'), M.scribble(random, 760, 60, 380, 200, 'blue')];
  const otherFlight = await verifyUpload(await T.annotate(await T.ticketImage(T.ticketLines({ name: 'MS ASHA VERMA', date: TRIP.travelDate, flightNumber: '6E 5321' })), marks));
  assert.deepEqual(failedChecks(otherFlight), ['document_flight_number']);
  const otherName = await verifyUpload(await T.annotate(await T.ticketImage(T.ticketLines({ name: 'MR JOHN SMITH', date: TRIP.travelDate })), marks));
  assert.deepEqual(failedChecks(otherName), ['passenger_name']);
});

test('a detail that is completely covered or scribbled out is NOT approved - the passenger is asked for a clearer copy', async () => {
  const random = T.seededRandom(9);
  for (const [label, marks] of [
    ['flight number blacked out', [M.bar(150, baseline(2) - 38, 260, 58)]],
    ['flight number scribbled over in black', [M.scribble(random, 160, baseline(2) - 34, 200, 46, 'black', 5)]],
  ]) {
    const r = await verifyUpload(await T.annotate(clean, marks));
    assert.equal(r.passed, false, label);
    assert.deepEqual(failedChecks(r), ['document_flight_number'], label);
    assert.match(r.checks.find((c) => !c.passed).message, /Upload a clearer photo, screenshot or PDF of your ticket/, label);
    assert.deepEqual(r.passes, ['ocrFull', 'ocrLayout', 'ocrClean', 'ocrBinary', 'ocrSparse'], `${label}: every reading was tried first`);
  }
});

test('an unrelated photo still stops after the quick checks (no full OCR passes)', async () => {
  const r = await verifyUpload(await T.photoImage());
  assert.equal(r.passed, false);
  assert.deepEqual(r.passes, []);
});

// ---- disagreeing readings --------------------------------------------------------------

test('when OCR readings disagree about the flight number by one character, it is not trusted', () => {
  const doc = (variants) => ({
    readable: true,
    source: 'ocr',
    confidence: Math.max(...variants.map((v) => v.confidence)),
    barcodes: [],
    text: variants.map((v) => v.text).join('\n\n'),
    variants,
  });
  const lines = (flight) => `IndiGo BOARDING PASS\nPassenger: MS ASHA VERMA\nFlight: ${flight}\nDate: 20 Jan 2027`;
  // The clearer reading shows 6E 2184; a mark-confused reading shows 6E 2134: not approved
  const conflict = demoVerifier({ ...TRIP, document: doc([{ text: lines('6E 2184'), confidence: 90 }, { text: lines('6E 2134'), confidence: 70 }]) });
  assert.deepEqual(failedChecks(conflict), ['document_flight_number']);
  assert.match(conflict.checks.find((c) => !c.passed).message, /couldn’t read the flight number on your document with confidence.*Upload a clearer/);
  assert.equal(conflict.extraction.flightMatched, false);
  // The clearer reading shows the entered number: accepted
  assert.equal(demoVerifier({ ...TRIP, document: doc([{ text: lines('6E 2134'), confidence: 90 }, { text: lines('6E 2184'), confidence: 70 }]) }).passed, true);
  // A different flight number that isn't a near-miss (e.g. a connecting flight) is no conflict
  assert.equal(demoVerifier({ ...TRIP, document: doc([{ text: `${lines('6E 2134')}\nConnecting: 6E 5321`, confidence: 90 }, { text: lines('6E 2134'), confidence: 85 }]) }).passed, true);
  // A single reading is judged as before
  assert.equal(demoVerifier({ ...TRIP, document: doc([{ text: lines('6E 2134'), confidence: 90 }]) }).passed, true);
  // Only the start of the number read ("6E 2" - the rest blurred or cut off):
  // asks for a clearer copy, never says the ticket is for another flight
  const cut = demoVerifier({ ...TRIP, document: doc([{ text: lines('6E 2'), confidence: 60 }, { text: lines('6E 21'), confidence: 50 }]) });
  assert.deepEqual(failedChecks(cut), ['document_flight_number']);
  assert.match(cut.checks.find((c) => !c.passed).message, /couldn’t read the flight number on your document with confidence.*Upload a clearer/);
  // ... but a complete different number alongside it is still a different flight
  const other = demoVerifier({ ...TRIP, document: doc([{ text: `${lines('6E 2')}\nFlight 6E 5321`, confidence: 60 }]) });
  assert.match(other.checks.find((c) => !c.passed).message, /shows flight .*6E 5321.*, not 6E 2134/);
});

// ---- the clean-up steps themselves ------------------------------------------------------

test('image clean-ups: coloured ink removed (print kept), tilt measured, thin lines erased, uneven light handled', async () => {
  // A black letter stroke crossed by a blue pen line; blue ink on its own elsewhere
  const width = 40;
  const height = 40;
  const rgb = Buffer.alloc(width * height * 3, 255);
  const paint = (x, y, [r, g, b]) => rgb.set([r, g, b], (y * width + x) * 3);
  for (let y = 5; y < 35; y += 1) for (let x = 10; x < 13; x += 1) paint(x, y, [20, 20, 20]); // a vertical letter stroke
  for (let x = 0; x < 40; x += 1) for (let y = 19; y < 22; y += 1) paint(x, y, [31, 63, 191]); // a blue strike-through
  const grey = inkRemovedGrey({ data: rgb, width, height, channels: 3 });
  assert.ok(grey[20 * width + 30] > 250, 'blue ink on paper -> white');
  assert.ok(grey[20 * width + 11] < 60, 'blue ink across the letter -> the letter stays dark');
  assert.ok(grey[10 * width + 11] < 60, 'the letter itself is kept');

  // Tilt: a page of text lines rotated by 6° is measured as about that
  const lines = await sharp(await T.ticketImage(LINES)).rotate(6, { background: '#ffffff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const skew = estimateSkew(lines.data, lines.info.width, lines.info.height);
  assert.ok(Math.abs(Math.abs(skew) - 6) <= 1, `measured ${skew}°`);
  assert.equal(estimateSkew((await sharp(clean).greyscale().raw().toBuffer({ resolveWithObject: true })).data, 1200, 568), 0);

  // A long thin line is erased; a short thick block (a letter part) crossing it is kept
  const w = 200;
  const h = 20;
  const bin = Buffer.alloc(w * h, 255);
  for (let x = 0; x < w; x += 1) bin[10 * w + x] = 0; // 1px line
  for (let y = 2; y < 18; y += 1) for (let x = 50; x < 54; x += 1) bin[y * w + x] = 0; // a stroke crossing it
  const cleaned = removeThinLines(bin, w, h, { minRun: 60 });
  assert.equal(cleaned[10 * w + 150], 255, 'line erased');
  assert.equal(cleaned[10 * w + 51], 0, 'the crossing stroke is kept');

  // Uneven light: dark text on a shadow gradient stays text, the shadow becomes white
  const sw = 120;
  const sh = 60;
  const shaded = Buffer.alloc(sw * sh);
  for (let y = 0; y < sh; y += 1) for (let x = 0; x < sw; x += 1) shaded[y * sw + x] = 120 + Math.round((x / sw) * 120);
  for (let y = 25; y < 35; y += 1) for (let x = 5; x < 115; x += 3) shaded[y * sw + x] = Math.max(0, shaded[y * sw + x] - 90);
  const bw = adaptiveThreshold(shaded, sw, sh);
  assert.equal(bw[5 * sw + 10], 255, 'shadow -> white');
  assert.equal(bw[30 * sw + 8], 0, 'text in the shadow -> black');
});

// ---- formats, lighting and partly hidden text ---------------------------------------

test('the same clean ticket as a PDF, a PNG and a JPEG: all read and accepted', async () => {
  for (const [label, bytes] of [
    ['PDF', T.ticketPdf(LINES)],
    ['PNG', clean],
    ['JPEG', await T.ticketImage(LINES, { format: 'jpeg' })],
  ]) {
    const r = await verifyUpload(bytes);
    assert.equal(r.passed, true, `${label}: ${why(r)}`);
  }
});

test('another airline format (SpiceJet-style: serif font, SURNAME/GIVEN name, 20JAN27 date): clean, marked, and in poor light', async () => {
  const trip = { ...TRIP, airline: 'SpiceJet', flightNumber: 'SG 8169' };
  const pass = await T.spiceJetStyleImage();
  const random = T.seededRandom(13);
  const marked = await T.annotate(pass, [M.circle(random, 30, 312, 200, 46, 'red'), M.line(random, 40, 226, 330, 'blue'), M.note(980, 220, 'check-in online'), M.scribble(random, 1000, 380, 420, 150, 'black', 3)]);
  for (const [label, bytes] of [
    ['clean', pass],
    ['with pen marks', marked],
    ['in poor light', await T.poorLighting(pass)],
  ]) {
    const r = await verifyUpload(bytes, trip);
    assert.equal(r.passed, true, `SpiceJet ${label}: ${why(r)}`);
  }
  // ... and its details are still compared: another flight number is refused
  assert.deepEqual(failedChecks(await verifyUpload(pass, { ...trip, flightNumber: 'SG 8170' })), ['document_flight_number']);
});

test('poor lighting and camera grain (a shadow across the photo)', async () => {
  const r = await verifyUpload(await T.poorLighting(clean, { seed: 4 }));
  assert.equal(r.passed, true, why(r));
});

test('partly hidden text: a sticky note over other details, highlighter on the date, a coffee stain on the flight - accepted; the date itself covered - refused', async () => {
  const C = T.coverings;
  const r = await verifyUpload(await T.annotate(clean, [C.stickyNote(640, 250, 480, 280), C.highlighter(30, baseline(3) - 36, 400, 48), C.stain(330, baseline(2) - 12, 45)]));
  assert.equal(r.passed, true, why(r));
  const dateCovered = await verifyUpload(await T.annotate(clean, [C.stickyNote(110, baseline(3) - 42, 320, 60, 0)]));
  assert.equal(dateCovered.passed, false);
  assert.deepEqual(failedChecks(dateCovered), ['document_date']);
  assert.match(dateCovered.checks.find((c) => !c.passed).message, /couldn’t find your travel date on your document\. Upload a clearer photo, screenshot or PDF/);
});

// ---- real-photo lessons (2026-12-12): unlabelled names, slow readings, look-alike codes ----

test('a boarding pass that prints the name only as SURNAME/GIVEN/TITLE (no label) verifies', async () => {
  const lines = ['SYNTHETIC TEST DOCUMENT', 'VERMA/ASHA/MS            PNR: X7K2QZ', 'Flight: 6E 2134', `Date: 20 JAN 2027`, 'From: DEL   To: BOM'];
  const r = await verifyUpload(await T.ticketImage(lines));
  assert.equal(r.passed, true, why(r));
  // ... and someone else's pass with the same layout does not
  const other = await verifyUpload(await T.ticketImage(lines.map((l) => l.replace('VERMA/ASHA/MS', 'SHARMA/RAHUL/MR'))));
  assert.deepEqual(failedChecks(other), ['passenger_name']);
});

test('a reading that runs past the time limit is stopped: the passenger gets an answer, not a timeout error', async () => {
  const { env } = await import('../../src/config/env.js');
  const saved = env.documentReadTimeoutMs;
  env.documentReadTimeoutMs = 8000; // extra readings are stopped at 75% of it
  try {
    const started = performance.now();
    const r = await verifyUpload(await T.annotate(clean, [M.scribble(T.seededRandom(5), 120, 150, 700, 300, 'blue')]), { ...TRIP, passengerName: 'Rahul Sharma' });
    assert.equal(r.error, undefined);
    assert.equal(r.passed, false);
    assert.ok(performance.now() - started < 8000, 'answered before the time limit');
  } finally {
    env.documentReadTimeoutMs = saved;
  }
});
