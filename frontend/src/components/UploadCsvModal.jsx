import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  downloadTemplate,
  downloadTextFile,
  parseTrainingCsv,
  stratifiedSplit,
  MIN_PER_CLASS,
} from '../ml/csv';
import { locatePoints } from '../ml/pointsInDistrict';
import { runCottonClassification, DEFAULTS, resolveSeasonWindows } from '../ee/classify';

const SCALE_OPTIONS = [
  { value: 10, label: '10 m — finest, slowest' },
  { value: 20, label: '20 m — balanced (recommended)' },
  { value: 30, label: '30 m — fastest, coarser edges' },
];

function pct(value) {
  if (value == null || Number.isNaN(value)) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function num(value, digits = 0) {
  if (value == null || Number.isNaN(value)) return '—';
  return Number(value).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Overall accuracy is only meaningful next to the class-wise numbers. */
function accuracyTone(accuracy) {
  if (accuracy == null) return '';
  if (accuracy >= 0.85) return 'metric-good';
  if (accuracy >= 0.7) return 'metric-warn';
  return 'metric-poor';
}

export default function UploadCsvModal({
  open,
  onClose,
  district,
  districtFeature,
  districts,
  year,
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

  const [trainPct, setTrainPct] = useState(Math.round(DEFAULTS.trainFraction * 100));
  const [seed, setSeed] = useState(DEFAULTS.seed);
  const [numTrees, setNumTrees] = useState(DEFAULTS.numTrees);
  const [scale, setScale] = useState(DEFAULTS.scale);
  const [minAreaHa, setMinAreaHa] = useState(DEFAULTS.minAreaHa);
  const [croplandMask, setCroplandMask] = useState(DEFAULTS.croplandMask);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(null);
  const [runError, setRunError] = useState(null);

  const fileInputRef = useRef(null);
  const dialogRef = useRef(null);

  // Close on Escape, but never while a classification is in flight.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !running) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, running, onClose]);

  useEffect(() => {
    if (open && dialogRef.current) dialogRef.current.focus();
  }, [open]);

  // Imagery is loaded for the selected district only, so points elsewhere
  // cannot be sampled and must not reach the split.
  const location = useMemo(() => {
    if (!parsed?.points?.length || !districtFeature) return null;
    return locatePoints(parsed.points, districtFeature, districts);
  }, [parsed, districtFeature, districts]);

  const insideCotton = location?.inside.filter((p) => p.class === 1).length ?? 0;
  const insideOther = (location?.inside.length ?? 0) - insideCotton;
  const tooFewInside =
    Boolean(location?.outside) && (insideCotton < MIN_PER_CLASS || insideOther < MIN_PER_CLASS);

  const split = useMemo(() => {
    if (!location?.inside.length) return null;
    return stratifiedSplit(location.inside, trainPct / 100, Number(seed) || 0);
  }, [location, trainPct, seed]);

  const seasonInfo = useMemo(() => resolveSeasonWindows(year), [year]);

  const blocked = Boolean(parsed?.errors?.length) || !parsed?.points?.length || tooFewInside;
  const canRun =
    eeAuthenticated && !blocked && !running && Boolean(districtFeature) && split?.test?.length > 0;

  const readFile = useCallback((file) => {
    if (!file) return;
    setRunError(null);
    setParseError(null);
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

  const handleDrop = useCallback(
    (e) => {
      e.preventDefault();
      setDragging(false);
      readFile(e.dataTransfer?.files?.[0]);
    },
    [readFile]
  );

  const handleRun = useCallback(async () => {
    if (!canRun) return;
    setRunning(true);
    setRunError(null);
    setProgress('Starting…');
    try {
      const output = await runCottonClassification({
        region: districtFeature,
        regionLabel: `${district} District`,
        year,
        train: split.train,
        test: split.test,
        numTrees: Number(numTrees) || DEFAULTS.numTrees,
        seed: Number(seed) || 0,
        scale: Number(scale) || DEFAULTS.scale,
        minAreaHa: Number(minAreaHa) || 0,
        croplandMask,
        onProgress: setProgress,
      });
      onResult({
        ...output,
        district,
        trainPct,
        fileName,
        createdAt: new Date().toISOString(),
      });
      setProgress(null);
    } catch (err) {
      setRunError(err?.message || 'The classification failed.');
      setProgress(null);
    } finally {
      setRunning(false);
    }
  }, [
    canRun, districtFeature, district, year, split, numTrees, seed, scale,
    minAreaHa, croplandMask, onResult, trainPct, fileName,
  ]);

  const handleDownloadResult = useCallback(() => {
    if (!result?.geojson) return;
    downloadTextFile(
      JSON.stringify(result.geojson),
      `cotton-ai-${String(result.district || 'district').toLowerCase().replace(/\s+/g, '-')}-${result.prediction.year}-prediction.geojson`,
      'application/geo+json'
    );
  }, [result]);

  if (!open) return null;

  const counts = parsed?.counts;
  const matrix = result?.metrics?.matrix;

  return (
    <div
      className="csv-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        className="csv-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="csv-modal-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <header className="csv-modal-header">
          <div>
            <h2 id="csv-modal-title">Train the model on your own cotton points</h2>
            <p className="csv-modal-sub">
              Upload field-collected GPS points and Cotton AI will train a random forest on
              Sentinel-2 imagery, score it on points it has never seen, and draw the cotton
              fields it predicts across <strong>{district} District</strong> for{' '}
              <strong>{year}</strong>.
            </p>
          </div>
          <button
            type="button"
            className="csv-modal-close"
            onClick={onClose}
            disabled={running}
            aria-label="Close"
          >
            ×
          </button>
        </header>

        <div className="csv-modal-body">
          {/* ── How it works ─────────────────────────────────────────── */}
          <ol className="csv-steps">
            <li>
              <span className="csv-step-num">1</span>
              <div>
                <strong>Download the template.</strong> It has one row per point:
                <code>latitude</code>, <code>longitude</code>, <code>class</code>.
                Set <code>class</code> to <code>1</code> where you stood in cotton and{' '}
                <code>0</code> for anything else — rice, sugarcane, fallow, bare soil, water,
                buildings.
              </div>
            </li>
            <li>
              <span className="csv-step-num">2</span>
              <div>
                <strong>Collect your points in the field</strong> with a phone or handheld GPS,
                in decimal degrees (WGS84). You need both classes; 30 or more of each, spread
                across the district, gives a model worth trusting.
              </div>
            </li>
            <li>
              <span className="csv-step-num">3</span>
              <div>
                <strong>Upload it back here,</strong> choose how much of it to hold back for
                testing, and run the model. The held-back points are never used for training,
                so the accuracy you see is an honest one.
              </div>
            </li>
          </ol>

          <div className="csv-template-row">
            <button type="button" className="csv-btn csv-btn-secondary" onClick={() => downloadTemplate()}>
              ⬇ Download CSV template
            </button>
            <span className="csv-hint">
              Your file is read in this browser. The coordinates are sent only to Google Earth
              Engine, under your own signed-in account, and nothing is stored on our side.
            </span>
          </div>

          {/* ── File picker ──────────────────────────────────────────── */}
          <div
            className={`csv-dropzone${dragging ? ' is-dragging' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              className="csv-file-input"
              onChange={(e) => readFile(e.target.files?.[0])}
            />
            <button
              type="button"
              className="csv-btn csv-btn-primary"
              onClick={() => fileInputRef.current?.click()}
            >
              Choose CSV file
            </button>
            <span className="csv-dropzone-text">
              {fileName ? `Loaded: ${fileName}` : 'or drag your CSV here'}
            </span>
          </div>

          {parseError && <div className="csv-alert csv-alert-error">{parseError}</div>}

          {/* ── Validation summary ───────────────────────────────────── */}
          {parsed && (
            <div className="csv-summary">
              <div className="csv-chips">
                <span className="csv-chip">{num(counts.total)} usable points</span>
                <span className="csv-chip csv-chip-cotton">{num(counts.cotton)} cotton</span>
                <span className="csv-chip csv-chip-other">{num(counts.nonCotton)} not cotton</span>
                {parsed.rejectedRows.length > 0 && (
                  <span className="csv-chip csv-chip-muted">
                    {num(parsed.rejectedRows.length)} rows skipped
                  </span>
                )}
              </div>

              {parsed.errors.map((e) => (
                <div key={e} className="csv-alert csv-alert-error">{e}</div>
              ))}
              {location?.outside > 0 && (
                <div className={`csv-alert ${tooFewInside ? 'csv-alert-error' : 'csv-alert-warn'}`}>
                  <span>
                  {location.outside} of {parsed.points.length} points are outside {district} District
                  {tooFewInside
                    ? `, so the model cannot be trained here (it needs at least ${MIN_PER_CLASS} cotton and ${MIN_PER_CLASS} non-cotton points inside).`
                    : ' and will not be used.'}
                  {location.bestDistrict && location.bestDistrict !== district && (
                    <>
                      {' '}Most of your points are in <strong>{location.bestDistrict}</strong>. Close
                      this window, click {location.bestDistrict} on the map, then open it again.
                    </>
                  )}
                  </span>
                </div>
              )}
              {parsed.warnings.map((w) => (
                <div key={w} className="csv-alert csv-alert-warn">{w}</div>
              ))}
              {parsed.rejectedRows.length > 0 && (
                <details className="csv-rejected">
                  <summary>Why {parsed.rejectedRows.length} row(s) were skipped</summary>
                  <ul>
                    {parsed.rejectedRows.slice(0, 25).map((r) => (
                      <li key={`${r.line}-${r.reason}`}>Line {r.line}: {r.reason}</li>
                    ))}
                    {parsed.rejectedRows.length > 25 && <li>…and {parsed.rejectedRows.length - 25} more</li>}
                  </ul>
                </details>
              )}
            </div>
          )}

          {/* ── Split + model settings ───────────────────────────────── */}
          {parsed && !blocked && (
            <fieldset className="csv-settings" disabled={running}>
              <legend>Train / test split</legend>

              <label className="csv-slider-label" htmlFor="csv-split">
                <span>
                  Training <strong>{trainPct}%</strong> · Testing <strong>{100 - trainPct}%</strong>
                </span>
                {split && (
                  <span className="csv-split-counts">
                    {split.train.length} points train · {split.test.length} points test
                  </span>
                )}
              </label>
              <input
                id="csv-split"
                type="range"
                min="50"
                max="90"
                step="5"
                value={trainPct}
                onChange={(e) => setTrainPct(Number(e.target.value))}
                className="csv-slider"
              />
              <p className="csv-hint">
                The split is stratified, so the cotton / not-cotton ratio is the same on both
                sides. With a small sample, holding back 30% is usually the better trade.
              </p>

              <div className="csv-grid">
                <label>
                  Random seed
                  <input
                    type="number"
                    value={seed}
                    min="0"
                    onChange={(e) => setSeed(e.target.value)}
                  />
                  <small>Same seed, same split — so a run can be repeated.</small>
                </label>
                <label>
                  Trees in the forest
                  <input
                    type="number"
                    value={numTrees}
                    min="10"
                    max="500"
                    step="10"
                    onChange={(e) => setNumTrees(e.target.value)}
                  />
                  <small>More trees, slightly better and slower. 100 is plenty.</small>
                </label>
                <label>
                  Output resolution
                  <select value={scale} onChange={(e) => setScale(Number(e.target.value))}>
                    {SCALE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  <small>10 m over a large district can time out.</small>
                </label>
                <label>
                  Smallest patch to keep (ha)
                  <input
                    type="number"
                    value={minAreaHa}
                    min="0"
                    step="0.5"
                    onChange={(e) => setMinAreaHa(e.target.value)}
                  />
                  <small>Drops speckle below this size.</small>
                </label>
              </div>

              <label className="csv-checkbox">
                <input
                  type="checkbox"
                  checked={croplandMask}
                  onChange={(e) => setCroplandMask(e.target.checked)}
                />
                <span>
                  Keep predictions inside cropland only (ESA WorldCover) — recommended, and
                  consistent with the district statistics shown elsewhere on this dashboard.
                </span>
              </label>

              {seasonInfo.windows.length < 3 && (
                <div className="csv-alert csv-alert-warn">
                  The {year} season is not complete yet, so the model uses{' '}
                  {seasonInfo.windows.length === 0
                    ? 'no'
                    : seasonInfo.windows.map((w) => w.key).join(' + ')}{' '}
                  imagery window{seasonInfo.windows.length === 1 ? '' : 's'} instead of three.
                  Results will be weaker than for a finished season.
                </div>
              )}
            </fieldset>
          )}

          {/* ── Sign-in gate ─────────────────────────────────────────── */}
          {!eeAuthenticated && (
            <div className="csv-alert csv-alert-info">
              <span>
                Training runs in <strong>your own</strong> Earth Engine account, so you need to
                sign in with Google first.
              </span>
              <button
                type="button"
                className="csv-btn csv-btn-primary csv-btn-sm"
                onClick={onSignIn}
                disabled={signingIn}
              >
                {signingIn ? 'Connecting…' : 'Sign in with Google (GEE)'}
              </button>
            </div>
          )}

          {runError && <div className="csv-alert csv-alert-error">{runError}</div>}

          {/* ── Results ──────────────────────────────────────────────── */}
          {result && (
            <section className="csv-results">
              <h3>
                Result — {result.district} District, {result.prediction.year}
              </h3>

              <div className="csv-metrics">
                <div className={`csv-metric ${accuracyTone(result.metrics.accuracy)}`}>
                  <span className="csv-metric-value">{pct(result.metrics.accuracy)}</span>
                  <span className="csv-metric-label">Overall accuracy<br />(on held-back points)</span>
                </div>
                <div className="csv-metric">
                  <span className="csv-metric-value">
                    {result.metrics.kappa == null ? '—' : result.metrics.kappa.toFixed(2)}
                  </span>
                  <span className="csv-metric-label">Kappa</span>
                </div>
                <div className="csv-metric">
                  <span className="csv-metric-value">{num(result.prediction.polygonCount)}</span>
                  <span className="csv-metric-label">Cotton patches mapped</span>
                </div>
                <div className="csv-metric">
                  <span className="csv-metric-value">{num(result.prediction.totalAreaHa)}</span>
                  <span className="csv-metric-label">Predicted cotton (ha)</span>
                </div>
              </div>

              {Array.isArray(matrix) && matrix.length === 2 && (
                <table className="csv-matrix">
                  <caption>
                    Error matrix on {result.metrics.testUsed} test points — rows are your
                    labels, columns are the model&apos;s
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col"> </th>
                      <th scope="col">Predicted: not cotton</th>
                      <th scope="col">Predicted: cotton</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">Actually not cotton</th>
                      <td className="csv-cell-right">{num(matrix[0][0])}</td>
                      <td>{num(matrix[0][1])}</td>
                    </tr>
                    <tr>
                      <th scope="row">Actually cotton</th>
                      <td>{num(matrix[1][0])}</td>
                      <td className="csv-cell-right">{num(matrix[1][1])}</td>
                    </tr>
                  </tbody>
                </table>
              )}

              <ul className="csv-result-notes">
                <li>
                  Trained on {result.metrics.trainUsed} of {result.metrics.trainRequested} training
                  points and tested on {result.metrics.testUsed} of {result.metrics.testRequested}
                  {result.metrics.trainUsed < result.metrics.trainRequested && (
                    <> — the rest had no clear Sentinel-2 pixel for this season</>
                  )}
                  .
                </li>
                <li>
                  Classified at {result.prediction.scale} m
                  {result.prediction.croplandMask ? ', inside cropland only' : ', with no cropland mask'},
                  patches under {result.prediction.minAreaHa} ha removed.
                </li>
                {result.prediction.truncated && (
                  <li className="csv-note-warn">
                    {num(result.prediction.polygonsFound)} patches were found but only the{' '}
                    {num(result.prediction.polygonCount)} largest are drawn, to keep the map
                    responsive. The hectare figure above counts all of them.
                  </li>
                )}
                {result.prediction.seasonIncomplete && (
                  <li className="csv-note-warn">
                    One or more seasonal windows were cut short because the season is still
                    running.
                  </li>
                )}
                <li>
                  Accuracy on a few dozen points carries a wide margin of error. Treat this as a
                  first look, not a validated map.
                </li>
              </ul>

              <div className="csv-result-actions">
                <button type="button" className="csv-btn csv-btn-secondary" onClick={handleDownloadResult}>
                  ⬇ Download predictions (GeoJSON)
                </button>
                <button
                  type="button"
                  className="csv-btn csv-btn-ghost"
                  onClick={() => {
                    onClear();
                    setRunError(null);
                  }}
                >
                  Clear from map
                </button>
              </div>
            </section>
          )}
        </div>

        <footer className="csv-modal-footer">
          {progress && (
            <span className="csv-progress">
              <span className="ee-live-spinner" /> {progress}
            </span>
          )}
          {!progress && parsed && !blocked && !eeAuthenticated && (
            <span className="csv-hint">Sign in above to run the model.</span>
          )}
          {!progress && !parsed && (
            <span className="csv-hint">
              Need at least {MIN_PER_CLASS} cotton and {MIN_PER_CLASS} non-cotton points.
            </span>
          )}
          <div className="csv-footer-actions">
            <button type="button" className="csv-btn csv-btn-ghost" onClick={onClose} disabled={running}>
              Close
            </button>
            <button type="button" className="csv-btn csv-btn-primary" onClick={handleRun} disabled={!canRun}>
              {running ? 'Running…' : result ? 'Run again' : 'Train & map cotton'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
