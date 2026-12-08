/**
 * Supervised cotton classification from user-supplied training points.
 *
 * The user uploads a CSV of GPS points labelled cotton (1) / not cotton (0).
 * Those points are split into a training and a test set in the browser, then:
 *
 *   1. a three-window Sentinel-2 phenology composite is built for the season
 *   2. a random forest is trained on the training points
 *   3. the held-out test points give an honest accuracy / kappa / error matrix
 *   4. the classified image is masked to cropland and vectorised into polygons
 *
 * Everything runs in Earth Engine under the user's own signed-in account, via
 * the same token flow the climate and NDVI queries already use. Nothing is
 * exported to an Earth Engine asset and nothing is written to any server.
 */
import { getEE } from './auth';
import { evaluate, nextFrame } from './evaluate';

const CS_BAND = 'cs_cdf';
const CLEAR_THRESHOLD = 0.6;

/** ESA WorldCover v200, class 40 = cropland — the same mask the site's stats use. */
const WORLDCOVER = 'ESA/WorldCover/v200';
const CROPLAND_CLASS = 40;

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

/** ee.Geometry from a GeoJSON geometry or Feature. */
function toEeGeometry(ee, geojson) {
  if (!geojson) throw new Error('No region supplied for the classification.');
  const geometry = geojson.type === 'Feature' ? geojson.geometry : geojson;
  return ee.Geometry(geometry, null, false);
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
 * @param {number} [options.numTrees]
 * @param {number} [options.seed]
 * @param {number} [options.scale]        metres; classification + vectorising scale
 * @param {number} [options.minAreaHa]    drop predicted patches smaller than this
 * @param {number} [options.maxPolygons]
 * @param {boolean}[options.croplandMask] restrict output to ESA WorldCover cropland
 * @param {(msg: string) => void} [options.onProgress]
 * @returns {Promise<object>} metrics + GeoJSON FeatureCollection of cotton polygons
 */
export async function runCottonClassification({
  region,
  regionLabel = 'the selected district',
  year,
  train,
  test,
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

  if (!train?.length || !test?.length) {
    throw new Error('The train/test split produced an empty set — add more points.');
  }

  const eeRegion = toEeGeometry(ee, region);
  report('Building the Sentinel-2 seasonal composite…');
  const { image, windows, truncated } = buildComposite(ee, eeRegion, year);
  const inputBands = bandNamesFor().filter((name) =>
    windows.some((w) => name.startsWith(`${w.key}_`))
  );

  const trainFc = pointsToFeatureCollection(ee, train);
  const testFc = pointsToFeatureCollection(ee, test);

  // Sampling runs against the composite before any cropland mask, so a point
  // that WorldCover calls "not cropland" still trains the model; the cropland
  // mask is applied to the prediction instead.
  const sampleOptions = { properties: ['class'], scale, tileScale: 4, geometries: false };
  const trainSamples = image.sampleRegions({ collection: trainFc, ...sampleOptions });
  const testSamples = image.sampleRegions({ collection: testFc, ...sampleOptions });

  const classifier = ee.Classifier.smileRandomForest({
    numberOfTrees: numTrees,
    seed,
  }).train({
    features: trainSamples,
    classProperty: 'class',
    inputProperties: inputBands,
  });

  report('Training the random forest and scoring the held-out points…');
  await nextFrame();

  const validated = testSamples.classify(classifier);
  const matrix = validated.errorMatrix('class', 'classification');

  const metricsRaw = await evaluate(
    ee.Dictionary({
      trainUsed: trainSamples.size(),
      testUsed: testSamples.size(),
      matrix: matrix.array(),
      accuracy: matrix.accuracy(),
      kappa: matrix.kappa(),
      producers: matrix.producersAccuracy().toList().flatten(),
      consumers: matrix.consumersAccuracy().toList().flatten(),
      importance: ee.Dictionary(classifier.explain()).get('importance'),
    })
  );

  if (!metricsRaw.trainUsed) {
    throw new Error(
      `No Sentinel-2 pixels were found at any training point for ${year}. Check that the coordinates are inside ${regionLabel}, and that latitude and longitude are not swapped.`
    );
  }

  // ── Prediction ────────────────────────────────────────────────────────
  report('Classifying the district…');
  await nextFrame();

  // 3x3 majority filter: removes isolated single-pixel speckle without eroding
  // real field boundaries at this scale.
  const cotton0 = image.classify(classifier).eq(1);
  let cotton = cotton0
    .reduceNeighborhood({ reducer: ee.Reducer.mode(), kernel: ee.Kernel.square(1) })
    .rename('cotton');

  if (croplandMask) {
    const cropland = ee.ImageCollection(WORLDCOVER).first().select('Map').eq(CROPLAND_CLASS);
    cotton = cotton.updateMask(cropland);
  }
  cotton = cotton.updateMask(cotton).clip(eeRegion);

  const areaInfo = await evaluate(
    ee.Image.pixelArea()
      .updateMask(cotton)
      .reduceRegion({
        reducer: ee.Reducer.sum(),
        geometry: eeRegion,
        scale,
        maxPixels: 1e11,
        bestEffort: true,
        tileScale: 4,
      })
  );
  const totalAreaHa = (areaInfo?.area || 0) / 10000;

  report('Tracing field boundaries…');
  await nextFrame();

  const vectors = cotton
    .reduceToVectors({
      geometry: eeRegion,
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

  const keptCount = await evaluate(vectors.size());
  const ordered = vectors.sort('area_ha', false).limit(maxPolygons);
  const geojson = await evaluate(ordered);

  // Stamp a stable id on each polygon so the map layer can key off it.
  const features = (geojson?.features || []).map((f, index) => ({
    type: 'Feature',
    geometry: f.geometry,
    properties: {
      id: index,
      area_ha: Math.round((f.properties?.area_ha || 0) * 100) / 100,
      source: 'user_model',
    },
  }));

  const matrixArray = metricsRaw.matrix || [];
  const accuracy = metricsRaw.accuracy ?? null;

  return {
    geojson: { type: 'FeatureCollection', features },
    metrics: {
      accuracy,
      kappa: metricsRaw.kappa ?? null,
      matrix: matrixArray,
      producers: metricsRaw.producers || [],
      consumers: metricsRaw.consumers || [],
      importance: metricsRaw.importance || null,
      trainUsed: metricsRaw.trainUsed || 0,
      testUsed: metricsRaw.testUsed || 0,
      trainRequested: train.length,
      testRequested: test.length,
    },
    prediction: {
      polygonCount: features.length,
      polygonsFound: keptCount,
      truncated: keptCount > features.length,
      totalAreaHa,
      scale,
      minAreaHa,
      croplandMask,
      year,
      regionLabel,
      windows,
      seasonIncomplete: truncated,
    },
  };
}
