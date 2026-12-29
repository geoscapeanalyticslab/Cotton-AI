import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import DistrictPicker from './components/DistrictPicker';
import MapView from './components/MapView';
import Sidebar from './components/Sidebar';
import ChartsPanel from './components/ChartsPanel';
import YieldPanel from './components/YieldPanel';
import ProjectDialog from './components/ProjectDialog';
import TrainModelModal from './components/TrainModelModal';
import {
  fetchFields,
  fetchFieldPoints,
  fetchDistricts,
  fetchBoundary,
  fetchAllDistrictStats,
  fetchDistrictStats,
  fetchStats,
  fetchYield,
  fetchSindhYieldHistory,
  setFieldPointsRef,
  setUserModel,
  addUserField,
  clearLiveCaches,
  setLiveErrorHandler,
  setLiveProgressHandler,
} from './api';
import { signIn, signOut, getSavedProject, preloadEarthEngine } from './ee/auth';
import './dashboard.css';

const SINDH_CENTER = [26.05, 68.95];

/** Karachi has one official figure for all its units, so it is added here. */
const KARACHI_OFFICIAL_HA = 740;

/** Same shape as one district's stats, summed over the province. */
function provinceStatsFrom(all) {
  if (!all) return null;
  const list = Object.values(all);
  const sum = (pick) => list.reduce((total, d) => total + (pick(d) || 0), 0);
  const cropland = Math.round(sum((d) => d.total_agri_area_ha));
  return {
    total_agri_area_ha: cropland,
    sample_fields: sum((d) => d.sample_fields),
    official_2023_24: { area_ha: sum((d) => d.official_2023_24?.area_ha) + KARACHI_OFFICIAL_HA, note: null },
    years: (list[0]?.years || []).map(({ year, status }) => {
      if (status !== 'mapped') return { year, status, cotton_area_ha: null, cotton_pct: null };
      const area = sum((d) => d.years.find((y) => y.year === year)?.cotton_area_ha);
      return { year, status, cotton_area_ha: area, cotton_pct: Math.round((1000 * area) / cropland) / 10 };
    }),
  };
}

function getInitialTheme() {
  const stored = localStorage.getItem('theme');
  if (stored === 'light' || stored === 'dark') return stored;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export default function App() {
  const [theme, setTheme] = useState(getInitialTheme);
  const [polygons, setPolygons] = useState(null);
  const [districts, setDistricts] = useState(null);
  const [boundary, setBoundary] = useState(null);
  const [allDistrictStats, setAllDistrictStats] = useState(null);
  const [loadError, setLoadError] = useState(null);

  const [selectedDistrict, setSelectedDistrict] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [year, setYear] = useState(2023);

  const [currentDistrictStats, setCurrentDistrictStats] = useState(null);

  const [stats, setStats] = useState(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState(null);

  const [yieldData, setYieldData] = useState(null);
  const [yieldLoading, setYieldLoading] = useState(false);
  const [yieldError, setYieldError] = useState(null);

  const [sindhHistory, setSindhHistory] = useState(null);
  const [sindhHistoryError, setSindhHistoryError] = useState(null);

  // "Train your own model"
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [userPrediction, setUserPrediction] = useState(null);
  const [userField, setUserField] = useState(null);
  const [pickStatus, setPickStatus] = useState(null); // { busy, message }
  const pickCount = useRef(0);

  const [eeAuthenticated, setEeAuthenticated] = useState(false);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [eeSigningIn, setEeSigningIn] = useState(false);
  const [eeError, setEeError] = useState(null);
  const [eeLiveError, setEeLiveError] = useState(null);
  const [eeLiveStatus, setEeLiveStatus] = useState(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
  }, [theme]);

  useEffect(() => {
    // Fetch the Google + Earth Engine scripts in the background so the
    // sign-in popup opens instantly when the user clicks the button.
    preloadEarthEngine();
  }, []);

  useEffect(() => {
    setLiveErrorHandler(setEeLiveError);
    setLiveProgressHandler(setEeLiveStatus);
    return () => {
      setLiveErrorHandler(null);
      setLiveProgressHandler(null);
    };
  }, []);

  useEffect(() => {
    fetchDistricts().then(setDistricts).catch(() => {});
    fetchBoundary().then(setBoundary).catch(() => {});
    fetchAllDistrictStats().then(setAllDistrictStats).catch(() => {});
    fetchSindhYieldHistory().then(setSindhHistory).catch((e) => setSindhHistoryError(e.message));
    fetchFieldPoints()
      .then(setFieldPointsRef)
      .catch(() => {});
  }, []);

  // Load only the selected district's field polygons (under 150 KB instead of
  // the 19 MB province-wide file), so the map is usable immediately.
  useEffect(() => {
    if (!selectedDistrict) {
      setPolygons(null);
      return undefined;
    }
    let cancelled = false;
    setPolygons(null);
    setLoadError(null);
    fetchFields(selectedDistrict)
      .then((data) => {
        if (!cancelled) setPolygons(data);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e.message);
      });
    return () => { cancelled = true; };
  }, [selectedDistrict]);

  // Fetch stats for active district
  useEffect(() => {
    if (!selectedDistrict) {
      setCurrentDistrictStats(null);
      return;
    }
    fetchDistrictStats(selectedDistrict)
      .then(setCurrentDistrictStats)
      .catch(() => setCurrentDistrictStats(null));
  }, [selectedDistrict]);

  // GeoJSON geometry of the active district, handed to Earth Engine as the
  // region to classify.
  const selectedDistrictFeature = useMemo(() => {
    if (!districts || !selectedDistrict) return null;
    return (
      districts.features.find((f) => {
        const name = f.properties.district_name || f.properties.ADM2_NAME;
        return name?.toLowerCase() === selectedDistrict.toLowerCase();
      }) || null
    );
  }, [districts, selectedDistrict]);

  // A prediction belongs to the district it was trained for; it is hidden (not
  // discarded) while the user looks at another one. Like the sample fields, its
  // patches keep their outline when another season's climate is viewed.
  const visiblePrediction = useMemo(() => {
    if (!userPrediction) return null;
    if (userPrediction.district !== selectedDistrict) return null;
    return userPrediction;
  }, [userPrediction, selectedDistrict]);

  const provinceStats = useMemo(() => provinceStatsFrom(allDistrictStats), [allDistrictStats]);

  const selectDistrict = useCallback((name) => {
    pickCount.current += 1; // drop a field lookup still under way
    setPickStatus(null);
    setSelectedDistrict(name);
    setSelectedId(null);
  }, []);

  const handlePrediction = useCallback((res) => {
    pickCount.current += 1;
    setPickStatus(null);
    setSelectedId(null);
    setUserField(null);
    setUserModel(res?.query, res?.prediction.year);
    setUserPrediction(res);
    if (!res) return;
    const setArea = (totalAreaHa) =>
      setUserPrediction((now) =>
        now?.tileUrl === res.tileUrl ? { ...now, prediction: { ...now.prediction, totalAreaHa } } : now
      );
    res.query.area().then(setArea).catch(() => setArea(null));
  }, []);

  // Outline the predicted field under a click and select it like any other.
  const handlePickUserField = useCallback(async (lat, lon) => {
    if (!visiblePrediction) return;
    pickCount.current += 1;
    const ticket = pickCount.current;
    setPickStatus({ busy: true, message: 'Outlining the field…' });
    try {
      const found = await visiblePrediction.query.fieldAt(lat, lon);
      if (ticket !== pickCount.current) return;
      if (!found) {
        setPickStatus({ busy: false, message: 'No cotton was predicted at that spot.' });
        return;
      }
      const feature = {
        ...found,
        properties: {
          ...found.properties,
          id: `u${ticket}`,
          district: visiblePrediction.district,
          model_name: visiblePrediction.prediction.modelName,
          model_year: visiblePrediction.prediction.year,
        },
      };
      addUserField(feature);
      setUserField(feature);
      setSelectedId(feature.properties.id);
      setPickStatus(null);
    } catch (err) {
      if (ticket === pickCount.current) {
        setPickStatus({ busy: false, message: `The field could not be outlined: ${err.message}` });
      }
    }
  }, [visiblePrediction]);

  const selectedFeature = useMemo(() => {
    if (selectedId === null) return null;
    if (userField?.properties.id === selectedId) return userField;
    return polygons?.features.find((f) => f.properties.id === selectedId) || null;
  }, [polygons, userField, selectedId]);

  // Re-fetch stats when EE auth state changes or year/field changes
  const statsDeps = `${selectedId}_${year}_${eeAuthenticated}`;
  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    setStatsLoading(true);
    setStatsError(null);
    fetchStats(selectedId, year)
      .then((data) => {
        if (!cancelled) setStats(data);
      })
      .catch((e) => {
        if (!cancelled) setStatsError(e.message);
      })
      .finally(() => {
        if (!cancelled) setStatsLoading(false);
      });
    return () => { cancelled = true; };
  }, [statsDeps]);

  const yieldDeps = `${selectedId}_${year}_${eeAuthenticated}`;
  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    setYieldLoading(true);
    setYieldError(null);
    fetchYield(selectedId, year)
      .then((data) => {
        if (!cancelled) setYieldData(data);
      })
      .catch((e) => {
        if (!cancelled) setYieldError(e.message);
      })
      .finally(() => {
        if (!cancelled) setYieldLoading(false);
      });
    return () => { cancelled = true; };
  }, [yieldDeps]);

  const handleSignIn = useCallback(() => {
    setEeError(null);
    setProjectDialogOpen(true);
  }, []);

  const handleProjectSubmit = useCallback(async (project) => {
    setEeSigningIn(true);
    setEeError(null);
    setEeLiveError(null);
    try {
      await signIn(project);
      setEeAuthenticated(true);
      setProjectDialogOpen(false);
      clearLiveCaches();
    } catch (err) {
      setEeError(err.message);
    } finally {
      setEeSigningIn(false);
    }
  }, []);

  const handleSignOut = useCallback(() => {
    signOut();
    setEeAuthenticated(false);
    setEeLiveError(null);
    setEeLiveStatus(null);
    clearLiveCaches();
  }, []);

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-title">
          <div className="brand-lockup">
            <img src="/Cotton-AI/cotton-icon-brown.png" alt="Cotton AI" className="brand-mark" width="32" height="32" />
            <h1>
              Cotton<span className="brand-ai">AI</span> <span className="brand-suffix">Sindh Dashboard</span>
            </h1>
          </div>
          <span className="app-subtitle">
            Sindh, Pakistan &middot; AlphaEarth cotton map (2023) with live climate and NDVI, 2018–2026
          </span>
        </div>
        <div className="app-header-actions">
          <label className="district-picker" htmlFor="district-select">
            District
            <DistrictPicker
              id="district-select"
              districts={districts}
              value={selectedDistrict}
              onChange={selectDistrict}
            />
          </label>
          {eeLiveStatus && (
            <span className="ee-live-status" title={eeLiveStatus}>
              <span className="ee-live-spinner" />
              {eeLiveStatus}
            </span>
          )}

          <button
            type="button"
            className="csv-upload-btn"
            onClick={() => setCsvModalOpen(true)}
          >
            Train your own model
            {userPrediction && <span className="csv-upload-badge" title="A model result is loaded" />}
          </button>

          {/* EE Auth Button */}
          {eeAuthenticated ? (
            <span className="ee-auth-status ee-authenticated" title={`Earth Engine project: ${getSavedProject()}`}>
              <span className="ee-auth-dot" /> EE Connected
              <button type="button" className="ee-signout-btn" onClick={handleSignOut}>Sign out</button>
            </span>
          ) : (
            <button
              type="button"
              className="ee-signin-btn"
              onClick={handleSignIn}
              disabled={eeSigningIn}
            >
              {eeSigningIn ? 'Connecting...' : 'Sign in with Google (GEE)'}
            </button>
          )}
          {eeLiveError && (
            <span className="ee-auth-error" title={eeLiveError}>{eeLiveError}</span>
          )}

          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label="Toggle color theme"
          >
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
        </div>
      </header>

      {/* Main Full-Height Layout */}
      <main className="app-main">
        <YieldPanel
          selected={selectedFeature ? selectedFeature.properties : null}
          selectedDistrict={selectedDistrict}
          districtStats={selectedDistrict ? currentDistrictStats : provinceStats}
          yieldData={yieldData}
          loading={yieldLoading}
          error={yieldError}
          sindhHistory={sindhHistory}
          sindhHistoryError={sindhHistoryError}
          year={year}
        />

        <div className="map-pane">
          {loadError && <div className="map-load-error">{loadError}</div>}
          <MapView
            polygons={polygons}
            userTileUrl={visiblePrediction?.tileUrl || null}
            userField={userField?.properties.id === selectedId ? userField : null}
            onPickUserField={handlePickUserField}
            districts={districts}
            selectedDistrict={selectedDistrict}
            boundary={boundary}
            onSelectDistrict={selectDistrict}
            selectedId={selectedId}
            onSelectField={setSelectedId}
            isDark={theme === 'dark'}
            center={SINDH_CENTER}
            zoom={7.5}
          />
          <div className="map-legend">
            <span className="legend-swatch legend-swatch-district" /> District
            {selectedDistrict && !visiblePrediction && (
              <>
                <span className="legend-swatch legend-swatch-field" style={{ marginLeft: 12 }} /> Sample cotton field, 2023
              </>
            )}
            {visiblePrediction && (
              <>
                <span className="legend-swatch legend-swatch-user" style={{ marginLeft: 12 }} /> Your model, {visiblePrediction.prediction.year}
              </>
            )}
          </div>

          {userPrediction && (
            <div className={`user-model-banner${visiblePrediction ? '' : ' is-hidden-layer'}`}>
              {visiblePrediction ? (
                <span>
                  <strong>{userPrediction.prediction.modelName}</strong> · {userPrediction.district} {userPrediction.prediction.year} ·{' '}
                  {userPrediction.prediction.totalAreaHa == null
                    ? userPrediction.prediction.totalAreaHa === undefined && 'calculating area… · '
                    : `${Math.round(userPrediction.prediction.totalAreaHa).toLocaleString()} ha · `}
                  {userPrediction.metrics.accuracy == null
                    ? 'accuracy n/a'
                    : `${(userPrediction.metrics.accuracy * 100).toFixed(0)}% test accuracy`}
                  {' '}·{' '}
                  {pickStatus ? (
                    <em>{pickStatus.busy && <span className="ee-live-spinner" />} {pickStatus.message}</em>
                  ) : (
                    <em>Click a purple field for its climate and NDVI</em>
                  )}
                </span>
              ) : (
                <span>
                  Your model result for <strong>{userPrediction.district} {userPrediction.prediction.year}</strong>{' '}
                  is hidden here.
                </span>
              )}
              {!visiblePrediction && (
                <button type="button" onClick={() => selectDistrict(userPrediction.district)}>Show</button>
              )}
              <button type="button" onClick={() => setCsvModalOpen(true)}>Details</button>
              <button type="button" onClick={() => handlePrediction(null)}>Clear</button>
            </div>
          )}
        </div>

        <Sidebar
          selected={selectedFeature ? selectedFeature.properties : null}
          selectedDistrict={selectedDistrict}
          districtStats={selectedDistrict ? currentDistrictStats : provinceStats}
          stats={stats}
          loading={statsLoading}
          error={statsError}
          year={year}
          onYearChange={setYear}
          onBack={() => setSelectedId(null)}
          hasOwnModel={Boolean(visiblePrediction)}
          onSignIn={handleSignIn}
          eeAuthenticated={eeAuthenticated}
        />
      </main>

      <ChartsPanel
        selected={selectedFeature ? selectedFeature.properties : null}
        stats={stats}
        loading={statsLoading}
        error={statsError}
      />

      <ProjectDialog
        open={projectDialogOpen}
        onClose={() => setProjectDialogOpen(false)}
        onSubmit={handleProjectSubmit}
        signingIn={eeSigningIn}
        error={eeError}
      />

      <TrainModelModal
        open={csvModalOpen}
        onClose={() => setCsvModalOpen(false)}
        district={selectedDistrict}
        districtFeature={selectedDistrictFeature}
        districts={districts}
        onDistrictChange={selectDistrict}
        year={year}
        onYearChange={setYear}
        eeAuthenticated={eeAuthenticated}
        onSignIn={handleSignIn}
        signingIn={eeSigningIn}
        onResult={handlePrediction}
        onClear={() => handlePrediction(null)}
        result={userPrediction}
      />

      <footer className="app-footer">
        <span>
          &copy; {new Date().getFullYear()} Geoscape Analytics Lab &middot; Data:
          Google Earth Engine (ERA5-Land, CHIRPS, Sentinel-2)
        </span>
        <nav className="app-footer-links">
          <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy Policy</a>
          <a href={`${import.meta.env.BASE_URL}terms.html`}>Terms of Service</a>
          <a
            href="https://github.com/geoscapeanalyticslab/Cotton-AI"
            target="_blank"
            rel="noreferrer noopener"
          >
            Source
          </a>
        </nav>
      </footer>
    </div>
  );
}
