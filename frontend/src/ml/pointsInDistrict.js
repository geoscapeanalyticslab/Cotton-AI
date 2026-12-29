/** Which district do the uploaded points fall in? Pure geometry, no Earth Engine. */

function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function isPointInFeature(point, feature) {
  const geometry = feature?.geometry;
  if (!geometry) return false;
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return polygons.some(
    ([outer, ...holes]) =>
      inRing(point.lon, point.lat, outer) && !holes.some((hole) => inRing(point.lon, point.lat, hole))
  );
}

/**
 * Compare the points with the selected district.
 * @returns {{inside: Array, outside: number, bestDistrict: string|null}}
 *   bestDistrict is the district holding most points, or null if none does.
 */
export function locatePoints(points, selectedFeature, districts) {
  const inside = points.filter((p) => isPointInFeature(p, selectedFeature));
  let bestDistrict = null;
  if (inside.length < points.length) {
    let best = 0;
    for (const feature of districts?.features || []) {
      const count = points.filter((p) => isPointInFeature(p, feature)).length;
      if (count > best) {
        best = count;
        bestDistrict = feature.properties.district_name;
      }
    }
  }
  return { inside, outside: points.length - inside.length, bestDistrict };
}
