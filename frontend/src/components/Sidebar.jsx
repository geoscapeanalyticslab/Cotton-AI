import { useEffect, useState } from 'react';
import StatCard from './StatCard';

const EARLIEST_YEAR = 2018;
const CURRENT_YEAR = 2026;
/** The only season with a cotton map; other years have live climate/NDVI only. */
const MAPPED_YEAR = 2023;
const YEARS = Array.from({ length: CURRENT_YEAR - EARLIEST_YEAR + 1 }, (_, i) => CURRENT_YEAR - i);

const SOURCE_ERA5 = 'ECMWF ERA5-Land Daily Aggregated';
const SOURCE_CHIRPS = 'UCSB-CHG CHIRPS Daily';
const SOURCE_MODIS = 'MODIS MOD11A2 v061 (1km composite)';

function fmt(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  return Number(v.toFixed(digits));
}

function formatCoord(lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return null;
  const latDir = lat >= 0 ? 'N' : 'S';
  const lonDir = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}°${latDir}, ${Math.abs(lon).toFixed(4)}°${lonDir}`;
}

export default function Sidebar({
  selected,
  selectedDistrict,
  districtStats,
  stats,
  loading,
  error,
  year,
  onYearChange,
  onBack,
  onSignIn,
  eeAuthenticated,
  hasOwnModel,
}) {
  const [rainfallSource, setRainfallSource] = useState('chirps');

  useEffect(() => {
    setRainfallSource('chirps');
  }, [stats]);

  // Mode 1: A specific cotton field polygon is selected
  if (selected) {
    return (
      <aside className="sidebar">
        <div className="sidebar-header">
          <div>
            <button type="button" className="back-link" onClick={onBack}>
              &larr; {selected.district} overview
            </button>
            <div className="sidebar-eyebrow">
              {selected.source === 'user_model' ? 'Field from your model' : `Cotton Field #${selected.id}`}
            </div>
            <h2>{selected.district} District</h2>
            <div className="sidebar-meta">
              {selected.area_ha?.toLocaleString()} ha &middot;{' '}
              {selected.source === 'user_model'
                ? `cotton by ${selected.model_name}, ${selected.model_year} (approximate outline)`
                : 'mapped as cotton in 2023'}
            </div>
            {formatCoord(selected.centroid_lat, selected.centroid_lon) && (
              <div className="sidebar-meta sidebar-coord tabular">
                {formatCoord(selected.centroid_lat, selected.centroid_lon)}
              </div>
            )}
          </div>
          <label className="year-select">
            Season
            <select value={year} onChange={(e) => onYearChange(Number(e.target.value))}>
              {YEARS.map((y) => (
                <option key={y} value={y}>
                  Apr&ndash;Nov {y}
                </option>
              ))}
            </select>
          </label>
        </div>

        {loading && (
          <div className="sidebar-status">
            <div className="spinner" />
            Querying Earth Engine for real climate data&hellip;
          </div>
        )}

        {error && !loading && <div className="sidebar-status sidebar-error">{error}</div>}

        {stats?.no_data && !loading && !error && (
          <div className="sidebar-hint-box">
            {eeAuthenticated ? (
              'No climate data are available for this field and season.'
            ) : (
              <>
                Climate and NDVI are computed live in your Earth Engine project.{' '}
                <button type="button" className="link-btn" onClick={onSignIn}>Sign in with Google (GEE)</button>
              </>
            )}
          </div>
        )}

        {stats && !loading && !error && !stats.no_data && (
          <>
            <section className="stat-grid">
              <StatCard
                label="Mean air temperature"
                value={fmt(stats.temperature.mean_c)}
                unit="°C"
                accent="var(--series-temp)"
                source={SOURCE_ERA5}
              />
              <StatCard
                label="Max air temperature"
                value={fmt(stats.temperature.max_c)}
                unit="°C"
                accent="var(--status-critical)"
                source={SOURCE_ERA5}
              />
              <StatCard
                label="Min air temperature"
                value={fmt(stats.temperature.min_c)}
                unit="°C"
                accent="var(--series-temp-night)"
                source={SOURCE_ERA5}
              />
              <StatCard
                label="Relative humidity"
                value={fmt(stats.relative_humidity_pct)}
                unit="%"
                accent="var(--color-secondary)"
                sub="Derived (Magnus-Tetens) from mean air & dewpoint temp"
                source={SOURCE_ERA5}
              />
              <StatCard
                label="Total rainfall"
                value={
                  rainfallSource === 'era5'
                    ? fmt(stats.rainfall.era5_total_mm, 0)
                    : fmt(stats.rainfall.chirps_total_mm, 0)
                }
                unit="mm"
                accent="var(--series-rain)"
                sources={[
                  { key: 'chirps', label: 'CHIRPS', value: fmt(stats.rainfall.chirps_total_mm, 0), unit: 'mm' },
                  { key: 'era5', label: 'ERA5-Land', value: fmt(stats.rainfall.era5_total_mm, 0), unit: 'mm' },
                ]}
                activeSource={rainfallSource}
                onSourceChange={setRainfallSource}
              />
              <StatCard
                label="LST — day"
                value={fmt(stats.lst.day_mean_c)}
                unit="°C"
                accent="var(--series-lst-day)"
                sub={`Peak ${fmt(stats.lst.day_max_c)}°C`}
                source={SOURCE_MODIS}
              />
              <StatCard
                label="LST — night"
                value={fmt(stats.lst.night_mean_c)}
                unit="°C"
                accent="var(--series-lst-night)"
                source={SOURCE_MODIS}
              />
            </section>

            <footer className="sidebar-footer">
              <div className="source-tag"><strong>Sources:</strong> Real GEE Sentinel-2 &middot; ERA5-Land &middot; CHIRPS &middot; MODIS</div>
              <div className="data-notice-box">
                ℹ️ <strong>Data Notice:</strong> Climate stats are directly computed live from GEE satellite sensors.
              </div>
            </footer>
          </>
        )}
      </aside>
    );
  }

  // Mode 2: A District is selected
  const activeYearData = districtStats?.years?.find((y) => y.year === year);
  const isMapped = activeYearData?.status === 'mapped';

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div>
          <div className="sidebar-eyebrow">{selectedDistrict ? <>District Level &middot; Sindh</> : 'Province Level'}</div>
          <h2>{selectedDistrict ? `${selectedDistrict} District` : 'Sindh Province'}</h2>
          <div className="sidebar-meta">
            {districtStats?.total_agri_area_ha?.toLocaleString()} ha cropland total
          </div>
        </div>
        <label className="year-select">
          Season
          <select value={year} onChange={(e) => onYearChange(Number(e.target.value))}>
            {YEARS.map((y) => (
              <option key={y} value={y}>
                {y} {y === 2022 ? '(Floods)' : y === MAPPED_YEAR ? '(Mapped)' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      <section className="stat-grid">
        <StatCard
          label="Cropland"
          value={districtStats?.total_agri_area_ha?.toLocaleString()}
          unit="ha"
          accent="#3b82f6"
          source="ESA WorldCover v200 (Class 40)"
        />
        <StatCard
          label={`Mapped Cotton Area (${year})`}
          value={activeYearData?.cotton_area_ha?.toLocaleString()}
          unit="ha"
          accent="var(--color-primary)"
          sub={isMapped ? `${activeYearData.cotton_pct}% of cropland` : `Not mapped. Select ${MAPPED_YEAR} to see the cotton map.`}
          source="AlphaEarth embeddings, province-wide k-means"
        />
        <StatCard
          label="Official Cotton Area (2023–24)"
          value={districtStats?.official_2023_24?.area_ha?.toLocaleString()}
          unit="ha"
          accent="#d97706"
          sub={districtStats?.official_2023_24?.note}
          source="MNFSR, Crops Area & Production (District Wise) 2024–25"
        />
        <StatCard
          label="Sample Fields on Map (2023)"
          value={districtStats?.sample_fields?.toLocaleString()}
          unit="fields"
          accent="#1baf7a"
          sub="Random sample of mapped patches of 3–50 ha"
          source="Vectorized 2023 cotton map"
        />
      </section>

      <div className="sidebar-hint-box">
        {!selectedDistrict ? (
          <>💡 <strong>Choose a district</strong> from the list at the top, or click one on the map, to see its cotton fields.</>
        ) : hasOwnModel ? (
          <>💡 <strong>Click a purple field</strong> on the map for its climate and NDVI in any season.</>
        ) : districtStats?.sample_fields ? (
          <>💡 <strong>Click a field</strong> on the map for its climate and NDVI in any season.</>
        ) : (
          <>💡 No cotton fields were mapped here in 2023. You can still train a model with your own points.</>
        )}
      </div>

      <footer className="sidebar-footer">
        <div className="source-tag">
          <strong>Data Sources:</strong> FAO GAUL 2015 &middot; ESA WorldCover &middot; GEE AlphaEarth &middot; MNFSR
        </div>
        <div className="data-notice-box warning-notice">
          ⚠️ <strong>Transparency Notice:</strong> Cotton was mapped for 2023 only, without field data. Across 17 district units the map agrees with official areas at r = 0.90, but it underestimates cotton in lower Sindh (Mirpur Khas, Umerkot, Badin) and overestimates it in Naushahro Feroze and Sukkur. Treat single-district areas as estimates.
        </div>
      </footer>
    </aside>
  );
}
