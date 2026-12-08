# Cotton-AI — Sindh Cotton Dashboard

Live map of 21 Sindh districts and 600 cotton fields, with climate and NDVI
queries run **in the browser, against the user's own Earth Engine account**.

**Live site:** https://geoscapeanalyticslab.github.io/Cotton-AI/

## How the live data works

| Layer | Source |
|---|---|
| Districts, fields, historical yield | Precomputed GeoJSON/JSON in `docs/data/` |
| Climate (ERA5-Land, CHIRPS) | Earth Engine JS API, queried live after sign-in |
| NDVI percentiles | Sentinel-2 SR, queried live after sign-in |

Sign-in uses the Google Identity Services **token flow**
(`google.accounts.oauth2.initTokenClient`), so there is no backend and no client
secret. The token is passed straight to `ee.data.setAuthToken()`.

## Upload your CSV — train the model on your own points

The orange **Upload your CSV** button in the header opens a dialog that turns
field-collected GPS points into a cotton map for the selected district and
season. Everything runs in the browser and in the signed-in user's own Earth
Engine account; nothing is uploaded to a server of ours and nothing is written
to an Earth Engine asset.

| Step | Where it happens |
|---|---|
| Download the CSV template | `frontend/src/ml/csv.js` (`buildTemplateCsv`) |
| Parse + validate the upload | `frontend/src/ml/csv.js` (`parseTrainingCsv`) |
| Stratified train/test split | `frontend/src/ml/csv.js` (`stratifiedSplit`) |
| Train, score and vectorise | `frontend/src/ee/classify.js` |
| Dialog and results UI | `frontend/src/components/UploadCsvModal.jsx` |

### CSV format

Required columns: `latitude`, `longitude`. Optional: `label`, `notes`.
Comment lines starting with `#` are ignored, and comma, semicolon and tab
delimiters are all accepted. Common header spellings (`lat`, `lon`, `lng`, `x`,
`y`) are recognised.

**Every row is a cotton point.** This is cotton presence mapping, not a
land-cover classification, so the file carries no second class. A `class`
column is still tolerated for older files: rows marked as not-cotton are
skipped with a reason rather than silently trained on.

### Limits enforced before anything reaches Earth Engine

| Rule | Why |
|---|---|
| **One district per file.** Every point must fall inside the district selected on the dashboard | The model is trained, applied and clipped to that one boundary, so a point from elsewhere trains on ground the map will never cover |
| **At least 15 cotton points** (`MIN_TOTAL`) | Below that, a recall figure is meaningless |

Containment is tested in the browser with a ray-casting point-in-polygon
(`pointInGeometry`, holes handled) against the district GeoJSON the dashboard
has already loaded — no extra request. A stray point is a **blocking** error,
not a warning, and the message names the district it actually landed in
(`districtOfPoint`) so the user can switch the dashboard or split the file.
Points outside every Sindh district are reported as a likely swapped
latitude/longitude.

Validation is derived state, so changing the district on the dashboard
re-checks the loaded file against the new boundary without a re-upload.

### Where the negatives come from

A classifier needs a contrast class, and the user supplies none, so Earth
Engine samples its own background points inside the district:

- drawn from the **cropland** domain, so the contrast is cotton against other
  farmland rather than cotton against desert;
- at least `DEFAULTS.exclusionM` (300 m) from **every** cotton point the user
  gave, via `FeatureCollection.distance()`, so a background point is unlikely
  to land in unrecorded cotton;
- `backgroundCountFor()` = 3x the cotton count, floored at 60 and capped at
  1,200;
- given a `randomColumn` seeded with the same seed and split by the same
  fraction as the cotton points, so the held-back background is never trained
  on either.

This shapes what the numbers mean, and the dialog says so:

| Figure | What it actually measures |
|---|---|
| **Cotton recall** (headline) | Share of the user's *held-back* cotton points the model finds again. Honest — those are real visited points |
| **Cotton vs background** | Separation from *sampled* background. Not verified non-cotton ground, and it says nothing about whether cotton predicted elsewhere is really cotton |

### Model

1. Three Sentinel-2 SR composites per season — early (15 Apr – 15 Jun), peak
   (15 Jul – 15 Sep) and late (15 Sep – 15 Nov) — so cotton's phenology
   separates it from rice, sugarcane and fallow ground. Windows that have not
   started yet are skipped and the dialog says so.
2. Cloud Score+ (`cs_cdf >= 0.6`) masking, as in `ee/ndvi.js`.
3. Per window: B3, B4, B8, B11 plus NDVI and NDWI → up to 18 input bands.
4. `ee.Classifier.smileRandomForest` trained on the training cotton points
   plus the training half of the sampled background.
5. The held-out halves give the error matrix, recall and kappa.
6. The classified image gets a 3×3 majority filter, an optional ESA WorldCover
   cropland mask (class 40, the same mask the district statistics use), and is
   vectorised with `reduceToVectors`. Patches below the minimum area are
   dropped and the largest 1,500 are drawn.

The composite is deliberately **not** `unmask`ed: a training point with no
clear pixel is dropped by `sampleRegions` rather than trained on a fabricated
value, which is what the "no imagery at your points" error relies on. The
dialog reports how many of the requested points actually survived sampling.

Prediction is confined to the selected district: `filterBounds`, `clip` and
`reduceToVectors(geometry: district)` all take the same boundary, so no polygon
is ever drawn outside it.

Results are shown as purple polygons on the map and can be downloaded as
GeoJSON. They are held in React state only — switching district or season hides
the layer rather than discarding it, and a reload clears it.

### Known limits

- 10 m output over a large district can exceed the 5-minute interactive Earth
  Engine timeout; 20 m is the default for that reason.
- Accuracy from a few dozen test points has a wide confidence interval. The
  dialog says so rather than presenting the number as a validated figure.

## One-time Google Cloud setup

Everything below lives in the project that owns the OAuth client
(currently `1014576056812`).

1. **Enable the Earth Engine API**
   https://console.cloud.google.com/apis/library/earthengine.googleapis.com?project=1014576056812

2. **Create a Web application OAuth client**
   https://console.cloud.google.com/auth/clients?project=1014576056812
   - Authorized JavaScript origin: `https://geoscapeanalyticslab.github.io`
   - No redirect URI is needed for the token flow.

3. **Configure the consent screen (Google Auth Platform)**
   https://console.cloud.google.com/auth/overview?project=1014576056812
   - Branding → App name, user support email, developer contact email
   - Audience → External
   - Data Access → add `https://www.googleapis.com/auth/earthengine.readonly`

4. **Grant access to users** — this is the step people miss.
   https://console.cloud.google.com/auth/audience?project=1014576056812

   While the app is in **Testing**, only accounts listed under
   **Test users** can sign in. Anyone else sees:

   ```
   Access blocked: geoscapeanalyticslab.github.io has not completed
   the Google verification process
   Error 403: access_denied
   ```

   Either **Add users** there, or click **Publish app** to move the app to
   *In production* (unverified apps then show the usual
   "Google hasn't verified this app → Advanced → Go to app" interstitial,
   which is fine for a sensitive, non-restricted scope).

## Configuration

`frontend/.env` (git-ignored):

```
VITE_GOOGLE_CLIENT_ID=1014576056812-....apps.googleusercontent.com
VITE_EE_PROJECT=1014576056812
```

The same values are read from repository secrets at build time in
`.github/workflows/deploy.yml`: `VITE_GOOGLE_CLIENT_ID` and `VITE_EE_PROJECT`.

A project **number** works as well as a project **ID**.

## Legal pages

| Page | URL |
|---|---|
| Privacy Policy | https://geoscapeanalyticslab.github.io/Cotton-AI/privacy.html |
| Terms of Service | https://geoscapeanalyticslab.github.io/Cotton-AI/terms.html |

Both are linked from the dashboard footer. The text lives in
`frontend/src/legal/content.js` and is rendered by `frontend/src/legal/LegalPage.jsx`;
the two HTML files are separate Vite entry points, so the pages have stable URLs
that can be registered with Google.

The privacy policy URL above should also be filled in at
https://console.cloud.google.com/auth/branding?project=1014576056812
(App privacy policy link) — Google requires it before an OAuth app can be
published for use outside its test users.

## Development

```bash
cd frontend
npm install
npm run dev          # http://localhost:5173
npm run build        # writes frontend/dist
```

`npm run dev` / `npm run build` first copy `docs/data/` into
`frontend/public/data/` (`frontend/scripts/sync-data.mjs`). That directory is
generated and git-ignored — edit the files under `docs/data/` instead.

### Data layout

| File | Purpose |
|---|---|
| `docs/data/sindh_districts.geojson` | 21 district boundaries (simplified, ~0.9 MB) |
| `docs/data/fields/<district>.geojson` | 60 cotton-field polygons per district, loaded only when that district is selected |
| `docs/data/field_points.json` | 600 field centroids used for the live NDVI percentile |
| `docs/data/sindh_district_stats.json` | Per-district cropland/cotton area and yield history |
| `docs/data/sindh_cotton_yield_history.json` | Province-level cotton yield trend |

Field geometry is deliberately split per district: loading the whole province
at once was ~19 MB of GeoJSON and made the page unresponsive on first paint.

## Deployment

`.github/workflows/deploy.yml` builds the frontend and commits the output into
`docs/`, which GitHub Pages serves from `main` /docs. Nothing needs to be
uploaded manually; pushing to `main` is enough.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Error 403: access_denied`, "has not completed the Google verification process" | App is in Testing mode and the account is not a Test user. See step 4. |
| `Project 'projects/ee-...' not found or deleted` | `VITE_EE_PROJECT` points at a project that does not exist. Use the project number. |
| `Caller does not have permission` on an EE query | The signed-in account has no Earth Engine access, or the project has no EE API enabled. |
| Sign-in popup closes immediately | Browser blocked the popup, or `VITE_GOOGLE_CLIENT_ID` is empty. |
| Live queries silently fall back to precomputed data | The header now shows the Earth Engine error next to the sign-in button. |
