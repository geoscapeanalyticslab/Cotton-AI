/**
 * CottonAI - sample cotton fields for the app, 2023 (step 2 of 2).
 *
 * Reads the province-wide cluster map from step 1, keeps cluster 13 (cotton),
 * drops connected patches smaller than six 30 m pixels, vectorizes the rest and
 * draws a random sample of up to 60 patches of 3-50 ha per district. The upper
 * limit removes merged blocks that are clearly not single fields.
 */
var clusters = ee.Image('projects/ee-adeelgeog/assets/CottonAI_clusters_Sindh_2023');
var COTTON = 13, PER_DISTRICT = 60, SEED = 42;

var districts = ee.FeatureCollection('FAO/GAUL/2015/level2')
  .filter(ee.Filter.eq('ADM0_NAME', 'Pakistan'))
  .filter(ee.Filter.stringContains('ADM1_NAME', 'Sind'));

var cotton = clusters.eq(COTTON).selfMask();
var clean = cotton.updateMask(cotton.connectedPixelCount(100, true).gte(6));

var fields = districts.map(function (d) {
  // Thatta's delta coastline times out at full detail; 100 m is enough here.
  var region = ee.Geometry(ee.Algorithms.If(
    ee.String(d.get('ADM2_NAME')).equals('Thatta District'),
    d.geometry().simplify(100), d.geometry()));
  var patches = clean.reduceToVectors({
    geometry: region, scale: 30, geometryType: 'polygon',
    eightConnected: false, maxPixels: 1e10, tileScale: 8
  }).map(function (f) {
    return ee.Feature(f.geometry().simplify(15), {
      area_ha: f.geometry().area(1).divide(10000),
      ADM2_NAME: d.get('ADM2_NAME')
    });
  }).filter(ee.Filter.and(ee.Filter.gte('area_ha', 3), ee.Filter.lte('area_ha', 50)));
  return patches.randomColumn('rnd', SEED).sort('rnd').limit(PER_DISTRICT);
}).flatten();

Export.table.toAsset({
  collection: fields,
  description: 'CottonAI_sample_fields_2023',
  assetId: 'projects/ee-adeelgeog/assets/CottonAI_sample_fields_2023'
});
