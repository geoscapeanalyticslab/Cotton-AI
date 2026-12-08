/**
 * CSV training-sample handling for the "Upload your CSV" workflow.
 *
 * The user downloads a template, fills it with their own field-collected GPS
 * points (cotton = 1, not cotton = 0), uploads it back, and the points become
 * the training/validation set for a supervised Earth Engine classification.
 *
 * Everything in this module runs in the browser — the file is never uploaded
 * to any server. The coordinates are only sent to Google Earth Engine, as part
 * of the compute request made with the user's own signed-in account.
 */

/** Rough bounding box of Sindh, used only to warn about stray coordinates. */
export const SINDH_BOUNDS = { minLat: 23.0, maxLat: 28.8, minLon: 66.3, maxLon: 71.4 };

export const TEMPLATE_FILENAME = 'cotton-ai-training-template.csv';

/**
 * Hard minimums, and the sample size we nudge users toward.
 * A run needs MIN_TOTAL points overall AND MIN_PER_CLASS of each class.
 */
export const MIN_PER_CLASS = 5;
export const MIN_TOTAL = 15;
export const RECOMMENDED_TOTAL = 60;

/** Accepted spellings for each column, lower-cased and stripped of spaces. */
const COLUMN_ALIASES = {
  latitude: ['latitude', 'lat', 'y', 'ycoord', 'ycoordinate', 'northing'],
  longitude: ['longitude', 'lon', 'lng', 'long', 'x', 'xcoord', 'xcoordinate', 'easting'],
  class: ['class', 'classvalue', 'cls', 'target', 'iscotton', 'cotton'],
  label: ['label', 'name', 'classname', 'landcover', 'type'],
  notes: ['notes', 'note', 'comment', 'comments', 'remarks'],
};

/** Words that count as cotton / not-cotton when the class column is text. */
const COTTON_WORDS = ['cotton', 'kapas', 'kapah', 'yes', 'true', 'y', 'c'];
const NON_COTTON_WORDS = [
  'noncotton', 'non-cotton', 'notcotton', 'other', 'nocotton',
  'no', 'false', 'n', 'background', 'bare', 'water', 'builtup', 'built-up',
  'rice', 'wheat', 'sugarcane', 'fallow',
];

/** The template handed to the user. */
export const TEMPLATE_ROWS = [
  ['latitude', 'longitude', 'class', 'label', 'notes'],
  ['26.214350', '69.049970', '1', 'cotton', 'Example row - delete and add your own GPS points'],
  ['26.189000', '69.102000', '1', 'cotton', 'Stand in the field, record the centre of the plot'],
  ['26.242100', '68.981500', '0', 'non_cotton', 'Example - sugarcane / rice / other crop'],
  ['26.170400', '69.061200', '0', 'non_cotton', 'Example - bare soil, fallow or built-up'],
];

const TEMPLATE_HEADER_NOTES = [
  '# Cotton AI - training sample template',
  '# 1. Collect GPS points in the field (phone GPS, handheld GPS or Google Maps).',
  '# 2. One row per point. Keep decimal degrees (WGS84), e.g. 26.214350 / 69.049970.',
  '# 3. class = 1 for cotton, class = 0 for anything that is NOT cotton.',
  '# 4. You need BOTH classes, and at least 15 points in total (aim for 30+ per class).',
  '# 5. ONE DISTRICT PER FILE. Every point must fall inside the district selected',
  '#    on the dashboard. Points from another district are rejected.',
  '# 6. Delete these comment lines and the example rows before uploading.',
  '#',
];

function escapeCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Build the template CSV text (comment lines + header + example rows). */
export function buildTemplateCsv() {
  const body = TEMPLATE_ROWS.map((row) => row.map(escapeCell).join(',')).join('\n');
  return `${TEMPLATE_HEADER_NOTES.join('\n')}\n${body}\n`;
}

/** Trigger a browser download of the template CSV. */
export function downloadTemplate(filename = TEMPLATE_FILENAME) {
  downloadTextFile(buildTemplateCsv(), filename, 'text/csv;charset=utf-8');
}

/** Generic "save this text as a file" helper. */
export function downloadTextFile(text, filename, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ── Geometry: which district is a point in? ─────────────────────────────
//
// Cotton AI classifies one district at a time, so every uploaded point has to
// fall inside the district currently selected on the dashboard. These helpers
// answer that in the browser, before anything is sent to Earth Engine.

/** Ray-casting test against a single linear ring. */
function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Inside the outer ring and outside every hole. */
function pointInPolygonCoords(lon, lat, polygon) {
  if (!polygon?.length || !pointInRing(lon, lat, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i += 1) {
    if (pointInRing(lon, lat, polygon[i])) return false;
  }
  return true;
}

/** Works for Polygon and MultiPolygon geometries, and for a Feature. */
export function pointInGeometry(lon, lat, geojson) {
  if (!geojson) return false;
  const geometry = geojson.type === 'Feature' ? geojson.geometry : geojson;
  if (!geometry) return false;
  if (geometry.type === 'Polygon') return pointInPolygonCoords(lon, lat, geometry.coordinates);
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((poly) => pointInPolygonCoords(lon, lat, poly));
  }
  return false;
}

function featureName(feature) {
  return feature?.properties?.district_name || feature?.properties?.ADM2_NAME || null;
}

/** Bounding box of a Polygon/MultiPolygon, for a cheap pre-test. */
function bboxOf(geojson) {
  const geometry = geojson.type === 'Feature' ? geojson.geometry : geojson;
  const polys = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const poly of polys) {
    for (const [x, y] of poly[0] || []) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Name the district a point falls in, or null if it is in none of them.
 * `districts` is the dashboard's Sindh districts FeatureCollection.
 */
export function districtOfPoint(lon, lat, districts) {
  const features = districts?.features;
  if (!features?.length) return null;
  for (const feature of features) {
    const box = feature.__bbox || (feature.__bbox = bboxOf(feature));
    if (lon < box[0] || lon > box[2] || lat < box[1] || lat > box[3]) continue;
    if (pointInGeometry(lon, lat, feature)) return featureName(feature);
  }
  return null;
}

// ── Parsing ─────────────────────────────────────────────────────────────

/**
 * Split one CSV line, honouring double-quoted fields and "" escapes.
 * @param {string} line
 * @param {string} delimiter
 * @returns {string[]}
 */
function splitLine(line, delimiter) {
  const cells = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

/** Guess the delimiter from the header line: comma, semicolon or tab. */
function detectDelimiter(line) {
  const counts = [
    [',', (line.match(/,/g) || []).length],
    [';', (line.match(/;/g) || []).length],
    ['\t', (line.match(/\t/g) || []).length],
  ];
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

function normaliseHeader(name) {
  return String(name).toLowerCase().replace(/^﻿/, '').replace(/[\s_()[\]-]/g, '');
}

/** Map the header row onto our canonical column names. */
function mapColumns(headerCells) {
  const mapping = {};
  headerCells.forEach((raw, index) => {
    const key = normaliseHeader(raw);
    for (const [canonical, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (mapping[canonical] === undefined && aliases.includes(key)) {
        mapping[canonical] = index;
        return;
      }
    }
  });
  return mapping;
}

/** Interpret a class cell as 1 (cotton), 0 (not cotton) or null (unusable). */
function parseClassValue(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;

  const asNumber = Number(text);
  if (Number.isFinite(asNumber)) {
    if (asNumber === 1) return 1;
    if (asNumber === 0) return 0;
    return null;
  }

  const word = text.toLowerCase().replace(/[\s_-]/g, '');
  if (COTTON_WORDS.includes(word)) return 1;
  if (NON_COTTON_WORDS.map((w) => w.replace(/-/g, '')).includes(word)) return 0;
  return null;
}

/**
 * Parse the user's CSV into validated training points.
 *
 * One run covers one district, so when `districtFeature` is supplied every
 * point must fall inside it. Strays are reported by line number, and named
 * with the district they actually landed in where `districts` is available.
 *
 * @param {string} text raw file contents
 * @param {object} [options]
 * @param {string} [options.districtName]    district selected on the dashboard
 * @param {object} [options.districtFeature] its GeoJSON Feature
 * @param {object} [options.districts]       all Sindh districts, to name strays
 * @returns {{
 *   points: Array<{id:number,lat:number,lon:number,class:number,label:string}>,
 *   errors: string[],
 *   warnings: string[],
 *   rejectedRows: Array<{line:number,reason:string}>,
 *   strayRows: Array<{line:number,district:string|null}>,
 *   counts: {cotton:number, nonCotton:number, outsideDistrict:number, total:number},
 * }}
 */
export function parseTrainingCsv(text, options = {}) {
  const { districtName = null, districtFeature = null, districts = null } = options;
  const result = {
    points: [],
    errors: [],
    warnings: [],
    rejectedRows: [],
    strayRows: [],
    counts: { cotton: 0, nonCotton: 0, outsideDistrict: 0, total: 0 },
  };

  if (!text || !text.trim()) {
    result.errors.push('The file is empty.');
    return result;
  }

  // Keep the original line numbers so error messages point at the real row.
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const dataLines = [];
  rawLines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    dataLines.push({ text: line, lineNumber: index + 1 });
  });

  if (!dataLines.length) {
    result.errors.push('No data rows found — the file only contains comments or blank lines.');
    return result;
  }

  const delimiter = detectDelimiter(dataLines[0].text);
  const headerCells = splitLine(dataLines[0].text, delimiter);
  const columns = mapColumns(headerCells);

  if (columns.latitude === undefined || columns.longitude === undefined) {
    result.errors.push(
      'Could not find latitude and longitude columns. The header row must contain "latitude" and "longitude" (or lat/lon).'
    );
    return result;
  }
  if (columns.class === undefined) {
    result.errors.push(
      'Could not find a "class" column. Add a class column with 1 for cotton and 0 for not cotton.'
    );
    return result;
  }

  const seen = new Set();
  let id = 0;

  for (let i = 1; i < dataLines.length; i += 1) {
    const { text: line, lineNumber } = dataLines[i];
    const cells = splitLine(line, delimiter);

    const lat = Number(cells[columns.latitude]);
    const lon = Number(cells[columns.longitude]);
    const cls = parseClassValue(cells[columns.class]);
    const label = columns.label !== undefined ? cells[columns.label] || '' : '';

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      result.rejectedRows.push({ line: lineNumber, reason: 'latitude or longitude is not a number' });
      continue;
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      result.rejectedRows.push({ line: lineNumber, reason: 'coordinates are out of range' });
      continue;
    }
    if (cls === null) {
      result.rejectedRows.push({
        line: lineNumber,
        reason: `class "${cells[columns.class] ?? ''}" is not 1 (cotton) or 0 (not cotton)`,
      });
      continue;
    }

    const key = `${lat.toFixed(6)},${lon.toFixed(6)}`;
    if (seen.has(key)) {
      result.rejectedRows.push({ line: lineNumber, reason: 'duplicate coordinate' });
      continue;
    }
    seen.add(key);

    // Outside the district the dashboard is showing? Note where it landed.
    let outsideDistrict = false;
    let foundIn = null;
    if (districtFeature) {
      outsideDistrict = !pointInGeometry(lon, lat, districtFeature);
      if (outsideDistrict) {
        foundIn = districts ? districtOfPoint(lon, lat, districts) : null;
        result.counts.outsideDistrict += 1;
        result.strayRows.push({ line: lineNumber, district: foundIn });
      }
    } else {
      // No district geometry yet — fall back to a coarse Sindh bounding box.
      outsideDistrict =
        lat < SINDH_BOUNDS.minLat || lat > SINDH_BOUNDS.maxLat ||
        lon < SINDH_BOUNDS.minLon || lon > SINDH_BOUNDS.maxLon;
      if (outsideDistrict) {
        result.counts.outsideDistrict += 1;
        result.strayRows.push({ line: lineNumber, district: null });
      }
    }

    result.points.push({
      id,
      lat,
      lon,
      class: cls,
      label: label || (cls === 1 ? 'cotton' : 'non_cotton'),
      outsideDistrict,
      foundIn,
    });
    id += 1;
    if (cls === 1) result.counts.cotton += 1;
    else result.counts.nonCotton += 1;
  }

  result.counts.total = result.points.length;

  // ── Blocking problems ────────────────────────────────────────────────
  if (!result.points.length) {
    result.errors.push('No usable rows — every row was rejected. Check the template for the expected format.');
    return result;
  }
  if (result.counts.cotton === 0) {
    result.errors.push('No cotton points (class = 1). A supervised model needs examples of cotton.');
  }
  if (result.counts.nonCotton === 0) {
    result.errors.push(
      'No non-cotton points (class = 0). Without counter-examples the model would label the whole district as cotton.'
    );
  }
  if (result.counts.total < MIN_TOTAL) {
    result.errors.push(
      `Only ${result.counts.total} usable point(s). At least ${MIN_TOTAL} training samples are required.`
    );
  }
  if (result.counts.cotton > 0 && result.counts.cotton < MIN_PER_CLASS) {
    result.errors.push(`Only ${result.counts.cotton} cotton point(s). At least ${MIN_PER_CLASS} are needed per class.`);
  }
  if (result.counts.nonCotton > 0 && result.counts.nonCotton < MIN_PER_CLASS) {
    result.errors.push(
      `Only ${result.counts.nonCotton} non-cotton point(s). At least ${MIN_PER_CLASS} are needed per class.`
    );
  }

  // One district per run: strays are a blocking error, not a warning, so a
  // model is never trained on points from somewhere it will not be applied.
  if (result.counts.outsideDistrict) {
    const where = districtName ? `${districtName} District` : 'Sindh';
    const elsewhere = [...new Set(result.strayRows.map((r) => r.district).filter(Boolean))];
    const lines = result.strayRows.slice(0, 5).map((r) => r.line).join(', ');

    let message =
      `${result.counts.outsideDistrict} of ${result.counts.total} point(s) fall outside ${where} ` +
      `(line ${lines}${result.strayRows.length > 5 ? ', …' : ''}). `;
    if (elsewhere.length === 1) {
      message += `They are in ${elsewhere[0]} District. Switch the dashboard to ${elsewhere[0]} and upload again, or remove those rows.`;
    } else if (elsewhere.length > 1) {
      message += `They are spread across ${elsewhere.join(', ')}. Cotton AI maps one district at a time — split the file by district and upload each separately.`;
    } else if (districtName) {
      message += 'They are outside every Sindh district — check that latitude and longitude are not swapped.';
    } else {
      message += 'Check that latitude and longitude are not swapped.';
    }
    result.errors.push(message);
  }

  // ── Non-blocking warnings ────────────────────────────────────────────
  if (result.rejectedRows.length) {
    result.warnings.push(
      `${result.rejectedRows.length} row(s) skipped (line ${result.rejectedRows
        .slice(0, 3)
        .map((r) => r.line)
        .join(', ')}${result.rejectedRows.length > 3 ? ', …' : ''}).`
    );
  }
  if (result.counts.total < RECOMMENDED_TOTAL) {
    result.warnings.push(
      `${result.counts.total} points is a small sample. 60+ points (30 per class) give a far more reliable model.`
    );
  }
  const ratio = result.counts.cotton / Math.max(1, result.counts.nonCotton);
  if (ratio > 4 || ratio < 0.25) {
    result.warnings.push(
      'The two classes are very unbalanced. Aim for a roughly even number of cotton and non-cotton points.'
    );
  }

  return result;
}

// ── Train / test split ──────────────────────────────────────────────────

/** Deterministic PRNG (mulberry32) so a given seed always splits the same way. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(items, rand) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Stratified train/test split: the cotton / non-cotton ratio is preserved in
 * both halves, and at least one point of each class stays in each half.
 *
 * @param {Array} points parsed training points
 * @param {number} trainFraction 0.5 – 0.95
 * @param {number} seed integer seed for a reproducible split
 */
export function stratifiedSplit(points, trainFraction, seed = 42) {
  const rand = mulberry32(seed);
  const train = [];
  const test = [];

  for (const cls of [1, 0]) {
    const group = shuffle(points.filter((p) => p.class === cls), rand);
    if (!group.length) continue;

    let nTrain = Math.round(group.length * trainFraction);
    // Never leave a class entirely out of either half.
    nTrain = Math.min(Math.max(nTrain, 1), group.length - 1);
    if (group.length === 1) nTrain = 1; // degenerate, validation will have caught it

    train.push(...group.slice(0, nTrain));
    test.push(...group.slice(nTrain));
  }

  return {
    train: shuffle(train, rand),
    test: shuffle(test, rand),
  };
}
