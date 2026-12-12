// Is a decoded barcode an airline boarding pass?
//
// Airline boarding passes (paper, PDF and mobile) carry a barcode in the IATA
// Bar Coded Boarding Pass format (BCBP, IATA Resolution 792) - the same data
// the airport gates scan. This checks the text decoded from a barcode against
// that format, field by field, so an arbitrary QR code, a link or random text
// is never taken for a boarding pass.
//
// Layout (positions from 0):
//   0       "M" (format code)
//   1       number of flight legs, 1-4
//   2-21    passenger name (20 characters)
//   22      electronic-ticket indicator
//   then per leg, 37 characters + a variable part:
//     PNR / booking reference (7), from airport (3), to airport (3),
//     airline code (3), flight number (5), date of flight as day of the year
//     (3, 001-366), compartment (1), seat (4), check-in sequence (5),
//     passenger status (1), size of the variable part (2, hexadecimal),
//     variable part (that many characters)
//   then optionally security data, starting with "^"
//
// Only flight facts are returned - never the passenger's name or the booking
// reference, which are checked for their format and then left out.

const LEG_FIXED = 37; // characters of a leg before its variable part (its size field included)

const FIELDS = {
  name: /^[A-Za-z][A-Za-z0-9 /.\-']{19}$/, // padded with spaces to 20
  ticket: /^[A-Z ]$/,
  pnr: /^[A-Z0-9]{5,7} *$/,
  airport: /^[A-Z]{3}$/,
  carrier: /^(?=[A-Z0-9]{0,2}[A-Z])(?:[A-Z0-9]{2} |[A-Z]{3})$/, // "6E ", "QP ", "AIC" - at least one letter
  flight: /^ *(\d{1,5})([A-Z])? *$/,
  day: /^\d{3}$/,
  compartment: /^[A-Z]$/,
  seat: /^[0-9A-Z ]{4}$/,
  sequence: /^[0-9A-Z ]{5}$/,
  status: /^[0-9A-Z ]$/,
  size: /^[0-9A-Fa-f]{2}$/,
};

const hex = (s) => Number.parseInt(s, 16);

// text (as decoded from a barcode) ->
//   { ok: true, legs, flights: [{ carrier, flightNumber, from, to, dayOfYear }], securityData }
//   { ok: false, reason }   reason: a short description for tests / logs - never the text itself
export function parseBoardingPass(text) {
  const s = String(text ?? '').replace(/[\r\n]+$/, '');
  if (s[0] !== 'M') return { ok: false, reason: 'does not start with the BCBP format code' };
  const legs = Number(s[1]);
  if (!(legs >= 1 && legs <= 4)) return { ok: false, reason: 'number of legs is not 1-4' };
  if (s.length < 23 + LEG_FIXED) return { ok: false, reason: 'too short for a boarding pass' };
  if (!FIELDS.name.test(s.slice(2, 22)) || !/[A-Za-z]/.test(s.slice(2, 22))) return { ok: false, reason: 'passenger name field malformed' };
  if (!FIELDS.ticket.test(s[22])) return { ok: false, reason: 'e-ticket indicator malformed' };

  const flights = [];
  let at = 23;
  for (let leg = 0; leg < legs; leg += 1) {
    if (s.length < at + LEG_FIXED) return { ok: false, reason: `leg ${leg + 1} is cut short` };
    const f = (offset, length) => s.slice(at + offset, at + offset + length);
    const pnr = f(0, 7);
    const from = f(7, 3);
    const to = f(10, 3);
    const carrier = f(13, 3);
    const flight = f(16, 5);
    const day = f(21, 3);
    const size = f(35, 2);
    if (!FIELDS.pnr.test(pnr)) return { ok: false, reason: `leg ${leg + 1}: booking reference malformed` };
    if (!FIELDS.airport.test(from) || !FIELDS.airport.test(to) || from === to) return { ok: false, reason: `leg ${leg + 1}: airports malformed` };
    if (!FIELDS.carrier.test(carrier)) return { ok: false, reason: `leg ${leg + 1}: airline code malformed` };
    const flightParts = FIELDS.flight.exec(flight);
    const flightDigits = flightParts ? Number(flightParts[1]) : 0;
    if (!flightParts || flightDigits < 1 || flightDigits > 9999) return { ok: false, reason: `leg ${leg + 1}: flight number malformed` };
    if (!FIELDS.day.test(day) || Number(day) < 1 || Number(day) > 366) return { ok: false, reason: `leg ${leg + 1}: date of flight malformed` };
    if (!FIELDS.compartment.test(f(24, 1))) return { ok: false, reason: `leg ${leg + 1}: compartment malformed` };
    if (!FIELDS.seat.test(f(25, 4))) return { ok: false, reason: `leg ${leg + 1}: seat malformed` };
    if (!FIELDS.sequence.test(f(29, 5))) return { ok: false, reason: `leg ${leg + 1}: check-in sequence malformed` };
    if (!FIELDS.status.test(f(34, 1))) return { ok: false, reason: `leg ${leg + 1}: passenger status malformed` };
    if (!FIELDS.size.test(size)) return { ok: false, reason: `leg ${leg + 1}: variable size malformed` };
    const variable = hex(size);
    const end = at + LEG_FIXED + variable;
    if (s.length < end) return { ok: false, reason: `leg ${leg + 1}: shorter than its stated size` };
    // The first leg's variable part begins with the BCBP version marker ">"
    if (leg === 0 && variable > 0 && s[at + LEG_FIXED] !== '>') return { ok: false, reason: 'version marker missing' };
    flights.push({
      carrier: carrier.trim(),
      flightNumber: `${carrier.trim()}${flightDigits}${flightParts[2] ?? ''}`,
      from,
      to,
      dayOfYear: Number(day),
    });
    at = end;
  }

  // Anything after the legs must be the security data: "^", its type (1),
  // its length (2, hexadecimal), then the data itself
  const rest = s.slice(at);
  let securityData = false;
  if (rest.length) {
    if (rest[0] !== '^' || rest.length < 4 || !FIELDS.size.test(rest.slice(2, 4))) return { ok: false, reason: 'unexpected data after the flight legs' };
    if (rest.length !== 4 + hex(rest.slice(2, 4))) return { ok: false, reason: 'security data length does not match' };
    securityData = true;
  }
  return { ok: true, legs, flights, securityData };
}
