import { useEffect, useRef, useState } from 'react';
import { MapContainer, TileLayer, GeoJSON, CircleMarker, LayersControl, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';

const FIELD_FILL = '#1baf7a';
const FIELD_FILL_DARK = '#199e70';
const SELECTED_FILL = '#d97706';

const DISTRICT_FILL = '#3b82f6';
const DISTRICT_SELECTED_FILL = '#10b981';

/** Below this zoom a field is only a few pixels wide, so a dot stands in for it. */
const FIELD_OUTLINE_ZOOM = 11;

/** White line on a dark casing, so the outline reads on imagery and on the street map. */
const BOUNDARY_CASING = { color: '#0f172a', weight: 5.5, opacity: 0.75, fill: false };
const BOUNDARY_STYLE = { color: '#ffffff', weight: 2.5, fill: false };

/** The outlined field of the user's own model. */
const USER_FIELD_STYLE = { color: SELECTED_FILL, weight: 3, fillColor: SELECTED_FILL, fillOpacity: 0.35 };

function fieldStyle(feature, selectedId, isDark) {
  const selected = feature.properties.id === selectedId;
  return {
    color: selected ? SELECTED_FILL : isDark ? FIELD_FILL_DARK : FIELD_FILL,
    weight: selected ? 2.5 : 1,
    fillColor: selected ? SELECTED_FILL : isDark ? FIELD_FILL_DARK : FIELD_FILL,
    fillOpacity: selected ? 0.6 : 0.35,
  };
}

function districtStyle(feature, selectedDistrict) {
  const name = feature.properties.district_name || feature.properties.ADM2_NAME;
  const isSelected = selectedDistrict && selectedDistrict.toLowerCase() === name?.toLowerCase();
  return {
    color: isSelected ? DISTRICT_SELECTED_FILL : '#64748b',
    weight: isSelected ? 4 : 1.5,
    fillColor: DISTRICT_FILL,
    fillOpacity: isSelected ? 0 : 0.1,
    dashArray: isSelected ? '' : '3 3',
  };
}

/** Show the chosen district, or all of Sindh when none is chosen. */
function FitToBounds({ districts, selectedDistrict }) {
  const map = useMap();
  useEffect(() => {
    if (!districts) return;
    const match = districts.features.find((f) => f.properties.district_name === selectedDistrict);
    const bounds = L.geoJSON(match || districts).getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [20, 20] });
  }, [selectedDistrict, districts, map]);
  return null;
}

function ZoomTracker({ onZoomChange }) {
  useMapEvents({
    zoomend: (e) => {
      onZoomChange(e.target.getZoom());
    },
  });
  return null;
}

/** Bring a field that was picked from far out into view. */
function ZoomToField({ feature }) {
  const map = useMap();
  useEffect(() => {
    if (!feature || map.getZoom() >= FIELD_OUTLINE_ZOOM) return;
    const bounds = L.geoJSON(feature).getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { maxZoom: 14 });
  }, [feature, map]);
  return null;
}

export default function MapView({
  boundary,
  polygons,
  userTileUrl,
  userField,
  onPickUserField,
  districts,
  selectedDistrict,
  onSelectDistrict,
  selectedId,
  onSelectField,
  isDark,
  center = [26.05, 68.95],
  zoom = 7.5,
}) {
  const [currentZoom, setCurrentZoom] = useState(zoom);
  const districtLayerRef = useRef(null);
  const fieldLayerRef = useRef(null);

  const showOutlines = currentZoom >= FIELD_OUTLINE_ZOOM;
  const selectedFeature =
    selectedId === null
      ? null
      : polygons?.features.find((f) => f.properties.id === selectedId) || null;

  // Leaflet handlers are bound once per layer, so they read the current
  // selection from a ref instead of the value captured when they were bound.
  const pick = userTileUrl ? onPickUserField : null;
  const current = useRef({ selectedDistrict, selectedId, isDark, pick });
  useEffect(() => {
    current.current = { selectedDistrict, selectedId, isDark, pick };
  }, [selectedDistrict, selectedId, isDark, pick]);

  useEffect(() => {
    const layer = districtLayerRef.current;
    if (!layer) return;
    layer.eachLayer((sub) => {
      sub.setStyle(districtStyle(sub.feature, selectedDistrict));
    });
  }, [selectedDistrict]);

  useEffect(() => {
    const layer = fieldLayerRef.current;
    if (!layer) return;
    layer.eachLayer((sub) => {
      sub.setStyle(fieldStyle(sub.feature, selectedId, isDark));
      if (sub.feature.properties.id === selectedId) sub.bringToFront();
    });
  }, [selectedId, isDark]);

  return (
    <MapContainer center={center} zoom={zoom} className="map-container" zoomControl={false}>
      <ZoomTracker onZoomChange={setCurrentZoom} />
      <LayersControl position="topright">
        <LayersControl.BaseLayer checked name="Satellite">
          <TileLayer
            attribution="Tiles &copy; Esri"
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          />
        </LayersControl.BaseLayer>
        <LayersControl.BaseLayer name="Streets">
          <TileLayer
            attribution="&copy; OpenStreetMap contributors"
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
        </LayersControl.BaseLayer>
      </LayersControl>

      <FitToBounds districts={districts} selectedDistrict={selectedDistrict} />

      <ZoomToField feature={userField || selectedFeature} />

      {boundary && <GeoJSON data={boundary} style={BOUNDARY_CASING} interactive={false} />}
      {boundary && <GeoJSON data={boundary} style={BOUNDARY_STYLE} interactive={false} />}

      {/* Sindh Districts Boundaries */}
      {districts && (
        <GeoJSON
          ref={districtLayerRef}
          data={districts}
          style={(feature) => districtStyle(feature, selectedDistrict)}
          onEachFeature={(feature, layer) => {
            const name = feature.properties.district_name || feature.properties.ADM2_NAME;
            const cropland = feature.properties.total_agri_area_ha;
            const cotton2023 = feature.properties.cotton_area_ha_2023;
            const ha = (v) => (v == null ? 'N/A' : `${Math.round(v).toLocaleString()} ha`);

            layer.bindTooltip(
              `<div class="district-tooltip">
                <strong>${name} District</strong><br/>
                <span class="tooltip-sub">Cropland: ${ha(cropland)}</span><br/>
                <span class="tooltip-sub">Mapped cotton (2023): ${ha(cotton2023)}</span>
              </div>`,
              { sticky: true, opacity: 0.95 }
            );

            layer.on({
              click: (e) => {
                const { selectedDistrict: active, pick: pickField } = current.current;
                if (name !== active) onSelectDistrict?.(name);
                else if (pickField) pickField(e.latlng.lat, e.latlng.lng);
              },
              // Over the district in use the tooltip would only cover its fields.
              tooltipopen: () => {
                if (current.current.selectedDistrict === name) layer.closeTooltip();
              },
              mouseover: (e) => {
                if (current.current.selectedDistrict === name) return;
                e.target.setStyle({ fillOpacity: 0.35, weight: 2.5 });
              },
              mouseout: (e) => {
                e.target.setStyle(districtStyle(feature, current.current.selectedDistrict));
              },
            });
          }}
        />
      )}

      {/* The user's own model: the whole result as a tile layer, plus the one
          field that was outlined by a click. */}
      {userTileUrl && <TileLayer key={userTileUrl} url={userTileUrl} opacity={0.65} zIndex={5} />}
      {userField && (
        <GeoJSON key={userField.properties.id} data={userField} style={USER_FIELD_STYLE} interactive={false} />
      )}

      {/* Sample fields: dots from far out, outlines from close up. Hidden while the
          user's own model is shown, so a click has one meaning. */}
      {!showOutlines &&
        !userTileUrl &&
        polygons?.features.map((f) => (
          <CircleMarker
            key={f.properties.id}
            center={[f.properties.centroid_lat, f.properties.centroid_lon]}
            radius={6}
            pathOptions={{ color: '#ffffff', weight: 1.5, fillColor: FIELD_FILL, fillOpacity: 0.95 }}
            eventHandlers={{
              click: (e) => {
                L.DomEvent.stopPropagation(e);
                if (onSelectField) onSelectField(f.properties.id);
              },
            }}
          />
        ))}
      {showOutlines && !userTileUrl && polygons && (
        <GeoJSON
          key={`fields-${polygons.features[0]?.properties.district || 'none'}`}
          ref={fieldLayerRef}
          data={polygons}
          style={(feature) => fieldStyle(feature, selectedId, isDark)}
          onEachFeature={(feature, layer) => {
            layer.on('click', (e) => {
              L.DomEvent.stopPropagation(e);
              if (onSelectField) onSelectField(feature.properties.id);
            });
            layer.on('mouseover', () => {
              if (feature.properties.id !== current.current.selectedId) {
                layer.setStyle({ fillOpacity: 0.55 });
              }
            });
            layer.on('mouseout', () => {
              const { selectedId: id, isDark: dark } = current.current;
              if (feature.properties.id !== id) {
                layer.setStyle(fieldStyle(feature, id, dark));
              }
            });
          }}
        />
      )}
    </MapContainer>
  );
}
