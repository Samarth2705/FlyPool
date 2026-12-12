// Image clean-up for reading tickets that people have written on: pen marks,
// circles, underlining, strike-throughs, scribbles, slight tilts.
// Pure functions on raw pixel buffers (no I/O). Used by ticketReader.service.js
// for its alternative OCR passes; the first pass stays the plain image.
//
// None of this can recover text that a mark completely covers - it only stops
// marks NEAR or ACROSS printed text from confusing the OCR.

// Coloured pen ink (blue, red, green...) is strongly saturated; printed ticket
// text is black, grey or a dark, muted colour. Saturated pixels are removed;
// everything else becomes its brightness. Where a pen line crossed a printed
// letter (the print continues just above AND below it), the gap is filled
// dark again, so a strike-through doesn't cut the letters in half. (A ticket
// that prints its details in a bright colour loses them here - which is why
// this is never the only pass.)
const INK_SATURATION = 70; // max(R,G,B) - min(R,G,B), 0-255
const PRINT_DARK = 110; // brightness of printed text strokes
const MAX_PEN_WIDTH = 10; // px looked through, above and below, to find the print under a pen line

export function inkRemovedGrey({ data, width, height, channels }) {
  const out = Buffer.alloc(width * height);
  const ink = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; p += 1, i += channels) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) > INK_SATURATION) ink[p] = 1;
    else out[p] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  const printAt = (x, y, dir) => {
    for (let k = 1, yy = y + dir; k <= MAX_PEN_WIDTH && yy >= 0 && yy < height; k += 1, yy += dir) {
      const p = yy * width + x;
      if (!ink[p]) return out[p];
    }
    return 255;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      if (!ink[p]) continue;
      const above = printAt(x, y, -1);
      const below = printAt(x, y, 1);
      out[p] = above < PRINT_DARK && below < PRINT_DARK ? Math.max(above, below) : 255;
    }
  }
  return out;
}

// Plain brightness of every pixel (every mark kept)
export function luminance({ data, width, height, channels }) {
  const out = Buffer.alloc(width * height);
  for (let i = 0, p = 0; p < out.length; p += 1, i += channels) out[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
  return out;
}

// The tilt of the text lines, in degrees (-15..15): the angle at which the
// dark pixels fall into the sharpest horizontal rows (a projection profile).
// Rotate the image by the returned angle to straighten it.
export function estimateSkew(grey, width, height) {
  const points = [];
  const step = Math.max(1, Math.round(width / 500)); // sample about 500 px across
  let sum = 0;
  for (let i = 0; i < grey.length; i += 1) sum += grey[i];
  const dark = Math.min(128, sum / grey.length - 40);
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) if (grey[y * width + x] < dark) points.push(x, y);
  }
  if (points.length < 200) return 0;
  const score = (deg) => {
    const t = (deg * Math.PI) / 180;
    const sin = Math.sin(t);
    const cos = Math.cos(t);
    const rows = new Map();
    for (let i = 0; i < points.length; i += 2) {
      const row = Math.round((points[i] * sin + points[i + 1] * cos) / step);
      rows.set(row, (rows.get(row) ?? 0) + 1);
    }
    let s = 0;
    for (const n of rows.values()) s += n * n;
    return s;
  };
  let best = 0;
  let bestScore = score(0);
  for (let deg = -15; deg <= 15; deg += 1) {
    const s = score(deg);
    if (s > bestScore * 1.02) [best, bestScore] = [deg, s]; // straight wins ties
  }
  for (let deg = best - 0.75; deg <= best + 0.75; deg += 0.25) {
    const s = score(deg);
    if (s > bestScore) [best, bestScore] = [deg, s];
  }
  return Math.abs(best) < 0.5 ? 0 : best;
}

// Summed-area table: the total brightness of any rectangle in O(1)
function integralImage(grey, width, height) {
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      rowSum += grey[y * width + x];
      integral[(y + 1) * (width + 1) + x + 1] = integral[y * (width + 1) + x + 1] + rowSum;
    }
  }
  return integral;
}

// Calls visit(p, total, area) for every pixel with the brightness total of the
// square window (half-size `half`) around it
function forEachWindow(grey, width, height, half, visit) {
  const integral = integralImage(grey, width, height);
  for (let y = 0; y < height; y += 1) {
    const y1 = Math.max(0, y - half);
    const y2 = Math.min(height - 1, y + half);
    for (let x = 0; x < width; x += 1) {
      const x1 = Math.max(0, x - half);
      const x2 = Math.min(width - 1, x + half);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const total =
        integral[(y2 + 1) * (width + 1) + x2 + 1] - integral[y1 * (width + 1) + x2 + 1] - integral[(y2 + 1) * (width + 1) + x1] + integral[y1 * (width + 1) + x1];
      visit(y * width + x, total, area);
    }
  }
}

// Black text on white, judged against the brightness AROUND each pixel
// (shadows, uneven lighting and faint marks don't turn into black blobs).
export function adaptiveThreshold(grey, width, height, { windowFraction = 1 / 32, darker = 0.15 } = {}) {
  const half = Math.max(8, Math.round((width * windowFraction) / 2));
  const out = Buffer.alloc(width * height);
  forEachWindow(grey, width, height, half, (p, total, area) => {
    out[p] = grey[p] * area < total * (1 - darker) ? 0 : 255;
  });
  return out;
}

// Uneven light evened out: each pixel divided by the brightness around it, so
// the paper becomes white everywhere (shadows, a lamp's hot spot, a grey
// card behind the text) and the print stays as dark against it as it was.
// Replaces local histogram equalisation (CLAHE), which is many times slower
// on a server's single CPU.
export function flattenBackground(grey, width, height, { windowFraction = 1 / 16 } = {}) {
  const half = Math.max(8, Math.round((width * windowFraction) / 2));
  const out = Buffer.alloc(width * height);
  forEachWindow(grey, width, height, half, (p, total, area) => {
    out[p] = Math.min(255, Math.round((255 * grey[p] * area) / Math.max(total, area)));
  });
  return out;
}

// Erase long, thin horizontal pen lines (underlines, strike-throughs, the
// top and bottom of circles) from a black-and-white image. Only pixels of a
// dark run longer than any letter AND at most a few pixels thick are erased,
// so the letters the line crosses keep their strokes.
export function removeThinLines(bin, width, height, { minRun = Math.round(width * 0.06), maxThickness = 6 } = {}) {
  const out = Buffer.from(bin);
  const isDark = (x, y) => bin[y * width + x] === 0;
  for (let y = 0; y < height; y += 1) {
    let x = 0;
    while (x < width) {
      if (!isDark(x, y)) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < width && isDark(x, y)) x += 1;
      if (x - start < minRun) continue;
      for (let cx = start; cx < x; cx += 1) {
        let up = y;
        while (up > 0 && isDark(cx, up - 1) && y - up < maxThickness) up -= 1;
        let down = y;
        while (down < height - 1 && isDark(cx, down + 1) && down - y < maxThickness) down += 1;
        if (down - up + 1 <= maxThickness) out[y * width + cx] = 255;
      }
    }
  }
  return out;
}
