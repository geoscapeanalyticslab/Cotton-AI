/**
 * Supervised cotton classification from user-supplied training points.
 *
 * The user uploads a CSV of GPS points labelled cotton (1) / not cotton (0).
 * Those points are split into a training and a test set in the browser, then:
 *
 *   1. a three-window Sentinel-2 phenology composite is built for the season
 *   2. the chosen model (random forest, gradient tree boosting or SVM) is
 *      trained on the training points
 *   3. the held-out test points give an honest accuracy / kappa / error matrix
 *   4. the classified image is masked to cropland and drawn as a map layer; the
 *      field under a click is outlined on request
 *
 * Everything runs in Earth Engine under the user's own signed-in account, via
 * the same token flow the climate and NDVI queries already use. Nothing is
 * exported to an Earth Engine asset and nothing is written to any server.
 */
import { getEE } from './auth';
import { evaluate, nextFrame } from './evaluate';
import { ndviComposite } from './ndvi';

const CS_BAND = 'cs_cdf';
const CLEAR_THRESHOLD = 0.6;

/** ESA WorldCover v200, class 40 = cropland — the same mask the site's stats use. */
const WORLDCOVER = 'ESA/WorldCover/v200';
const CROPLAND_CLASS = 40;

/** UTM zone 42N covers all of Sindh west of 72°E. */
const UTM = 'EPSG:32642';

/** Reflectance bands kept from each seasonal window. */
const BASE_BANDS = ['B3', 'B4', 'B8', 'B11'];

/**
 * Cotton phenology in Sindh: sown April–June, peak canopy July–September,
 * boll opening and picking September–November. One composite per stage lets
 * the classifier separate cotton from rice, sugarcane and fallow ground,
 * which a single-date image cannot do.
 */
const SEASON_WINDOWS = [
  { key: 'early', startMonth: 4, startDay: 15, endMonth: 6, endDay: 15 },
  { key: 'peak', startMonth: 7, startDay: 15, endMonth: 9, endDay: 15 },
  { key: 'late', startMonth: 9, startDay: 15, endMonth: 11, endDay: 15 },
];

export const DEFAULTS = {
  trainFraction: 0.7,
  seed: 42,
  numTrees: 100,
  scale: 20,
  minAreaHa: 1,
  maxPolygons: 1500,
  croplandMask: true,
};

/** Models offered in the dialog. All three see the same bands and the same split. */
export const MODELS = {
  rf: { name: 'Random Forest', hint: 'Dependable default, steady with few points' },
  gtb: { name: 'Gradient Tree Boosting', hint: 'Can fit finer patterns, needs more points' },
  svm: { name: 'Support Vector Machine', hint: 'Smooth boundaries, bands are standardized first' },
};

function makeClassifier(ee, model, { numTrees, seed, bandCount }) {
  if (model === 'gtb') {
    // The default shrinkage (0.005) barely learns in 100 trees; shallow trees
    // with a moderate rate suit a few dozen points better.
    return ee.Classifier.smileGradientTreeBoost({
      numberOfTrees: numTrees,
      shrinkage: 0.05,
      samplingRate: 0.7,
      maxNodes: 8,
      seed,
    });
  }
  if (model === 'svm') {
    return ee.Classifier.libsvm({ kernelType: 'RBF', gamma: 1 / bandCount, cost: 10 });
  }
  return ee.Classifier.smileRandomForest({ numberOfTrees: numTrees, seed });
}

/** 95% Wilson interval for a proportion; honest for the small test sets used here. */
export function wilsonInterval(correct, total) {
  if (!total) return null;
  const z = 1.96;
  const p = correct / total;
  const d = 1 + (z * z) / total;
  const mid = (p + (z * z) / (2 * total)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

function iso(date) {
  return date.toISOString().slice(0, 10);
}

/** Band names the classifier is trained on, in a fixed order. */
export function bandNamesFor() {
  const names = [];
  for (const w of SEASON_WINDOWS) {
    for (const b of BASE_BANDS) names.push(`${w.key}_${b}`);
    names.push(`${w.key}_ndvi`);
    names.push(`${w.key}_ndwi`);
  }
  return names;
}

/**
 * Resolve each seasonal window against today's date.
 * Returns the usable windows plus a note when the season is still running.
 */
export function resolveSeasonWindows(year, now = new Date()) {
  const windows = [];
  let truncated = false;

  for (const w of SEASON_WINDOWS) {
    const start = new Date(Date.UTC(year, w.startMonth - 1, w.startDay));
    const end = new Date(Date.UTC(year, w.endMonth - 1, w.endDay));
    if (start >= now) continue; // window has not begun
    const effectiveEnd = end > now ? now : end;
    if (effectiveEnd - start < 10 * 24 * 3600 * 1000) continue; // too short to composite
    if (end > now) truncated = true;
    windows.push({ key: w.key, start: iso(start), end: iso(effectiveEnd) });
  }

  return { windows, truncated };
}

function maskClouds(ee, img) {
  const clear = img.select(CS_BAND).gte(CLEAR_THRESHOLD);
  return img.updateMask(clear);
}

/**
 * Build the multi-window Sentinel-2 composite used as model input.
 * @returns {{image: object, windows: Array, truncated: boolean}}
 */
function buildComposite(ee, region, year) {
  const { windows, truncated } = resolveSeasonWindows(year);
  if (!windows.length) {
    throw new Error(
      `The ${year} cotton season has not started yet, so there is no Sentinel-2 imagery to classify. Pick an earlier season.`
    );
  }

  let composite = null;

  for (const w of windows) {
    const col = ee
      .ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
      .filterBounds(region)
      .filterDate(w.start, w.end)
      .linkCollection(
        ee.ImageCollection('GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED'),
        [CS_BAND]
      )
      .map((img) => maskClouds(ee, img));

    const median = col.median().multiply(0.0001);
    const ndvi = median.normalizedDifference(['B8', 'B4']).rename('ndvi');
    const ndwi = median.normalizedDifference(['B3', 'B8']).rename('ndwi');

    const stacked = median
      .select(BASE_BANDS)
      .addBands(ndvi)
      .addBands(ndwi)
      .rename([...BASE_BANDS.map((b) => `${w.key}_${b}`), `${w.key}_ndvi`, `${w.key}_ndwi`]);

    composite = composite ? composite.addBands(stacked) : stacked;
  }

  // Deliberately left masked: a pixel with no clear observation in one window
  // is left unclassified rather than filled with a fabricated value, and a
  // training point with no imagery is dropped by sampleRegions, which is what
  // the "no pixels found" check below relies on.
  return { image: composite.toFloat(), windows, truncated };
}

function pointsToFeatureCollection(ee, points) {
  return ee.FeatureCollection(
    points.map((p) =>
      ee.Feature(ee.Geometry.Point([p.lon, p.lat]), { class: p.class, pid: p.id })
    )
  );
}

/** Area-weighted centroid of the largest ring, for display and NDVI sampling. */
function centroidOf(geometry) {
  const polygons =
    geometry?.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry?.type === 'MultiPolygon'
        ? geometry.coordinates
        : (geometry?.geometries || []).filter((g) => g.type === 'Polygon').map((g) => g.coordinates);
  let best = null;
  for (const [ring] of polygons) {
    const [x0, y0] = ring[0];
    let area = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i + 1 < ring.length; i += 1) {
      const [ax, ay] = [ring[i][0] - x0, ring[i][1] - y0];
      const [bx, by] = [ring[i + 1][0] - x0, ring[i + 1][1] - y0];
      const cross = ax * by - bx * ay;
      area += cross;
      cx += (ax + bx) * cross;
      cy += (ay + by) * cross;
    }
    if (area && (!best || Math.abs(area) > best.area)) {
      best = {
        area: Math.abs(area),
        centroid_lon: x0 + cx / (3 * area),
        centroid_lat: y0 + cy / (3 * area),
      };
    }
  }
  return best ? { centroid_lat: best.centroid_lat, centroid_lon: best.centroid_lon } : {};
}

/** ee.Geometry from a GeoJSON geometry or Feature. */
function toEeGeometry(ee, geojson) {
  if (!geojson) throw new Error('No region supplied for the classification.');
  const geometry = geojson.type === 'Feature' ? geojson.geometry : geojson;
  return ee.Geometry(geometry, null, false);
}

/**
 * Composite, samples and band list shared by every model of a run.
 */
function prepare(ee, { region, year, train, test, scale }) {
  if (!train?.length || !test?.length) {
    throw new Error('The train/test split produced an empty set. Add more points.');
  }
  const eeRegion = toEeGeometry(ee, region);
  const { image, windows, truncated } = buildComposite(ee, eeRegion, year);
  const bands = bandNamesFor().filter((name) => windows.some((w) => name.startsWith(`${w.key}_`)));

  // Sampling runs against the composite before any cropland mask, so a point
  // that WorldCover calls "not cropland" still trains the model; the cropland
  // mask is applied to the prediction instead.
  const options = { properties: ['class'], scale, tileScale: 4, geometries: false };
  const sample = (img, points) =>
    img.sampleRegions({ collection: pointsToFeatureCollection(ee, points), ...options });

  return { eeRegion, image, windows, truncated, bands, sample, train, test };
}

/** Train one model. Returns the image it must be applied to with its samples. */
function trainModel(ee, model, prepared, { numTrees, seed }) {
  const { bands, sample, train, test } = prepared;
  let image = prepared.image.select(bands);
  let trainSamples = sample(image, train);

  if (model === 'svm') {
    // An SVM compares distances, so every band needs the same spread. The mean
    // and deviation come from the training points only.
    const n = bands.length;
    const stat = (reducer) =>
      ee.List(trainSamples.reduceColumns(reducer.repeat(n), bands).values().get(0));
    const mean = ee.Image.constant(stat(ee.Reducer.mean()));
    const sd = ee.Image.constant(stat(ee.Reducer.stdDev())).max(1e-6);
    image = image.subtract(mean).divide(sd).rename(bands).toFloat();
    trainSamples = sample(image, train);
  }

  const classifier = makeClassifier(ee, model, { numTrees, seed, bandCount: bands.length }).train({
    features: trainSamples,
    classProperty: 'class',
    inputProperties: bands,
  });
  return { image, classifier, trainSamples, testSamples: sample(image, test) };
}

async function scoreModel(ee, model, prepared, settings, { year, regionLabel }) {
  const trained = trainModel(ee, model, prepared, settings);
  // Counted first: with no imagery at any point the trainer fails with a
  // message that does not say what is wrong.
  const counts = await evaluate(
    ee.Dictionary({ train: trained.trainSamples.size(), test: trained.testSamples.size() })
  );
  if (!counts.train || !counts.test) {
    throw new Error(
      `No clear Sentinel-2 pixels were found at your points for ${year}. Check that they are inside ${regionLabel}, and that latitude and longitude are not swapped.`
    );
  }

  const matrix = trained.testSamples
    .classify(trained.classifier)
    .errorMatrix('class', 'classification', [0, 1]);
  const raw = await evaluate(ee.Dictionary({ matrix: matrix.array(), kappa: matrix.kappa() }));

  const m = raw.matrix;
  const total = m[0][0] + m[0][1] + m[1][0] + m[1][1];
  const correct = m[0][0] + m[1][1];
  const ratio = (a, b) => (b ? a / b : null);
  return {
    trained,
    metrics: {
      model,
      accuracy: ratio(correct, total),
      interval: wilsonInterval(correct, total),
      kappa: Number.isFinite(raw.kappa) ? raw.kappa : null,
      matrix: m,
      cottonProducers: ratio(m[1][1], m[1][0] + m[1][1]),
      cottonUsers: ratio(m[1][1], m[0][1] + m[1][1]),
      trainUsed: counts.train,
      testUsed: counts.test,
      trainRequested: prepared.train.length,
      testRequested: prepared.test.length,
    },
  };
}

/**
 * Score every model on the same split, without mapping anything.
 * One model failing does not hide the others.
 */
export async function compareModels({ region, regionLabel, year, train, test, numTrees, seed, scale, onProgress }) {
  const ee = getEE();
  const prepared = prepare(ee, { region, year, train, test, scale });
  const rows = [];
  for (const model of Object.keys(MODELS)) {
    if (onProgress) onProgress(`Testing ${MODELS[model].name}…`);
    await nextFrame();
    try {
      const { metrics } = await scoreModel(ee, model, prepared, { numTrees, seed }, { year, regionLabel });
      rows.push(metrics);
    } catch (err) {
      rows.push({ model, error: err?.message || 'failed' });
    }
  }
  if (rows.every((r) => r.error)) throw new Error(rows[0].error);
  return rows;
}

/**
 * Train, validate and map cotton from user-supplied points.
 *
 * @param {object} options
 * @param {object} options.region         GeoJSON geometry or Feature to classify
 * @param {string} options.regionLabel    human-readable name, used in messages
 * @param {number} options.year           season year
 * @param {Array}  options.train          training points [{lat, lon, class}]
 * @param {Array}  options.test           held-out test points
 * @param {string} [options.model]        key of MODELS
 * @param {number} [options.numTrees]     random forest and boosting only
 * @param {number} [options.seed]
 * @param {number} [options.scale]        metres; sampling and area scale
 * @param {number} [options.minAreaHa]    drop smaller patches from the vector download
 * @param {number} [options.maxPolygons]
 * @param {boolean}[options.croplandMask] restrict output to ESA WorldCover cropland
 * @param {(msg: string) => void} [options.onProgress]
 * @returns {Promise<object>} metrics, a tile layer of the whole result, and `query`
 *   functions for the field under a click, NDVI and the vector download
 */
export async function runCottonClassification({
  region,
  regionLabel = 'the selected district',
  year,
  train,
  test,
  model = 'rf',
  numTrees = DEFAULTS.numTrees,
  seed = DEFAULTS.seed,
  scale = DEFAULTS.scale,
  minAreaHa = DEFAULTS.minAreaHa,
  maxPolygons = DEFAULTS.maxPolygons,
  croplandMask = DEFAULTS.croplandMask,
  onProgress,
}) {
  const ee = getEE();
  const report = (msg) => {
    if (onProgress) onProgress(msg);
  };

  report(`Training ${MODELS[model].name} and scoring the held-out points…`);
  await nextFrame();
  const prepared = prepare(ee, { region, year, train, test, scale });
  const { eeRegion, windows, truncated } = prepared;
  const { trained, metrics } = await scoreModel(
    ee, model, prepared, { numTrees, seed }, { year, regionLabel }
  );

  // ── Prediction ────────────────────────────────────────────────────────
  report('Classifying the district…');
  await nextFrame();

  // 3x3 majority filter: removes isolated single-pixel speckle without eroding
  // real field boundaries at this scale.
  const cotton0 = trained.image.classify(trained.classifier).eq(1);
  let cotton = cotton0
    .reduceNeighborhood({ reducer: ee.Reducer.mode(), kernel: ee.Kernel.square(1) })
    .rename('cotton');

  if (croplandMask) {
    const cropland = ee.ImageCollection(WORLDCOVER).first().select('Map').eq(CROPLAND_CLASS);
    cotton = cotton.updateMask(cropland);
  }
  cotton = cotton.updateMask(cotton).clip(eeRegion);

  report('Drawing the cotton map…');
  await nextFrame();
  const tileUrl = await new Promise((resolve, reject) => {
    cotton.getMapId({ min: 0, max: 1, palette: ['a855f7'] }, (map, err) => {
      if (err || !map?.urlFormat) reject(new Error(err || 'Earth Engine returned no map layer.'));
      else resolve(map.urlFormat);
    });
  });

  return {
    tileUrl,
    metrics,
    prediction: {
      model,
      modelName: MODELS[model].name,
      totalAreaHa: undefined, // filled in by query.area(), null if that fails
      scale,
      minAreaHa,
      croplandMask,
      year,
      regionLabel,
      windows,
      seasonIncomplete: truncated,
    },
    query: {
      area: () => totalArea(ee, cotton, eeRegion, scale),
      fieldAt: (lat, lon) => fieldAt(ee, prepared.image, cotton, lat, lon),
      ndviRanking: (season) => ndviRanking(ee, cotton, eeRegion, season),
      ndviOf: (geometry, season) => ndviOf(ee, geometry, season),
      vectors: () => vectorPatches(ee, cotton, eeRegion, { scale, minAreaHa, maxPolygons }),
    },
  };
}

/** Hectares of predicted cotton. Takes minutes in a large district, so it never blocks the map. */
async function totalArea(ee, cotton, region, scale) {
  const out = await evaluate(
    ee.Image.pixelArea().updateMask(cotton).reduceRegion({
      reducer: ee.Reducer.sum(),
      geometry: region,
      scale,
      maxPixels: 1e11,
      bestEffort: true,
      tileScale: 4,
    })
  );
  return (out?.area || 0) / 10000;
}

/**
 * Outline the predicted cotton field under a point, or null when the point is
 * not predicted cotton. Neighbouring cotton fields touch in the class map, so
 * the seasonal composite is segmented and the segment under the click is used.
 */
async function fieldAt(ee, composite, cotton, lat, lon) {
  const point = ee.Geometry.Point([lon, lat]);
  const bands = composite
    .bandNames()
    .filter(ee.Filter.or(ee.Filter.stringEndsWith('item', '_ndvi'), ee.Filter.stringEndsWith('item', '_B8')));
  const segments = ee.Algorithms.Image.Segmentation.SNIC({
    image: composite.select(bands),
    size: 20,
    compactness: 0.1,
    connectivity: 4,
    neighborhoodSize: 80,
  }).select('clusters');

  const found = await evaluate(
    segments
      .updateMask(cotton)
      .reduceToVectors({
        geometry: point.buffer(700, 10),
        crs: UTM,
        scale: 10,
        geometryType: 'polygon',
        eightConnected: false,
        labelProperty: 'segment',
        maxPixels: 1e8,
      })
      .filterBounds(point)
      .map((f) => ee.Feature(f.geometry().simplify(8), { area_ha: f.geometry().area(1).divide(10000) }))
      .limit(1)
  );
  const feature = found?.features?.[0];
  if (!feature) return null;
  return {
    type: 'Feature',
    geometry: feature.geometry,
    properties: {
      area_ha: Math.round(feature.properties.area_ha * 10) / 10,
      ...centroidOf(feature.geometry),
      source: 'user_model',
    },
  };
}

/**
 * NDVI percentiles (1st to 99th) of all predicted cotton in the district, to
 * rank a single field against. Read at 100 m: finer scales do not finish in time.
 */
async function ndviRanking(ee, cotton, region, season) {
  const { image, window, inProgress } = ndviComposite(ee, region, season);
  if (!image) return { values: [], window: null, inProgress: false };
  const names = Array.from({ length: 99 }, (_, i) => `p${i + 1}`);
  const out = await evaluate(
    image.updateMask(cotton).reduceRegion({
      reducer: ee.Reducer.percentile(ee.List.sequence(1, 99), names),
      geometry: region,
      scale: 100,
      maxPixels: 1e10,
      tileScale: 4,
    })
  );
  return { values: names.map((n) => out[`ndvi_${n}`]), window, inProgress };
}

async function ndviOf(ee, geometry, season) {
  const region = ee.Geometry(geometry);
  const { image } = ndviComposite(ee, region, season);
  if (!image) return null;
  const out = await evaluate(
    image.reduceRegion({ reducer: ee.Reducer.mean(), geometry: region, scale: 10, maxPixels: 1e8 })
  );
  return out?.ndvi ?? null;
}

/** Contiguous cotton patches as GeoJSON, largest first. Only built for a download. */
async function vectorPatches(ee, cotton, region, { scale, minAreaHa, maxPolygons }) {
  const patches = cotton
    .reduceToVectors({
      geometry: region,
      scale,
      geometryType: 'polygon',
      eightConnected: false,
      labelProperty: 'cotton',
      maxPixels: 1e10,
      bestEffort: true,
      tileScale: 4,
    })
    .map((feature) => {
      const simplified = feature.geometry().simplify(scale);
      return ee.Feature(simplified, { area_ha: simplified.area(scale).divide(10000) });
    })
    .filter(ee.Filter.gte('area_ha', minAreaHa));
  const geojson = await evaluate(patches.sort('area_ha', false).limit(maxPolygons));
  return {
    type: 'FeatureCollection',
    features: (geojson?.features || []).map((f, index) => ({
      type: 'Feature',
      geometry: f.geometry,
      properties: { id: index + 1, area_ha: Math.round(f.properties.area_ha * 100) / 100 },
    })),
  };
}
