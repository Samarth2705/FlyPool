// The boarding-pass barcode check (IATA BCBP, src/services/boardingPass.js):
// real boarding-pass structures pass, anything else - links, random text,
// almost-boarding-passes - is refused. All values are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBoardingPass } from '../../src/services/boardingPass.js';
import { bcbp } from '../helpers/tickets.js';

const ok = (text) => parseBoardingPass(text).ok;

test('a one-leg boarding pass is accepted, with flight facts only (no name, no booking reference)', () => {
  const result = parseBoardingPass(bcbp({ surname: 'VERMA', given: 'ASHA MS', carrier: '6E', flight: '2134', from: 'DEL', to: 'BOM', julian: 354 }));
  assert.deepEqual(result, { ok: true, legs: 1, flights: [{ carrier: '6E', flightNumber: '6E2134', from: 'DEL', to: 'BOM', dayOfYear: 354 }], securityData: false });
  assert.equal(JSON.stringify(result).includes('VERMA'), false);
  assert.equal(JSON.stringify(result).includes('X7K2QZ'), false);
});

test('the formats airlines use are accepted: version data, several legs, security data, 3-letter codes, suffixes', () => {
  assert.ok(ok(bcbp({ conditional: '>5180  W0349BAI 2A09812345678 0' })));
  assert.ok(ok(bcbp({ more: [{ from: 'BOM', to: 'GOI', flight: '501' }] })));
  assert.equal(parseBoardingPass(bcbp({ more: [{ from: 'BOM', to: 'GOI' }, { from: 'GOI', to: 'BLR' }, { from: 'BLR', to: 'DEL' }] })).legs, 4);
  assert.ok(ok(bcbp({ security: 'GIWVC5EH7JNT684FVNJ91W2QA4DVN5J8K4F0L0GEQ3DF5TGBN8709HKT5D3DW3GBHFCVHMY7J5T6HFR41W2QA4DVN5J8K4F0L0GE' })));
  assert.equal(parseBoardingPass(bcbp({ carrier: 'IGO', flight: '45' })).flights[0].flightNumber, 'IGO45');
  assert.equal(parseBoardingPass(`${bcbp({}).slice(0, 39)}0123A${bcbp({}).slice(44)}`).flights[0].flightNumber, '6E123A');
  assert.ok(ok(`${bcbp({ conditional: '>5180' })}\n`)); // a trailing line break from the scanner
});

test('arbitrary QR / barcode content is refused', () => {
  for (const text of [
    '',
    'https://example.com/boarding-pass/123',
    'Hello world',
    'FLYPOOL DEMO BOARDING PASS\nPassenger: TEST\nFlight: 6E 2134',
    'WIFI:S:Airport;T:WPA;P:secret;;',
    'upi://pay?pa=someone@bank&am=100',
    '1234567890123',
    'M'.repeat(200),
    `M1${'A'.repeat(200)}`,
  ]) {
    assert.equal(ok(text), false, text.slice(0, 30));
  }
});

test('almost-boarding-passes are refused field by field', () => {
  const good = bcbp({ conditional: '>5180' });
  const put = (at, chars) => good.slice(0, at) + chars + good.slice(at + chars.length);
  const cases = {
    'wrong format code': put(0, 'X'),
    'zero legs': put(1, '0'),
    'five legs': put(1, '5'),
    'name with symbols': put(2, '#$%'),
    'blank name': put(2, ' '.repeat(20)),
    'lower-case booking ref': put(23, 'x7k2qz '),
    'airport digits': put(30, 'D3L'),
    'same from and to': put(33, 'DEL'),
    'airline code all digits': put(36, '00 '),
    'flight number letters': put(39, 'ABCD '),
    'flight number 0': put(39, '0000 '),
    'day 000': put(44, '000'),
    'day 367': put(44, '367'),
    'compartment digit': put(47, '1'),
    'size not hex': put(58, 'ZZ'),
    'version marker missing': put(60, 'X'),
    'cut short': good.slice(0, 50),
    'shorter than its size': good.slice(0, -1),
    'longer than its size': `${good}EXTRA`,
    'security length wrong': bcbp({ security: 'ABCDEF' }).slice(0, -1),
  };
  for (const [name, text] of Object.entries(cases)) assert.equal(ok(text), false, name);
  assert.ok(ok(good));
});
