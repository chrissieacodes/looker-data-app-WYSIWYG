# Looker Data App Copilot

Looker Data App Copilot is a Looker Extension and visual editor for building, refining, and publishing governed Looker Data Apps.

Users can build apps conversationally with Gemini, drag and resize tiles on a 96-column visual canvas, browse live LookML models, metrics, and dimensions, preview raw data and Looker SQL, add one-click page filters, and publish directly to Looker under each signed-in user's own Looker permissions.

## How it works

```text
Browser (Looker UI -> Applications -> Data App Copilot)
  |-- Looker core40SDK (user's active Looker session)
  |     LookML models, explores, fields, live chart queries, SQL,
  |     Data Preview, folder list, and agent LookML lookups
  |-- Looker fetchProxy (user's Google IAP sign-in token)
        Cloud Run Backend (Python 3.11, Direct IAP)
          |-- Gemini (async 12s long-poll jobs with live progress)
          |-- Cloud Storage (/data) for per-user drafts and history
          |-- Looker OAuth 2.0 PKCE when publishing or importing apps
```

### Capabilities
* Browsing LookML models, previewing data, running charts, adding filters, and drafting apps inside Looker use the user's existing Looker session plus a Google IAP sign-in.
* Looker OAuth is requested when publishing or importing an app so that the action runs under the signed-in user's Looker account.
* Users can start from text, screenshots, videos, or voice in Agent Mode, then switch to the 96-column draggable canvas with 8-way resize, Snap or Overlap layout modes, color palette templates, tile shapes, and Pick Element styling.
* Users can pick any LookML dimension in the Data panel to add a working page filter populated from live Looker values or date presets and wired to matching charts, KPIs, and tables.
* The Queries panel and Data Preview workbench show every LookML query and compiled SQL behind the app, compute column stats, export up to 500 rows to CSV, and link directly to Explore from here in Looker.
* Each user can add their own custom Markdown skills in the Skills panel.

## Unbundled source code map

Looker serves a single compiled file (`bundle.js`) from the LookML project, while this repository holds the unbundled, readable source files for every part of the app:

| Path | Description |
| --- | --- |
| `extension-build/entry.js` | Looker Extension entrypoint. Connects to the Looker host with a 180-second Chatty timeout, reads scoped User Attributes, captures Looker's CSP nonce for preview frames, and mounts the app. |
| `extension/sdk-bridge.js` | Transport bridge. Routes LookML metadata, queries, SQL, folders, and agent LookML lookups through Looker's `core40SDK`, handles Google IAP and Looker OAuth sign-in, and runs the 12-second agent polling loop. |
| `extension/copilot-app.js` | Frontend UI Web Component. Renders the topbar, Agent Mode chat, Canvas stage, dockable panels (Agent, Data, Page Filters, Format, Queries, Templates, Data Preview), and Publish, Import, and Export modals. |
| `extension/canvas-overlay.js` | Interactive overlay loaded inside the Data App preview frame. Handles 96-column drag and resize, hover outlines, Pick Element inspection, keyboard shortcuts, and the Explore from here button. |
| `extension/index.html` | Local browser entrypoint that loads `copilot-app.js` and `sdk-bridge.js` directly as unbundled ES modules. |
| `backend/server.py` | Python 3.11 threaded HTTP server. Serves REST endpoints, runs async long-poll agent jobs and client-tool lookups, renders preview frames, and isolates user files under `/data/users/<uid>/`. |
| `backend/agent_engine.py` | Gemini tool-calling engine. Loads the installed Looker Data Apps skills, runs canvas, filter, recipe, and LookML tools, reports live step progress, and retries transient errors. |
| `backend/app_ops.py` | Source code helpers for `app.js`. Handles 96-column grid edits, tile styling, managed page filters, query extraction, and saved component snippets. |
| `backend/looker_oauth.py` | Per-user Looker OAuth 2.0 PKCE flow, session storage, LookML verification, and Looker API 4.0 Data App publishing. |
| `backend/app_templates.py` | Starter templates and saved full-app template storage with LookML field rebinding. |
| `backend/github_export.py` | Packages an app into a downloadable ZIP or GitHub commit/PR with a generated README and basic pre-export checks. |
| `manifest.lkml` | Looker Extension manifest declaring API entitlements, allowed URLs, and scoped User Attributes. |
| `Dockerfile` | Cloud Run container image. Installs the official Looker Data Apps toolkit and adds `backend/` and `extension/` on top. |

If you want an unminified single-file bundle for debugging inside Looker, run `npm run build:readable` inside `extension-build/` to generate `extension/bundle.readable.js`.

## Changing the model

You can change the default model without editing code by setting the `VERTEX_GEMINI_MODEL` environment variable on Cloud Run. To add, remove, or swap to a different model provider altogether, edit `ALLOWED_MODELS` and `call_vertex_generate` in `backend/agent_engine.py`.

## Install and deploy on your own Looker instance

Follow these steps to deploy Data App Copilot to your own Google Cloud project and Looker instance.

### Prerequisites
* A Google Cloud project with billing enabled and these APIs turned on: `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com`, `aiplatform.googleapis.com`, `storage.googleapis.com`, `iap.googleapis.com`, and `secretmanager.googleapis.com`.
* A Looker instance (Looker Original or Looker Google Cloud core) with Extension Framework and Data Apps enabled, plus Admin access to create a LookML project, User Attributes, and an OAuth client.
* A Git repository to back your Looker LookML extension project.

### Step 1. Create persistent storage and IAM permissions in GCP

Create a Cloud Storage bucket to store user drafts, edit history, templates, OAuth sessions, and async job state at `/data`:

```bash
export PROJECT_ID="<YOUR_GCP_PROJECT>"
export REGION="us-central1"
export BUCKET_NAME="${PROJECT_ID}-data-app-copilot-data"
export LOOKER_HOST="<your-instance.looker.com>" # without https://

gcloud storage buckets create "gs://${BUCKET_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" \
  --uniform-bucket-level-access
```

Grant the Cloud Run runtime service account access to Gemini and the storage bucket (get `<PROJECT_NUMBER>` from `gcloud projects describe $PROJECT_ID --format='value(projectNumber)'`):

```bash
export SA="<PROJECT_NUMBER>-compute@developer.gserviceaccount.com"

gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${SA}" \
  --role="roles/aiplatform.user"

gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA}" \
  --role="roles/storage.objectAdmin"
```

### Step 2. Deploy the backend to Cloud Run with Direct IAP

Deploy from `data-app-copilot/` with Direct IAP (`--iap`) and mount the Cloud Storage bucket at `/data`:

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

Save the deployed service URL as `CLOUD_RUN_URL`, then grant your users or tester group access through IAP:

```bash
export CLOUD_RUN_URL="<YOUR_CLOUD_RUN_URL>"

gcloud beta iap web add-iam-policy-binding \
  --project="${PROJECT_ID}" \
  --resource-type=cloud-run \
  --region="${REGION}" \
  --service=looker-data-app-copilot \
  --member="group:<your-testers-group@yourdomain.com>" \
  --role="roles/iap.httpsResourceAccessor"
```

### Step 3. Configure Google OAuth for Cloud Run IAP inside Looker

Because browsers block third-party cookies inside embedded frames, the extension signs in to Cloud Run IAP with a Google OIDC token obtained through Looker's `oauth2Authenticate`:

1. In Google Cloud Console under APIs & Services > Credentials, create an OAuth 2.0 Client ID (Web application, Internal).
2. Add this URL under Authorized redirect URIs:
   ```text
   https://<YOUR_LOOKER_HOST>/extensions/oauth2_redirect
   ```
3. Register that Client ID in Cloud Run IAP `programmaticClients`:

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

### Step 4. Register the Looker OAuth 2.0 PKCE client

Register a Looker OAuth client named `data-app-copilot` on your Looker instance so Publish and Import run under each user's own Looker account. You can create it through Looker's API Explorer (`POST /api/4.0/oauth_client_apps/data-app-copilot`):

```json
{
  "display_name": "Looker Data App Copilot",
  "description": "Per-user OAuth 2.0 PKCE client for publishing and importing Looker Data Apps",
  "redirect_uri": "https://<YOUR_CLOUD_RUN_URL>/auth/looker/callback",
  "enabled": true
}
```

### Step 5. Update `manifest.lkml`, build, and upload to Looker

1. Edit `manifest.lkml` and replace the example hostnames in `new_window_external_urls` and `external_api_urls` with `https://<YOUR_LOOKER_HOST>` and `https://<YOUR_CLOUD_RUN_URL>`.
2. Build `bundle.js` and copy `manifest.lkml` and `bundle.js` into `looker-extension/`:
   ```bash
   cd extension-build && npm install && cd ..
   bash sync-extension-repo.sh
   ```
3. Push `looker-extension/` (`manifest.lkml`, `looker_data_app_copilot.model.lkml`, and `bundle.js`) to your LookML Git repository:
   ```bash
   cd looker-extension
   git remote set-url origin <YOUR_LOOKML_GIT_REPO_URL>
   git add -A && git commit -m "Deploy Data App Copilot extension" && git push -u origin main
   ```
4. In Looker under Develop > Projects > New LookML Project, create a blank project named `looker_data_app_copilot`.
5. Connect it to `<YOUR_LOOKML_GIT_REPO_URL>`, add Looker's SSH deploy key to the repo, pull remote changes, configure a valid database connection for `looker_data_app_copilot.model.lkml`, validate LookML, and deploy to Production.

### Step 6. Create the scoped Looker User Attributes

In Looker under Admin > Users > User Attributes, create these three User Attributes with User Access set to View:

| User Attribute Name | Type | Value | Purpose |
| --- | --- | --- | --- |
| `looker_data_app_copilot_data_app_copilot_copilot_backend_url` | String | `https://<YOUR_CLOUD_RUN_URL>` | Points the extension at your Cloud Run backend without rebuilding `bundle.js`. |
| `looker_data_app_copilot_data_app_copilot_copilot_google_oauth_client_id` | String | `<YOUR_GOOGLE_OAUTH_CLIENT_ID>` | Enables Google IAP sign-in inside Looker. |
| `looker_data_app_copilot_data_app_copilot_copilot_save_template` | String | `true` (or per group) | Controls which users can save shared templates. |

### Step 7. Open and verify in Looker

1. Open Applications > Data App Copilot in Looker.
2. Click Sign in to complete the Google IAP sign-in.
3. Open the Data panel, pick a LookML model and explore, confirm metrics and dimensions load, add a chart and a page filter, and send a Gemini prompt.
4. Click Publish to verify the Looker OAuth prompt and confirm the published Data App appears under your Looker account.

## Running locally in unbundled dev mode

Inside a Looker Data Apps toolkit workspace (with `./data-apps-config.json` or `LOOKER_BASE_URL` and `LOOKER_OAUTH_ONLY=1`), run the local server to load the unbundled ES modules directly from `extension/`:

```bash
python3 data-app-copilot/backend/server.py --host 0.0.0.0 --port 8775
```

Open `http://localhost:8775/` in your browser. After frontend edits, rebuild the Looker bundle:

```bash
bash data-app-copilot/sync-extension-repo.sh
```

Keep local dev redirect URIs (`http://localhost:8775/auth/looker/callback`) on a separate dev Looker OAuth client rather than your Production OAuth client.

## Redeploying updates

* After backend changes in `backend/`, re-run `gcloud run deploy looker-data-app-copilot --project=$PROJECT_ID --region=$REGION --source=.` to update the container while keeping your existing IAP, env vars, secrets, and `/data` volume mount.
* After frontend or manifest changes in `extension/`, `extension-build/`, or `manifest.lkml`, run `bash sync-extension-repo.sh`, push `looker-extension/`, and pull and deploy to Production in Looker.

## Troubleshooting

* If Google sign-in fails with a redirect URI mismatch, check that `https://<YOUR_LOOKER_HOST>/extensions/oauth2_redirect` is listed on your Google OAuth Web Client and that the Client ID is registered under `programmaticClients` in Cloud Run IAP settings.
* If the extension points to `localhost:8775` or cannot reach the backend, check that `looker_data_app_copilot_data_app_copilot_copilot_backend_url` has User Access set to View and matches `external_api_urls` in `manifest.lkml`.
* If the Looker OAuth callback fails during Publish, verify that `https://<YOUR_CLOUD_RUN_URL>/auth/looker/callback` matches the exact `redirect_uri` on the `data-app-copilot` Looker OAuth client with no trailing slash.
* If testers receive HTTP 403 from IAP, grant them `roles/iap.httpsResourceAccessor` on the `looker-data-app-copilot` Cloud Run service.
