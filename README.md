# Looker Data App Copilot (WYSIWYG Canvas + Vertex AI Gemini 4 + Looker Extension)

A **Looker Extension + Cloud Run Vertex AI Gemini 4 Data Agent + WYSIWYG Canvas** where business users and developers co-edit governed Looker Data Apps visually or conversationally, inspect every LookML query and jump directly to **Explore from here**, reuse Looker & team Full-App Templates, and publish directly to Looker under **each signed-in user's own Looker OAuth 2.0 PKCE identity** (zero shared Looker API3 keys).

## Architecture
- **Frontend (`extension/`, `extension-build/`):** Lit/Web Component WYSIWYG Canvas (`copilot-app.js`), interactive grid/element overlay (`canvas-overlay.js`), and dual-mode bridge (`sdk-bridge.js`) supporting both Standalone Cloud Run and Looker Extension Framework (`extensionSDK.oauth2Authenticate` + `serverProxy` + `<iframe srcdoc>`).
- **Backend (`backend/`):** Zero-dependency Python 3.11 HTTP service (`server.py`), Vertex AI Gemini 4 tool-calling agent (`agent_engine.py`), deterministic AST/grid operations (`app_ops.py`), Full-App Template library (`app_templates.py`), per-user Looker OAuth 2.0 PKCE engine & publisher (`looker_oauth.py`), and safe GitHub exporter (`github_export.py`).
- **Looker Extension Packaging (`manifest.lkml`, `sync-extension-repo.sh`):** Builds `extension/bundle.js` via `esbuild` and syncs `manifest.lkml` + `bundle.js` into a lightweight LookML repo for Looker.

## Highlights
- **Per-User Looker OAuth 2.0 PKCE (Zero API3 Keys on Cloud Run):** Every LookML lookup, live query, verification check, folder listing, and published Data App runs strictly as the signed-in Looker user.
- **Agent-Only Mode + Live WYSIWYG Canvas:** Start from natural language, screenshots/videos, or voice, then switch seamlessly to the 96-column draggable grid (Snap or Overlap), 8-way resize, tile shape morphing, 8 color palette templates, and universal **Pick Element** styling.
- **Queries Transparency Panel + `Explore from here`:** Lists every governed LookML query across the app with inline sample preview, live Looker-compiled SQL, and one-click `Explore from here` deep links on every chart.
- **Full-App Template Library + Component Tiles:** 3 Looker-managed starter templates + team full-app templates (design & editable prompt only, live PNG preview thumbnails, `save_template` permission gating, and smart LookML field rebinding).

## Run Locally (Dev Mode)
From a Looker Data Apps toolkit workspace root (with `./data-apps-config.json` or `LOOKER_BASE_URL` + `LOOKER_OAUTH_ONLY=1`):
```bash
python3 data-app-copilot/backend/server.py --host 0.0.0.0 --port 8775
```
Rebuild the Looker Extension bundle after frontend changes:
```bash
bash data-app-copilot/sync-extension-repo.sh
```

## Deploy to Cloud Run (Zero Shared Looker API3 Keys + Direct IAP)
1. Register a Looker OAuth 2.0 PKCE client (`data-app-copilot`) on your Looker instance allowing:
   - `https://<your-cloud-run-url>/auth/looker/callback`
   - `https://<your-looker-host>/extensions/oauth2_redirect` (for Looker Extension mode)
2. Deploy from `data-app-copilot/` with Direct IAP (`--iap`) and `LOOKER_OAUTH_ONLY=1`:
   ```bash
   gcloud run deploy looker-data-app-copilot \
     --project=<YOUR_GCP_PROJECT> \
     --region=us-central1 \
     --source=data-app-copilot \
     --iap \
     --set-env-vars="GOOGLE_CLOUD_PROJECT=<YOUR_GCP_PROJECT>,VERTEX_GEMINI_MODEL=gemini-4-neon,COPILOT_MULTI_USER=1,COPILOT_DATA_DIR=/data,LOOKER_OAUTH_ONLY=1,LOOKER_OAUTH_CLIENT_ID=data-app-copilot,LOOKER_BASE_URL=https://<your-looker-host>" \
     --set-secrets="COPILOT_SHARED_SECRET=copilot-shared-secret:latest"
   ```
3. *(For Looker Extension zero-cookie IAP)* Create an Internal Google OAuth 2.0 Web Client with redirect URI `https://<your-looker-host>/extensions/oauth2_redirect`, register its Client ID in Cloud Run IAP `accessSettings.oauthSettings.programmaticClients` via `gcloud iap settings set`, and set Looker User Attribute `copilot_google_oauth_client_id`.
