// Command-line wrapper around tickets.js for the mobile app's tests (Jest
// can't load sharp's native module): prints the requested test image as base64.
//   node make-ticket.mjs '{"kind":"ticket","lines":["..."],"format":"jpeg"}'
//   kinds: ticket (lines, format, barcodeText?, barcodeFormat?), phonePhoto (lines, barcodeText?),
//          blank (colour, format), photo, boardingPassPdf (lines, barcodeText, barcodeFormat?)
//   barcodeFor: { name, flightNumber, date, from, to } instead of barcodeText -> a
//   boarding-pass barcode (IATA BCBP) for those details
import * as T from './tickets.js';

const opts = JSON.parse(process.argv[2] ?? '{}');
if (opts.barcodeFor && !opts.barcodeText) opts.barcodeText = T.bcbpFor(opts.barcodeFor);
let bytes;
if (opts.kind === 'blank') bytes = await T.blankImage(opts.colour ?? '#000000', opts.format ?? 'jpeg');
else if (opts.kind === 'photo') bytes = await T.photoImage();
else if (opts.kind === 'phonePhoto') bytes = await T.phonePhotoOf(await T.ticketImage(opts.lines, { format: 'jpeg', barcodeText: opts.barcodeText ?? null }));
else if (opts.kind === 'boardingPassPdf') bytes = await T.boardingPassPdf(opts.lines, opts.barcodeText, { barcodeFormat: opts.barcodeFormat ?? 'PDF417' });
else bytes = await T.ticketImage(opts.lines, { format: opts.format ?? 'png', barcodeText: opts.barcodeText ?? null, barcodeFormat: opts.barcodeFormat ?? 'PDF417' });
process.stdout.write(Buffer.from(bytes).toString('base64'));
