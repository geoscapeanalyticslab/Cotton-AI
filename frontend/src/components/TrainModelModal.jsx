import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DistrictPicker from './DistrictPicker';
import { downloadTemplate, downloadTextFile, parseTrainingCsv, stratifiedSplit, MIN_PER_CLASS } from '../ml/csv';
import { locatePoints } from '../ml/pointsInDistrict';
import { runCottonClassification, compareModels, DEFAULTS, MODELS, resolveSeasonWindows } from '../ee/classify';

const SCALE_OPTIONS = [
  { value: 10, label: '10 m, finest and slowest' },
  { value: 20, label: '20 m, recommended' },
  { value: 30, label: '30 m, fastest' },
];
const SEASONS = Array.from({ length: 9 }, (_, i) => 2026 - i);

const pct = (v) => (v == null || Number.isNaN(v) ? '—' : `${Math.round(v * 100)}%`);
const range = (i) => (i ? `${Math.round(i[0] * 100)}–${Math.round(i[1] * 100)}%` : '—');
const ha = (v) => (v == null ? '—' : Math.round(v).toLocaleString());

export default function TrainModelModal({
  open,
  onClose,
  districts,
  district,
  districtFeature,
  onDistrictChange,
  year,
  onYearChange,
  eeAuthenticated,
  onSignIn,
  signingIn,
  onResult,
  onClear,
  result,
}) {
  const [fileName, setFileName] = useState(null);
  const [parsed, setParsed] = useState(null);
  const [parseError, setParseError] = useState(null);
  const [dragging, setDragging] = useState(false);

  const [model, setModel] = useState('rf');
  const [trainPct, setTrainPct] = useState(Math.round(DEFAULTS.trainFraction * 100));
  const [seed, setSeed] = useState(DEFAULTS.seed);
  const [numTrees, setNumTrees] = useState(DEFAULTS.numTrees);
  const [scale, setScale] = useState(DEFAULTS.scale);
  const [minAreaHa, setMinAreaHa] = useState(DEFAULTS.minAreaHa);
  const [croplandMask, setCroplandMask] = useState(DEFAULTS.croplandMask);

  const [task, setTask] = useState(null); // 'compare' | 'map' | 'download'
  const [progress, setProgress] = useState(null);
  const [runError, setRunError] = useState(null);
  const [comparison, setComparison] = useState(null); // { key, rows }

  const fileInputRef = useRef(null);
  const dialogRef = useRef(null);
  const running = task !== null;

  // Close on Escape, but never while a request is in flight.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !running) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, running, onClose]);

  useEffect(() => {
    if (open) dialogRef.current?.focus();
  }, [open]);

  // Imagery is loaded for the selected district only, so points elsewhere
  // cannot be sampled and must not reach the split.
  const location = useMemo(
    () => (parsed?.points?.length ? locatePoints(parsed.points, districtFeature, districts) : null),
    [parsed, districtFeature, districts]
  );
  const insideCotton = location?.inside.filter((p) => p.class === 1).length ?? 0;
  const insideOther = (location?.inside.length ?? 0) - insideCotton;
  const enoughInside = insideCotton >= MIN_PER_CLASS && insideOther >= MIN_PER_CLASS;

  // With no district chosen yet, take the one the points are in.
  useEffect(() => {
    if (open && !district && location?.bestDistrict) onDistrictChange(location.bestDistrict);
  }, [open, district, location, onDistrictChange]);

  const split = useMemo(() => {
    if (!location?.inside.length) return null;
    return stratifiedSplit(location.inside, trainPct / 100, Number(seed) || 0);
  }, [location, trainPct, seed]);

  const seasonInfo = useMemo(() => resolveSeasonWindows(year), [year]);

  const usable = Boolean(parsed?.points?.length) && !parsed.errors.length;
  const canRun =
    eeAuthenticated && usable && !running && Boolean(districtFeature) && enoughInside && split?.test?.length > 0;

  // A comparison only holds for the exact points and settings it was run with.
  const settingsKey = [fileName, parsed?.points?.length, district, year, trainPct, seed, numTrees, scale].join('|');
  const rows = comparison?.key === settingsKey ? comparison.rows : null;

  const readFile = useCallback((file) => {
    if (!file) return;
    setRunError(null);
    setParseError(null);
    setComparison(null);
    setFileName(file.name);
    if (file.size > 8 * 1024 * 1024) {
      setParsed(null);
      setParseError('That file is larger than 8 MB. Training sets are usually a few hundred rows.');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => {
      setParsed(null);
      setParseError('The file could not be read.');
    };
    reader.onload = () => {
      try {
        setParsed(parseTrainingCsv(String(reader.result || '')));
      } catch (err) {
        setParsed(null);
        setParseError(err?.message || 'The file could not be parsed as CSV.');
      }
    };
    reader.readAsText(file);
  }, []);

  const perform = async (name, work) => {
    setTask(name);
    setRunError(null);
    setProgress('Starting…');
    try {
      await work();
    } catch (err) {
      setRunError(err?.message || 'The request failed.');
    } finally {
      setTask(null);
      setProgress(null);
    }
  };

  const options = () => ({
    region: districtFeature,
    regionLabel: `${district} District`,
    year,
    train: split.train,
    test: split.test,
    numTrees: Number(numTrees) || DEFAULTS.numTrees,
    seed: Number(seed) || 0,
    scale: Number(scale) || DEFAULTS.scale,
    onProgress: setProgress,
  });

  const handleCompare = () =>
    perform('compare', async () => setComparison({ key: settingsKey, rows: await compareModels(options()) }));

  const handleMap = () =>
    perform('map', async () => {
      const output = await runCottonClassification({
        ...options(),
        model,
        minAreaHa: Number(minAreaHa) || 0,
        croplandMask,
      });
      onResult({ ...output, district });
    });

  const handleDownload = () =>
    perform('download', async () => {
      setProgress('Tracing cotton patches…');
      const geojson = await result.query.vectors();
      const slug = String(result.district).toLowerCase().replace(/[^a-z0-9]+/g, '-');
      downloadTextFile(
        JSON.stringify(geojson),
        `cotton-ai-${slug}-${result.prediction.year}-${result.prediction.model}.geojson`,
        'application/geo+json'
      );
    });

  if (!open) return null;

  const metrics = result?.metrics;

  return (
    <div
      className="csv-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div className="csv-modal" role="dialog" aria-modal="true" aria-labelledby="csv-modal-title" tabIndex={-1} ref={dialogRef}>
        <header className="csv-modal-header">
          <div>
            <h2 id="csv-modal-title">Train your own cotton model</h2>
            <p className="csv-modal-sub">Upload field points, pick a model, and map cotton across a district.</p>
          </div>
          <button type="button" className="csv-modal-close" onClick={onClose} disabled={running} aria-label="Close">×</button>
        </header>

        <div className="csv-modal-body">
          {/* ── 1. Points ─────────────────────────────────────────────── */}
          <section className="train-step">
            <h3><span className="csv-step-num">1</span> Your points</h3>
            <div
              className={`csv-dropzone${dragging ? ' is-dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (!running) readFile(e.dataTransfer?.files?.[0]);
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.txt,text/csv,text/plain"
                className="csv-file-input"
                onChange={(e) => {
                  readFile(e.target.files?.[0]);
                  e.target.value = ''; // so the same file can be chosen again after an edit
                }}
              />
              <button type="button" className="csv-btn csv-btn-primary" onClick={() => fileInputRef.current?.click()} disabled={running}>
                Choose CSV file
              </button>
              <span className="csv-dropzone-text">{fileName || 'or drag it here'}</span>
              <button type="button" className="link-btn" onClick={() => downloadTemplate()}>Download template</button>
            </div>

            {parseError && <div className="csv-alert csv-alert-error">{parseError}</div>}
            {parsed?.errors.map((e) => <div key={e} className="csv-alert csv-alert-error">{e}</div>)}
            {usable && (
              <div className="csv-chips">
                <span className="csv-chip csv-chip-cotton">{parsed.counts.cotton} cotton</span>
                <span className="csv-chip csv-chip-other">{parsed.counts.nonCotton} not cotton</span>
              </div>
            )}
            {parsed?.warnings.map((w) => <div key={w} className="csv-alert csv-alert-warn">{w}</div>)}
            {parsed?.rejectedRows.length > 0 && (
              <details className="csv-rejected">
                <summary>{parsed.rejectedRows.length} row(s) skipped</summary>
                <ul>
                  {parsed.rejectedRows.slice(0, 25).map((r) => (
                    <li key={`${r.line}-${r.reason}`}>Line {r.line}: {r.reason}</li>
                  ))}
                </ul>
              </details>
            )}
            {!parsed && (
              <details className="csv-rejected">
                <summary>What should the file contain?</summary>
                <p className="csv-hint">
                  One row per GPS point with <code>latitude</code>, <code>longitude</code> (decimal degrees) and{' '}
                  <code>class</code>: 1 for cotton, 0 for anything else, such as rice, sugarcane, fallow or buildings.
                  You need at least {MIN_PER_CLASS} of each; 30 or more of each, spread over the district, is far better.
                  Points go only to Earth Engine, under your own account.
                </p>
              </details>
            )}
          </section>

          {/* ── 2. Place and season ───────────────────────────────────── */}
          <section className="train-step">
            <h3><span className="csv-step-num">2</span> District and season</h3>
            <div className="csv-grid">
              <label htmlFor="train-district">
                District
                <DistrictPicker
                  id="train-district"
                  districts={districts}
                  value={district}
                  onChange={onDistrictChange}
                  allLabel="Choose a district"
                  disabled={running}
                />
              </label>
              <label htmlFor="train-season">
                Season when the points were collected
                <select id="train-season" value={year} onChange={(e) => onYearChange(Number(e.target.value))} disabled={running}>
                  {SEASONS.map((y) => <option key={y} value={y}>{y}</option>)}
                </select>
              </label>
            </div>
            {usable && district && location?.outside > 0 && (
              <div className={`csv-alert ${enoughInside ? 'csv-alert-warn' : 'csv-alert-error'}`}>
                <span>
                  {location.outside} of {parsed.points.length} points are outside {district}
                  {enoughInside
                    ? ' and will not be used.'
                    : `. Training needs at least ${MIN_PER_CLASS} cotton and ${MIN_PER_CLASS} other points inside.`}
                </span>
                {location.bestDistrict && location.bestDistrict !== district && (
                  <button type="button" className="csv-btn csv-btn-secondary csv-btn-sm" onClick={() => onDistrictChange(location.bestDistrict)}>
                    Switch to {location.bestDistrict}
                  </button>
                )}
              </div>
            )}
            {seasonInfo.windows.length < 3 && (
              <div className="csv-alert csv-alert-warn">
                The {year} season is not complete, so the model has less imagery to learn from.
              </div>
            )}
          </section>

          {/* ── 3. Model ──────────────────────────────────────────────── */}
          <section className="train-step">
            <h3><span className="csv-step-num">3</span> Model</h3>
            <div className="model-options" role="radiogroup" aria-label="Model">
              {Object.entries(MODELS).map(([key, m]) => (
                <label key={key} className={`model-option${model === key ? ' is-selected' : ''}`}>
                  <input type="radio" name="model" value={key} checked={model === key} onChange={() => setModel(key)} disabled={running} />
                  <strong>{m.name}</strong>
                  <small>{m.hint}</small>
                </label>
              ))}
            </div>

            <label className="csv-slider-label" htmlFor="csv-split">
              <span>Training <strong>{trainPct}%</strong> · Testing <strong>{100 - trainPct}%</strong></span>
              {split && <span className="csv-split-counts">{split.train.length} train · {split.test.length} test</span>}
            </label>
            <input
              id="csv-split" type="range" min="50" max="90" step="5" className="csv-slider"
              value={trainPct} onChange={(e) => setTrainPct(Number(e.target.value))} disabled={running}
            />

            <details className="advanced-settings">
              <summary>Advanced settings</summary>
              <fieldset className="csv-grid" disabled={running}>
                <label>
                  Number of trees
                  <input type="number" value={numTrees} min="10" max="500" step="10" onChange={(e) => setNumTrees(e.target.value)} />
                  <small>Not used by the Support Vector Machine.</small>
                </label>
                <label>
                  Random seed
                  <input type="number" value={seed} min="0" onChange={(e) => setSeed(e.target.value)} />
                  <small>The same seed gives the same split.</small>
                </label>
                <label>
                  Resolution
                  <select value={scale} onChange={(e) => setScale(Number(e.target.value))}>
                    {SCALE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
                <label>
                  Smallest patch in the download (ha)
                  <input type="number" value={minAreaHa} min="0" step="0.5" onChange={(e) => setMinAreaHa(e.target.value)} />
                </label>
              </fieldset>
              <label className="csv-checkbox">
                <input type="checkbox" checked={croplandMask} onChange={(e) => setCroplandMask(e.target.checked)} disabled={running} />
                <span>Map cotton on cropland only (ESA WorldCover)</span>
              </label>
            </details>

            {rows && (
              <table className="csv-matrix model-table">
                <caption>
                  Tested on the same {rows.find((r) => r.testUsed)?.testUsed} held-back points. When the ranges
                  overlap, the test cannot tell the models apart.
                </caption>
                <thead>
                  <tr><th scope="col">Model</th><th scope="col">Accuracy</th><th scope="col">95% range</th><th scope="col">Kappa</th><th scope="col">Cotton found</th><th scope="col">Cotton correct</th></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.model}>
                      <th scope="row">{MODELS[r.model].name}</th>
                      {r.error ? <td colSpan={5}>{r.error}</td> : (
                        <>
                          <td>{pct(r.accuracy)}</td><td>{range(r.interval)}</td>
                          <td>{r.kappa == null ? '—' : r.kappa.toFixed(2)}</td>
                          <td>{pct(r.cottonProducers)}</td><td>{pct(r.cottonUsers)}</td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {!eeAuthenticated && (
            <div className="csv-alert csv-alert-info">
              <span>Training runs in <strong>your own</strong> Earth Engine project.</span>
              <button type="button" className="csv-btn csv-btn-primary csv-btn-sm" onClick={onSignIn} disabled={signingIn}>
                {signingIn ? 'Connecting…' : 'Sign in with Google (GEE)'}
              </button>
            </div>
          )}

          {runError && <div className="csv-alert csv-alert-error">{runError}</div>}

          {/* ── Result ────────────────────────────────────────────────── */}
          {result && (
            <section className="csv-results">
              <h3>{result.prediction.modelName}: {result.district}, {result.prediction.year}</h3>
              <div className="csv-metrics">
                <div className="csv-metric">
                  <span className="csv-metric-value">{pct(metrics.accuracy)}</span>
                  <span className="csv-metric-label">Test accuracy<br />95% range {range(metrics.interval)}</span>
                </div>
                <div className="csv-metric">
                  <span className="csv-metric-value">{metrics.kappa == null ? '—' : metrics.kappa.toFixed(2)}</span>
                  <span className="csv-metric-label">Kappa</span>
                </div>
                <div className="csv-metric">
                  <span className="csv-metric-value">
                    {result.prediction.totalAreaHa === undefined ? <span className="ee-live-spinner" /> : ha(result.prediction.totalAreaHa)}
                  </span>
                  <span className="csv-metric-label">{result.prediction.totalAreaHa === undefined ? 'Adding up the area, up to a few minutes' : 'Predicted cotton (ha)'}</span>
                </div>
              </div>
              <table className="csv-matrix">
                <caption>Error matrix on {metrics.testUsed} test points</caption>
                <thead>
                  <tr><th scope="col"> </th><th scope="col">Predicted other</th><th scope="col">Predicted cotton</th></tr>
                </thead>
                <tbody>
                  <tr><th scope="row">Your label: other</th><td className="csv-cell-right">{metrics.matrix[0][0]}</td><td>{metrics.matrix[0][1]}</td></tr>
                  <tr><th scope="row">Your label: cotton</th><td>{metrics.matrix[1][0]}</td><td className="csv-cell-right">{metrics.matrix[1][1]}</td></tr>
                </tbody>
              </table>
              <ul className="csv-result-notes">
                {metrics.trainUsed + metrics.testUsed < metrics.trainRequested + metrics.testRequested && (
                  <li>
                    {metrics.trainRequested + metrics.testRequested - metrics.trainUsed - metrics.testUsed} point(s) had no
                    clear satellite image and were not used.
                  </li>
                )}
                <li>Accuracy and kappa come from points held back from training. The map is only as good as your labels.</li>
              </ul>
              <div className="csv-result-actions">
                <button type="button" className="csv-btn csv-btn-primary" onClick={onClose} disabled={running}>Explore on the map</button>
                <button type="button" className="csv-btn csv-btn-secondary" onClick={handleDownload} disabled={running || !eeAuthenticated}>
                  Download patches (GeoJSON)
                </button>
                <button type="button" className="csv-btn csv-btn-ghost" onClick={onClear} disabled={running}>Remove</button>
              </div>
            </section>
          )}
        </div>

        <footer className="csv-modal-footer">
          {progress && <span className="csv-progress"><span className="ee-live-spinner" /> {progress}</span>}
          <div className="csv-footer-actions">
            <button type="button" className="csv-btn csv-btn-secondary" onClick={handleCompare} disabled={!canRun}>
              Compare all three
            </button>
            <button type="button" className="csv-btn csv-btn-primary" onClick={handleMap} disabled={!canRun}>
              {task === 'map' ? 'Running…' : 'Train and map cotton'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
