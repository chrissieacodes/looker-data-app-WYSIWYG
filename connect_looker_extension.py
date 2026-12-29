#!/usr/bin/env python3
"""Connect the `looker_data_app_copilot` LookML Extension project to GitHub,
validate LookML, deploy to Production, and optionally set the Cloud Run backend URL
on the scoped Looker User Attribute (`copilot_backend_url`).

Usage:
  python3 data-app-copilot/connect_looker_extension.py \
    --git-url git@github.com:chrissieacodes/looker-data-app-copilot-ext.git \
    --backend-url https://looker-data-app-copilot-xxxx.us-central1.run.app
"""

from __future__ import annotations

import argparse
import json
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CONFIG_PATH = REPO_ROOT / "data-apps-config.json"
PROJECT_ID = "looker_data_app_copilot"
UA_BACKEND_URL = "looker_data_app_copilot_data_app_copilot_copilot_backend_url"


def looker_client():
    if not CONFIG_PATH.is_file():
        raise RuntimeError(f"Missing {CONFIG_PATH}. Run python3 scripts/bootstrap.py first.")
    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    base = (cfg.get("base_url") or cfg.get("looker_base_url") or "").rstrip("/")
    ctx = ssl.create_default_context()
    body = urllib.parse.urlencode(
        {"client_id": cfg["client_id"], "client_secret": cfg["client_secret"]}
    ).encode("utf-8")
    tok = json.loads(
        urllib.request.urlopen(
            urllib.request.Request(f"{base}/api/4.0/login", data=body, method="POST"),
            context=ctx,
        ).read()
    )["access_token"]

    def api(path: str, method: str = "GET", payload=None, raw_text: bool = False):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Authorization": f"token {tok}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, context=ctx, timeout=60) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return raw if raw_text else (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Looker HTTP {e.code} on {method} {path}: {e.read().decode()[:400]}") from e

    return base, api


def main() -> int:
    ap = argparse.ArgumentParser(description="Wire Data App Copilot Looker Extension to GitHub & Cloud Run")
    ap.add_argument("--git-url", default="", help="SSH GitHub repo URL (e.g. git@github.com:org/repo.git)")
    ap.add_argument("--branch", default="main", help="Production branch name (default: main)")
    ap.add_argument("--backend-url", default="", help="Deployed Cloud Run HTTPS URL")
    ap.add_argument("--skip-deploy", action="store_true", help="Connect Git without deploying to production")
    args = ap.parse_args()

    base, api = looker_client()
    api("/api/4.0/session", method="PATCH", payload={"workspace_id": "dev"})

    if args.backend_url:
        clean_url = args.backend_url.strip().rstrip("/")
        uas = api("/api/4.0/user_attributes?fields=id,name")
        match = next((u for u in uas if u.get("name") == UA_BACKEND_URL), None)
        if not match:
            raise RuntimeError(f"User attribute '{UA_BACKEND_URL}' not found on {base}.")
        api(
            f"/api/4.0/user_attributes/{match['id']}",
            method="PATCH",
            payload={"default_value": clean_url},
        )
        print(f"✓ Set Looker User Attribute {UA_BACKEND_URL} = {clean_url}")

    if args.git_url:
        git_url = args.git_url.strip()
        # Step 1: Attach git_remote_url first so Looker clones & discovers remote branches
        api(
            f"/api/4.0/projects/{PROJECT_ID}",
            method="PATCH",
            payload={
                "git_remote_url": git_url,
                "git_service_name": "github",
                "pull_request_mode": "off",
            },
        )
        print(f"✓ Connected Looker project '{PROJECT_ID}' -> {git_url}")

        # Step 2: Set production branch now that Looker knows the remote branches
        try:
            api(
                f"/api/4.0/projects/{PROJECT_ID}",
                method="PATCH",
                payload={"git_production_branch_name": args.branch},
            )
            print(f"✓ Set production branch -> {args.branch}")
        except Exception as exc:
            print(f"⚠ production branch note: {exc}")

        # Pull latest from GitHub remote & reset to production branch
        try:
            api(f"/api/4.0/projects/{PROJECT_ID}/reset_to_production", method="POST")
            print("✓ Synced LookML project with remote branch")
        except Exception as exc:
            print(f"⚠ reset_to_production note: {exc}")

        # Validate LookML
        val = api(f"/api/4.0/projects/{PROJECT_ID}/validate", method="POST")
        errs = val.get("errors") or []
        if errs:
            print(f"⚠ LookML validation reported {len(errs)} issue(s):")
            for err in errs[:8]:
                print("  -", err.get("message"))
        else:
            print("✓ LookML validation passed with 0 errors")

        if not args.skip_deploy:
            try:
                api(f"/api/4.0/projects/{PROJECT_ID}/deploy_to_production", method="POST")
                print("✓ Deployed LookML Extension to Production!")
            except Exception as exc:
                print(f"⚠ deploy_to_production note (you can also click Deploy in Looker IDE): {exc}")

    print(f"\nOpen Extension in Looker:\n  {base}/extensions/{PROJECT_ID}::data_app_copilot")
    return 0


if __name__ == "__main__":
    sys.exit(main())
