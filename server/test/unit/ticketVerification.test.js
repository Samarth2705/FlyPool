// Phase 15: flight ticket verification must READ the document. Every case runs
// the real pipeline: file check -> readTicketDocument (decode, blank check,
// barcode, OCR / PDF text) -> demoVerifier. No database, no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'unit-test-secret-that-is-long-enough-123';
process.env.FLIGHT_VERIFICATION_MODE = 'demo';

const { inspectDocument, demoVerifier, verificationLevels } = await import('../../src/services/flightVerification.service.js');
const { readTicketDocument, stopTicketReader, OCR_ENGINE_FILES } = await import('../../src/services/ticketReader.service.js');
const { findDates, findFlightNumbers, parseBoardingPassBarcode, showsFlightNumber } = await import('../../src/services/ticketAnalysis.js');
const { checkPassengerName } = await import('../../src/services/passengerName.js');
const T = await import('../helpers/tickets.js');

after(() => stopTicketReader());

const TRIP = { airline: 'IndiGo', flightNumber: '6E 2134', travelDate: '2026-12-20', today: '2026-11-09', passengerName: 'Asha Verma' };
const lines = (overrides = {}) => T.ticketLines({ name: 'MS ASHA VERMA', date: TRIP.travelDate, ...overrides });

// The whole server-side flow for one upload. Returns the verifier's result, or
// { error } when the file itself is refused (400 INVALID_DOCUMENT).
async function verifyUpload(bytes, mimeType, trip = TRIP) {
  try {
    const { facts, bytes: decoded } = inspectDocument(T.asDocument(bytes, mimeType));
    const content = await readTicketDocument({ kind: facts.kind, mimeType, bytes: decoded });
    return demoVerifier({ ...trip, document: content });
  } catch (error) {
    return { error };
  }
}
const failedChecks = (r) => r.checks.filter((c) => !c.passed).map((c) => c.name);

// ---- the ten required cases ----------------------------------------------------

test('1. a completely black image is not approved (unreadable: blank)', async () => {
  for (const format of ['jpeg', 'png']) {
    const r = await verifyUpload(await T.blankImage('#000000', format), `image/${format}`);
    assert.equal(r.passed, false);
    assert.deepEqual(failedChecks(r), ['document_readable']);
    assert.match(r.checks[0].message, /looks blank/);
    assert.equal(r.extraction.status, 'unreadable');
    assert.equal(r.extraction.problem, 'blank');
  }
});

test('2. a white / blank (or single-colour) image is not approved', async () => {
  for (const colour of ['#ffffff', '#f4f4f4', '#3a6ea5']) {
    const r = await verifyUpload(await T.blankImage(colour, 'png'), 'image/png');
    assert.equal(r.passed, false, colour);
    assert.deepEqual(failedChecks(r), ['document_readable'], colour);
  }
});

test('3. an unrelated photograph is not approved: none of the three details can be read, so it asks for a clearer ticket', async () => {
  const r = await verifyUpload(await T.photoImage(), 'image/jpeg');
  assert.equal(r.passed, false);
  assert.deepEqual(failedChecks(r), ['document_flight_number', 'document_date', 'passenger_name']);
  for (const c of r.checks.filter((x) => !x.passed)) assert.match(c.message, /couldn’t find .* Upload a clearer photo, screenshot or PDF of your ticket/, c.name);
});

test('4. a corrupted image is refused as an invalid document', async () => {
  const jpegHeaderThenGarbage = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 7)]);
  const truncatedPng = (await T.ticketImage(lines())).subarray(0, 4000);
  for (const [bytes, type] of [[jpegHeaderThenGarbage, 'image/jpeg'], [truncatedPng, 'image/png']]) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.error?.code, 'INVALID_DOCUMENT', type);
    assert.equal(r.error.statusCode, 400);
  }
  // A real PNG sent as "image/jpeg" is refused by its signature
  assert.equal((await verifyUpload(await T.ticketImage(lines()), 'image/jpeg')).error?.code, 'INVALID_DOCUMENT');
});

test('5. an invalid or damaged PDF is refused as an invalid document', async () => {
  const fakePdf = Buffer.from('%PDF-1.4\nthis is not really a pdf');
  const truncated = T.ticketPdf(lines()).subarray(0, 150);
  for (const bytes of [fakePdf, truncated]) {
    const r = await verifyUpload(bytes, 'application/pdf');
    assert.equal(r.error?.code, 'INVALID_DOCUMENT');
  }
  // A valid PDF with no text (e.g. a scan): readable file, but nothing to check
  const empty = await verifyUpload(T.ticketPdf([]), 'application/pdf');
  assert.equal(empty.passed, false);
  assert.equal(empty.extraction.problem, 'no_text');
});

test('6. a document with random text is not approved (PDF and image)', async () => {
  const random = ['Lorem ipsum dolor sit amet, consectetur adipiscing elit.', 'Grocery list: milk, eggs, bread and two apples.', 'Meeting moved to Tuesday 4pm.'];
  for (const [bytes, type] of [[T.ticketPdf(random), 'application/pdf'], [await T.ticketImage(random), 'image/png']]) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.passed, false, type);
    assert.deepEqual(failedChecks(r), ['document_flight_number', 'document_date', 'passenger_name'], type);
  }
  // Random text that merely mentions a flight number is still not a ticket
  const r = await verifyUpload(T.ticketPdf(['My notes', 'remember 6E 2134 maybe']), 'application/pdf');
  assert.equal(r.passed, false);
});

test('7. a ticket with no flight number is not approved', async () => {
  const r = await verifyUpload(T.ticketPdf(lines({ flightNumber: null })), 'application/pdf');
  assert.equal(r.passed, false);
  assert.deepEqual(failedChecks(r), ['document_flight_number']);
  assert.match(r.checks.find((c) => c.name === 'document_flight_number').message, /couldn’t find a flight number/);
});

test('8. a ticket for a different flight number is rejected', async () => {
  for (const [bytes, type] of [
    [T.ticketPdf(lines({ flightNumber: '6E 5321' })), 'application/pdf'],
    [await T.ticketImage(lines({ flightNumber: '6E 5321' })), 'image/png'],
  ]) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.passed, false, type);
    assert.deepEqual(failedChecks(r), ['document_flight_number'], type);
    assert.match(r.checks.find((c) => !c.passed).message, /shows flight 6E 5321, not 6E 2134/);
  }
});

test('9. a ticket for a different travel date is rejected', async () => {
  const r = await verifyUpload(T.ticketPdf(lines({ date: '2026-12-27' })), 'application/pdf');
  assert.equal(r.passed, false);
  assert.deepEqual(failedChecks(r), ['document_date']);
  assert.match(r.checks.find((c) => !c.passed).message, /shows 27 Dec 2026, but your trip is on 20 Dec 2026/);
  // The day before is accepted: an overnight flight departs the evening before it lands
  assert.equal((await verifyUpload(T.ticketPdf(lines({ date: '2026-12-19' })), 'application/pdf')).passed, true);
});

test('10. a valid-looking ticket that matches the trip is accepted (PDF, PNG, JPEG, barcode) - as a demo check', async () => {
  const docs = [
    ['PDF e-ticket', T.ticketPdf(lines()), 'application/pdf', 'pdf_text'],
    ['PNG screenshot', await T.ticketImage(lines()), 'image/png', 'ocr'],
    ['JPEG photo', await T.ticketImage(lines(), { format: 'jpeg' }), 'image/jpeg', 'ocr'],
    ['boarding pass barcode', await T.ticketImage(['IndiGo BOARDING PASS'], { barcodeText: T.bcbp({ surname: 'VERMA', given: 'ASHA MS' }) }), 'image/png', 'barcode+ocr'],
  ];
  for (const [label, bytes, type, source] of docs) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.passed, true, `${label}: ${JSON.stringify(r.checks?.filter((c) => !c.passed) ?? r.error?.message)}`);
    assert.equal(r.extraction.status, 'read');
    assert.equal(r.extraction.source, source, label);
    assert.ok(r.extraction.flightNumbers.includes('6E2134'), label);
    assert.ok(r.extraction.dates.includes('2026-12-20'), label);
    assert.deepEqual(r.flight, { airline: 'IndiGo', flightNumber: '6E2134', arrivalAirport: 'BOM' });
  }
});

test('real-world images are still read: a noisy phone photo of a printed ticket, a dark-mode screenshot', async () => {
  const ticket = await T.ticketImage(lines(), { format: 'jpeg' });
  for (const [label, bytes, type] of [
    ['phone photo', await T.phonePhotoOf(ticket), 'image/jpeg'],
    ['dark mode', await T.darkModeOf(ticket), 'image/png'],
  ]) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.passed, true, `${label}: ${JSON.stringify(r.checks?.filter((c) => !c.passed) ?? r.error?.message)}`);
  }
});

// ---- other mismatches --------------------------------------------------------------

test('ONLY passenger name, flight number and travel date are compared - airline name, airports, terminal, times, seat, gate and PNR never refuse a ticket', async () => {
  const otherName = await verifyUpload(T.ticketPdf(lines({ name: 'MR JOHN SMITH' })), 'application/pdf');
  assert.deepEqual(failedChecks(otherName), ['passenger_name']);

  // Everything else on the ticket differs from the trip: another airline printed and typed,
  // another route, terminal, times, seat, gate and PNR - accepted, because the three details match
  const different = T.ticketPdf([
    ...lines({ airline: 'Air India', from: 'BLR Bengaluru', to: 'GOI Goa' }),
    'Terminal 3   Gate 42   Seat 1A   PNR QQ9Z8Y',
    'Departure 23:55   Arrival 02:10   Boarding 23:15',
  ]);
  const r = await verifyUpload(different, 'application/pdf', { ...TRIP, airline: 'SpiceJet', airport: 'NMI' });
  assert.equal(r.passed, true, JSON.stringify(failedChecks(r)));
  assert.deepEqual(r.checks.map((c) => c.name), ['document_readable', 'document_flight_number', 'document_date', 'passenger_name', 'flight_date']);
  assert.equal(r.flight.airline, 'IndiGo'); // the flight code decides the airline, not what was typed

  // A boarding pass for the flight LEAVING Mumbai is accepted too (direction isn't compared)
  const leaving = await verifyUpload(
    await T.ticketImage(['IndiGo BOARDING PASS'], { barcodeText: T.bcbp({ surname: 'VERMA', given: 'ASHA MS', from: 'BOM', to: 'DEL' }) }),
    'image/png',
    { ...TRIP, airport: 'BOM' },
  );
  assert.equal(leaving.passed, true, JSON.stringify(failedChecks(leaving)));
});

test('each of the three details: matching passes, a real difference is refused, unreadable asks for a clearer copy', async () => {
  for (const [label, ticket, check, message] of [
    ['flight number differs', lines({ flightNumber: '6E 5321' }), 'document_flight_number', /shows flight 6E 5321, not 6E 2134\. Check the flight number\./],
    ['flight number missing', lines({ flightNumber: null }), 'document_flight_number', /couldn’t find a flight number on your document\. Upload a clearer photo, screenshot or PDF/],
    ['date differs', lines({ date: '2026-12-27' }), 'document_date', /shows 27 Dec 2026, but your trip is on 20 Dec 2026\. Check the travel date\./],
    ['date missing', lines({ date: null }), 'document_date', /couldn’t find your travel date on your document\. Upload a clearer photo, screenshot or PDF/],
    ['name differs', lines({ name: 'MR JOHN SMITH' }), 'passenger_name', /doesn’t match the name on your FlyPool account/],
    ['name missing', lines({ name: null }), 'passenger_name', /couldn’t find the passenger name on your document\. Upload a clearer photo, screenshot or PDF/],
  ]) {
    const r = await verifyUpload(T.ticketPdf(ticket), 'application/pdf');
    assert.equal(r.passed, false, label);
    assert.deepEqual(failedChecks(r), [check], label); // only that detail - nothing unrelated
    assert.match(r.checks.find((c) => !c.passed).message, message, label);
  }
  assert.equal((await verifyUpload(T.ticketPdf(lines()), 'application/pdf')).passed, true);
});

test('OCR and formatting variations of the three details are tolerated (end to end)', async () => {
  for (const [label, ticket] of [
    ['lower case, extra spaces, hyphen', ['indigo e-ticket', 'passenger:   asha    verma', 'flight:  6e-2134', 'date: 20 dec 2026']],
    ['no space, dots in the date', ['IndiGo boarding pass', 'Passenger Name: VERMA/ASHA MS', 'Flight 6E2134', 'Date 20.Dec.2026']],
    ['ICAO airline code, slashes in the date', ['IndiGo', 'Passenger: Ms Asha Verma', 'Flight: IGO 2134', 'Date: 20/DEC/2026']],
    ['OCR look-alikes in the date and flight', ['IndiGo', 'Passenger: ASHA VERMA', 'Flight: 6£ 2l34', 'Date: 2O Dec 2O26']],
    ['day-first numeric date', ['IndiGo', 'Passenger: ASHA VERMA', 'Flight: 6E 2134', 'Date: 20/12/2026']],
  ]) {
    const r = await verifyUpload(T.ticketPdf(ticket), 'application/pdf');
    assert.equal(r.passed, true, `${label}: ${JSON.stringify(r.checks.filter((c) => !c.passed))}`);
  }
});

test('an airline code FlyPool doesn’t list is still checked against the ticket (not refused for the code)', async () => {
  const trip = { ...TRIP, airline: 'Zed Air', flightNumber: 'ZZ 999' };
  const ok = await verifyUpload(T.ticketPdf(lines({ airline: 'Zed Air', flightNumber: 'ZZ 999' })), 'application/pdf', trip);
  assert.equal(ok.passed, true, JSON.stringify(failedChecks(ok)));
  assert.deepEqual(ok.flight, { airline: 'Zed Air', flightNumber: 'ZZ999', arrivalAirport: 'BOM' }); // the typed airline is stored
  const other = await verifyUpload(T.ticketPdf(lines({ airline: 'Zed Air', flightNumber: 'ZZ 998' })), 'application/pdf', trip);
  assert.deepEqual(failedChecks(other), ['document_flight_number']);
  assert.match(other.checks.find((c) => !c.passed).message, /shows flight ZZ 998, not ZZ 999/); // a difference, not "missing"
});

// Phase 3B: the passenger name is compared with the PASSENGER-NAME FIELD only,
// in full. Synthetic names and generated tickets only.
test('passenger name, end to end: only the full name in the passenger field passes (PDF, OCR image, barcode)', async () => {
  const nameCheck = (r) => r.checks.find((c) => c.name === 'passenger_name');
  const asAccount = (passengerName) => ({ ...TRIP, passengerName });
  const pdfFor = (name, extra = []) => T.ticketPdf([...lines({ name }), ...extra]);

  // The audit's table: account name vs the ticket's passenger
  for (const [account, onTicket, expected] of [
    ['Rahul Verma', 'Rahul Sharma', false], // shared first name
    ['Priya Sharma', 'Rahul Sharma', false], // shared surname
    ['Indigo Delhi', 'Rahul Sharma', false], // airline and city on the ticket
    ['Mumbai Passenger', 'Rahul Sharma', false], // city and label
    ['Flight Gate', 'Rahul Sharma', false], // labels
    ['Rahul Verma', 'Rahul Verma', true],
    ['Verma Rahul', 'Rahul Verma', true],
  ]) {
    const r = await verifyUpload(pdfFor(onTicket), 'application/pdf', asAccount(account));
    assert.equal(r.passed, expected, `${account} vs ${onTicket}`);
    assert.deepEqual(failedChecks(r), expected ? [] : ['passenger_name'], `${account} vs ${onTicket}`);
    assert.equal(r.extraction.nameMatched, expected);
  }

  // Read with OCR from an image: the same rules
  const image = await T.ticketImage(lines({ name: 'MR RAHUL SHARMA' }));
  assert.deepEqual(failedChecks(await verifyUpload(image, 'image/png', asAccount('Rahul Verma'))), ['passenger_name']);
  assert.equal((await verifyUpload(image, 'image/png', asAccount('Rahul Sharma'))).passed, true);

  // The account name elsewhere on the document (not as the passenger) does not count
  const elsewhere = await verifyUpload(pdfFor('MR RAHUL SHARMA', ['Booked by: Asha Verma', 'Contact: ASHA VERMA']), 'application/pdf');
  assert.deepEqual(failedChecks(elsewhere), ['passenger_name']);
  assert.match(nameCheck(elsewhere).message, /doesn’t match the name on your FlyPool account/);

  // No passenger-name field at all: refused with "upload a document that shows it" (the passenger can retry)
  const noField = await verifyUpload(T.ticketPdf([...lines({ name: null }), 'Asha Verma']), 'application/pdf');
  assert.equal(noField.passed, false);
  assert.deepEqual(failedChecks(noField), ['passenger_name']);
  assert.match(nameCheck(noField).message, /couldn’t find the passenger name on your document/);
  assert.equal(verificationLevels('demo', noField).levels.detailsMatched, false);

  // Boarding-pass barcode: it decides when present
  const barcodeTicket = (bcbpName, printed = ['IndiGo BOARDING PASS']) => T.ticketImage(printed, { barcodeText: T.bcbp(bcbpName) });
  assert.equal((await verifyUpload(await barcodeTicket({ surname: 'VERMA', given: 'ASHAMS' }), 'image/png')).passed, true); // title written on
  const otherBarcode = await verifyUpload(await barcodeTicket({ surname: 'SHARMA', given: 'RAHUL MR' }, ['IndiGo BOARDING PASS', 'Passenger: ASHA VERMA']), 'image/png');
  assert.deepEqual(failedChecks(otherBarcode), ['passenger_name']); // printed text can't overrule the barcode

  // The messages never repeat the name read off the document
  for (const r of [elsewhere, noField, otherBarcode]) assert.equal(/RAHUL|SHARMA/i.test(JSON.stringify(r)), false);
});

test('arrival airport is only RECORDED (never a reason to refuse): the airport the ticket shows the flight arriving at, else null', async () => {
  const pdf = (from, to, extra = []) => T.ticketPdf([...lines({ from, to }), ...extra]);
  const BOM_TRIP = { ...TRIP, airport: 'BOM' };
  const NMI_TRIP = { ...TRIP, airport: 'NMI' };
  const AWAY = { ...TRIP, airport: null }; // pickup away from the airport: either Mumbai airport

  for (const [trip, from, to, recorded] of [
    [BOM_TRIP, 'DEL Delhi', 'BOM Mumbai T2', 'BOM'],
    [NMI_TRIP, 'DEL Delhi', 'NMI Navi Mumbai T1', 'NMI'],
    [AWAY, 'DEL Delhi', 'NMI Navi Mumbai T1', 'NMI'],
    [BOM_TRIP, 'BOM Mumbai T2', 'DEL Delhi', null], // leaving Mumbai
    [BOM_TRIP, 'DEL Delhi', 'NMI Navi Mumbai T1', null], // the other Mumbai airport
    [AWAY, 'DEL Delhi', 'GOI Goa', null], // not Mumbai at all
  ]) {
    const r = await verifyUpload(pdf(from, to), 'application/pdf', trip);
    assert.equal(r.passed, true, `${trip.airport} trip, ${from} -> ${to}: ${JSON.stringify(failedChecks(r))}`);
    assert.equal(r.flight.arrivalAirport, recorded, `${from} -> ${to}`);
  }
  // A return ticket shows both directions: the leg arriving in Mumbai is recorded
  assert.equal((await verifyUpload(pdf('DEL Delhi', 'BOM Mumbai T2', ['Return: BOM -> DEL']), 'application/pdf', BOM_TRIP)).flight.arrivalAirport, 'BOM');
  // Both Mumbai airports named without a route: which one stays unknown (null, never assumed)
  const both = await verifyUpload(T.ticketPdf([...lines({ from: null, to: null }), 'Mumbai T2 / Navi Mumbai lounge offer']), 'application/pdf', AWAY);
  assert.equal(both.passed, true);
  assert.equal(both.flight.arrivalAirport, null);
});

test('the airline name typed is not compared; a trip date in the past is still refused (a trip rule, not a ticket check)', async () => {
  const otherAirline = await verifyUpload(T.ticketPdf(lines()), 'application/pdf', { ...TRIP, airline: 'Air India' });
  assert.equal(otherAirline.passed, true, JSON.stringify(failedChecks(otherAirline)));
  assert.equal(otherAirline.flight.airline, 'IndiGo');
  const past = await verifyUpload(T.ticketPdf(lines({ date: '2026-11-01' })), 'application/pdf', { ...TRIP, travelDate: '2026-11-01' });
  assert.deepEqual(failedChecks(past), ['flight_date']);
});

test('a tiny image is unreadable, not approved', async () => {
  const tiny = await sharp(await T.ticketImage(lines())).resize({ width: 150 }).png().toBuffer();
  const r = await verifyUpload(tiny, 'image/png');
  assert.equal(r.passed, false);
  assert.equal(r.extraction.problem, 'too_small');
});

test('the stored extraction holds facts only - never the document text or the passenger name', async () => {
  const r = await verifyUpload(T.ticketPdf(lines()), 'application/pdf');
  const stored = JSON.stringify(r.extraction);
  for (const secret of ['ASHA', 'VERMA', 'X7K2QZ', 'Passenger', 'Seat']) assert.equal(stored.includes(secret), false, secret);
  assert.deepEqual(Object.keys(r.extraction).sort(), ['airportFound', 'boardingPassBarcode', 'confidence', 'dates', 'details', 'flightMatched', 'flightNumbers', 'nameMatched', 'source', 'status']);
});

// ---- extraction details ----------------------------------------------------------------

test('dates are read in the formats tickets use', () => {
  const cases = {
    '20 Dec 2026': '2026-12-20',
    '20-DEC-26': '2026-12-20',
    '20DEC26': '2026-12-20',
    'Sun, 20 December 2026': '2026-12-20',
    'December 20, 2026': '2026-12-20',
    '20/12/2026': '2026-12-20',
    '2026-12-20': '2026-12-20',
    '20 DEC 10:00': '2026-12-20', // no year: the one nearest the trip; "10" is a time, not 2010
    '20.Dec.2026': '2026-12-20',
    '20/DEC/2026': '2026-12-20',
    'date: 20 dec 2026': '2026-12-20',
    '20th December 2026': '2026-12-20',
    // OCR reading digits as letters inside a number
    '2O Dec 2O26': '2026-12-20',
    '2O/l2/2O26': '2026-12-20',
    '2026-l2-2O': '2026-12-20',
  };
  for (const [text, iso] of Object.entries(cases)) assert.deepEqual(findDates(text, '2026-12-20'), [iso], text);
  assert.deepEqual(findDates('31/02/2026 Seat 14C PNR X7K2QZ', '2026-12-20'), []); // not real dates
  // Look-alike fixing never touches words, seats or codes
  assert.deepEqual(findDates('OIL LOO Seat 14C Gate 6E Flight AI 101 IL 10', '2026-12-20'), []);
});

test('OCR look-alikes: "AI 101" read as "Al 101" still matches; other numbers do not', async () => {
  for (const [text, wanted, expected] of [
    ['Flight: Al 101', 'AI101', true],
    ['Flight AI-0101', 'AI101', true],
    ['Flight: GE 2l34', '6E2134', true],
    ['Flight: Al 456', 'AI101', false],
    ['Flight: AI 1010', 'AI101', false],
    ['PNR X7K2QZ Seat 14C', '6E2134', false],
  ]) {
    assert.equal(showsFlightNumber(text, wanted), expected, text);
  }
  // End to end: an Air India ticket image read with OCR (where "I" often comes out as "l")
  const airIndia = await T.ticketImage(lines({ airline: 'Air India', flightNumber: 'AI 101' }), { format: 'jpeg' });
  const r = await verifyUpload(airIndia, 'image/jpeg', { ...TRIP, airline: 'Air India', flightNumber: 'AI 101' });
  assert.equal(r.passed, true, JSON.stringify(r.checks?.filter((c) => !c.passed)));
});

test('flight numbers, names and boarding-pass barcodes are read', () => {
  assert.deepEqual(findFlightNumbers('Flight 6E 2134 / AI-101 / IGO 5321 / PNR X7K2QZ / Seat 14C / T2'), ['6E2134', '6E5321', 'AI101']);
  // Names: only the passenger-name field counts (full cases: passengerName.test.js)
  assert.equal(checkPassengerName({ text: 'Passenger: VERMA/ASHA MS' }, 'Asha Verma').matched, true);
  assert.equal(checkPassengerName({ text: 'Passenger: SMITH/JOHN MR' }, 'Asha Verma').matched, false);
  // No label, but the SURNAME/GIVEN form boarding passes print is itself the name field
  assert.equal(checkPassengerName({ text: 'VERMA/ASHA MS' }, 'Asha Verma').matched, true);
  assert.equal(checkPassengerName({ text: 'Thank you Asha Verma for flying' }, 'Asha Verma').matched, false); // free text is not
  const pass = parseBoardingPassBarcode(T.bcbp({ surname: 'VERMA', given: 'ASHA MS' }), '2026-12-20');
  assert.equal(pass.passengerName, 'VERMA/ASHA MS');
  assert.equal(pass.nameMayBeTruncated, false);
  assert.equal(parseBoardingPassBarcode(T.bcbp({ surname: 'SUBRAMANIANSWAMY', given: 'ASHA' }), '2026-12-20').nameMayBeTruncated, true);
  assert.equal(pass.flightNumber, '6E2134');
  assert.equal(pass.from, 'DEL');
  assert.equal(pass.to, 'BOM');
  assert.ok(pass.dates.includes('2026-12-20')); // day 354
  assert.equal(parseBoardingPassBarcode('not a boarding pass', '2026-12-20'), null);
});

// ---- extracted details and the five verification levels ---------------------------

test('the flight details are read off the ticket: airline, flight, departure and arrival airport, date, departure time', async () => {
  const withTime = [...lines(), 'Departure: 07:45   Boarding: 07:05'];
  for (const [bytes, type] of [[T.ticketPdf(withTime), 'application/pdf'], [await T.ticketImage(withTime), 'image/png']]) {
    const r = await verifyUpload(bytes, type);
    assert.equal(r.passed, true, type);
    assert.deepEqual(r.extraction.details, {
      airline: 'IndiGo',
      flightNumber: '6E2134',
      departureAirport: 'DEL',
      arrivalAirport: 'BOM',
      date: '2026-12-20',
      departureTime: '07:45',
    }, type);
  }
  // From a boarding-pass barcode: the airports come from the barcode itself
  const pass = await verifyUpload(await T.ticketImage(['IndiGo BOARDING PASS'], { barcodeText: T.bcbp({ surname: 'VERMA', given: 'ASHA MS' }) }), 'image/png');
  assert.equal(pass.extraction.details.departureAirport, 'DEL');
  assert.equal(pass.extraction.details.arrivalAirport, 'BOM');
  // Not printed -> null, never guessed
  const noTime = await verifyUpload(T.ticketPdf(lines({ from: null })), 'application/pdf');
  assert.equal(noTime.extraction.details.departureTime, null);
  assert.equal(noTime.extraction.details.departureAirport, null);
  // The passenger's name is compared, never kept
  assert.equal(JSON.stringify(noTime.extraction).includes('VERMA'), false);
});

test('five separate levels: file accepted, readable, details extracted, details matched, authenticity (never in demo mode)', async () => {
  const levelsOf = async (bytes, type, trip = TRIP) => verificationLevels('demo', await verifyUpload(bytes, type, trip)).levels;
  const L = (fileAccepted, documentReadable, detailsExtracted, detailsMatched) => ({ fileAccepted, documentReadable, detailsExtracted, detailsMatched, authenticityConfirmed: false });

  assert.deepEqual(await levelsOf(await T.blankImage('#000000'), 'image/jpeg'), L(true, false, false, false)); // black
  assert.deepEqual(await levelsOf(await T.blankImage('#ffffff', 'png'), 'image/png'), L(true, false, false, false)); // white
  assert.deepEqual(await levelsOf(await T.photoImage(), 'image/jpeg'), L(true, true, false, false)); // random photo
  assert.deepEqual(await levelsOf(T.ticketPdf(lines({ flightNumber: null })), 'application/pdf'), L(true, true, false, false)); // missing flight number
  assert.deepEqual(await levelsOf(T.ticketPdf(lines({ flightNumber: '6E 5321' })), 'application/pdf'), L(true, true, true, false)); // other flight
  assert.deepEqual(await levelsOf(T.ticketPdf(lines({ date: '2026-12-27' })), 'application/pdf'), L(true, true, true, false)); // other date
  // the other name on the ticket
  assert.deepEqual(await levelsOf(T.ticketPdf(lines({ name: 'MR JOHN SMITH' })), 'application/pdf'), L(true, true, true, false));
  // a Navi Mumbai ticket for a Mumbai Airport (BOM) trip: airports aren't compared
  assert.deepEqual(await levelsOf(T.ticketPdf(lines({ to: 'NMI Navi Mumbai T1' })), 'application/pdf', { ...TRIP, airport: 'BOM' }), L(true, true, true, true));
  // Readable, extracted and matching - but NOT authenticated: demo mode reads documents, it can't confirm a booking
  const demo = verificationLevels('demo', await verifyUpload(T.ticketPdf(lines()), 'application/pdf'));
  assert.deepEqual(demo.levels, L(true, true, true, true));
  assert.deepEqual(demo.authenticity, { confirmed: false, source: null, reference: null });
  // Even if a demo result claimed authenticity, it is not accepted
  assert.equal(verificationLevels('demo', { passed: true, authenticity: { confirmed: true, source: 'x' } }).levels.authenticityConfirmed, false);
});

test('authenticity is only set when a non-demo, trusted source confirms (TEST DOUBLE - no real airline provider exists)', () => {
  const extraction = { status: 'read', airportFound: true, details: { flightNumber: '6E2134', date: '2026-12-20', arrivalAirport: 'BOM' } };
  const confirmed = verificationLevels('airline-api-test-double', { passed: true, extraction, authenticity: { confirmed: true, source: 'airline-api-test-double', reference: 'PNR-CHECK-1' } });
  assert.equal(confirmed.levels.authenticityConfirmed, true);
  assert.deepEqual(confirmed.authenticity, { confirmed: true, source: 'airline-api-test-double', reference: 'PNR-CHECK-1' });
  // A provider that matched the details but did not confirm the booking: not authenticated
  assert.equal(verificationLevels('airline-api-test-double', { passed: true, extraction }).levels.authenticityConfirmed, false);
});

// Deployment: the OCR engine's WebAssembly files are loaded by path at runtime,
// so they are listed for Vercel's file tracing. If a tesseract.js upgrade renames
// them, OCR would crash only on the server - catch it here instead.
test('every OCR engine file listed for deployment exists', async () => {
  const fs = await import('node:fs');
  assert.equal(OCR_ENGINE_FILES.length, 6);
  for (const file of OCR_ENGINE_FILES) assert.ok(fs.existsSync(file), `missing: ${file}`);
});

// ---- FlyPool DEMO boarding passes (synthetic: "DEMO - NOT VALID FOR TRAVEL") ----------
// A designed pass (coloured header, two columns, labels above values, diagonal
// watermark, a QR code) must be read from a PDF, a PNG and a JPEG alike.
const DEMO_TRIP = { airline: 'IndiGo', flightNumber: '6E 9100', travelDate: '2027-01-15', today: '2026-11-15', airport: 'BOM' };
const DEMO_PASSENGERS = [
  ['Juliet', 'JULIET'],
  ['Samarth Verma', 'SAMARTH VERMA'],
];

test('DEMO boarding passes (JULIET, SAMARTH VERMA): passenger name and flight number are read from PDF, PNG and JPEG', async () => {
  for (const [account, printed] of DEMO_PASSENGERS) {
    const docs = [
      ['PDF', T.demoBoardingPassPdf({ name: printed }), 'application/pdf'],
      ['PNG', await T.demoBoardingPassImage({ name: printed }), 'image/png'],
      ['JPEG', await T.demoBoardingPassImage({ name: printed }, { format: 'jpeg' }), 'image/jpeg'],
    ];
    for (const [kind, bytes, type] of docs) {
      const label = `${printed} ${kind}`;
      const r = await verifyUpload(bytes, type, { ...DEMO_TRIP, passengerName: account });
      assert.equal(r.passed, true, `${label}: ${JSON.stringify(r.checks?.filter((c) => !c.passed) ?? r.error?.message)}`);
      assert.ok(r.extraction.flightNumbers.includes('6E9100'), label);
      assert.equal(r.extraction.nameMatched, true, label);
      assert.deepEqual(r.flight, { airline: 'IndiGo', flightNumber: '6E9100', arrivalAirport: 'BOM' }, label);
      assert.equal(r.extraction.boardingPassBarcode, false, label); // its QR is not an airline boarding-pass barcode
    }
  }
});

test('DEMO passes keep the full checks: another account name, or another flight, is refused', async () => {
  const image = await T.demoBoardingPassImage({ name: 'SAMARTH VERMA' });
  const otherName = await verifyUpload(image, 'image/png', { ...DEMO_TRIP, passengerName: 'Samarth Sharma' });
  assert.deepEqual(failedChecks(otherName), ['passenger_name']);
  const sharedFirstName = await verifyUpload(T.demoBoardingPassPdf({ name: 'JULIET' }), 'application/pdf', { ...DEMO_TRIP, passengerName: 'Juliet Rao' });
  assert.deepEqual(failedChecks(sharedFirstName), ['passenger_name']);
  const otherFlight = await verifyUpload(image, 'image/png', { ...DEMO_TRIP, passengerName: 'Samarth Verma', flightNumber: '6E 9101' });
  assert.deepEqual(failedChecks(otherFlight), ['document_flight_number']);
});

test('a QR code never verifies a flight, even when its text matches the trip', async () => {
  // Only the QR (with DEMO text naming the passenger, flight, route and date) - no printed ticket
  const qrOnly = await sharp(await T.qrCode(T.demoQrText({ ...T.DEMO_PASS, name: 'JULIET' }), 10)).extend({ top: 60, bottom: 60, left: 60, right: 60, background: '#ffffff' }).png().toBuffer();
  const r = await verifyUpload(qrOnly, 'image/png', { ...DEMO_TRIP, passengerName: 'Juliet' });
  assert.equal(r.passed, false);
  assert.equal(r.extraction.boardingPassBarcode, false);
  assert.equal(r.extraction.nameMatched, false);
  assert.equal(r.extraction.flightMatched, false);
});

test('flight numbers with and without a space; OCR reading the "E" of "6E" as "£" or "€"', () => {
  for (const text of ['Flight: 6E 9100', 'FLIGHT 6E9100', 'flight 6e 9100', 'Flight:\n  6E   9100', 'IndiGo 6£9100 15 Jan 2027', 'IndiGo 6€ 9100']) {
    assert.deepEqual(findFlightNumbers(text), ['6E9100'], text);
    assert.equal(showsFlightNumber(text, '6E9100'), true, text);
  }
  // A price is never turned into a flight number, and other numbers still don't match
  assert.deepEqual(findFlightNumbers('Fare £120 · Flight 6E 9100'), ['6E9100']);
  assert.equal(showsFlightNumber('IndiGo 6£9101', '6E9100'), false);
  // No flight is numbered 0: OCR noise on a photo ("ET 0") is not a flight number
  assert.deepEqual(findFlightNumbers('ET 0 ~ AI 00 · 6E 0000'), []);
  // Look-alikes in a photo: "GE5421" and "6E 5S38" are listed as the flights they show,
  // but words, seats and gates never become flight numbers
  assert.deepEqual(findFlightNumbers('Flight GE5421'), ['6E5421']);
  assert.deepEqual(findFlightNumbers('Flight 6E 5S38'), ['6E5538']);
  assert.deepEqual(findFlightNumbers('6E BOSS · SEAT 20B · GATE 2A · PAGE 12'), []);
});

test('an image that was hard to read says so in the "couldn’t find" messages', () => {
  const doc = (confidence) => ({ readable: true, source: 'ocr', confidence, barcodes: [], text: 'IndiGo BOARDING PASS\nPassenger: JULIET\nTo: BOM Mumbai\nDate: 15 Jan 2027' });
  const hard = demoVerifier({ ...DEMO_TRIP, passengerName: 'Juliet', document: doc(35) });
  assert.deepEqual(failedChecks(hard), ['document_flight_number']);
  assert.match(hard.checks.find((c) => !c.passed).message, /couldn’t find a flight number.*hard to read.*PDF/);
  const clear = demoVerifier({ ...DEMO_TRIP, passengerName: 'Juliet', document: doc(90) });
  assert.doesNotMatch(clear.checks.find((c) => !c.passed).message, /hard to read/);
});
