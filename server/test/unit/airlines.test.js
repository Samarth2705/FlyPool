// Unit tests for reading flight numbers and checking airlines (demo verification).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFlightNumber, nameMatchesAirline, airlineByCode } from '../../src/data/airlines.js';
import { ticketLines } from '../helpers/tickets.js';

// The verification service loads config/env.js, which needs these two. Set
// harmless values first (no database is used here), so the tests run without
// a server/.env - as in CI or a fresh clone - and never load a real one.
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'unit-test-secret-that-is-long-enough-123';
const { demoVerifier } = await import('../../src/services/flightVerification.service.js');

// The entered details, checked against a readable ticket that shows the same
// flight and date (document reading itself: test/unit/ticketVerification.test.js)
const verify = (airline, flightNumber, travelDate = '2026-10-20') =>
  demoVerifier({
    airline,
    flightNumber,
    travelDate,
    today: '2026-10-11',
    // Synthetic name. ("Test Passenger" no longer works: "Passenger" is a ticket
    // label, never accepted as a name - see test/unit/passengerName.test.js)
    passengerName: 'Asha Verma',
    document: { readable: true, source: 'pdf_text', barcodes: [], text: ticketLines({ name: 'MS ASHA VERMA', flightNumber, date: travelDate }).join('\n') },
  });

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
  // The airline NAME typed is not compared - the ticket's flight number decides
  assert.equal(verify('IndiGo', 'AI 123').passed, true);
  assert.equal(verify('IndiGo', 'AI 123').flight.airline, 'Air India'); // what the code really is
  // A code FlyPool doesn't list is checked against the ticket like any other; the typed name is kept
  assert.equal(verify('Some Airline', 'ZZ 999').passed, true);
  assert.equal(verify('Some Airline', 'ZZ 999').flight.airline, 'Some Airline');
  assert.equal(verify('IndiGo', '6E 2134', '2026-10-01').passed, false); // date in the past
});

test('demo verification never passes without a readable document', () => {
  const base = { airline: 'IndiGo', flightNumber: '6E 2134', travelDate: '2026-10-20', today: '2026-10-11', passengerName: 'Test Passenger' };
  assert.equal(demoVerifier(base).passed, false); // no document at all
  assert.equal(demoVerifier({ ...base, document: { readable: false, problem: 'blank' } }).passed, false);
  assert.deepEqual(demoVerifier({ ...base, document: { readable: false, problem: 'blank' } }).checks.map((c) => c.name), ['document_readable']);
});

test('demo verification explains what failed', () => {
  // The ticket shows 6E 2134; the passenger entered 6E 2135
  const result = demoVerifier({
    airline: 'IndiGo',
    flightNumber: '6E 2135',
    travelDate: '2026-10-20',
    today: '2026-10-11',
    passengerName: 'Asha Verma',
    document: { readable: true, source: 'pdf_text', barcodes: [], text: ticketLines({ name: 'MS ASHA VERMA', flightNumber: '6E 2134', date: '2026-10-20' }).join('\n') },
  });
  const failed = result.checks.filter((c) => !c.passed);
  assert.deepEqual(failed.map((c) => c.name), ['document_flight_number']);
  assert.match(failed[0].message, /shows flight 6E 2134, not 6E 2135/);
});
