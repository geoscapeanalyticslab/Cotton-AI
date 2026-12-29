# Cotton-AI — Sindh Cotton Dashboard

Live map of 21 Sindh districts and 905 sample cotton fields mapped for 2023, with climate and NDVI
queries run **in the browser, against the user's own Earth Engine account**.

**Live site:** https://geoscapeanalyticslab.github.io/Cotton-AI/

## How the live data works

| Layer | Source |
|---|---|
| Districts, 2023 cotton area and sample fields, province yield history | Precomputed GeoJSON/JSON in `docs/data/` |
| Climate (ERA5-Land, CHIRPS) | Earth Engine JS API, queried live after sign-in |
| NDVI percentiles | Sentinel-2 SR, queried live after sign-in |

Sign-in uses the Google Identity Services **token flow**
(`google.accounts.oauth2.initTokenClient`), so there is no backend and no client
secret. The token is passed straight to `ee.data.setAuthToken()`.

Before sign-in each user enters the ID of **their own** Earth Engine project, and
every query runs there. The account must have access to that project and the
project must be registered for Earth Engine. The ID is kept in `localStorage`.

## The 2023 cotton map

One k-means model (k = 20) is trained on AlphaEarth 2023 embeddings for the
whole province, and the cluster that passes a Sentinel-2 phenology rule
(cluster 13) is taken as cotton. It replaces an earlier version that clustered
each district separately and missed cotton in Sanghar and Khairpur.

1. `gee/01_export_clusters_sindh_2023.js` exports the cluster map.
2. `gee/02_sample_fields_2023.js` draws the sample fields.
3. `python build_2023_layers.py` writes `docs/data/` from `data_sources/`.

Across 17 district units, mapped and official 2023–24 areas agree with
r = 0.90 and RMSE 17.3 thousand ha; the Sindh total is 17% too low. Only 2023 is
mapped, so the app shows no cotton area for other seasons. The `precompute_*`
and `fix_timedout_*` scripts and `skills.js` belong to the earlier version.

## Train your own model

**Train your own model** in the header opens a three-step dialog: upload GPS
points, check the district and season, choose a model. The orange `District`
dropdown sets the working district for the map and for training.

| Step | Where |
|---|---|
| Template, CSV checks, stratified split | `frontend/src/ml/csv.js` |
| Points inside the selected district | `frontend/src/ml/pointsInDistrict.js` |
| Models, comparison, map layer, field outlines | `frontend/src/ee/classify.js` |
| Dialog | `frontend/src/components/TrainModelModal.jsx` |

- **Models:** Random Forest, Gradient Tree Boosting and Support Vector Machine
  (RBF kernel, bands standardized with the training points). *Compare all three*
  scores them on the same held-out points, with 95% Wilson intervals.
- **Map:** the whole result is an Earth Engine tile layer. Clicking it outlines
  the field there: the seasonal composite is segmented (SNIC) and the segment
  under the click is cut to predicted cotton. Outlines are approximate.
- **Field panel:** climate as for the sample fields; NDVI is ranked against all
  cotton the model predicted in the district.

### CSV format

Required columns: `latitude`, `longitude`, `class`. Optional: `label`, `notes`.
Comment lines starting with `#` are ignored, and comma, semicolon and tab
delimiters are all accepted. Common header spellings (`lat`, `lon`, `lng`, `x`,
`y`) are recognised, and the `class` column accepts `1`/`0` or words such as
`cotton`/`non_cotton`.

`class = 1` means cotton; `class = 0` means anything else. Both classes are
required — a one-class upload is rejected, because a classifier with no
counter-examples labels everything cotton. The hard minimum is 5 points per
class; the dialog nudges toward 30+.

### Model

1. Three Sentinel-2 SR composites per season — early (15 Apr – 15 Jun), peak
   (15 Jul – 15 Sep) and late (15 Sep – 15 Nov) — so cotton's phenology
   separates it from rice, sugarcane and fallow ground. Windows that have not
   started yet are skipped and the dialog says so.
2. Cloud Score+ (`cs_cdf >= 0.6`) masking, as in `ee/ndvi.js`.
3. Per window: B3, B4, B8, B11 plus NDVI and NDWI → up to 18 input bands.
4. `ee.Classifier.smileRandomForest` trained on the training split only.
5. The held-out split gives the error matrix, overall accuracy and kappa.
6. The classified image gets a 3×3 majority filter, an optional ESA WorldCover
   cropland mask (class 40, the same mask the district statistics use), and is
   vectorised with `reduceToVectors`. Patches below the minimum area are
   dropped and the largest 1,500 are drawn.

The composite is deliberately **not** `unmask`ed: a training point with no
clear pixel is dropped by `sampleRegions` rather than trained on a fabricated
value, which is what the "no imagery at your points" error relies on. The
dialog reports how many of the requested points actually survived sampling.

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
```

The same value is read from repository secrets at build time in
`.github/workflows/deploy.yml`: `VITE_GOOGLE_CLIENT_ID`.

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
| `docs/data/fields/<district>.geojson` | Up to 60 randomly sampled cotton patches (3–50 ha) per district, loaded only when that district is selected |
| `docs/data/field_points.json` | 905 field centroids used for the live NDVI percentile |
| `docs/data/sindh_district_stats.json` | Per-district cropland, mapped cotton area (2023) and official area (2023–24) |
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
| "Google did not let this account use the project" | The project ID is mistyped, belongs to another account, or is not registered for Earth Engine. |
| `Caller does not have permission` on an EE query | The signed-in account has no Earth Engine access, or the project has no EE API enabled. |
| Sign-in popup closes immediately | Browser blocked the popup, or `VITE_GOOGLE_CLIENT_ID` is empty. |
| Live queries silently fall back to precomputed data | The header now shows the Earth Engine error next to the sign-in button. |
