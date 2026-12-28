/**
 * CottonAI - province-wide AEF clusters for Sindh, 2023 (step 1 of 2).
 *
 * One k-means model (k = 20) is trained once for the whole province, so a
 * cluster number means the same thing in every district. Cluster 13 is the one
 * selected by the phenology rule and is the cotton class in the app and paper.
 *
 * sample() is asked for 20,000 points over the province; points that fall
 * outside WorldCover cropland are masked and dropped, which leaves 7,282
 * cropland pixels for training.
 *
 * Run, then start the export from the Tasks tab.
 */
var ASSET = 'projects/ee-adeelgeog/assets/CottonAI_clusters_Sindh_2023';

var sindh = ee.FeatureCollection('FAO/GAUL/2015/level2')
  .filter(ee.Filter.eq('ADM0_NAME', 'Pakistan'))
  .filter(ee.Filter.stringContains('ADM1_NAME', 'Sind'))
  .geometry();

var cropland = ee.ImageCollection('ESA/WorldCover/v200').first().eq(40);
var embeddings = ee.ImageCollection('GOOGLE/SATELLITE_EMBEDDING/V1/ANNUAL')
  .filterDate('2023-01-01', '2024-01-01')
  .filterBounds(sindh)
  .mosaic()
  .updateMask(cropland);

var training = embeddings.sample({
  region: sindh, scale: 30, numPixels: 20000, seed: 42,
  geometries: false, tileScale: 16
});
print('Cropland pixels used for training:', training.size());

var clusters = embeddings
  .cluster(ee.Clusterer.wekaKMeans({nClusters: 20, seed: 42}).train(training))
  .rename('cluster').toByte().clip(sindh);

Export.image.toAsset({
  image: clusters,
  description: 'CottonAI_clusters_Sindh_2023',
  assetId: ASSET,
  region: sindh.bounds(),
  scale: 30,
  crs: 'EPSG:4326',
  maxPixels: 1e10,
  pyramidingPolicy: {'.default': 'mode'}
});
