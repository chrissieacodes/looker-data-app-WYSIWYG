# Looker Data App Copilot

**Looker Data App Copilot** is a Looker Extension and visual editor for building, refining, and publishing governed **Looker Data Apps** (single-file Lit + Highcharts + AG Grid apps running on LookML and Looker permissions).

Users can build apps conversationally with Vertex AI Gemini, drag and resize tiles on a 96-column WYSIWYG canvas, browse live LookML models/metrics/dimensions, preview raw data and Looker SQL, add 1-click Page Filters, reuse team templates, and publish directly to Looker under **each signed-in user's own Looker permissions** (zero shared Looker API3 keys).

---

## How It Works (Architecture)

```text
Browser (Looker UI -> Applications -> Data App Copilot)
  ├── Looker core40SDK (user's active Looker session)
  │     └── LookML models/explores/fields, live chart queries, SQL, Data Preview, folder list,
  │         and agent LookML lookups via reverse client-tool calls
  └── Looker fetchProxy (user's Google IAP Bearer token, zero third-party cookies)
        └── Cloud Run Backend (Python 3.11, Direct IAP, zero external Python deps)
              ├── Vertex AI Gemini (async 12s long-poll jobs with live step progress)
              ├── GCS FUSE (/data) -> isolated per-user drafts/templates + shared org templates
              └── On-demand Looker OAuth 2.0 PKCE (one-time approval for Publish & Import)
```

### Key Capabilities
* **Single Sign-In Startup inside Looker:** Daily browsing, querying, previewing, filtering, and Gemini drafting all run on the user's existing Looker session (`core40SDK`) plus one Google IAP sign-in. Looker OAuth is only requested once on demand when publishing or importing.
* **Agent Mode + Live 96-Column WYSIWYG Canvas:** Generate a new Data App from text, screenshots, videos, or voice, then refine visually with drag/drop, 8-way resize, Snap vs. Overlap modes, 8 color palette templates, tile shape morphing, and **Pick Element** styling.
* **Simple 1-Click Page Filters:** Pick any LookML dimension in the Data panel (or ask Gemini) to inject a live `<app-select>` filter bar populated from real Looker values (or date presets) and automatically wired to every matching chart, KPI, and table.
* **Queries Panel + Data Preview Workbench + `Explore from here`:** Inspect every LookML query and compiled SQL behind the app, profile column statistics, export CSV, and jump straight into Looker Explore from any chart.
* **Full-App & Component Template Library:** Includes Looker starter templates and org-wide team templates (design + editable prompt, gated by the `save_template` User Attribute) plus reusable component tiles.
* **Safe Publishing & GitHub Export:** Never publishes autonomously; enforces human confirmation, warns before overwriting another user's Data App, and audits apps for secrets/proprietary data before GitHub export.

---

## Unbundled Source Code Map (Read Every Piece)

Looker serves a single compiled file (`bundle.js`) from the LookML project, **but this repository contains the full, unbundled, human-readable source code** for every part of the app:

| Path | What It Does |
| --- | --- |
| `extension-build/entry.js` | Looker Extension Framework entrypoint — connects to the Looker host (`chattyTimeout: 180000`), reads scoped User Attributes, captures Looker's CSP nonce for `srcdoc` previews, and mounts `<data-app-copilot>`. |
| `extension/sdk-bridge.js` | Dual-mode transport bridge — routes LookML metadata, queries, SQL, folders, and agent LookML tool calls through Looker's `core40SDK`, handles Google IAP OAuth + on-demand Looker OAuth PKCE, and drives the 12-second async agent long-poll loop. |
| `extension/copilot-app.js` | Complete frontend Web Component — topbar, Agent Mode chat, Canvas stage, dockable/floatable panels (Agent, Data, Page Filters, Format, Queries, Templates, Data Preview), and Publish / Import / GitHub modals. |
| `extension/canvas-overlay.js` | Interactive overlay injected into the live Data App preview iframe — 96-column grid drag/resize, hover outlines, **Pick Element** inspection, keyboard shortcuts (`Cmd/Ctrl+Z/C/V/D`), and `Explore from here` overlay button. |
| `extension/index.html` | Standalone / local browser entrypoint — loads `copilot-app.js` and `sdk-bridge.js` **directly as unbundled ES modules** with zero build step. |
| `backend/server.py` | Zero-dependency Python 3.11 threaded HTTP server — REST routes, async long-poll agent job manager + reverse client-tool bridge, preview `srcdoc` renderer, and per-user `/data/users/<uid>/` storage isolation. |
| `backend/agent_engine.py` | Vertex AI Gemini tool-calling engine — loads official Looker Data Apps skills, executes canvas/filter/recipe/LookML tools, emits live progress events, and retries transient `429`/`5xx` errors with backoff. |
| `backend/app_ops.py` | Deterministic source operations on `app.js` — 96-column grid moves/resizes/swaps, styling, managed Page Filters (`<app-select>` + `getEffectiveFilters`), tile/query extraction, and component templates. |
| `backend/looker_oauth.py` | Per-user Looker OAuth 2.0 PKCE handshake, multi-instance-safe session & handoff store, OAuth LookML explorer/verifier, and Looker API 4.0 Data App publisher (zero API3 keys). |
| `backend/app_templates.py` | Starter Looker templates and shared org-wide Full-App Template library with LookML field rebinding. |
| `backend/github_export.py` | Secret/proprietary-data auditor, sanitizer, README generator, and GitHub ZIP/PR exporter. |
| `manifest.lkml` | Looker Extension manifest declaring entitlements (`core_api_methods`, `oauth2_urls`, `external_api_urls`, `scoped_user_attributes`). |
| `Dockerfile` | Self-contained Cloud Run container — installs the official Looker Data Apps toolkit non-interactively and layers `backend/` + `extension/` on top. |

> **Want an unminified single-file bundle for debugging inside Looker?**
> Run `npm run build:readable` inside `extension-build/` to emit `extension/bundle.readable.js` with full variable names and comments intact.

---

## Install & Deploy on Your Own Looker Instance

Follow these steps to run Data App Copilot on your own Google Cloud project and Looker instance (zero shared Looker API3 keys required).

### Prerequisites
* A **Google Cloud project** with billing enabled and these APIs turned on:
  `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com`, `aiplatform.googleapis.com`, `storage.googleapis.com`, `iap.googleapis.com`, `secretmanager.googleapis.com`.
* A **Looker** instance (Looker Original or Looker Google Cloud core) with **Extension Framework** and **Data Apps** enabled, plus Admin permissions to create a LookML project, User Attributes, and an OAuth client.
* A **Git repository** (GitHub/GitLab/etc.) to back your Looker LookML extension project.

---

### Step 1 — Create Persistent Storage & IAM Permissions (GCP)

Create a Cloud Storage bucket to persist user drafts, history, templates, OAuth sessions, and async job state at `/data`:

```bash
export PROJECT_ID="<YOUR_GCP_PROJECT>"
export REGION="us-central1"
export BUCKET_NAME="${PROJECT_ID}-data-app-copilot-data"
export LOOKER_HOST="<your-instance.looker.com>" # no https://

gcloud storage buckets create "gs://${BUCKET_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" \
  --uniform-bucket-level-access
```

Grant the Cloud Run runtime service account access to Vertex AI and the GCS bucket (replace `<PROJECT_NUMBER>` with `gcloud projects describe $PROJECT_ID --format='value(projectNumber)'`):

```bash
export SA="<PROJECT_NUMBER>-compute@developer.gserviceaccount.com"

gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${SA}" \
  --role="roles/aiplatform.user"

gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA}" \
  --role="roles/storage.objectAdmin"
```

---

### Step 2 — Deploy the Backend to Cloud Run (with Direct IAP)

Deploy directly from this repository (`data-app-copilot/`) with Direct IAP (`--iap`) and the GCS bucket mounted at `/data`:

```bash
gcloud run deploy looker-data-app-copilot \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --source="." \
  --iap \
  --add-volume="name=copilot-data,type=cloud-storage,bucket=${BUCKET_NAME}" \
  --add-volume-mount="volume=copilot-data,mount-path=/data" \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=${PROJECT_ID},VERTEX_GEMINI_MODEL=gemini-4-neon,COPILOT_MULTI_USER=1,COPILOT_DATA_DIR=/data,LOOKER_OAUTH_ONLY=1,LOOKER_OAUTH_CLIENT_ID=data-app-copilot,LOOKER_BASE_URL=https://${LOOKER_HOST}"
```

Note the resulting service URL, e.g. `https://looker-data-app-copilot-<hash>-uc.a.run.app` (or `https://looker-data-app-copilot-<PROJECT_NUMBER>.us-central1.run.app`). Set it as `CLOUD_RUN_URL`:

```bash
export CLOUD_RUN_URL="<YOUR_CLOUD_RUN_URL>"
```

Grant every tester / user group permission to reach the IAP-protected service:

```bash
gcloud beta iap web add-iam-policy-binding \
  --project="${PROJECT_ID}" \
  --resource-type=cloud-run \
  --region="${REGION}" \
  --service=looker-data-app-copilot \
  --member="group:<your-testers-group@yourdomain.com>" \
  --role="roles/iap.httpsResourceAccessor"
```

---

### Step 3 — Configure Zero-Cookie Google IAP Auth for the Looker Extension

Because Chrome blocks third-party cookies inside the Looker iframe, the extension authenticates to Cloud Run Direct IAP using a Google OIDC Bearer token obtained via Looker's native `oauth2Authenticate`:

1. In **Google Cloud Console → APIs & Services → Credentials**, create an **OAuth 2.0 Client ID** (type **Web application**, Internal consent screen).
2. Under **Authorized redirect URIs**, add:
   ```text
   https://<YOUR_LOOKER_HOST>/extensions/oauth2_redirect
   ```
3. Copy the new Client ID (`<YOUR_GOOGLE_OAUTH_CLIENT_ID>`) and allow it in Cloud Run IAP's `programmaticClients`:

   ```bash
   cat > /tmp/iap-settings.yaml <<EOF
   accessSettings:
     oauthSettings:
       programmaticClients:
         - "<YOUR_GOOGLE_OAUTH_CLIENT_ID>"
   EOF

   gcloud iap settings set /tmp/iap-settings.yaml \
     --project="${PROJECT_ID}" \
     --resource-type=cloud-run \
     --region="${REGION}" \
     --service=looker-data-app-copilot
   ```

---

### Step 4 — Register the Looker OAuth 2.0 PKCE Client (Publish & Import)

Register a Looker OAuth client named `data-app-copilot` on your Looker instance so Publish and Import execute strictly under each user's own Looker account (zero API3 keys on Cloud Run):

* **Client GUID:** `data-app-copilot`
* **Redirect URI:** `https://<YOUR_CLOUD_RUN_URL>/auth/looker/callback`
* **Enabled:** `true`

You can register it via Looker's API Explorer (`POST /api/4.0/oauth_client_apps/data-app-copilot`):

```json
{
  "display_name": "Looker Data App Copilot",
  "description": "Per-user OAuth 2.0 PKCE client for publishing and importing Looker Data Apps",
  "redirect_uri": "https://<YOUR_CLOUD_RUN_URL>/auth/looker/callback",
  "enabled": true
}
```

---

### Step 5 — Update `manifest.lkml`, Build, and Upload to Looker

1. Edit `manifest.lkml` and replace the example URLs in `new_window_external_urls` and `external_api_urls` with your Looker host (`https://<YOUR_LOOKER_HOST>`) and Cloud Run URL (`https://<YOUR_CLOUD_RUN_URL>`).
2. Build `bundle.js` and copy `manifest.lkml` + `bundle.js` into `looker-extension/`:
   ```bash
   cd extension-build && npm install && cd ..
   bash sync-extension-repo.sh
   ```
3. Push the lightweight LookML folder (`looker-extension/`: `manifest.lkml`, `looker_data_app_copilot.model.lkml`, `bundle.js`) to your own LookML Git repository:
   ```bash
   cd looker-extension
   git remote set-url origin <YOUR_LOOKML_GIT_REPO_URL>
   git add -A && git commit -m "Deploy Data App Copilot extension" && git push -u origin main
   ```
4. In Looker (**Develop → Projects → New LookML Project**):
   * Create a blank project named `looker_data_app_copilot`.
   * Connect it to `<YOUR_LOOKML_GIT_REPO_URL>` and add Looker's SSH deploy key (with write access if deploying from Looker IDE).
   * Pull remote changes, verify `looker_data_app_copilot.model.lkml` is configured with a valid connection (in **Develop → Manage LookML Projects → Configure**), validate LookML (`0` errors), and **Deploy to Production**.

---

### Step 6 — Configure Scoped Looker User Attributes

In Looker (**Admin → Users → User Attributes**), create these scoped User Attributes (Looker automatically namespaces them as `<project_name>_<application_name>_<attribute_name>`):

| User Attribute Name | Type | Default / Value | Purpose |
| --- | --- | --- | --- |
| `looker_data_app_copilot_data_app_copilot_copilot_backend_url` | String | `https://<YOUR_CLOUD_RUN_URL>` | Tells the extension where your Cloud Run backend lives (swap backends without rebuilding `bundle.js`). |
| `looker_data_app_copilot_data_app_copilot_copilot_google_oauth_client_id` | String | `<YOUR_GOOGLE_OAUTH_CLIENT_ID>` | Enables 1-click zero-cookie Google IAP sign-in inside Looker. |
| `looker_data_app_copilot_data_app_copilot_copilot_save_template` | String | `true` *(or set per Looker Group)* | Controls who has `save_template` permission to save shared team templates. |

*(Make sure **User Access** is set to **View** for the attributes above so the extension can read them via `extensionSDK.userAttributeGetItem`.)*

---

### Step 7 — Launch & Verify

1. Open Looker → **Applications → Data App Copilot** (make sure you are in **Production** or have deployed to Production).
2. Click **Sign in** once (Google auto-hints your Looker email for IAP).
3. Open **Data**, pick a LookML model/explore, confirm metrics & dimensions load, add a chart and a **Page Filter**, and try a Gemini prompt.
4. Click **Publish** — on your first publish you'll approve the one-time Looker OAuth prompt, after which the Data App publishes directly under your own Looker account.

---

## Running Locally (Unbundled Dev Mode)

When running locally inside a Looker Data Apps toolkit workspace (with `./data-apps-config.json` or `LOOKER_BASE_URL` + `LOOKER_OAUTH_ONLY=1`), the browser loads the **unbundled** ES modules directly from `extension/` — no rebuild needed for quick local iteration:

```bash
python3 data-app-copilot/backend/server.py --host 0.0.0.0 --port 8775
```

Open `http://localhost:8775/` in your browser.

After frontend changes, rebuild the Looker Extension bundle:

```bash
bash data-app-copilot/sync-extension-repo.sh
# Optional: emit unminified bundle for inspection
(cd data-app-copilot/extension-build && npm run build:readable)
```

> **Tip for Dev vs. Prod:** Keep local/dev redirect URIs (`http://localhost:8775/auth/looker/callback`) on a separate dev Looker OAuth client rather than your Production OAuth client.

---

## Subsequent Redeploys

* **Backend-only changes (`backend/`):** Re-run `gcloud run deploy looker-data-app-copilot --project=$PROJECT_ID --region=$REGION --source=.` (Cloud Run automatically preserves your existing `--iap`, env vars, secrets, and `/data` volume mount).
* **Frontend / Extension changes (`extension/`, `extension-build/`, `manifest.lkml`):** Run `bash sync-extension-repo.sh`, push `looker-extension/`, and pull + deploy to Production in Looker.

---

## Troubleshooting

* **`Google sign-in failed` / redirect URI mismatch:** Verify `https://<YOUR_LOOKER_HOST>/extensions/oauth2_redirect` is listed under **Authorized redirect URIs** on your Google OAuth Web Client AND that the Client ID is registered in `gcloud iap settings set` (`programmaticClients`).
* **Extension shows `localhost:8775` or cannot reach backend:** Confirm the exact User Attribute name `looker_data_app_copilot_data_app_copilot_copilot_backend_url` exists with User Access = **View** and matches `external_api_urls` in `manifest.lkml`.
* **Looker OAuth callback fails on first Publish:** Verify `https://<YOUR_CLOUD_RUN_URL>/auth/looker/callback` matches the `redirect_uri` registered on the Looker `data-app-copilot` OAuth client (exact match, no trailing slash).
* **Testers get HTTP 403 from IAP:** Grant them `roles/iap.httpsResourceAccessor` on the `looker-data-app-copilot` Cloud Run service (Step 2).
