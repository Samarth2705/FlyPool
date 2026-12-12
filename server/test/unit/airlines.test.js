// Unit tests for reading flight numbers and checking airlines (demo verification).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFlightNumber, nameMatchesAirline, airlineByCode } from '../../src/data/airlines.js';

// The verification service loads config/env.js, which needs these two. Set
// harmless values first (no database is used here), so the tests run without
// a server/.env - as in CI or a fresh clone - and never load a real one.
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'unit-test-secret-that-is-long-enough-123';
const { demoVerifier } = await import('../../src/services/flightVerification.service.js');
const { parseBoardingPass } = await import('../../src/services/boardingPass.js');
const { bcbp } = await import('../helpers/tickets.js');

// A document whose boarding-pass barcode was read (as readTicketDocument returns it)
const barcodeDocument = (text = bcbp({})) => ({ readable: true, source: 'barcode', barcodeFormat: 'PDF417', boardingPass: parseBoardingPass(text) });

// The entered details with a document holding a boarding-pass barcode
// (document reading itself: test/unit/ticketVerification.test.js)
const verify = (airline, flightNumber, travelDate = '2026-10-20') =>
  demoVerifier({ airline, flightNumber, travelDate, today: '2026-10-11', document: barcodeDocument() });

test('flight numbers: IATA and ICAO codes, spaces, hyphens, leading zeros', () => {
  assert.equal(parseFlightNumber('6e 2134').normalized, '6E2134');
  assert.equal(parseFlightNumber('AI-0101').normalized, 'AI101');
  assert.equal(parseFlightNumber('IGO2134').normalized, '6E2134'); // ICAO -> IATA
  assert.equal(parseFlightNumber('AIC 123').normalized, 'AI123');
  assert.equal(parseFlightNumber('AI123A').normalized, 'AI123A');
  assert.equal(parseFlightNumber('ZZ999').airline, null); // valid format, unknown airline
});

test('malformed flight numbers are rejected', () => {
  for (const bad of ['', 'hello', '123', 'A1', '6E12345', '12345', 'AB-']) {
    assert.equal(parseFlightNumber(bad), null, bad);
  }
});

test('airline names match with common variations, not other airlines', () => {
  const indigo = airlineByCode('6E');
  assert.ok(nameMatchesAirline('IndiGo', indigo));
  assert.ok(nameMatchesAirline('indigo airlines', indigo));
  assert.ok(!nameMatchesAirline('SpiceJet', indigo));
  const express = airlineByCode('IX');
  assert.ok(!nameMatchesAirline('Air India', express));
  assert.ok(nameMatchesAirline('Thai Airways International', airlineByCode('TG')));
});

test('demo verification: deterministic results for the same input', () => {
  assert.equal(verify('IndiGo', '6E 2134').passed, true);
  assert.equal(verify('Indigo Airlines', 'IGO2134').passed, true);
  assert.deepEqual(verify('IndiGo', '6E 2134').flight, { airline: 'IndiGo', flightNumber: '6E2134', arrivalAirport: 'BOM' });
  // The airline NAME typed is not compared; the airline saved is the flight code's
  assert.equal(verify('IndiGo', 'AI 123').passed, true);
  assert.equal(verify('IndiGo', 'AI 123').flight.airline, 'Air India'); // what the code really is
  // A code FlyPool doesn't list is accepted like any other; the typed name is kept
  assert.equal(verify('Some Airline', 'ZZ 999').passed, true);
  assert.equal(verify('Some Airline', 'ZZ 999').flight.airline, 'Some Airline');
  assert.equal(verify('IndiGo', '6E 2134', '2026-10-01').passed, false); // date in the past
  assert.equal(verify('IndiGo', 'hello').passed, false); // not a flight number
});

test('demo verification never passes without a readable document', () => {
  const base = { airline: 'IndiGo', flightNumber: '6E 2134', travelDate: '2026-10-20', today: '2026-10-11' };
  assert.equal(demoVerifier(base).passed, false); // no document at all
  assert.equal(demoVerifier({ ...base, document: { readable: false, problem: 'blank' } }).passed, false);
  assert.deepEqual(demoVerifier({ ...base, document: { readable: false, problem: 'blank' } }).checks.map((c) => c.name), ['document_readable']);
});

test('demo verification explains what failed', () => {
  const base = { airline: 'IndiGo', flightNumber: '6E 2134', travelDate: '2026-10-20', today: '2026-10-11' };
  const noBarcode = demoVerifier({ ...base, document: { readable: true, source: 'barcode', boardingPass: null, barcodeProblem: 'no_barcode' } });
  assert.deepEqual(noBarcode.checks.filter((c) => !c.passed).map((c) => c.name), ['boarding_pass_barcode']);
  assert.match(noBarcode.checks.find((c) => !c.passed).message, /couldn’t find a boarding-pass barcode/);
  const past = demoVerifier({ ...base, today: '2026-10-21', document: barcodeDocument() });
  assert.deepEqual(past.checks.filter((c) => !c.passed).map((c) => c.name), ['flight_date']);
});
