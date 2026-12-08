/**
 * Cotton presence mapping from user-supplied training points.
 *
 * The user uploads a CSV of GPS points that are all cotton — this is not a
 * land-cover classification, so there is no second class in the file. A
 * classifier still needs something to contrast against, so Earth Engine
 * samples its own background points from the district's cropland, away from
 * the user's points. Then:
 *
 *   1. a three-window Sentinel-2 phenology composite is built for the season
 *   2. a random forest is trained on cotton points + sampled background
 *   3. held-out cotton points give the recall; held-out background completes
 *      the error matrix
 *   4. the classified image is masked to cropland and vectorised into polygons
 *
 * Because the negatives are sampled rather than visited, the overall accuracy
 * measures separation from background, not from verified non-cotton ground.
 * The caller is expected to say so.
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
  /** Background points sampled per cotton point, and the bounds on that. */
  backgroundRatio: 3,
  minBackground: 60,
  maxBackground: 1200,
  /** Metres around a cotton point where background is not sampled. */
  exclusionM: 300,
};

/** How many background points a given number of cotton points earns. */
export function backgroundCountFor(cottonCount) {
  return Math.min(
    DEFAULTS.maxBackground,
    Math.max(DEFAULTS.minBackground, Math.round(cottonCount * DEFAULTS.backgroundRatio))
  );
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
    points.map((p) => ee.Feature(ee.Geometry.Point([p.lon, p.lat]), { class: 1, pid: p.id }))
  );
}

/**
 * Sample background ("not cotton") points inside the district.
 *
 * Drawn from the cropland domain so the contrast is cotton against other
 * farmland rather than cotton against desert, and kept at least `exclusionM`
 * from every cotton point the user supplied so a background point is unlikely
 * to land in a cotton field that simply was not visited.
 */
function sampleBackground(ee, { eeRegion, domain, allCottonFc, count, scale, seed, exclusionM }) {
  // distance() is masked beyond the search radius, so unmask(0)+gt(0) gives a
  // 1 inside the exclusion buffer and 0 outside it.
  const nearCotton = allCottonFc.distance(exclusionM).unmask(-1).gte(0);
  const eligible = domain.updateMask(nearCotton.not()).rename('bg').selfMask();

  return eligible
    .sample({
      region: eeRegion,
      scale,
      numPixels: count,
      seed,
      geometries: true,
      tileScale: 4,
      dropNulls: true,
    })
    .map((f) => f.set('class', 0))
    .randomColumn('rnd', seed);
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
 * @param {Array}  options.train          training cotton points [{lat, lon}]
 * @param {Array}  options.test           held-out cotton points
 * @param {number} [options.trainFraction] same fraction, applied to background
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
  trainFraction = DEFAULTS.trainFraction,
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
    throw new Error('The train/test split produced an empty set — add more cotton points.');
  }

  const eeRegion = toEeGeometry(ee, region);
  report('Building the Sentinel-2 seasonal composite…');
  const { image, windows, truncated } = buildComposite(ee, eeRegion, year);
  const inputBands = bandNamesFor().filter((name) =>
    windows.some((w) => name.startsWith(`${w.key}_`))
  );

  const cottonTrainFc = pointsToFeatureCollection(ee, train);
  const cottonTestFc = pointsToFeatureCollection(ee, test);
  const allCottonFc = pointsToFeatureCollection(ee, [...train, ...test]);

  // The user's file is cotton only, so the contrast class is drawn here.
  const cropland = ee.ImageCollection(WORLDCOVER).first().select('Map').eq(CROPLAND_CLASS);
  const domain = croplandMask ? cropland : ee.Image(1).clip(eeRegion);
  const backgroundCount = backgroundCountFor(train.length + test.length);

  report('Sampling background points across the district…');
  const background = sampleBackground(ee, {
    eeRegion,
    domain,
    allCottonFc,
    count: backgroundCount,
    scale,
    seed,
    exclusionM: DEFAULTS.exclusionM,
  });
  // Split the background the same way as the cotton points, so the held-out
  // half is never seen in training either.
  const bgTrain = background.filter(ee.Filter.lt('rnd', trainFraction));
  const bgTest = background.filter(ee.Filter.gte('rnd', trainFraction));

  const trainFc = cottonTrainFc.merge(bgTrain);
  const testFc = cottonTestFc.merge(bgTest);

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
  const cottonTest = validated.filter(ee.Filter.eq('class', 1));

  const metricsRaw = await evaluate(
    ee.Dictionary({
      trainUsed: trainSamples.size(),
      testUsed: testSamples.size(),
      cottonTrainUsed: trainSamples.filter(ee.Filter.eq('class', 1)).size(),
      cottonTestUsed: cottonTest.size(),
      backgroundUsed: trainSamples.filter(ee.Filter.eq('class', 0)).size(),
      // Share of the user's held-out cotton points the model finds again.
      cottonRecall: ee.Algorithms.If(
        cottonTest.size().gt(0),
        cottonTest.aggregate_mean('classification'),
        null
      ),
      matrix: matrix.array(),
      accuracy: matrix.accuracy(),
      kappa: matrix.kappa(),
      producers: matrix.producersAccuracy().toList().flatten(),
      consumers: matrix.consumersAccuracy().toList().flatten(),
      importance: ee.Dictionary(classifier.explain()).get('importance'),
    })
  );

  if (!metricsRaw.cottonTrainUsed) {
    throw new Error(
      `No Sentinel-2 pixels were found at any of your cotton points for ${year}. Check that the coordinates are inside ${regionLabel}, and that latitude and longitude are not swapped.`
    );
  }
  if (!metricsRaw.backgroundUsed) {
    throw new Error(
      `No background points could be sampled inside ${regionLabel}. Try turning the cropland-only option off, or pick a district with mapped cropland.`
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

  if (croplandMask) cotton = cotton.updateMask(cropland);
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
      cottonRecall: metricsRaw.cottonRecall ?? null,
      trainUsed: metricsRaw.trainUsed || 0,
      testUsed: metricsRaw.testUsed || 0,
      cottonTrainUsed: metricsRaw.cottonTrainUsed || 0,
      cottonTestUsed: metricsRaw.cottonTestUsed || 0,
      backgroundUsed: metricsRaw.backgroundUsed || 0,
      backgroundRequested: backgroundCount,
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
