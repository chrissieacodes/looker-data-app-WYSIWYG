# Cloud Run Deployment for Looker Data App Copilot (Vertex AI Gemini 4 + Official Data Apps Toolkit)
#
# Self-contained build context (`data-app-copilot/`):
#   - Never uploads repo-root `data-apps-config.json`, `apps/`, or `node_modules/`!
#   - Installs the latest official Looker Data Apps toolkit non-interactively from:
#       https://dl.google.com/looker-data-apps/install.sh
#     so the Vertex AI agent always has official skills, recipes, verify-app.py,
#     explore-model.py, publish-data-app.py, and runtime!
#
# Deploy from repo root (Zero shared Looker API3 keys — Per-User Looker OAuth 2.0 PKCE + Direct IAP):
#   gcloud run deploy looker-data-app-copilot \
#     --source data-app-copilot --region us-central1 --iap \
#     --set-env-vars GOOGLE_CLOUD_PROJECT=$PROJECT_ID,VERTEX_GEMINI_MODEL=gemini-4-neon,COPILOT_MULTI_USER=1,COPILOT_DATA_DIR=/data,LOOKER_OAUTH_ONLY=1,LOOKER_OAUTH_CLIENT_ID=data-app-copilot,LOOKER_BASE_URL=https://looker.cloud-bi-opm.com

FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bash nodejs chromium \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install official Looker Data Apps toolkit non-interactively:
# Passing `--upgrade` with a temporary `{}` config skips interactive credential prompts in bootstrap.py,
# then removes the placeholder immediately (server.py materializes runtime config from Secret Manager).
RUN echo '{}' > /app/data-apps-config.json \
    && DATA_APPS_NON_INTERACTIVE=1 DATA_APPS_SKIP_VERIFY=1 DATA_APPS_UPGRADE_MODE=1 \
       bash -c 'bash <(curl -fsSL https://dl.google.com/looker-data-apps/install.sh) --upgrade /app' \
    && rm -f /app/data-apps-config.json

# Layer Looker Data App Copilot Extension & Vertex AI Gemini 4 Agent on top
# (server.py materializes runtime Looker config from Secret Manager env vars on Cloud Run)
COPY backend/ /app/data-app-copilot/backend/
COPY extension/ /app/data-app-copilot/extension/
COPY user-skills/ /app/data-app-copilot/user-skills/
COPY user-templates/ /app/data-app-copilot/user-templates/
COPY manifest.lkml /app/data-app-copilot/manifest.lkml

RUN mkdir -p \
    /app/apps \
    /app/data-app-copilot/user-templates \
    /app/data-app-copilot/app-templates \
    /app/data-app-copilot/user-skills \
    /app/data-app-copilot/user-custom-viz \
    /data

ENV PYTHONUNBUFFERED=1
ENV HOST=0.0.0.0
ENV PORT=8080
ENV VERTEX_GEMINI_MODEL=gemini-4-neon

EXPOSE 8080

CMD ["python3", "/app/data-app-copilot/backend/server.py"]
