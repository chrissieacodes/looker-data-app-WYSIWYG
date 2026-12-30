#!/usr/bin/env python3
"""Looker Data App Copilot — Single-OAuth Looker Extension & Vertex AI Agent Service.

Runs identically:
  - Locally (`python3 data-app-copilot/backend/server.py --port 8775`) against `./data-apps-config.json`
  - On Cloud Run (`PORT=8080`), called natively by the Looker Extension via `extensionSDK.serverProxy`
    (zero double-OAuth for Looker users: Looker handles user auth, Cloud Run SA calls Vertex AI).
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import datetime
import hashlib
import hmac
import http.cookies
import http.server
import json
import mimetypes
import os
import re
import secrets
import shutil
import socketserver
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND_DIR))

import agent_engine  # noqa: E402
import app_ops  # noqa: E402
import app_templates  # noqa: E402
import github_export  # noqa: E402
import looker_oauth  # noqa: E402

_ACTIVE_PORT = 8775

COPILOT_DIR = BACKEND_DIR.parent
REPO_ROOT = COPILOT_DIR.parent
EXTENSION_DIR = COPILOT_DIR / "extension"
APPS_DIR = REPO_ROOT / "apps"
RUNTIME_DIR = REPO_ROOT / "runtime"
CONFIG_PATH = REPO_ROOT / "data-apps-config.json"

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")

_config_cache: dict[str, Any] | None = None
_token_lock = threading.Lock()
_token_state: dict[str, Any] = {"access_token": None, "expires_at": 0.0}
_EPHEMERAL_SIGN_KEY = secrets.token_hex(32)
_preview_sid_lock = threading.Lock()
_preview_sid_map: dict[str, tuple[float, str]] = {}


def _signing_key() -> bytes:
    return (os.environ.get("COPILOT_SHARED_SECRET") or _EPHEMERAL_SIGN_KEY).encode("utf-8")


def mint_preview_token(user_id: str = "", oauth_sid: str = "") -> str:
    """Mint a short-lived HMAC-signed preview token so `<iframe src=...>` and headless
    Chrome thumbnail/PNG capture load only this Looker user's isolated workspace &
    OAuth session without ever exposing `COPILOT_SHARED_SECRET` or OAuth tokens in URLs.
    """
    uid = re.sub(r"[^a-zA-Z0-9_-]", "", str(user_id or ""))[:48] or "default"
    exp = int(time.time()) + 86400
    nonce = secrets.token_hex(4) if oauth_sid else ""
    msg = f"{uid}.{exp}.{nonce}" if nonce else f"{uid}.{exp}"
    sig = hmac.new(_signing_key(), msg.encode("utf-8"), hashlib.sha256).hexdigest()[:24]
    tok = f"{msg}.{sig}"
    if oauth_sid:
        with _preview_sid_lock:
            now = time.time()
            for k in [k for k, v in _preview_sid_map.items() if v[0] < now]:
                _preview_sid_map.pop(k, None)
            _preview_sid_map[tok] = (now + 7200, oauth_sid)
    return tok


def lookup_preview_oauth_sid(token: str) -> str:
    raw = str(token or "").strip()
    if not raw:
        return ""
    with _preview_sid_lock:
        hit = _preview_sid_map.get(raw)
        if hit and time.time() < hit[0]:
            return hit[1]
    return ""


def verify_preview_token(token: str) -> str | None:
    raw = str(token or "").strip()
    parts = raw.split(".")
    if len(parts) not in (3, 4):
        return None
    uid = parts[0]
    exp_s = parts[1]
    sig = parts[-1]
    msg = ".".join(parts[:-1])
    try:
        exp = int(exp_s)
    except ValueError:
        return None
    if time.time() > exp:
        return None
    expected = hmac.new(_signing_key(), msg.encode("utf-8"), hashlib.sha256).hexdigest()[:24]
    if not hmac.compare_digest(sig, expected):
        return None
    return "" if uid == "default" else uid


def _is_multi_user_enabled() -> bool:
    return bool(
        os.environ.get("COPILOT_DATA_DIR")
        or os.environ.get("COPILOT_MULTI_USER") == "1"
        or os.environ.get("K_SERVICE")
    )


def resolve_user_workspace(user_id: str = "") -> dict[str, Any]:
    """Return isolated `{apps_dir, templates_dir, skills_dir, user_id, history_prefix}`
    for a Looker user on Cloud Run / multi-user mode, or standard local dev dirs locally.
    """
    clean_uid = re.sub(r"[^a-zA-Z0-9_-]", "", str(user_id or "").strip())[:48]
    data_dir_env = os.environ.get("COPILOT_DATA_DIR", "").strip()
    if clean_uid and _is_multi_user_enabled():
        base_root = Path(data_dir_env) if data_dir_env else (COPILOT_DIR / "workspaces")
        uroot = base_root / "users" / clean_uid
        apps_d = uroot / "apps"
        tpls_d = uroot / "user-templates"
        skills_d = uroot / "user-skills"
        cviz_d = uroot / "user-custom-viz"
        apps_d.mkdir(parents=True, exist_ok=True)
        tpls_d.mkdir(parents=True, exist_ok=True)
        skills_d.mkdir(parents=True, exist_ok=True)
        cviz_d.mkdir(parents=True, exist_ok=True)
        return {
            "user_id": clean_uid,
            "apps_dir": apps_d,
            "templates_dir": tpls_d,
            "skills_dir": skills_d,
            "custom_viz_dir": cviz_d,
            "history_prefix": f"{clean_uid}::",
        }
    if data_dir_env:
        base_root = Path(data_dir_env)
        apps_d = base_root / "apps"
        tpls_d = base_root / "user-templates"
        skills_d = base_root / "user-skills"
        cviz_d = base_root / "user-custom-viz"
        apps_d.mkdir(parents=True, exist_ok=True)
        tpls_d.mkdir(parents=True, exist_ok=True)
        skills_d.mkdir(parents=True, exist_ok=True)
        cviz_d.mkdir(parents=True, exist_ok=True)
        return {
            "user_id": clean_uid,
            "apps_dir": apps_d,
            "templates_dir": tpls_d,
            "skills_dir": skills_d,
            "custom_viz_dir": cviz_d,
            "history_prefix": f"{clean_uid}::" if clean_uid else "",
        }
    return {
        "user_id": clean_uid,
        "apps_dir": APPS_DIR,
        "templates_dir": app_ops.TEMPLATES_DIR,
        "skills_dir": app_ops.USER_SKILLS_DIR,
        "custom_viz_dir": app_ops.CUSTOM_VIZ_DIR,
        "history_prefix": "",
    }


def _bootstrap_cloud_run_config():
    """On Cloud Run (`K_SERVICE` set), only materialize `/app/data-apps-config.json` when
    legacy API3 env vars are explicitly configured AND `LOOKER_OAUTH_ONLY` is NOT enabled.
    In Per-User Looker OAuth 2.0 PKCE mode (`LOOKER_OAUTH_ONLY=1` or no API3 secrets),
    ZERO `data-apps-config.json` is written or needed!
    """
    if not os.environ.get("K_SERVICE") or looker_oauth.is_oauth_only():
        return
    if CONFIG_PATH.is_file():
        return
    env_base = os.environ.get("LOOKER_BASE_URL", "").strip()
    env_cid = os.environ.get("LOOKER_CLIENT_ID", "").strip()
    env_sec = os.environ.get("LOOKER_CLIENT_SECRET", "").strip()
    if env_base and env_cid and env_sec:
        payload = {
            "base_url": env_base.rstrip("/"),
            "client_id": env_cid,
            "client_secret": env_sec,
            "browser_assets_url": os.environ.get(
                "BROWSER_ASSETS_URL", "https://www.gstatic.com/looker-data-apps"
            ).rstrip("/"),
        }
        CONFIG_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        try:
            os.chmod(CONFIG_PATH, 0o600)
        except OSError:
            pass

# Per-slug in-memory undo/redo history stacks (stores exact app.js snapshots)
_history_lock = threading.Lock()
_undo_stacks: dict[str, list[str]] = {}
_redo_stacks: dict[str, list[str]] = {}
MAX_HISTORY = 40

# 5-minute in-memory Looker query cache (strictly scoped by active Looker user ID for RLS!)
_qcache_lock = threading.Lock()
_query_cache: dict[str, tuple[float, list[Any]]] = {}
QUERY_CACHE_TTL = 300.0

# 10-minute LookML metadata cache (strictly scoped by active Looker user ID!)
_meta_cache_lock = threading.Lock()
_models_cache: dict[str, dict[str, Any]] = {}
_explore_cache: dict[str, dict[str, Any]] = {}
_custom_viz_cache: dict[str, dict[str, Any]] = {}


def _active_cache_uid() -> str:
    ctx = looker_oauth.get_request_context()
    u = ctx.get("user")
    if isinstance(u, dict) and u.get("id"):
        return f"oauth:{u['id']}"
    if ctx.get("access_token"):
        return f"tok:{hashlib.sha256(ctx['access_token'].encode('utf-8')).hexdigest()[:12]}"
    return "api3"


def fetch_looker_custom_viz(custom_viz_dir: Path | None = None, force: bool = False) -> list[dict[str, Any]]:
    """Discover ALL installed Looker Custom Visualizations on the connected Looker
    instance (via `GET /api/4.0/projects`) and merge with user-pasted LookML custom viz.
    """
    now = time.time()
    uid = _active_cache_uid()
    installed: list[dict[str, Any]] = []
    with _meta_cache_lock:
        hit = _custom_viz_cache.get(uid)
        if not force and hit and hit.get("data") is not None and (now - hit["at"]) < 600:
            installed = list(hit["data"])

    if not installed:
        discovered: list[dict[str, Any]] = []
        try:
            projs = looker_api("/api/4.0/projects?fields=id,name") or []
            for p in projs:
                if not isinstance(p, dict):
                    continue
                pid = str(p.get("id") or "")
                low = pid.lower()
                if pid in app_ops.LOOKER_MARKETPLACE_VIZ_MANIFESTS:
                    meta = app_ops.LOOKER_MARKETPLACE_VIZ_MANIFESTS[pid]
                    discovered.append({**meta, "project": pid, "source": "looker-marketplace"})
                elif "marketplace_viz_" in low or low.startswith("viz_") or low.endswith("_viz"):
                    nice = re.sub(r"^marketplace_viz_|^viz_|_viz$", "", low).replace("_", " ").title()
                    discovered.append(
                        {
                            "id": app_ops.slugify(pid),
                            "label": nice or pid,
                            "project": pid,
                            "url": "",
                            "source": "looker-project",
                            "description": f"Installed Looker Custom Visualization project ({pid}).",
                            "recommendedFields": "1–2 dimensions + 1–2 measures",
                            "manifestLookml": f'project_name: "{pid}"\n# Custom Visualization installed in Looker project `{pid}`\n',
                        }
                    )
        except looker_oauth.LookerOAuthRequiredError:
            # In Looker Extension mode (before optional Looker OAuth for publish/import),
            # never trigger a login wall from the optional Custom Viz list — serve built-in
            # Looker Marketplace manifests + user-saved custom viz cleanly.
            discovered = [
                {**meta, "project": pid, "source": "looker-marketplace"}
                for pid, meta in app_ops.LOOKER_MARKETPLACE_VIZ_MANIFESTS.items()
            ]
        except Exception:
            pass
        discovered.sort(key=lambda x: x["label"].lower())
        with _meta_cache_lock:
            _custom_viz_cache[uid] = {"data": discovered, "at": now}
        installed = list(discovered)

    user_items = app_ops.list_user_custom_viz(custom_viz_dir=custom_viz_dir)
    # Merge (user-pasted LookML overrides/appends cleanly)
    by_id = {v["id"]: v for v in installed}
    for u in user_items:
        by_id[u["id"]] = u
    return list(by_id.values())


def inspect_custom_viz_details(viz_id: str, custom_viz_dir: Path | None = None) -> dict[str, Any]:
    """Return full LookML manifest + optional registered options schema for a Looker Custom Viz."""
    all_viz = fetch_looker_custom_viz(custom_viz_dir=custom_viz_dir)
    if not viz_id:
        return {
            "ok": True,
            "customVisualizations": [
                {
                    "id": v["id"],
                    "label": v["label"],
                    "project": v.get("project", ""),
                    "source": v.get("source", ""),
                    "url": v.get("url", ""),
                    "description": v.get("description", ""),
                    "recommendedFields": v.get("recommendedFields", ""),
                }
                for v in all_viz
            ],
        }
    key = viz_id.strip().lower()
    found = next(
        (
            v
            for v in all_viz
            if v["id"].lower() == key
            or v.get("project", "").lower() == key
            or v["label"].lower() == key
            or key in v["id"].lower()
            or key in v["label"].lower()
        ),
        None,
    )
    if not found:
        return {
            "ok": False,
            "error": f"Custom visualization '{viz_id}' not found. Available: {[v['id'] for v in all_viz]}",
        }

    # Optionally inspect registered Looker viz option keys from public marketplace JS URL
    option_keys: list[str] = []
    viz_url = str(found.get("url") or "").strip()
    if viz_url.startswith("https://marketplace-api.looker.com/"):
        try:
            req = urllib.request.Request(viz_url, headers={"User-Agent": "Looker-Data-App-Copilot/1.0"})
            with urllib.request.urlopen(req, context=_SSL, timeout=6) as resp:
                js_head = resp.read(140000).decode("utf-8", errors="replace")
            # Extract option label / type hints if present in bundle
            option_keys = sorted(set(re.findall(r'label\s*:\s*["\']([A-Za-z0-9 _/%()-]{3,36})["\']', js_head)))[:24]
        except Exception:
            option_keys = []

    return {
        "ok": True,
        "visualization": {
            **found,
            "detectedOptionLabels": option_keys,
        },
        "authoringGuidance": (
            "Translate this Looker Custom Visualization's LookML & visual pattern into a 100% self-contained, "
            "tile-sandbox-safe Light-DOM LitElement custom component (e.g. `<tpl-sankey-viz>`, `<tpl-chord-viz>`, "
            "`<tpl-packed-bubble-viz>`, `<tpl-radial-gauge-viz>`) or native SVG/Canvas/Highcharts visual inside `app.js` "
            "wired to verified LookML fields via `window.DataApps.queryRunner` (NEVER load external `<script>` tags from the viz URL!)."
        ),
    }


def _ssl_ctx():
    ctx = ssl.create_default_context()
    for p in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"):
        if os.path.exists(p):
            try:
                ctx.load_verify_locations(p)
                break
            except Exception:
                pass
    return ctx


_SSL = _ssl_ctx()


def get_config() -> dict[str, str]:
    """Read Looker instance configuration from Cloud Run env vars OR `./data-apps-config.json`.
    `client_id` / `client_secret` are OPTIONAL — when omitted or when `LOOKER_OAUTH_ONLY=1`,
    Copilot runs in pure Per-User Looker OAuth 2.0 PKCE mode with ZERO shared API3 keys!
    """
    global _config_cache
    if _config_cache is not None:
        return _config_cache

    oauth_only = looker_oauth.is_oauth_only()
    env_base = (os.environ.get("LOOKER_BASE_URL") or "").strip()
    env_cid = "" if oauth_only else (os.environ.get("LOOKER_CLIENT_ID") or "").strip()
    env_sec = "" if oauth_only else (os.environ.get("LOOKER_CLIENT_SECRET") or "").strip()
    if env_base:
        _config_cache = {
            "base_url": env_base.rstrip("/"),
            "client_id": env_cid,
            "client_secret": env_sec,
            "browser_assets_url": os.environ.get(
                "BROWSER_ASSETS_URL", "https://www.gstatic.com/looker-data-apps"
            ).rstrip("/"),
        }
        return _config_cache

    if not CONFIG_PATH.is_file():
        raise RuntimeError(
            f"Missing {CONFIG_PATH} and LOOKER_BASE_URL env var. Set LOOKER_BASE_URL (for Looker OAuth mode) "
            f"or run `python3 scripts/bootstrap.py`."
        )
    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8-sig"))
    base_url = cfg.get("base_url") or cfg.get("looker_instance_url")
    if not base_url:
        raise RuntimeError(f"Missing base_url in {CONFIG_PATH}. Run `python3 scripts/bootstrap.py`.")
    client_id = "" if oauth_only else str(cfg.get("client_id") or "")
    client_secret = "" if oauth_only else str(cfg.get("client_secret") or "")

    raw_assets = str(cfg.get("browser_assets_url") or "https://www.gstatic.com/looker-data-apps").rstrip("/")
    for marker in ("/versions/", "/dev/"):
        if marker in raw_assets:
            raw_assets = raw_assets.split(marker, 1)[0]
    if raw_assets.endswith("/dev"):
        raw_assets = raw_assets[: -len("/dev")]

    _config_cache = {
        "base_url": str(base_url).rstrip("/"),
        "client_id": client_id,
        "client_secret": client_secret,
        "browser_assets_url": raw_assets,
    }
    return _config_cache


def has_api3_creds(cfg: dict[str, str] | None = None) -> bool:
    if looker_oauth.is_oauth_only():
        return False
    c = cfg if cfg is not None else get_config()
    return bool(c.get("client_id") and c.get("client_secret"))


def get_looker_token(force: bool = False) -> str:
    cfg = get_config()
    if not has_api3_creds(cfg):
        raise looker_oauth.LookerOAuthRequiredError(
            "Sign in with Looker (OAuth 2.0) to access LookML models, run queries, and publish Data Apps."
        )
    now = time.time()
    with _token_lock:
        if not force and _token_state["access_token"] and now < _token_state["expires_at"] - 60:
            return _token_state["access_token"]
        body = urllib.parse.urlencode(
            {"client_id": cfg["client_id"], "client_secret": cfg["client_secret"]}
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{cfg['base_url']}/api/4.0/login",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        with urllib.request.urlopen(req, context=_SSL, timeout=20) as resp:
            tok = json.loads(resp.read().decode("utf-8"))
        _token_state["access_token"] = tok["access_token"]
        _token_state["expires_at"] = now + int(tok.get("expires_in", 3600))
        return _token_state["access_token"]


def looker_api(path: str, method: str = "GET", payload: Any = None, raw_text: bool = False, timeout: int = 35):
    cfg = get_config()
    # 1. Prefer signed-in user's Looker OAuth 2.0 Bearer token whenever present!
    ctx = looker_oauth.get_request_context()
    if ctx.get("access_token"):
        try:
            return looker_oauth.looker_bearer_api(
                cfg["base_url"],
                ctx["access_token"],
                path,
                method=method,
                payload=payload,
                raw_text=raw_text,
                timeout=timeout,
            )
        except looker_oauth.LookerOAuthRequiredError:
            if ctx.get("sid"):
                looker_oauth.delete_session(ctx["sid"])
            raise

    # 2. If no OAuth session AND no API3 fallback (Cloud Run OAuth-only mode), prompt Looker OAuth sign-in!
    if not has_api3_creds(cfg):
        raise looker_oauth.LookerOAuthRequiredError(
            "Sign in with Looker (OAuth 2.0) to browse LookML models, run live queries, and publish Data Apps."
        )

    # 3. Local dev convenience fallback using ./data-apps-config.json API3 key
    url = f"{cfg['base_url']}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    for attempt in (0, 1):
        token = get_looker_token(force=(attempt == 1))
        headers = {"Authorization": f"token {token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, context=_SSL, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return raw if raw_text else (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            if e.code == 401 and attempt == 0:
                continue
            raise RuntimeError(f"Looker HTTP {e.code}: {err_body[:320]}") from e
    raise RuntimeError("Looker authentication failed.")


def run_verify_active(app_path: Path, *, skip_looker: bool = False, allow_static_fallback: bool = False) -> dict[str, Any]:
    """Run OAuth-native verification whenever an OAuth session is active or API3 keys are absent."""
    ctx = looker_oauth.get_request_context()
    if skip_looker:
        return looker_oauth.verify_app_oauth(app_path, None, skip_looker=True)
    if ctx.get("access_token") or not has_api3_creds():
        if allow_static_fallback and not ctx.get("access_token") and not has_api3_creds():
            return looker_oauth.verify_app_oauth(app_path, None, skip_looker=True)
        return looker_oauth.verify_app_oauth(app_path, looker_api)
    return app_ops.run_verify_app(app_path)


def run_explore_active(
    model: str | None = None,
    explore: str | None = None,
    probe_fields: list[str] | None = None,
    search: str | None = None,
) -> dict[str, Any]:
    """Run OAuth-native LookML model exploration whenever OAuth is active or API3 keys are absent."""
    ctx = looker_oauth.get_request_context()
    if ctx.get("access_token") or not has_api3_creds():
        return looker_oauth.explore_looker_model_via_api(
            looker_api,
            model=model,
            explore=explore,
            search=search,
            probe_fields=probe_fields,
        )
    return app_ops.run_explore_model(model=model, explore=explore, probe_fields=probe_fields, search=search)


# ---------------------------------------------------------------------------
# Multi-Instance-Safe Async Long-Poll Agent Job Manager + Client Tool Bridge
# ---------------------------------------------------------------------------

_agent_jobs_lock = threading.Lock()
_agent_jobs: dict[str, dict[str, Any]] = {}


def _jobs_store_dir() -> Path | None:
    data_dir = os.environ.get("COPILOT_DATA_DIR", "").strip()
    if not data_dir:
        return None
    d = Path(data_dir) / ".jobs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _job_file(job_id: str) -> Path | None:
    d = _jobs_store_dir()
    if not d:
        return None
    safe = re.sub(r"[^a-zA-Z0-9_-]", "", str(job_id or ""))[:80]
    return (d / f"{safe}.json") if safe else None


def _tool_result_file(job_id: str, call_id: str) -> Path | None:
    d = _jobs_store_dir()
    if not d:
        return None
    sj = re.sub(r"[^a-zA-Z0-9_-]", "", str(job_id or ""))[:80]
    sc = re.sub(r"[^a-zA-Z0-9_-]", "", str(call_id or ""))[:48]
    return (d / f"{sj}_tr_{sc}.json") if (sj and sc) else None


def _atomic_write_json(path: Path, data: dict[str, Any]):
    try:
        tmp = path.with_suffix(f".{secrets.token_hex(4)}.tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(str(tmp), str(path))
    except Exception:
        pass


def _persist_job_state(state: dict[str, Any]):
    p = _job_file(state.get("jobId") or "")
    if p:
        _atomic_write_json(p, state)


def _load_job_state_from_disk(job_id: str) -> dict[str, Any] | None:
    p = _job_file(job_id)
    if p and p.is_file():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return None


def _cleanup_expired_jobs():
    now = time.time()
    with _agent_jobs_lock:
        stale = [
            jid
            for jid, entry in _agent_jobs.items()
            if entry["state"].get("status") in ("done", "error")
            and (now - float(entry["state"].get("updatedAt") or 0)) > 1800
        ]
        for jid in stale:
            _agent_jobs.pop(jid, None)
    d = _jobs_store_dir()
    if d:
        try:
            for f in d.glob("*.json"):
                try:
                    if (now - f.stat().st_mtime) > 3600:
                        f.unlink()
                except Exception:
                    pass
        except Exception:
            pass


def _create_agent_job(owner_key: str) -> tuple[str, dict[str, Any]]:
    _cleanup_expired_jobs()
    job_id = secrets.token_urlsafe(18)
    now = time.time()
    state: dict[str, Any] = {
        "jobId": job_id,
        "ownerKey": owner_key,
        "status": "running",
        "phase": "queued",
        "statusText": "Starting Gemini Data Agent…",
        "activeTool": "",
        "toolEvents": [],
        "pendingTool": None,
        "progressVersion": 1,
        "result": None,
        "error": None,
        "lookerAuthRequired": False,
        "createdAt": now,
        "updatedAt": now,
    }
    entry = {
        "state": state,
        "cond": threading.Condition(),
        "tool_results": {},
    }
    with _agent_jobs_lock:
        _agent_jobs[job_id] = entry
    _persist_job_state(state)
    return job_id, entry


def _update_agent_job(entry: dict[str, Any], **updates):
    cond = entry["cond"]
    with cond:
        state = entry["state"]
        state.update(updates)
        state["progressVersion"] = int(state.get("progressVersion") or 0) + 1
        state["updatedAt"] = time.time()
        snapshot = dict(state)
        cond.notify_all()
    _persist_job_state(snapshot)


def _submit_agent_tool_result(job_id: str, call_id: str, owner_key: str, payload: dict[str, Any]) -> bool:
    tr = {
        "callId": call_id,
        "ok": bool(payload.get("ok", True)),
        "data": payload.get("data"),
        "error": str(payload.get("error") or ""),
        "submittedAt": time.time(),
    }
    with _agent_jobs_lock:
        entry = _agent_jobs.get(job_id)
    if entry is not None:
        exp_owner = entry["state"].get("ownerKey") or ""
        if exp_owner and owner_key and exp_owner != owner_key:
            raise PermissionError("Agent job belongs to a different signed-in user.")
        cond = entry["cond"]
        with cond:
            entry["tool_results"][call_id] = tr
            if (entry["state"].get("pendingTool") or {}).get("callId") == call_id:
                entry["state"]["pendingTool"] = None
            cond.notify_all()
    else:
        disk_state = _load_job_state_from_disk(job_id)
        if not disk_state:
            return False
        exp_owner = disk_state.get("ownerKey") or ""
        if exp_owner and owner_key and exp_owner != owner_key:
            raise PermissionError("Agent job belongs to a different signed-in user.")
    tr_file = _tool_result_file(job_id, call_id)
    if tr_file:
        _atomic_write_json(tr_file, tr)
    return True


def _make_client_tool_looker_api(entry: dict[str, Any]):
    """Build a Looker API function that delegates LookML discovery & inline query calls
    to the caller's Looker Extension `core40SDK` over the long-poll channel.
    Zero extra Looker OAuth required — runs strictly under the user's Looker session!
    """
    job_id = entry["state"]["jobId"]
    local_cache: dict[str, Any] = {}

    def _dispatch(op: str, params: dict[str, Any], timeout_s: float = 45.0) -> Any:
        call_id = secrets.token_hex(8)
        req_obj = {"callId": call_id, "op": op, **params}
        _update_agent_job(
            entry,
            pendingTool=req_obj,
            statusText=(
                "Reading LookML models from Looker…"
                if op in ("all_lookml_models", "lookml_model")
                else "Inspecting LookML fields…"
                if op == "lookml_model_explore"
                else "Running Looker query…"
            ),
        )
        deadline = time.time() + timeout_s
        cond = entry["cond"]
        tr_file = _tool_result_file(job_id, call_id)
        result_obj = None
        try:
            while time.time() < deadline:
                with cond:
                    if call_id in entry["tool_results"]:
                        result_obj = entry["tool_results"].pop(call_id)
                        break
                    cond.wait(timeout=0.35)
                if tr_file and tr_file.is_file():
                    try:
                        result_obj = json.loads(tr_file.read_text(encoding="utf-8"))
                        try:
                            tr_file.unlink()
                        except Exception:
                            pass
                        break
                    except Exception:
                        pass
        finally:
            with cond:
                if (entry["state"].get("pendingTool") or {}).get("callId") == call_id:
                    entry["state"]["pendingTool"] = None
                    entry["state"]["progressVersion"] = int(entry["state"].get("progressVersion") or 0) + 1
                    entry["state"]["updatedAt"] = time.time()
                    snap = dict(entry["state"])
                    cond.notify_all()
                else:
                    snap = None
            if snap is not None:
                _persist_job_state(snap)

        if result_obj is None:
            raise RuntimeError(f"Timed out waiting for Looker Extension to execute `{op}`.")
        if not result_obj.get("ok"):
            raise RuntimeError(result_obj.get("error") or f"Looker Extension `{op}` failed.")
        return result_obj.get("data")

    def _api_fn(path: str, method: str = "GET", payload: Any = None, raw_text: bool = False, timeout: int = 35):
        parsed = urllib.parse.urlparse(path)
        p = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        fields_param = (qs.get("fields") or [""])[0]

        if method.upper() == "GET" and p == "/api/4.0/lookml_models":
            ck = f"models::{fields_param}"
            if ck not in local_cache:
                local_cache[ck] = _dispatch("all_lookml_models", {"fields": fields_param or "name,label,explores"})
            return local_cache[ck]

        m_exp = re.match(r"^/api/4\.0/lookml_models/([^/]+)/explores/([^/]+)$", p)
        if method.upper() == "GET" and m_exp:
            model = urllib.parse.unquote(m_exp.group(1))
            explore = urllib.parse.unquote(m_exp.group(2))
            ck = f"exp::{model}::{explore}::{fields_param}"
            if ck not in local_cache:
                local_cache[ck] = _dispatch(
                    "lookml_model_explore",
                    {
                        "model": model,
                        "explore": explore,
                        "fields": fields_param or looker_oauth.SLIM_EXPLORE_FIELDS,
                    },
                )
            return local_cache[ck]

        m_mod = re.match(r"^/api/4\.0/lookml_models/([^/]+)$", p)
        if method.upper() == "GET" and m_mod:
            model = urllib.parse.unquote(m_mod.group(1))
            all_m = _api_fn("/api/4.0/lookml_models?fields=name,label,explores") or []
            found = next((m for m in all_m if isinstance(m, dict) and m.get("name") == model), None)
            if found:
                return found
            raise RuntimeError(f"LookML model '{model}' not found or not accessible.")

        if method.upper() == "POST" and p == "/api/4.0/queries/run/json":
            return _dispatch("run_inline_query", {"result_format": "json", "body": payload or {}})

        raise looker_oauth.LookerOAuthRequiredError(
            f"Operation {method} {p} requires connecting Looker OAuth."
        )

    return _api_fn


def _poll_agent_job(
    job_id: str,
    owner_key: str,
    *,
    wait_s: float = 12.0,
    since_ver: int = 0,
    ack_tool: str = "",
) -> dict[str, Any] | None:
    wait_clamped = max(0.0, min(15.0, float(wait_s)))
    deadline = time.time() + wait_clamped

    def _should_return(st: dict[str, Any]) -> bool:
        if st.get("status") in ("done", "error"):
            return True
        pt = st.get("pendingTool")
        if pt and pt.get("callId") != ack_tool:
            return True
        if since_ver > 0 and int(st.get("progressVersion") or 0) > since_ver:
            return True
        return False

    with _agent_jobs_lock:
        entry = _agent_jobs.get(job_id)

    if entry is not None:
        exp_owner = entry["state"].get("ownerKey") or ""
        if exp_owner and owner_key and exp_owner != owner_key:
            raise PermissionError("Agent job belongs to a different signed-in user.")
        cond = entry["cond"]
        with cond:
            while not _should_return(entry["state"]):
                rem = deadline - time.time()
                if rem <= 0:
                    break
                cond.wait(timeout=min(rem, 1.0))
            st = dict(entry["state"])
    else:
        st = _load_job_state_from_disk(job_id)
        if not st:
            return None
        exp_owner = st.get("ownerKey") or ""
        if exp_owner and owner_key and exp_owner != owner_key:
            raise PermissionError("Agent job belongs to a different signed-in user.")
        while not _should_return(st) and time.time() < deadline:
            time.sleep(min(0.4, max(0.05, deadline - time.time())))
            fresh = _load_job_state_from_disk(job_id)
            if fresh:
                st = fresh

    status = st.get("status") or "running"
    out: dict[str, Any] = {
        "ok": True,
        "jobId": job_id,
        "status": status,
        "done": status in ("done", "error"),
        "phase": st.get("phase") or status,
        "statusText": st.get("statusText") or "",
        "activeTool": st.get("activeTool") or "",
        "toolEvents": st.get("toolEvents") or [],
        "progressVersion": int(st.get("progressVersion") or 0),
        "pendingTool": st.get("pendingTool"),
    }
    if status == "done":
        out["result"] = st.get("result")
    elif status == "error":
        out["error"] = st.get("error") or "Agent execution failed."
        if st.get("lookerAuthRequired"):
            out["lookerAuthRequired"] = True
    return out


def resolve_app_path(slug: str, apps_dir: Path | None = None) -> Path:
    base = apps_dir or APPS_DIR
    clean = re.sub(r"[^a-zA-Z0-9_-]", "", str(slug or "").strip())
    if not clean:
        raise ValueError("Invalid app slug.")
    p = (base / clean / "app.js").resolve()
    if not str(p).startswith(str(base.resolve())):
        raise ValueError("Path escapes apps/ directory.")
    return p


def _history_file(key: str) -> Path | None:
    data_dir_env = os.environ.get("COPILOT_DATA_DIR", "").strip()
    if not data_dir_env:
        return None
    hdir = Path(data_dir_env) / ".history"
    hdir.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^a-zA-Z0-9_.-]", "_", key)[:120] or "default"
    return hdir / f"{safe}.json"


def _ensure_history_loaded(key: str):
    """Hydrate undo/redo stacks from persistent `COPILOT_DATA_DIR/.history` on cold start."""
    if key in _undo_stacks or key in _redo_stacks:
        return
    p = _history_file(key)
    if p and p.is_file():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                _undo_stacks[key] = list(data.get("undo") or [])[-MAX_HISTORY:]
                _redo_stacks[key] = list(data.get("redo") or [])[-MAX_HISTORY:]
                return
        except Exception:
            pass
    _undo_stacks.setdefault(key, [])
    _redo_stacks.setdefault(key, [])


def _persist_history(key: str):
    p = _history_file(key)
    if not p:
        return
    try:
        payload = {
            "undo": _undo_stacks.get(key, [])[-MAX_HISTORY:],
            "redo": _redo_stacks.get(key, [])[-MAX_HISTORY:],
        }
        p.write_text(json.dumps(payload), encoding="utf-8")
    except Exception:
        pass


def push_undo_snapshot(slug: str, source: str, history_prefix: str = ""):
    key = f"{history_prefix}{slug}"
    with _history_lock:
        _ensure_history_loaded(key)
        stack = _undo_stacks.setdefault(key, [])
        if not stack or stack[-1] != source:
            stack.append(source)
            if len(stack) > MAX_HISTORY:
                stack.pop(0)
        _redo_stacks[key] = []
        _persist_history(key)


def history_counts(slug: str, history_prefix: str = "") -> dict[str, int]:
    key = f"{history_prefix}{slug}"
    with _history_lock:
        _ensure_history_loaded(key)
        return {
            "undoCount": len(_undo_stacks.get(key, [])),
            "redoCount": len(_redo_stacks.get(key, [])),
        }


def fetch_lookml_models(force: bool = False) -> list[dict[str, Any]]:
    now = time.time()
    uid = _active_cache_uid()
    with _meta_cache_lock:
        hit = _models_cache.get(uid)
        if not force and hit and hit.get("data") and (now - hit["at"]) < 600:
            return hit["data"]
    raw = looker_api("/api/4.0/lookml_models?fields=name,label,explores") or []
    models: list[dict[str, Any]] = []
    for m in raw:
        if not isinstance(m, dict) or not m.get("name"):
            continue
        exps = [
            {"name": e["name"], "label": e.get("label") or e["name"]}
            for e in (m.get("explores") or [])
            if isinstance(e, dict) and e.get("name") and not e.get("hidden")
        ]
        if exps:
            models.append({"name": m["name"], "label": m.get("label") or m["name"], "explores": exps})
    models.sort(key=lambda x: x["label"].lower())
    with _meta_cache_lock:
        _models_cache[uid] = {"data": models, "at": now}
    return models


def fetch_lookml_explore(model: str, explore: str, force: bool = False) -> dict[str, Any]:
    uid = _active_cache_uid()
    key = f"{uid}::{model}::{explore}"
    now = time.time()
    with _meta_cache_lock:
        hit = _explore_cache.get(key)
        if not force and hit and (now - hit["at"]) < 600:
            return hit["data"]
    qm = urllib.parse.quote(model, safe="")
    qe = urllib.parse.quote(explore, safe="")
    qfields = urllib.parse.quote(looker_oauth.SLIM_EXPLORE_FIELDS, safe=",()")
    raw = looker_api(f"/api/4.0/lookml_models/{qm}/explores/{qe}?fields={qfields}") or {}
    fobj = raw.get("fields") or {}
    dims, measures = [], []
    for d in fobj.get("dimensions") or []:
        if d.get("hidden") or not d.get("name"):
            continue
        dtype = str(d.get("type") or "string")
        dims.append(
            {
                "name": d["name"],
                "label": d.get("label_short") or d.get("label") or d["name"],
                "viewLabel": d.get("view_label") or d.get("view") or "",
                "type": dtype,
                "isTime": dtype.startswith("date") or bool(d.get("dimension_group")),
            }
        )
    for ms in fobj.get("measures") or []:
        if ms.get("hidden") or not ms.get("name"):
            continue
        measures.append(
            {
                "name": ms["name"],
                "label": ms.get("label_short") or ms.get("label") or ms["name"],
                "viewLabel": ms.get("view_label") or ms.get("view") or "",
                "type": str(ms.get("type") or "number"),
            }
        )
    out = {
        "model": model,
        "name": explore,
        "explore": explore,
        "label": raw.get("label") or explore,
        "dimensions": dims,
        "measures": measures,
    }
    with _meta_cache_lock:
        _explore_cache[key] = {"data": out, "at": now}
    return out


def fetch_lookml_model_fields(model: str, force: bool = False, priority_explore: str = "") -> dict[str, Any]:
    """Fetch explores and their fields for a LookML model in parallel so users can browse
    and search across the model without being forced to pick a single explore first.
    Always prioritizes `priority_explore` if provided, limits concurrency, and surfaces
    errors if every explore fetch fails instead of silently returning an empty list.
    """
    models = fetch_lookml_models(force=force)
    m_obj = next((m for m in models if m["name"] == model), None)
    if not m_obj:
        raise ValueError(f"LookML model '{model}' not found.")
    exps_meta = list(m_obj.get("explores") or [])
    if priority_explore:
        prio = [e for e in exps_meta if e.get("name") == priority_explore]
        rest = [e for e in exps_meta if e.get("name") != priority_explore]
        exps_meta = prio + rest
    # Cap concurrency cleanly (models can have 1..25+ explores; fetch up to 16 with priority first)
    target_exps = exps_meta[:16]
    results: list[dict[str, Any]] = []
    first_error: Exception | None = None
    parent_ctx = looker_oauth.get_request_context()

    def _one(e_meta: dict[str, Any]) -> dict[str, Any]:
        looker_oauth.set_request_context(
            parent_ctx.get("access_token"),
            parent_ctx.get("user"),
            auth_mode=parent_ctx.get("auth_mode") or "oauth",
            sid=parent_ctx.get("sid") or "",
        )
        try:
            return fetch_lookml_explore(model, e_meta["name"], force=force)
        finally:
            looker_oauth.clear_request_context()

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, len(target_exps)))) as ex:
        futs = [ex.submit(_one, em) for em in target_exps]
        for fut in futs:
            try:
                results.append(fut.result())
            except looker_oauth.LookerOAuthRequiredError:
                raise
            except Exception as exc:
                if first_error is None:
                    first_error = exc
                continue

    if target_exps and not results and first_error is not None:
        raise RuntimeError(f"Failed to load explores for model '{model}': {first_error}") from first_error

    return {
        "model": model,
        "label": m_obj.get("label") or model,
        "totalExplores": len(exps_meta),
        "explores": results,
    }


def resolve_shared_app_templates_dir() -> Path:
    """Shared org-wide Full-App Template directory (PRD: saved templates are visible
    to everyone who can use Studio).
    """
    data_dir_env = os.environ.get("COPILOT_DATA_DIR", "").strip()
    d = (Path(data_dir_env) / "app-templates") if data_dir_env else app_templates.APP_TEMPLATES_DIR
    d.mkdir(parents=True, exist_ok=True)
    return d


def resolve_user_permissions(headers: Any) -> dict[str, Any]:
    """Resolve Looker Studio permissions (`save_template`, creator access) from:
      1. Looker Extension header `X-Looker-Save-Template` (from scoped User Attribute
         `copilot_save_template` or user's Looker role permissions).
      2. Server policy env `COPILOT_ALLOW_SAVE_TEMPLATE`.
    """
    hdr = str(headers.get("X-Looker-Save-Template") or "").strip().lower()
    env_flag = str(os.environ.get("COPILOT_ALLOW_SAVE_TEMPLATE", "true")).strip().lower()
    if hdr in ("0", "false", "no", "denied"):
        can_save = False
        src = "looker_permission"
    elif hdr in ("1", "true", "yes", "granted"):
        can_save = True
        src = "looker_permission"
    elif env_flag in ("0", "false", "no"):
        can_save = False
        src = "instance_policy"
    else:
        can_save = True
        src = "default"
    return {
        "canSaveTemplate": can_save,
        "permissionName": "save_template",
        "source": src,
    }


def _capture_single_thumbnail_data_url(slug: str, ws: dict[str, Any]) -> str:
    """Capture a crisp preview PNG data URL of the app's primary view using headless Chrome."""
    script = BACKEND_DIR / "capture-tabs.mjs"
    if not script.is_file():
        return ""
    pt = mint_preview_token(ws.get("user_id") or "", oauth_sid=looker_oauth.get_request_context().get("sid") or "")
    params = urllib.parse.urlencode({"slug": slug, "edit": "0", **({"pt": pt} if pt else {})})
    preview_url = f"http://127.0.0.1:{_ACTIVE_PORT}/preview-frame?{params}"
    out_dir = github_export.EXPORT_CACHE_DIR / "_thumbs" / app_ops.slugify(slug, "app")
    if out_dir.is_dir():
        for old in out_dir.glob("*.png"):
            try:
                old.unlink()
            except Exception:
                pass
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        proc = subprocess.run(
            ["node", str(script), preview_url, str(out_dir), "--single"],
            capture_output=True,
            text=True,
            timeout=45,
        )
        if proc.returncode != 0:
            return ""
        data = json.loads((proc.stdout or "").strip().splitlines()[-1])
        shots = data.get("screenshots") or []
        if shots:
            p = Path(shots[0]["path"])
            if p.is_file():
                b64 = base64.b64encode(p.read_bytes()).decode("ascii")
                return f"data:image/png;base64,{b64}"
    except Exception:
        return ""
    return ""


def build_app_summary(slug: str, app_path: Path, history_prefix: str = "") -> dict[str, Any]:
    src = app_path.read_text(encoding="utf-8")
    meta = app_ops.parse_app_header(src)
    tiles = app_ops.scan_source_tiles(src)
    page_sources = app_ops.detect_page_sources(src)
    primary_model = page_sources[0]["model"] if page_sources else (meta.get("looker_model") or "")
    primary_explore = page_sources[0]["explore"] if page_sources else (meta.get("explore") or "")
    cfg_url = ""
    try:
        cfg_url = get_config().get("base_url") or ""
    except Exception:
        cfg_url = ""
    effective_instance_url = meta.get("looker-instance") or cfg_url
    app_queries = app_ops.extract_app_queries(src, instance_url=effective_instance_url)
    query_by_tile = {q["tileId"]: q for q in app_queries if q.get("tileId")}
    # Distinct models used on this page (ranked by frequency)
    page_models: list[str] = []
    for ps in page_sources:
        if ps["model"] and ps["model"] not in page_models:
            page_models.append(ps["model"])
    if primary_model and primary_model not in page_models:
        page_models.insert(0, primary_model)
    try:
        rel_path = str(app_path.relative_to(REPO_ROOT))
    except ValueError:
        rel_path = f"apps/{slug}/app.js"
    return {
        "slug": slug,
        "path": rel_path,
        "title": meta.get("title") or slug,
        "description": meta.get("description") or "",
        "elementName": meta.get("element_name") or "",
        "lookerModel": primary_model,
        "explore": primary_explore,
        "pageSources": page_sources,
        "pageModels": page_models,
        "toolkitVersion": meta.get("toolkit-version") or "",
        "sourceDashboardId": meta.get("looker-dashboard-id") or "",
        "lookerInstance": effective_instance_url,
        "layoutMode": "grid" if app_ops.has_grid_layout(src) else "fidelity",
        "filters": app_ops.list_app_filters(src),
        "queries": app_queries,
        "sourceTiles": [
            {
                "index": t["index"],
                "id": t["id"] or f"tile-{t['index']}",
                "tag": t["tag"],
                "title": t["title"],
                "cell": t["cell"],
                "cellStr": t["cell_str"],
                "color": t["color"],
                "shape": t.get("shape", "card"),
                "type": t["type"],
                "isEmptyChart": bool(t.get("isEmptyChart")),
                "model": t.get("model") or primary_model,
                "explore": t.get("explore") or primary_explore,
                "fields": t.get("fields") or [],
                "limit": t.get("limit") or "20",
                "sorts": t.get("sorts") or [],
                "format": t.get("format") or {},
                "exploreUrl": (query_by_tile.get(t["id"] or f"tile-{t['index']}") or {}).get("exploreUrl", ""),
            }
            for t in tiles
        ],
        **history_counts(slug, history_prefix=history_prefix),
    }


def list_local_apps(apps_dir: Path | None = None) -> list[dict[str, Any]]:
    base = apps_dir or APPS_DIR
    items: list[dict[str, Any]] = []
    if not base.is_dir():
        return items
    for sub in sorted(base.iterdir()):
        app_js = sub / "app.js"
        if not sub.is_dir() or not app_js.is_file() or sub.name == "data-app-studio":
            continue
        try:
            src = app_js.read_text(encoding="utf-8", errors="replace")
            meta = app_ops.parse_app_header(src)
            items.append(
                {
                    "slug": sub.name,
                    "title": meta.get("title") or sub.name,
                    "dashboardId": meta.get("looker-dashboard-id") or "",
                    "toolkitVersion": meta.get("toolkit-version") or "",
                    "layoutMode": "grid" if app_ops.has_grid_layout(src) else "fidelity",
                    "lookerModel": meta.get("looker_model") or "",
                }
            )
        except Exception:
            continue
    return items


def import_from_looker_dashboard(dashboard_id: str, ws: dict[str, Any] | None = None) -> dict[str, Any]:
    """Fetch a published Data App directly from Looker by Dashboard ID via:
    `GET /api/4.0/dashboards/{id}` -> `extension_id: "db::<uuid>"` ->
    `GET /api/4.0/inline_extension/{uuid}/bundle.js`.
    """
    apps_dir = ws["apps_dir"] if ws else APPS_DIR
    hist_prefix = ws["history_prefix"] if ws else ""
    dash_id = str(dashboard_id).strip()
    if not dash_id:
        raise ValueError("dashboardId is required.")

    dash = looker_api(f"/api/4.0/dashboards/{urllib.parse.quote(dash_id, safe='')}")
    if not isinstance(dash, dict):
        raise RuntimeError(f"Data App {dash_id} not found.")

    elements = dash.get("dashboard_elements") or []
    ext_uuid = None
    for el in elements:
        ext_id = str(el.get("extension_id") or "")
        if ext_id.startswith("db::"):
            ext_uuid = ext_id.split("db::", 1)[1]
            break

    if not ext_uuid:
        raise ValueError(
            f"Data App #{dash_id} ('{dash.get('title', '')}') does not contain a published Looker Data App inline extension."
        )

    bundle_js = looker_api(f"/api/4.0/inline_extension/{urllib.parse.quote(ext_uuid, safe='')}/bundle.js", raw_text=True)
    cfg = get_config()
    normalized = app_ops.normalize_imported_bundle(
        bundle_js,
        dashboard_id=dash_id,
        instance_url=cfg["base_url"],
    )

    # Prefer matching an existing local app folder that already owns this dashboard ID
    target_slug = None
    for local in list_local_apps(apps_dir=apps_dir):
        if str(local.get("dashboardId")) == dash_id:
            target_slug = local["slug"]
            break

    if not target_slug:
        meta = app_ops.parse_app_header(normalized)
        base_name = meta.get("element_name") or dash.get("title") or f"dashboard-{dash_id}"
        target_slug = app_ops.slugify(base_name, f"dashboard-{dash_id}")

    app_path = resolve_app_path(target_slug, apps_dir=apps_dir)
    app_path.parent.mkdir(parents=True, exist_ok=True)
    if app_path.is_file():
        old = app_path.read_text(encoding="utf-8", errors="replace")
        push_undo_snapshot(target_slug, old, history_prefix=hist_prefix)
    app_path.write_text(normalized, encoding="utf-8")

    summary = build_app_summary(target_slug, app_path, history_prefix=hist_prefix)
    summary["importedFromLooker"] = True
    summary["extensionUuid"] = ext_uuid
    summary["dashboardTitle"] = dash.get("title") or summary["title"]
    return summary


def render_preview_frame_html(
    slug: str,
    edit_mode: bool = True,
    allow_overlap: bool = False,
    use_looker_sdk: bool = False,
    preview_token: str = "",
    apps_dir: Path | None = None,
) -> str:
    """Clean standalone HTML mount that renders the REAL `apps/<slug>/app.js`
    with `/runtime/data-app.js` and injects our minimal `canvas-overlay.js`.
    Cross-origin safe when embedded inside a Looker Extension (`use_looker_sdk=True`).
    """
    app_path = resolve_app_path(slug, apps_dir=apps_dir)
    if not app_path.is_file():
        return f"<html><body style='font-family:sans-serif;padding:24px;'>App '{slug}' not found.</body></html>"
    src = app_path.read_text(encoding="utf-8", errors="replace")
    meta = app_ops.parse_app_header(src)
    el_name = meta.get("element_name") or slug
    cfg = get_config()
    assets_url = cfg["browser_assets_url"]
    cache_bust = int(app_path.stat().st_mtime * 1000)
    pt_qs = f"&pt={urllib.parse.quote(preview_token, safe='')}" if preview_token else ""
    import_map = json.dumps(
        {
            "imports": {
                "/runtime/": "/runtime/",
                "/vendor/": f"{assets_url}/vendor/",
            }
        }
    ).replace("<", "\\u003c")

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Copilot Live Canvas — {slug}</title>
  <script type="importmap">{import_map}</script>
  <link rel="stylesheet" href="{assets_url}/vendor/ag-grid/31.3.4/ag-grid.css" />
  <link rel="stylesheet" href="{assets_url}/vendor/ag-grid/31.3.4/ag-theme-quartz.css" />
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-more.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-solid-gauge.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-funnel.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-treemap.js"></script>
  <script src="{assets_url}/vendor/ag-grid/31.3.4/ag-grid-community.min.js"></script>
  <script>
    window.__LOOKER_DATA_APPS_ASSETS_URL__ = {json.dumps(assets_url)};
    window.__COPILOT_SLUG__ = {json.dumps(slug)};
    window.__COPILOT_EDIT_MODE__ = {"true" if edit_mode else "false"};
    const USE_LOOKER_SDK = {"true" if use_looker_sdk else "false"};
    window.addEventListener('error', (ev) => {{
      const msg = (ev.error && ev.error.message) || ev.message || 'Runtime error in Data App';
      window.parent.postMessage({{ type: 'copilot:runtime-error', slug: {json.dumps(slug)}, message: String(msg) }}, '*');
    }});
    window.addEventListener('unhandledrejection', (ev) => {{
      const r = ev.reason;
      const msg = (r && r.message) || String(r || 'Unhandled promise rejection');
      window.parent.postMessage({{ type: 'copilot:runtime-error', slug: {json.dumps(slug)}, message: String(msg) }}, '*');
    }});
    window.DataApps = window.DataApps || {{}};
    // Cross-origin safe: when running inside a Looker Extension (`?sdk=1`), delegate
    // live LookML queries via postMessage to parent `core40SDK` (never read cross-origin parent props!).
    window.DataApps.queryRunner = async (queryBody) => {{
      if (USE_LOOKER_SDK && window.parent && window.parent !== window) {{
        return new Promise((resolve, reject) => {{
          const reqId = 'q_' + Math.random().toString(36).slice(2);
          const onMsg = (ev) => {{
            if (ev.data && ev.data.type === 'copilot:query-result' && ev.data.reqId === reqId) {{
              window.removeEventListener('message', onMsg);
              if (ev.data.error) reject(new Error(ev.data.error));
              else resolve(ev.data.rows || []);
            }}
          }};
          window.addEventListener('message', onMsg);
          window.parent.postMessage({{ type: 'copilot:run-query', reqId, query: queryBody }}, '*');
        }});
      }}
      const headers = {{ 'Content-Type': 'application/json', 'X-Copilot-Client': '1' }};
      const pt = {json.dumps(preview_token or "")};
      if (pt) headers['X-Copilot-Preview-Token'] = pt;
      const res = await fetch('/api/query', {{
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify(queryBody),
      }});
      const data = await res.json().catch(() => []);
      if (!res.ok) throw new Error(data.message || data.error || 'Query failed');
      return Array.isArray(data) ? data : (data.rows || []);
    }};
  </script>
  <link rel="stylesheet" href="/runtime/data-app.css" />
  <style>
    html, body {{ margin: 0; padding: 0; min-height: 100%; background: var(--app-bg, #f8fafc); }}
    #app-root {{ min-height: 100vh; }}
    /* Match Looker's native hosted Data Apps runtime 1:1 — NEVER override .da-grid > * width/height:auto
       (setting width/height:100% pushes the 6px tile gutter outside the cell and erases whitespace between charts!). */
    .da-grid .da-chart-card, .da-grid .chart-container {{ min-width: 0 !important; }}
  </style>
</head>
<body>
  <div id="app-root"></div>
  <script type="module">
    let definedTag = '';
    const origDefine = customElements.define.bind(customElements);
    customElements.define = (name, ctor, opts) => {{
      if (!name.startsWith('app-') && !name.startsWith('tpl-') && name !== 'data-app-copilot') definedTag = name;
      if (!customElements.get(name)) return origDefine(name, ctor, opts);
    }};

    const mod = await import('/apps/{slug}/app.js?v={cache_bust}{pt_qs}');
    const {{ initCanvasOverlay }} = await import('/extension/canvas-overlay.js?v={cache_bust}');

    const tagName = mod.elementName || definedTag || {json.dumps(el_name)};
    const mount = document.getElementById('app-root');
    let el = document.querySelector(tagName);
    if (!el) {{
      el = document.createElement(tagName);
      mount.appendChild(el);
    }}

    initCanvasOverlay({{
      slug: {json.dumps(slug)},
      appElement: el,
      editMode: {"true" if edit_mode else "false"},
      allowOverlap: {"true" if allow_overlap else "false"},
    }});
  </script>
</body>
</html>"""


def render_preview_srcdoc_html(
    slug: str,
    edit_mode: bool = True,
    allow_overlap: bool = False,
    use_looker_sdk: bool = True,
    apps_dir: Path | None = None,
) -> str:
    """Build a 100% self-contained HTML string suitable for `<iframe srcdoc="...">`
    inside a Looker Extension talking to an IAP-protected Cloud Run backend.

    Zero cross-origin cookies or secondary fetches back to Cloud Run are needed:
      - Vendor assets (Highcharts, AG Grid, Lit) load from public `gstatic.com`
      - `runtime/data-app.css` is embedded inline
      - `runtime/data-app.js`, `apps/<slug>/app.js`, and `canvas-overlay.js` load via Blob ES modules
      - All live LookML queries delegate via `postMessage` to Looker's `core40SDK`
    """
    app_path = resolve_app_path(slug, apps_dir=apps_dir)
    if not app_path.is_file():
        return f"<html><body style='font-family:sans-serif;padding:24px;'>App '{slug}' not found.</body></html>"
    src = app_path.read_text(encoding="utf-8", errors="replace")
    meta = app_ops.parse_app_header(src)
    el_name = meta.get("element_name") or slug
    cfg = get_config()
    assets_url = cfg["browser_assets_url"].rstrip("/")

    runtime_css = (RUNTIME_DIR / "data-app.css").read_text(encoding="utf-8", errors="replace")
    runtime_js_raw = (RUNTIME_DIR / "data-app.js").read_text(encoding="utf-8", errors="replace")
    # Rewrite relative vendor Lit import and blob-unsafe import.meta.url calls inside data-app.js
    runtime_js = re.sub(
        r"""(['"])\.\./vendor/([^'"]+)\1""",
        rf"\g<1>{assets_url}/vendor/\g<2>\g<1>",
        runtime_js_raw,
    )
    runtime_js = (
        runtime_js
        .replace("new URL('./', import.meta.url).href", f"'{assets_url}/runtime/'")
        .replace("import.meta.resolve('../vendor/')", f"'{assets_url}/vendor/'")
        .replace("new URL('../vendor/', import.meta.url).href", f"'{assets_url}/vendor/'")
    )
    overlay_js = (EXTENSION_DIR / "canvas-overlay.js").read_text(encoding="utf-8", errors="replace")

    safe_json = lambda obj: json.dumps(obj).replace("</", "<\\/")
    safe_css = runtime_css.replace("</style", "<\\/style")

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Copilot Live Canvas — {slug}</title>
  <link rel="stylesheet" href="{assets_url}/vendor/ag-grid/31.3.4/ag-grid.css" />
  <link rel="stylesheet" href="{assets_url}/vendor/ag-grid/31.3.4/ag-theme-quartz.css" />
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-more.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-solid-gauge.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-funnel.js"></script>
  <script src="{assets_url}/vendor/highcharts/11.4.8/highcharts-treemap.js"></script>
  <script src="{assets_url}/vendor/ag-grid/31.3.4/ag-grid-community.min.js"></script>
  <script>
    window.__LOOKER_DATA_APPS_ASSETS_URL__ = {safe_json(assets_url)};
    window.__COPILOT_SLUG__ = {safe_json(slug)};
    window.__COPILOT_EDIT_MODE__ = {"true" if edit_mode else "false"};
    const USE_LOOKER_SDK = {"true" if use_looker_sdk else "false"};
    window.addEventListener('error', (ev) => {{
      const msg = (ev.error && ev.error.message) || ev.message || 'Runtime error in Data App';
      window.parent.postMessage({{ type: 'copilot:runtime-error', slug: {safe_json(slug)}, message: String(msg) }}, '*');
    }});
    window.addEventListener('unhandledrejection', (ev) => {{
      const r = ev.reason;
      const msg = (r && r.message) || String(r || 'Unhandled promise rejection');
      window.parent.postMessage({{ type: 'copilot:runtime-error', slug: {safe_json(slug)}, message: String(msg) }}, '*');
    }});
    window.DataApps = window.DataApps || {{}};
    window.DataApps.queryRunner = async (queryBody) => {{
      if (USE_LOOKER_SDK && window.parent && window.parent !== window) {{
        return new Promise((resolve, reject) => {{
          const reqId = 'q_' + Math.random().toString(36).slice(2);
          const onMsg = (ev) => {{
            if (ev.data && ev.data.type === 'copilot:query-result' && ev.data.reqId === reqId) {{
              window.removeEventListener('message', onMsg);
              if (ev.data.error) reject(new Error(ev.data.error));
              else resolve(ev.data.rows || []);
            }}
          }};
          window.addEventListener('message', onMsg);
          window.parent.postMessage({{ type: 'copilot:run-query', reqId, query: queryBody }}, '*');
        }});
      }}
      throw new Error('Looker SDK query bridge unavailable.');
    }};
  </script>
  <style>{safe_css}</style>
  <style>
    html, body {{ margin: 0; padding: 0; min-height: 100%; background: var(--app-bg, #f8fafc); }}
    #app-root {{ min-height: 100vh; }}
    /* Match Looker's native hosted Data Apps runtime 1:1 — preserve runtime/data-app.css 12px tile gutters */
    .da-grid .da-chart-card, .da-grid .chart-container {{ min-width: 0 !important; }}
  </style>
</head>
<body>
  <div id="app-root"></div>
  <script type="module">
    const RUNTIME_JS = {safe_json(runtime_js)};
    const APP_JS_RAW = {safe_json(src)};
    const OVERLAY_JS = {safe_json(overlay_js)};
    const LIT_CDN = {safe_json(f"{assets_url}/vendor/lit/3.3.1/lit.mjs")};

    const rtUrl = URL.createObjectURL(new Blob([RUNTIME_JS], {{ type: 'text/javascript' }}));
    const appCode = APP_JS_RAW
      .replace(/(['"])\\/runtime\\/data-app\\.js\\1/g, JSON.stringify(rtUrl))
      .replace(/(['"])\\/runtime\\/lit\\.mjs\\1/g, JSON.stringify(LIT_CDN));
    const appUrl = URL.createObjectURL(new Blob([appCode], {{ type: 'text/javascript' }}));
    const ovUrl = URL.createObjectURL(new Blob([OVERLAY_JS], {{ type: 'text/javascript' }}));

    let definedTag = '';
    const origDefine = customElements.define.bind(customElements);
    customElements.define = (name, ctor, opts) => {{
      if (!name.startsWith('app-') && !name.startsWith('tpl-') && name !== 'data-app-copilot') definedTag = name;
      if (!customElements.get(name)) return origDefine(name, ctor, opts);
    }};

    const [mod, ovMod] = await Promise.all([import(appUrl), import(ovUrl)]);
    const tagName = mod.elementName || definedTag || {safe_json(el_name)};
    const mount = document.getElementById('app-root');
    let el = document.querySelector(tagName);
    if (!el) {{
      el = document.createElement(tagName);
      mount.appendChild(el);
    }}
    ovMod.initCanvasOverlay({{
      slug: {safe_json(slug)},
      appElement: el,
      editMode: {"true" if edit_mode else "false"},
      allowOverlap: {"true" if allow_overlap else "false"},
    }});
  </script>
</body>
</html>"""


class CopilotHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write(f"[copilot] {self.address_string()} - {fmt % args}\n")

    def _cors_headers(self):
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Credentials", "true")
        else:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, Authorization, X-Copilot-Client, X-Copilot-Secret, X-Copilot-Preview-Token, X-Copilot-Looker-Session, X-Looker-User-Id, X-Looker-Access-Token, X-Looker-Save-Template, X-Github-Token",
        )
        self.send_header("Access-Control-Expose-Headers", "X-Copilot-Auth-Error")
        self.send_header("Vary", "Origin")

    def _resolved_public_host(self) -> str:
        for hdr in ("X-Forwarded-Host", "X-Uberproxy-Orig-Host", "Host"):
            val = (self.headers.get(hdr) or "").split(",", 1)[0].strip()
            if val and (".proxy.googlers.com" in val or ".run.app" in val):
                return val
        for hdr in ("Origin", "Referer"):
            raw = (self.headers.get(hdr) or "").strip()
            if raw:
                p = urllib.parse.urlparse(raw)
                if p.netloc and (".proxy.googlers.com" in p.netloc or ".run.app" in p.netloc):
                    return p.netloc
        return (self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or f"127.0.0.1:{_ACTIVE_PORT}").split(",", 1)[0].strip()

    def _is_https_request(self) -> bool:
        xfp = (self.headers.get("X-Forwarded-Proto") or "").split(",", 1)[0].strip().lower()
        if xfp:
            return xfp == "https"
        host = self._resolved_public_host().lower()
        if host.endswith(".proxy.googlers.com") or host.endswith(".run.app"):
            return True
        return bool(os.environ.get("K_SERVICE"))

    def _public_base_url(self) -> str:
        pub = os.environ.get("COPILOT_PUBLIC_URL", "").strip().rstrip("/")
        if pub:
            return pub
        proto = "https" if self._is_https_request() else "http"
        host = self._resolved_public_host()
        return f"{proto}://{host}"

    def _oauth_redirect_uri(self) -> str:
        return f"{self._public_base_url()}/auth/looker/callback"

    def _extract_oauth_sid(self) -> str:
        hdr_sid = (self.headers.get("X-Copilot-Looker-Session") or "").strip()
        if hdr_sid:
            return hdr_sid
        raw_cookie = self.headers.get("Cookie") or ""
        if raw_cookie:
            c = http.cookies.SimpleCookie()
            try:
                c.load(raw_cookie)
                if "cp_looker_sid" in c:
                    return str(c["cp_looker_sid"].value or "").strip()
            except Exception:
                pass
        pt = (self.headers.get("X-Copilot-Preview-Token") or "").strip()
        if pt:
            return lookup_preview_oauth_sid(pt)
        return ""

    def _bind_looker_oauth_context(self, query_pt: str = "") -> tuple[str, dict[str, Any] | None]:
        """Resolve per-user Looker OAuth 2.0 session (from HttpOnly cookie, preview token,
        or explicit Bearer token header) and bind it to thread-local context for this request.
        """
        explicit_tok = (self.headers.get("X-Looker-Access-Token") or "").strip()
        if explicit_tok:
            looker_oauth.set_request_context(explicit_tok, None, auth_mode="oauth_header", sid="")
            return "", None

        sid = self._extract_oauth_sid()
        if not sid and query_pt:
            sid = lookup_preview_oauth_sid(query_pt)
        if sid:
            tok, user = looker_oauth.get_valid_session(sid)
            if tok:
                looker_oauth.set_request_context(tok, user, auth_mode="oauth", sid=sid)
                return sid, user
        looker_oauth.clear_request_context()
        return "", None

    def _send_html(self, html_str: str, status: int = 200, extra_headers: list[tuple[str, str]] | None = None):
        data = html_str.encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        for k, v in (extra_headers or []):
            self.send_header(k, v)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _iap_user(self) -> str:
        """Return verified Google email from Cloud Run Direct IAP headers (only trusted on Cloud Run)."""
        if not os.environ.get("K_SERVICE"):
            return ""
        raw = (self.headers.get("X-Goog-Authenticated-User-Email") or "").strip()
        if not raw:
            return ""
        return raw.split(":", 1)[1].strip() if ":" in raw else raw

    def _workspace(self, override_uid: str | None = None) -> dict[str, Any]:
        if override_uid is not None:
            uid = override_uid
        else:
            oauth_user = looker_oauth.get_request_context().get("user") or {}
            oauth_uid = str(oauth_user.get("id") or "").strip()
            looker_uid = (self.headers.get("X-Looker-User-Id") or "").strip()
            iap_email = self._iap_user()
            uid = oauth_uid or looker_uid or (re.sub(r"[^a-zA-Z0-9_-]", "_", iap_email)[:48] if iap_email else "")
        return resolve_user_workspace(uid)

    def _check_auth(self) -> bool:
        expected_secret = os.environ.get("COPILOT_SHARED_SECRET")
        if expected_secret:
            # Accept either Looker serverProxy shared secret OR Cloud Run Direct IAP verified identity!
            if self._iap_user():
                return True
            supplied = self.headers.get("X-Copilot-Secret") or ""
            if supplied != expected_secret:
                self._send_json({"error": "Unauthorized (invalid X-Copilot-Secret or missing IAP session)."}, status=401)
                return False
        return True

    def _send_json(self, obj: Any, status: int = 200):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        if isinstance(obj, dict) and obj.get("lookerAuthRequired"):
            self.send_header("X-Copilot-Auth-Error", "looker")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, data: bytes, content_type: str, status: int = 200):
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8") or "{}")

    def _serve_file(self, base_dir: Path, rel_path: str):
        clean = urllib.parse.unquote(rel_path).lstrip("/")
        target = (base_dir / clean).resolve()
        if not str(target).startswith(str(base_dir.resolve())) or not target.is_file():
            self._send_json({"error": f"Not found: {rel_path}"}, status=404)
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self._send_bytes(target.read_bytes(), ctype)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            oauth_sid, oauth_user = self._bind_looker_oauth_context(query_pt=(qs.get("pt") or [""])[0])

            if path == "/auth/looker/login":
                cfg = get_config()
                redirect_uri = self._oauth_redirect_uri()
                handoff_id = (qs.get("handoff") or [""])[0].strip()
                extra = None
                if handoff_id:
                    if not looker_oauth.verify_ext_handoff(handoff_id, caller_iap_email=self._iap_user()):
                        self._send_html(
                            "<!doctype html><html><body style='font-family:Inter,sans-serif;padding:40px;text-align:center;'>"
                            "<h2>Sign-In Link Expired</h2><p>Return to Looker and try again.</p></body></html>",
                            status=400,
                        )
                        return
                    extra = {"handoff_id": handoff_id}
                flow = looker_oauth.start_pkce_flow(cfg["base_url"], redirect_uri, extra=extra)
                self.send_response(302)
                self._cors_headers()
                self.send_header("Location", flow["authorizeUrl"])
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if path == "/auth/looker/callback":
                err_code = (qs.get("error") or [""])[0].strip()
                if err_code:
                    err_desc = (qs.get("error_description") or [err_code])[0]
                    self._send_html(
                        f"<!doctype html><html><body style='font-family:Inter,sans-serif;padding:40px;text-align:center;'>"
                        f"<h2>Looker Sign-In Cancelled</h2><p>{err_desc}</p>"
                        f"<p><a href='/'>Return to Looker Data App Copilot</a></p></body></html>",
                        status=400,
                    )
                    return
                code = (qs.get("code") or [""])[0].strip()
                state = (qs.get("state") or [""])[0].strip()
                if not (code and state):
                    self._send_html(
                        "<!doctype html><html><body style='font-family:Inter,sans-serif;padding:40px;text-align:center;'>"
                        "<h2>Missing OAuth Code</h2><p><a href='/'>Return to Copilot</a></p></body></html>",
                        status=400,
                    )
                    return
                ex = looker_oauth.exchange_code_for_session(code, state)
                sid = ex["sessionId"]
                user = ex["user"]
                handoff_id = str((ex.get("extra") or {}).get("handoff_id") or "").strip()
                if handoff_id:
                    looker_oauth.complete_ext_handoff(handoff_id, sid, user)
                cookie_parts = [
                    f"cp_looker_sid={sid}",
                    "Path=/",
                    "HttpOnly",
                    "SameSite=Lax",
                    "Max-Age=2592000",
                ]
                if self._is_https_request():
                    cookie_parts.append("Secure")
                if handoff_id:
                    sub_copy = f"Signed in as <strong>{user.get('display_name') or 'Looker User'}</strong>. You can close this tab and return to Looker."
                    redirect_js = "setTimeout(() => { try { window.close(); } catch (e) {} }, 400);"
                else:
                    sub_copy = f"Signed in as <strong>{user.get('display_name') or 'Looker User'}</strong>. Returning to Data App Copilot…"
                    redirect_js = f"""const payload = {{ type: 'copilot:looker-oauth-done', user: {json.dumps(user)} }};
    if (window.opener) {{
      try {{ window.opener.postMessage(payload, window.location.origin); }} catch (e) {{}}
      setTimeout(() => {{ try {{ window.close(); }} catch (e) {{}} }}, 350);
    }} else {{
      setTimeout(() => {{ window.location.replace('/'); }}, 350);
    }}"""
                done_html = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Signed in to Looker — Data App Copilot</title>
  <style>
    body {{ font-family: Inter, -apple-system, sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; background: #f8fafc; color: #0f172a; }}
    .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 26px 32px; text-align: center; box-shadow: 0 12px 34px rgba(15,23,42,0.08); max-width: 380px; }}
    .ok {{ width: 42px; height: 42px; border-radius: 999px; background: #ecfdf5; color: #059669; display: grid; place-items: center; font-size: 22px; margin: 0 auto 12px; font-weight: 700; }}
    h2 {{ margin: 0 0 6px; font-size: 16px; }}
    p {{ margin: 0; font-size: 13px; color: #475569; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="ok">✓</div>
    <h2>Connected to Looker</h2>
    <p>{sub_copy}</p>
  </div>
  <script>
    {redirect_js}
  </script>
</body>
</html>"""
                self._send_html(done_html, status=200, extra_headers=[("Set-Cookie", "; ".join(cookie_parts))])
                return

            if path in ("/", "/index.html"):
                self._serve_file(EXTENSION_DIR, "index.html")
                return
            if path == "/iap-ready":
                iap_email = self._iap_user()
                ready_html = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Connected — Data App Copilot</title>
  <style>
    body {{ font-family: Inter, -apple-system, sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; background: #f8fafc; color: #0f172a; }}
    .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 24px 28px; text-align: center; box-shadow: 0 10px 30px rgba(15,23,42,0.08); max-width: 360px; }}
    .ok {{ color: #059669; font-size: 28px; margin-bottom: 6px; }}
    h2 {{ margin: 0 0 6px; font-size: 16px; }}
    p {{ margin: 0; font-size: 13px; color: #475569; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="ok">✓</div>
    <h2>Signed in to Data App Copilot</h2>
    <p>{iap_email or 'Google Cloud IAP session active.'} Returning to Looker…</p>
  </div>
  <script>
    try {{ if (window.opener) window.opener.postMessage({{ type: 'copilot:iap-signed-in', email: {json.dumps(iap_email)} }}, '*'); }} catch (e) {{}}
    setTimeout(() => {{ try {{ window.close(); }} catch (e) {{}} }}, 450);
  </script>
</body>
</html>"""
                self._send_bytes(ready_html.encode("utf-8"), "text/html; charset=utf-8")
                return
            if path.startswith("/extension/"):
                self._serve_file(EXTENSION_DIR, path[len("/extension/") :])
                return
            if path.startswith("/runtime/"):
                self._serve_file(RUNTIME_DIR, path[len("/runtime/") :])
                return
            if path.startswith("/apps/"):
                pt = (qs.get("pt") or [""])[0]
                if os.environ.get("COPILOT_SHARED_SECRET") and not self._iap_user():
                    pt_uid = verify_preview_token(pt)
                    if pt_uid is None:
                        self._send_json({"error": "Invalid or expired preview token."}, status=401)
                        return
                    ws = resolve_user_workspace(pt_uid)
                else:
                    pt_uid = verify_preview_token(pt) if pt else None
                    ws = resolve_user_workspace(pt_uid) if pt_uid is not None else self._workspace()
                self._serve_file(ws["apps_dir"], path[len("/apps/") :])
                return
            if path.startswith("/vendor/"):
                cfg = get_config()
                target_url = f"{cfg['browser_assets_url']}{path}"
                self.send_response(302)
                self._cors_headers()
                self.send_header("Location", target_url)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path == "/preview-frame":
                pt = (qs.get("pt") or [""])[0]
                if os.environ.get("COPILOT_SHARED_SECRET") and not self._iap_user():
                    pt_uid = verify_preview_token(pt)
                    if pt_uid is None:
                        self._send_bytes(b"<html><body>Unauthorized preview token.</body></html>", "text/html; charset=utf-8", status=401)
                        return
                    ws = resolve_user_workspace(pt_uid)
                else:
                    pt_uid = verify_preview_token(pt) if pt else None
                    ws = resolve_user_workspace(pt_uid) if pt_uid is not None else self._workspace()
                slug = (qs.get("slug") or [""])[0]
                edit = (qs.get("edit") or ["1"])[0] != "0"
                overlap = (qs.get("overlap") or ["0"])[0] == "1"
                use_sdk = (qs.get("sdk") or ["0"])[0] == "1"
                html_str = render_preview_frame_html(
                    slug,
                    edit_mode=edit,
                    allow_overlap=overlap,
                    use_looker_sdk=use_sdk,
                    preview_token=pt,
                    apps_dir=ws["apps_dir"],
                )
                self._send_bytes(html_str.encode("utf-8"), "text/html; charset=utf-8")
                return

            if not self._check_auth():
                return

            if path == "/auth/looker/ext-login-poll":
                hid = (qs.get("handoff") or [""])[0].strip()
                res = looker_oauth.poll_ext_handoff(hid, caller_iap_email=self._iap_user())
                self._send_json(res)
                return

            ws = self._workspace()

            if path == "/api/copilot/status":
                cfg = get_config()
                proj = ""
                try:
                    proj = agent_engine.get_gcp_project()
                except Exception:
                    pass
                api3_avail = has_api3_creds(cfg)
                self._send_json(
                    {
                        "ok": True,
                        "instanceUrl": cfg["base_url"],
                        "gcpProject": proj,
                        "defaultModel": agent_engine.DEFAULT_MODEL,
                        "models": agent_engine.ALLOWED_MODELS,
                        "toolkitVersion": app_ops.get_toolkit_version(),
                        "cloudRunReady": True,
                        "multiUser": _is_multi_user_enabled(),
                        "iapUser": self._iap_user(),
                        "oauthConfigured": True,
                        "oauthOnly": looker_oauth.is_oauth_only(),
                        "oauthClientId": looker_oauth.DEFAULT_OAUTH_CLIENT_ID,
                        "authMode": "oauth" if oauth_user else ("api3_local" if api3_avail else "unauthenticated"),
                        "lookerAuthRequired": (not bool(oauth_user)) and (not api3_avail),
                        "lookerUser": oauth_user,
                        "previewToken": mint_preview_token(ws["user_id"], oauth_sid=oauth_sid),
                        "permissions": resolve_user_permissions(self.headers),
                    }
                )
                return

            if path == "/api/copilot/folders":
                me = oauth_user
                if not me:
                    try:
                        me = looker_api("/api/4.0/user?fields=id,display_name,email,personal_folder_id,home_folder_id") or {}
                    except looker_oauth.LookerOAuthRequiredError:
                        raise
                    except Exception:
                        me = {}
                folders = looker_oauth.list_editable_folders(looker_api, user=me)
                self._send_json(
                    {
                        "ok": True,
                        "folders": folders,
                        "user": {
                            "id": str((me or {}).get("id") or ""),
                            "display_name": str((me or {}).get("display_name") or (me or {}).get("email") or ""),
                            "personal_folder_id": str((me or {}).get("personal_folder_id") or (me or {}).get("home_folder_id") or ""),
                        },
                    }
                )
                return

            if path == "/api/copilot/preview-bundle":
                slug = (qs.get("slug") or [""])[0]
                edit = (qs.get("edit") or ["1"])[0] != "0"
                overlap = (qs.get("overlap") or ["0"])[0] == "1"
                use_sdk = (qs.get("sdk") or ["1"])[0] != "0"
                html_str = render_preview_srcdoc_html(
                    slug,
                    edit_mode=edit,
                    allow_overlap=overlap,
                    use_looker_sdk=use_sdk,
                    apps_dir=ws["apps_dir"],
                )
                self._send_json({"ok": True, "slug": slug, "html": html_str})
                return

            if path == "/api/copilot/apps":
                self._send_json({"apps": list_local_apps(apps_dir=ws["apps_dir"])})
                return

            if path == "/api/copilot/dashboards":
                # List published Data Apps from Looker + local apps that already know their dashboard ID
                local = list_local_apps(apps_dir=ws["apps_dir"])
                known_by_title = {a["title"].lower(): a["dashboardId"] for a in local if a.get("dashboardId")}
                published = []
                try:
                    raw_exts = looker_api("/api/4.0/data_app_extension?limit=40") or []
                    if isinstance(raw_exts, list):
                        for e in raw_exts:
                            label = str(e.get("label") or e.get("name") or "")
                            published.append(
                                {
                                    "extensionId": e.get("id"),
                                    "label": label,
                                    "updatedAt": e.get("updated_at") or "",
                                    "knownDashboardId": known_by_title.get(label.lower(), ""),
                                }
                            )
                except Exception as exc:
                    published = [{"error": str(exc)}]
                self._send_json(
                    {
                        "localPublished": [a for a in local if a.get("dashboardId")],
                        "extensions": published,
                    }
                )
                return

            if path == "/api/copilot/app":
                slug = (qs.get("slug") or [""])[0]
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                if not app_path.is_file():
                    self._send_json({"error": f"App '{slug}' not found."}, status=404)
                    return
                self._send_json(build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]))
                return

            if path == "/api/copilot/templates":
                self._send_json({"templates": app_ops.list_templates(templates_dir=ws["templates_dir"])})
                return

            if path == "/api/copilot/app-templates":
                at_dir = resolve_shared_app_templates_dir()
                self._send_json(
                    {
                        "templates": app_templates.list_app_templates(app_templates_dir=at_dir),
                        "permissions": resolve_user_permissions(self.headers),
                    }
                )
                return

            if path == "/api/copilot/queries":
                slug = (qs.get("slug") or [""])[0]
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                if not app_path.is_file():
                    self._send_json({"error": f"App '{slug}' not found."}, status=404)
                    return
                src = app_path.read_text(encoding="utf-8")
                meta = app_ops.parse_app_header(src)
                cfg_url = ""
                try:
                    cfg_url = get_config().get("base_url") or ""
                except Exception:
                    cfg_url = ""
                inst_url = meta.get("looker-instance") or cfg_url
                queries = app_ops.extract_app_queries(src, instance_url=inst_url)
                self._send_json({"ok": True, "slug": slug, "instanceUrl": inst_url, "queries": queries})
                return

            if path == "/api/copilot/skills":
                self._send_json(
                    {
                        "builtIn": [
                            {"id": "data-app-creator", "name": "Looker Data App Creator", "version": app_ops.get_toolkit_version(), "enabled": True, "builtIn": True},
                            {"id": "data-app-publisher", "name": "Looker Data App Publisher", "version": app_ops.get_toolkit_version(), "enabled": True, "builtIn": True},
                        ],
                        "skills": app_ops.list_user_skills(skills_dir=ws["skills_dir"]),
                    }
                )
                return

            if path == "/api/copilot/custom-viz":
                force = (qs.get("refresh") or ["0"])[0] == "1"
                self._send_json({"customViz": fetch_looker_custom_viz(custom_viz_dir=ws["custom_viz_dir"], force=force)})
                return

            if path == "/api/copilot/agent/chat-poll":
                job_id = (qs.get("job") or [""])[0].strip()
                if not job_id:
                    self._send_json({"error": "job is required."}, status=400)
                    return
                try:
                    wait_s = float((qs.get("wait") or ["12"])[0])
                except ValueError:
                    wait_s = 12.0
                try:
                    since_ver = int((qs.get("since") or ["0"])[0])
                except ValueError:
                    since_ver = 0
                ack_tool = (qs.get("ackTool") or [""])[0].strip()
                owner_key = self._iap_user() or ws["user_id"] or ""
                try:
                    res = _poll_agent_job(
                        job_id,
                        owner_key,
                        wait_s=wait_s,
                        since_ver=since_ver,
                        ack_tool=ack_tool,
                    )
                except PermissionError as exc:
                    self._send_json({"error": str(exc)}, status=403)
                    return
                if res is None:
                    self._send_json({"error": "Agent job not found or expired.", "expired": True}, status=404)
                    return
                self._send_json(res)
                return

            if path == "/api/copilot/models":
                force = (qs.get("refresh") or ["0"])[0] == "1"
                self._send_json({"models": fetch_lookml_models(force=force)})
                return

            if path == "/api/copilot/model-fields":
                model = (qs.get("model") or [""])[0].strip()
                if not model:
                    self._send_json({"error": "model is required."}, status=400)
                    return
                explore = (qs.get("explore") or [""])[0].strip()
                force = (qs.get("refresh") or ["0"])[0] == "1"
                self._send_json(fetch_lookml_model_fields(model, force=force, priority_explore=explore))
                return

            if path == "/api/copilot/explore":
                model = (qs.get("model") or [""])[0].strip()
                explore = (qs.get("explore") or [""])[0].strip()
                if not model or not explore:
                    self._send_json({"error": "model and explore are required."}, status=400)
                    return
                force = (qs.get("refresh") or ["0"])[0] == "1"
                self._send_json(fetch_lookml_explore(model, explore, force=force))
                return

            self._send_json({"error": f"Unknown route: {path}"}, status=404)
        except looker_oauth.LookerOAuthRequiredError as exc:
            self._send_json({"error": str(exc), "lookerAuthRequired": True}, status=401)
        except Exception as exc:
            self._send_json({"error": str(exc)}, status=500)
        finally:
            looker_oauth.clear_request_context()

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            self._bind_looker_oauth_context()
            if not self._check_auth():
                return
            ws = self._workspace()
            if path.startswith("/api/copilot/templates/"):
                tid = urllib.parse.unquote(path[len("/api/copilot/templates/") :])
                ok = app_ops.delete_template(tid, templates_dir=ws["templates_dir"])
                self._send_json({"ok": ok, "templates": app_ops.list_templates(templates_dir=ws["templates_dir"])})
                return
            if path.startswith("/api/copilot/app-templates/"):
                perms = resolve_user_permissions(self.headers)
                if not perms.get("canSaveTemplate"):
                    self._send_json({"error": "Permission denied: requires save_template permission."}, status=403)
                    return
                tid = urllib.parse.unquote(path[len("/api/copilot/app-templates/") :])
                at_dir = resolve_shared_app_templates_dir()
                ok = app_templates.delete_app_template(tid, app_templates_dir=at_dir)
                self._send_json({"ok": ok, "templates": app_templates.list_app_templates(app_templates_dir=at_dir)})
                return
            if path.startswith("/api/copilot/skills/"):
                sid = urllib.parse.unquote(path[len("/api/copilot/skills/") :])
                ok = app_ops.delete_user_skill(sid, skills_dir=ws["skills_dir"])
                self._send_json({"ok": ok, "skills": app_ops.list_user_skills(skills_dir=ws["skills_dir"])})
                return
            if path.startswith("/api/copilot/custom-viz/"):
                vid = urllib.parse.unquote(path[len("/api/copilot/custom-viz/") :])
                ok = app_ops.delete_user_custom_viz(vid, custom_viz_dir=ws["custom_viz_dir"])
                self._send_json({"ok": ok, "customViz": fetch_looker_custom_viz(custom_viz_dir=ws["custom_viz_dir"])})
                return
            self._send_json({"error": f"Unknown DELETE route: {path}"}, status=404)
        except looker_oauth.LookerOAuthRequiredError as exc:
            self._send_json({"error": str(exc), "lookerAuthRequired": True}, status=401)
        except Exception as exc:
            self._send_json({"error": str(exc)}, status=500)
        finally:
            looker_oauth.clear_request_context()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            oauth_sid, oauth_user = self._bind_looker_oauth_context()

            if path == "/auth/looker/logout":
                if oauth_sid:
                    looker_oauth.delete_session(oauth_sid)
                cookie_parts = ["cp_looker_sid=", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"]
                if self._is_https_request():
                    cookie_parts.append("Secure")
                raw = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self._cors_headers()
                self.send_header("Set-Cookie", "; ".join(cookie_parts))
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if not self._check_auth():
                return

            body = self._read_json()

            # 0. Cookie-free Looker Extension OAuth token adoption & popup handoff
            if path == "/auth/looker/ext-login-start":
                cfg = get_config()
                redirect_uri = self._oauth_redirect_uri()
                hid = looker_oauth.create_ext_handoff(iap_email=self._iap_user())
                # Prefer routing through `/auth/looker/login?handoff=<hid>` so Cloud Run Direct IAP
                # establishes a browser cookie BEFORE Looker OAuth runs (preventing IAP redirects
                # from intercepting `/auth/looker/callback` and dropping the one-time OAuth code).
                login_url = f"{self._public_base_url()}/auth/looker/login?handoff={urllib.parse.quote(hid, safe='')}"
                flow = looker_oauth.start_pkce_flow(cfg["base_url"], redirect_uri, extra={"handoff_id": hid})
                self._send_json(
                    {
                        "ok": True,
                        "handoffId": hid,
                        "loginUrl": login_url,
                        "authorizeUrl": flow["authorizeUrl"],
                    }
                )
                return

            if path == "/auth/looker/adopt-token":
                cfg = get_config()
                ex = looker_oauth.adopt_token_session(
                    cfg["base_url"],
                    str(body.get("access_token") or ""),
                    refresh_token=str(body.get("refresh_token") or ""),
                    expires_in=int(body.get("expires_in") or 3600),
                )
                self._send_json({"ok": True, "sessionId": ex["sessionId"], "user": ex["user"]})
                return

            # 1. Live Looker query execution for the previewed Data App
            if path == "/api/query":
                model = str(body.get("model") or "").strip()
                view = str(body.get("view") or body.get("explore") or "").strip()
                fields = [str(f).strip() for f in (body.get("fields") or []) if str(f).strip()]
                filters = {
                    str(k): str(v)
                    for k, v in (body.get("filters") or {}).items()
                    if v is not None and str(v) != ""
                }
                sorts_in = body.get("sorts") or []
                sorts = [sorts_in] if isinstance(sorts_in, str) else [str(s).strip() for s in sorts_in if str(s).strip()]
                limit = str(body.get("limit") or "500").strip()
                q_payload: dict[str, Any] = {"model": model, "view": view, "fields": fields, "limit": limit}
                if filters:
                    q_payload["filters"] = filters
                if sorts:
                    q_payload["sorts"] = sorts
                cache_key = f"{_active_cache_uid()}::{json.dumps(q_payload, sort_keys=True)}"
                now = time.time()
                if not body.get("bustCache"):
                    with _qcache_lock:
                        hit = _query_cache.get(cache_key)
                        if hit and (now - hit[0]) < QUERY_CACHE_TTL:
                            self._send_json(hit[1])
                            return
                rows = looker_api("/api/4.0/queries/run/json", method="POST", payload=q_payload, timeout=45)
                rows_list = rows if isinstance(rows, list) else []
                with _qcache_lock:
                    _query_cache[cache_key] = (time.time(), rows_list)
                    if len(_query_cache) > 250:
                        oldest = sorted(_query_cache.items(), key=lambda kv: kv[1][0])[:50]
                        for k, _ in oldest:
                            _query_cache.pop(k, None)
                self._send_json(rows_list)
                return

            # 1b. Live Looker SQL inspection for the Queries Transparency Panel
            if path == "/api/copilot/query-sql":
                model = str(body.get("model") or "").strip()
                view = str(body.get("view") or body.get("explore") or "").strip()
                fields = [str(f).strip() for f in (body.get("fields") or []) if str(f).strip()]
                if not (model and view and fields):
                    self._send_json({"error": "model, explore, and fields are required."}, status=400)
                    return
                filters = {
                    str(k): str(v)
                    for k, v in (body.get("filters") or {}).items()
                    if v is not None and str(v) != ""
                }
                sorts_in = body.get("sorts") or []
                sorts = [sorts_in] if isinstance(sorts_in, str) else [str(s).strip() for s in sorts_in if str(s).strip()]
                limit = str(body.get("limit") or "500").strip()
                q_payload: dict[str, Any] = {"model": model, "view": view, "fields": fields, "limit": limit}
                if filters:
                    q_payload["filters"] = filters
                if sorts:
                    q_payload["sorts"] = sorts
                sql_txt = looker_api("/api/4.0/queries/run/sql", method="POST", payload=q_payload, raw_text=True, timeout=35)
                self._send_json({"ok": True, "sql": str(sql_txt or "").strip()})
                return

            # 1c. Full-App Template Library (prepare thumbnail/prompt, save with save_template perm, apply to model)
            ws = self._workspace()
            if path == "/api/copilot/app-templates/prepare":
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                if not app_path.is_file():
                    self._send_json({"error": f"App '{slug}' not found."}, status=404)
                    return
                src = app_path.read_text(encoding="utf-8")
                meta = app_ops.parse_app_header(src)
                title = meta.get("title") or slug
                suggested_prompt = app_templates.build_default_design_prompt(src, title=title)
                palette = app_templates.extract_palette_from_source(src)
                tsum = app_templates.summarize_tiles(src)
                is_dark = bool(re.search(r'data-theme\s*=\s*["\']dark["\']|background:\s*#0[0-9a-f]{5}', src, re.IGNORECASE))
                thumb = ""
                if bool(body.get("captureThumbnail", True)):
                    thumb = _capture_single_thumbnail_data_url(slug, ws)
                if not thumb:
                    thumb = app_templates.generate_svg_thumbnail(
                        title, palette, dark=is_dark, kpis=tsum["kpis"], charts=tsum["charts"], tables=tsum["tables"],
                        accent_label=f"Team Template · {tsum['total']} visuals",
                    )
                self._send_json(
                    {
                        "ok": True,
                        "slug": slug,
                        "suggestedName": title,
                        "suggestedDescription": meta.get("description") or f"Reusable full-app template ({tsum['total']} visuals · design & prompt only).",
                        "suggestedPrompt": suggested_prompt,
                        "palette": palette,
                        "tileSummary": tsum,
                        "thumbnailDataUrl": thumb,
                    }
                )
                return

            if path == "/api/copilot/app-templates":
                perms = resolve_user_permissions(self.headers)
                if not perms.get("canSaveTemplate"):
                    self._send_json(
                        {"error": "Permission denied: saving a full-app template requires the `save_template` permission."},
                        status=403,
                    )
                    return
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                if not app_path.is_file():
                    self._send_json({"error": f"App '{slug}' not found."}, status=404)
                    return
                src = app_path.read_text(encoding="utf-8")
                at_dir = resolve_shared_app_templates_dir()
                rec = app_templates.save_app_template(
                    name=str(body.get("name") or slug),
                    source_code=src,
                    description=str(body.get("description") or ""),
                    prompt=str(body.get("prompt") or ""),
                    category=str(body.get("category") or "Team Template"),
                    author=str(body.get("author") or ws.get("user_id") or "Creator"),
                    source_app=slug,
                    thumbnail_data_url=str(body.get("thumbnailDataUrl") or ""),
                    app_templates_dir=at_dir,
                )
                self._send_json(
                    {
                        "ok": True,
                        "template": rec,
                        "templates": app_templates.list_app_templates(app_templates_dir=at_dir),
                    }
                )
                return

            if path == "/api/copilot/app-templates/apply":
                tid = str(body.get("templateId") or "").strip()
                at_dir = resolve_shared_app_templates_dir()
                tpl = app_templates.get_app_template(tid, app_templates_dir=at_dir)
                if not tpl:
                    self._send_json({"error": f"App template '{tid}' not found."}, status=404)
                    return
                mode = str(body.get("mode") or "new").strip().lower()
                target_model = str(body.get("model") or "").strip()
                target_explore = str(body.get("explore") or "").strip()
                explore_schema = body.get("exploreSchema") if isinstance(body.get("exploreSchema"), dict) else None
                if not explore_schema and target_model and target_explore:
                    try:
                        explore_schema = fetch_lookml_explore(target_model, target_explore)
                    except Exception:
                        explore_schema = None

                if mode == "replace" and body.get("targetSlug"):
                    target_slug = str(body.get("targetSlug")).strip()
                    app_path = resolve_app_path(target_slug, apps_dir=ws["apps_dir"])
                    if not app_path.is_file():
                        self._send_json({"error": f"Target app '{target_slug}' not found."}, status=404)
                        return
                    old_src = app_path.read_text(encoding="utf-8")
                    old_meta = app_ops.parse_app_header(old_src)
                    target_title = str(body.get("title") or old_meta.get("title") or tpl["name"]).strip()
                    new_src = app_templates.render_app_from_template(
                        tpl,
                        target_title=target_title,
                        target_slug=target_slug,
                        target_model=target_model,
                        target_explore=target_explore,
                        explore_schema=explore_schema,
                        app_templates_dir=at_dir,
                    )
                    # Always snapshot prior app in Undo / Version History before overriding!
                    push_undo_snapshot(target_slug, old_src, history_prefix=ws["history_prefix"])
                    app_path.write_text(new_src, encoding="utf-8")
                    self._send_json(
                        {
                            "ok": True,
                            "mode": "replace",
                            "slug": target_slug,
                            "app": build_app_summary(target_slug, app_path, history_prefix=ws["history_prefix"]),
                            "apps": list_local_apps(apps_dir=ws["apps_dir"]),
                            "templates": app_templates.list_app_templates(app_templates_dir=at_dir),
                        }
                    )
                    return

                # mode == "new": create a brand-new Data App from the template
                raw_title = str(body.get("title") or f"{tpl['name']} ({target_explore or 'App'})").strip()
                base_slug = app_ops.slugify(str(body.get("slug") or raw_title), "template-app")
                target_slug = base_slug
                n_suffix = 2
                while (ws["apps_dir"] / target_slug / "app.js").is_file():
                    target_slug = f"{base_slug}-{n_suffix}"
                    n_suffix += 1
                app_dir = ws["apps_dir"] / target_slug
                app_dir.mkdir(parents=True, exist_ok=True)
                app_path = app_dir / "app.js"
                new_src = app_templates.render_app_from_template(
                    tpl,
                    target_title=raw_title,
                    target_slug=target_slug,
                    target_model=target_model,
                    target_explore=target_explore,
                    explore_schema=explore_schema,
                    app_templates_dir=at_dir,
                )
                app_path.write_text(new_src, encoding="utf-8")
                self._send_json(
                    {
                        "ok": True,
                        "mode": "new",
                        "slug": target_slug,
                        "app": build_app_summary(target_slug, app_path, history_prefix=ws["history_prefix"]),
                        "apps": list_local_apps(apps_dir=ws["apps_dir"]),
                        "templates": app_templates.list_app_templates(app_templates_dir=at_dir),
                    }
                )
                return

            # 2. Import published Data App directly from Looker Dashboard ID
            if path == "/api/copilot/import-dashboard":
                dash_id = str(body.get("dashboardId") or "").strip()
                summary = import_from_looker_dashboard(dash_id, ws=ws)
                self._send_json({"ok": True, "app": summary})
                return

            # 2b. Create a brand-new blank Grid Canvas Data App directly from the Canvas UI
            if path == "/api/copilot/apps/new":
                title = str(body.get("title") or "").strip() or "Untitled Data App"
                description = str(body.get("description") or "").strip()
                theme = str(body.get("theme") or "light").strip()
                model = str(body.get("model") or "").strip()
                explore = str(body.get("explore") or "").strip()
                raw_tabs = body.get("tabs") or []
                if isinstance(raw_tabs, str):
                    tabs_list = [t.strip() for t in raw_tabs.split(",") if t.strip()]
                elif isinstance(raw_tabs, list):
                    tabs_list = [str(t).strip() for t in raw_tabs if str(t).strip()]
                else:
                    tabs_list = []

                base_slug = app_ops.slugify(str(body.get("slug") or title), "canvas-app")
                # Reserve a unique slug before generating so elementName matches the folder slug!
                target_apps = ws["apps_dir"]
                target_apps.mkdir(parents=True, exist_ok=True)
                cand = base_slug
                n = 2
                while (target_apps / cand / "app.js").exists():
                    cand = f"{base_slug}-{n}"
                    n += 1

                source = app_ops.build_blank_canvas_app(
                    title=title,
                    description=description,
                    theme=theme,
                    model=model,
                    explore=explore,
                    tabs=tabs_list,
                    slug=cand,
                )
                slug, app_path = app_ops.create_new_app_file(
                    title=title,
                    full_source=source,
                    slug=cand,
                    apps_dir=target_apps,
                )
                verify = run_verify_active(app_path, allow_static_fallback=True)
                summary = build_app_summary(slug, app_path, history_prefix=ws["history_prefix"])
                self._send_json(
                    {
                        "ok": True,
                        "slug": slug,
                        "app": summary,
                        "apps": list_local_apps(apps_dir=ws["apps_dir"]),
                        "verify": verify,
                    }
                )
                return

            # 3. Direct Human WYSIWYG Canvas Actions (drag/resize/swap/rename/recolor/delete)
            if path == "/api/copilot/canvas-action":
                slug = str(body.get("slug") or "")
                action = str(body.get("action") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")

                if action == "move_cell":
                    new_src, info = app_ops.update_tile_cell(
                        src,
                        body.get("selector") or {},
                        int(body["x"]),
                        int(body["y"]),
                        int(body["w"]),
                        int(body["h"]),
                        allow_overlap=bool(body.get("allowOverlap")),
                    )
                elif action == "layer_tile":
                    new_src, info = app_ops.update_tile_layer(
                        src,
                        body.get("selector") or {},
                        direction=str(body.get("direction") or "front"),
                    )
                elif action == "shape_tile":
                    new_src, info = app_ops.update_tile_shape(
                        src,
                        body.get("selector") or {},
                        shape=body.get("shape"),
                        radius_px=body.get("radiusPx"),
                    )
                elif action == "add_empty_chart":
                    new_src, info = app_ops.insert_empty_chart_into_source(
                        src,
                        viz_type=str(body.get("vizType") or "column"),
                        title=str(body.get("title") or ""),
                        model=str(body.get("model") or ""),
                        explore=str(body.get("explore") or ""),
                        target_x=body.get("targetX"),
                        target_y=body.get("targetY"),
                        target_tab=str(body.get("targetTab") or ""),
                        allow_overlap=bool(body.get("allowOverlap")),
                    )
                elif action == "drop_field":
                    new_src, info = app_ops.drop_field_on_tile(
                        src,
                        body.get("selector") or {},
                        field=str(body.get("field") or ""),
                        kind=str(body.get("kind") or "measure"),
                        model=str(body.get("model") or ""),
                        explore=str(body.get("explore") or ""),
                        known_dims=body.get("knownDims") or [],
                        known_measures=body.get("knownMeasures") or [],
                    )
                elif action == "update_data_config":
                    new_src, info = app_ops.update_tile_data_config(
                        src,
                        body.get("selector") or {},
                        model=body.get("model"),
                        explore=body.get("explore"),
                        viz_type=body.get("vizType"),
                        dimensions=body.get("dimensions"),
                        measures=body.get("measures"),
                        title=body.get("title"),
                        limit=body.get("limit"),
                        sort_field=body.get("sortField"),
                        sort_dir=str(body.get("sortDir") or "desc"),
                    )
                elif action == "format_tile":
                    new_src, info = app_ops.update_tile_format(
                        src,
                        body.get("selector") or {},
                        body.get("format") or {},
                        apply_to_all=False,
                    )
                elif action == "format_all_tiles":
                    new_src, info = app_ops.update_tile_format(
                        src,
                        None,
                        body.get("format") or {},
                        apply_to_all=True,
                    )
                elif action == "swap_tiles":
                    new_src, info = app_ops.swap_tiles_in_source(
                        src,
                        body.get("fromSelector") or {},
                        body.get("toSelector") or {},
                    )
                elif action == "update_props":
                    new_src, info = app_ops.update_tile_props(
                        src,
                        body.get("selector") or {},
                        title=body.get("title"),
                        color=body.get("color"),
                        chart_type=body.get("chartType"),
                    )
                elif action == "delete_tile":
                    new_src, info = app_ops.delete_tile_in_source(src, body.get("selector") or {})
                elif action == "cut_tile":
                    new_src, info = app_ops.cut_tile_in_source(
                        src,
                        body.get("selector") or {},
                        source_slug=slug,
                    )
                elif action == "paste_tile":
                    src_slug = str(body.get("sourceSlug") or slug)
                    src_app_path = resolve_app_path(src_slug, apps_dir=ws["apps_dir"])
                    src_app_code = src_app_path.read_text(encoding="utf-8") if src_app_path.is_file() else src
                    new_src, info = app_ops.duplicate_tile_in_source(
                        src,
                        src_app_code,
                        body.get("selector") or {},
                        target_x=body.get("targetX"),
                        target_y=body.get("targetY"),
                        cursor_col=body.get("cursorCol"),
                        after_selector=body.get("afterSelector"),
                        allow_overlap=bool(body.get("allowOverlap")),
                        clipboard_data=body.get("clipboardData"),
                        same_app_override=(src_slug == slug),
                    )
                else:
                    self._send_json({"error": f"Unknown canvas action: {action}"}, status=400)
                    return

                push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                app_path.write_text(new_src, encoding="utf-8")
                lp = info.get("livePatch")
                self._send_json(
                    {
                        "ok": True,
                        "info": info,
                        "livePatches": [lp] if lp else [],
                        "requiresReload": lp is None,
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            # 4. High-Fidelity -> Convert to Draggable 96-Column Grid
            if path == "/api/copilot/convert-to-grid":
                slug = str(body.get("slug") or "")
                dom_tiles = body.get("domTiles") or []
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                if app_ops.has_grid_layout(src):
                    self._send_json({"ok": True, "method": "already-grid", "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"])})
                    return

                det = app_ops.deterministic_convert_to_grid(src, dom_tiles)
                if det is not None:
                    new_src, _spans = det
                    push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                    app_path.write_text(new_src, encoding="utf-8")
                    ver = run_verify_active(app_path, allow_static_fallback=True)
                    self._send_json(
                        {
                            "ok": True,
                            "method": "deterministic",
                            "verified": ver["ok"],
                            "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                        }
                    )
                    return

                # Complex/custom Canvas or SVG app -> delegate cleanly to Gemini 4 Neon!
                res = agent_engine.run_agent_turn(
                    message=(
                        "Convert this Data App's layout into a native Looker Data Apps 96-column `.da-grid` "
                        "coordinate layout using `cell=\"x y w h\"` on each major visual tile/panel, matching "
                        "the live DOM tile geometry provided in the canvas state. CRITICAL: Preserve 100% of "
                        "tabs/navigation switches, custom render helpers, interactive maps/SVGs/Canvas visuals, "
                        "queries, filters, colors, and header metadata (use a separate `.da-grid` per tab if "
                        "the app has tabs), and verify with verify-app.py."
                    ),
                    history=[],
                    app_path=app_path,
                    canvas_state={"tiles": dom_tiles},
                    model_id="gemini-4-neon",
                    apps_dir=ws["apps_dir"],
                    templates_dir=ws["templates_dir"],
                    skills_dir=ws["skills_dir"],
                    model_explorer=run_explore_active,
                    app_verifier=lambda p: run_verify_active(p, allow_static_fallback=True),
                    on_before_write=lambda: push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"]),
                )
                self._send_json(
                    {
                        "ok": bool(res.get("appChanged")),
                        "method": "gemini-4-neon",
                        "reply": res.get("reply", ""),
                        "toolEvents": res.get("toolEvents", []),
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            # 5. Undo / Redo (zero-reload patch when only grid cell coordinates changed!)
            if path in ("/api/copilot/undo", "/api/copilot/redo"):
                is_undo = path.endswith("/undo")
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                hkey = f"{ws['history_prefix']}{slug}"
                with _history_lock:
                    _ensure_history_loaded(hkey)
                    src_stack = _undo_stacks.get(hkey) if is_undo else _redo_stacks.get(hkey)
                    dst_map = _redo_stacks if is_undo else _undo_stacks
                    if not src_stack:
                        self._send_json(
                            {"ok": False, "error": "Nothing to undo." if is_undo else "Nothing to redo."},
                            status=400,
                        )
                        return
                    cur = app_path.read_text(encoding="utf-8")
                    dst_map.setdefault(hkey, []).append(cur)
                    target_src = src_stack.pop()
                    _persist_history(hkey)
                app_path.write_text(target_src, encoding="utf-8")

                # Check whether we can undo/redo in 0ms live DOM without reloading iframe!
                cur_spans = app_ops.scan_source_tiles(cur)
                nxt_spans = app_ops.scan_source_tiles(target_src)

                def _extract_options_str(full_src: str, sp: dict[str, Any]) -> str:
                    ot = full_src[sp["start"] : sp["open_end"] + 1]
                    m = re.search(r"\.options\s*=\s*\$\{[\s\S]*?\}", ot)
                    return m.group(0) if m else ""

                same_structure = (
                    len(cur_spans) == len(nxt_spans)
                    and all(
                        (a["id"] or a["index"]) == (b["id"] or b["index"])
                        and a["tag"] == b["tag"]
                        and a["title"] == b["title"]
                        and a["type"] == b["type"]
                        and a.get("fields") == b.get("fields")
                        and a.get("model") == b.get("model")
                        and a.get("explore") == b.get("explore")
                        and bool(a.get("isEmptyChart")) == bool(b.get("isEmptyChart"))
                        for a, b in zip(cur_spans, nxt_spans)
                    )
                )
                # If a Highcharts <app-chart> `.options` changed (e.g. axes/legend/palette), reload cleanly so HC resets all defaults
                chart_options_changed = same_structure and any(
                    a["tag"] == "app-chart"
                    and (
                        _extract_options_str(cur, a) != _extract_options_str(target_src, b)
                        or a["color"] != b["color"]
                    )
                    for a, b in zip(cur_spans, nxt_spans)
                )
                can_live_patch = (
                    same_structure
                    and not chart_options_changed
                    and app_ops.has_grid_layout(cur) == app_ops.has_grid_layout(target_src)
                )

                live_patches = []
                if can_live_patch:
                    if app_ops.has_grid_layout(target_src):
                        live_patches.append(
                            {
                                "kind": "apply_cells",
                                "cells": [
                                    {
                                        "index": s["index"],
                                        "id": s["id"] or f"tile-{s['index']}",
                                        "title": s["title"],
                                        "cell": s["cell"],
                                        "zIndex": app_ops._extract_z_index(s["attrs"].get("style", "")) or None,
                                    }
                                    for s in nxt_spans
                                    if s["cell"] is not None
                                ],
                            }
                        )
                    style_restore_items = []
                    for a, b in zip(cur_spans, nxt_spans):
                        a_attrs = a.get("attrs") or {}
                        b_attrs = b.get("attrs") or {}
                        if (
                            a_attrs.get("style", "") != b_attrs.get("style", "")
                            or a_attrs.get("color", "") != b_attrs.get("color", "")
                            or a_attrs.get("data-shape", "") != b_attrs.get("data-shape", "")
                            or a_attrs.get("data-format", "") != b_attrs.get("data-format", "")
                        ):
                            raw_df = b_attrs.get("data-format", "").replace("&quot;", '"')
                            style_restore_items.append(
                                {
                                    "index": b["index"],
                                    "id": b["id"] or f"tile-{b['index']}",
                                    "tag": b["tag"],
                                    "cell": b["cell"],
                                    "style": b_attrs.get("style", ""),
                                    "color": b_attrs.get("color", ""),
                                    "shape": b_attrs.get("data-shape", ""),
                                    "dataFormat": raw_df,
                                }
                            )
                    if style_restore_items:
                        live_patches.append({"kind": "restore_tile_styles", "items": style_restore_items})

                self._send_json(
                    {
                        "ok": True,
                        "livePatches": live_patches,
                        "requiresReload": not can_live_patch,
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            # 6. Componentize a tile into a personal reusable template
            if path == "/api/copilot/componentize":
                slug = str(body.get("slug") or "")
                name = str(body.get("name") or "").strip()
                selector = body.get("selector") or {}
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                meta = app_ops.parse_app_header(src)
                spans = app_ops.scan_source_tiles(src)
                sp = app_ops._match_tile_span(spans, selector)
                if sp and sp["tag"] in ("app-kpi", "app-chart", "app-grid"):
                    snippet = src[sp["start"] : sp["end"]]
                    cell = sp["cell"] or [0, 0, 24 if sp["tag"] == "app-kpi" else 48, 20 if sp["tag"] == "app-kpi" else 36]
                    rec = app_ops.save_template(
                        name=name or sp["title"],
                        snippet=snippet,
                        description=str(body.get("description") or f"Saved from {meta.get('title') or slug}"),
                        tag=sp["tag"],
                        source_app=slug,
                        model=meta.get("looker_model", ""),
                        explore=meta.get("explore", ""),
                        default_w=cell[2],
                        default_h=cell[3],
                        templates_dir=ws["templates_dir"],
                    )
                    self._send_json({"ok": True, "template": rec, "templates": app_ops.list_templates(templates_dir=ws["templates_dir"])})
                    return

                res = agent_engine.run_agent_turn(
                    message=(
                        f"Componentize the selected custom visual ({json.dumps(selector)}) into a 100% self-contained "
                        f"reusable Light-DOM LitElement personal template named {json.dumps(name or selector.get('title') or 'Custom Visual')} "
                        f"using `componentize_tile_to_template` with `element_tag`, `element_code`, and a 1-line `custom_snippet` "
                        f"that accepts `looker-model`, `explore`, `dim-field`, `metric-field`, and `title` with ZERO host dependencies."
                    ),
                    history=[],
                    app_path=app_path,
                    canvas_state={"selectedTile": selector},
                    model_id="gemini-4-neon",
                    apps_dir=ws["apps_dir"],
                    templates_dir=ws["templates_dir"],
                    skills_dir=ws["skills_dir"],
                    model_explorer=run_explore_active,
                    app_verifier=lambda p: run_verify_active(p, allow_static_fallback=True),
                )
                self._send_json(
                    {
                        "ok": bool(res.get("templatesChanged")),
                        "reply": res.get("reply", ""),
                        "templates": app_ops.list_templates(templates_dir=ws["templates_dir"]),
                    }
                )
                return

            # 7. Insert saved personal template onto canvas
            if path == "/api/copilot/insert-template":
                slug = str(body.get("slug") or "")
                tid = str(body.get("templateId") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                tpl = app_ops.get_template(tid, templates_dir=ws["templates_dir"])
                if not tpl:
                    self._send_json({"error": f"Template '{tid}' not found."}, status=404)
                    return
                src = app_path.read_text(encoding="utf-8")
                new_src, info = app_ops.insert_template_into_source(
                    src, tpl, target_tab=str(body.get("targetTab") or "").strip()
                )
                push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                app_path.write_text(new_src, encoding="utf-8")
                lp = info.get("livePatch")
                self._send_json(
                    {
                        "ok": True,
                        "info": info,
                        "livePatches": [lp] if lp else [],
                        "requiresReload": lp is None,
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            # 7b. Add a new Data Tile OR append metrics to an existing selected tile
            if path == "/api/copilot/add-tile":
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                mode = str(body.get("mode") or "new").lower()

                if mode == "append" and body.get("selector"):
                    add_fields = (body.get("dimensions") or []) + (body.get("measures") or [])
                    new_src, info = app_ops.append_fields_to_tile(src, body["selector"], add_fields)
                    push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                    app_path.write_text(new_src, encoding="utf-8")
                    self._send_json(
                        {"ok": True, "mode": "append", "info": info, "requiresReload": True, "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"])}
                    )
                    return

                model = str(body.get("model") or "").strip()
                explore = str(body.get("explore") or "").strip()
                if not model or not explore:
                    self._send_json({"error": "model and explore are required."}, status=400)
                    return

                sources = app_ops.detect_page_sources(src)
                same_primary = bool(sources and sources[0]["model"] == model and sources[0]["explore"] == explore)
                snippet, def_w, def_h = app_ops.build_data_tile_snippet(
                    model=model,
                    explore=explore,
                    viz_type=str(body.get("vizType") or "column"),
                    dimensions=body.get("dimensions") or [],
                    measures=body.get("measures") or [],
                    title=str(body.get("title") or ""),
                    color=str(body.get("color") or ""),
                    same_as_page_primary=same_primary,
                    limit=str(body.get("limit") or "20"),
                )
                tpl_like = {
                    "id": app_ops.slugify(body.get("title") or "data-tile"),
                    "name": body.get("title") or "Data Tile",
                    "snippet": snippet,
                    "defaultSize": {"w": def_w, "h": def_h},
                }
                new_src, info = app_ops.insert_template_into_source(
                    src, tpl_like, target_tab=str(body.get("targetTab") or "").strip()
                )
                push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                app_path.write_text(new_src, encoding="utf-8")
                self._send_json(
                    {"ok": True, "mode": "new", "info": info, "requiresReload": True, "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"])}
                )
                return

            # 7b2. Simple Page Filter Add / Remove (reactive `<app-select>` + real Looker values!)
            if path == "/api/copilot/add-filter":
                slug = str(body.get("slug") or "").strip()
                field = str(body.get("field") or "").strip()
                if not slug or not field:
                    self._send_json({"error": "slug and field are required."}, status=400)
                    return
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                model = str(body.get("model") or "").strip()
                explore = str(body.get("explore") or "").strip()
                field_type = str(body.get("fieldType") or "string").strip()
                init_opts = body.get("initialOptions")
                if not isinstance(init_opts, list) or not init_opts:
                    init_opts = []
                    if model and explore and not field_type.lower().startswith("date"):
                        try:
                            rows = looker_api(
                                "/api/4.0/queries/run/json",
                                method="POST",
                                payload={
                                    "model": model,
                                    "view": explore,
                                    "fields": [field],
                                    "sorts": [f"{field} asc"],
                                    "limit": "60",
                                },
                                timeout=20,
                            ) or []
                            for r in rows:
                                if isinstance(r, dict) and r.get(field) not in (None, ""):
                                    init_opts.append(str(r[field]).strip())
                        except Exception:
                            # Browser `_cpLoadFilterOptions` also hydrates live values via core40SDK
                            init_opts = []
                new_src, finfo = app_ops.add_filter_to_source(
                    src,
                    field=field,
                    label=str(body.get("label") or ""),
                    model=model,
                    explore=explore,
                    field_type=field_type,
                    initial_options=init_opts,
                    default_value=str(body.get("defaultValue") or ""),
                )
                push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                app_path.write_text(new_src, encoding="utf-8")
                self._send_json(
                    {
                        "ok": True,
                        "info": finfo,
                        "requiresReload": True,
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            if path == "/api/copilot/remove-filter":
                slug = str(body.get("slug") or "").strip()
                field = str(body.get("field") or "").strip()
                if not slug or not field:
                    self._send_json({"error": "slug and field are required."}, status=400)
                    return
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                new_src, finfo = app_ops.remove_filter_from_source(src, field)
                if finfo.get("removed"):
                    push_undo_snapshot(slug, src, history_prefix=ws["history_prefix"])
                    app_path.write_text(new_src, encoding="utf-8")
                self._send_json(
                    {
                        "ok": True,
                        "info": finfo,
                        "requiresReload": bool(finfo.get("removed")),
                        "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"]),
                    }
                )
                return

            # 7c. Custom Markdown Skills (paste markdown, toggle on/off)
            if path == "/api/copilot/skills":
                rec = app_ops.save_user_skill(
                    markdown=str(body.get("markdown") or ""),
                    name=str(body.get("name") or ""),
                    description=str(body.get("description") or ""),
                    skill_id=str(body.get("id") or ""),
                    enabled=bool(body.get("enabled", True)),
                    skills_dir=ws["skills_dir"],
                )
                self._send_json({"ok": True, "skill": rec, "skills": app_ops.list_user_skills(skills_dir=ws["skills_dir"])})
                return

            if path == "/api/copilot/skills/toggle":
                rec = app_ops.toggle_user_skill(
                    str(body.get("id") or ""),
                    bool(body.get("enabled", True)),
                    skills_dir=ws["skills_dir"],
                )
                self._send_json({"ok": True, "skill": rec, "skills": app_ops.list_user_skills(skills_dir=ws["skills_dir"])})
                return

            # 7d. Save user-pasted Looker Custom Visualization LookML
            if path == "/api/copilot/custom-viz":
                rec = app_ops.save_user_custom_viz(
                    lookml=str(body.get("lookml") or ""),
                    label=str(body.get("label") or ""),
                    viz_id=str(body.get("id") or ""),
                    url=str(body.get("url") or ""),
                    description=str(body.get("description") or ""),
                    custom_viz_dir=ws["custom_viz_dir"],
                )
                self._send_json({"ok": True, "viz": rec, "customViz": fetch_looker_custom_viz(custom_viz_dir=ws["custom_viz_dir"])})
                return

            # 8a. Async Long-Poll Vertex AI Agent Start (prevents Looker Chatty 30s & proxy timeouts,
            #     streams live tool progress, and supports Extension `core40SDK` client-tool execution!)
            if path == "/api/copilot/agent/chat-start":
                slug = str(body.get("slug") or "").strip()
                message = str(body.get("message") or "").strip()
                attachments = body.get("attachments") or []
                if not message and not attachments:
                    self._send_json({"error": "Provide a message or attach a photo, video, or voice clip."}, status=400)
                    return
                total_b64 = sum(len(str(a.get("dataBase64") or "")) for a in attachments if isinstance(a, dict))
                if total_b64 > 25_000_000:
                    self._send_json(
                        {"error": "Attached media exceeds Vertex AI's ~18 MB inline request limit. Try a shorter clip or smaller image."},
                        status=413,
                    )
                    return

                owner_key = self._iap_user() or ws["user_id"] or ""
                job_id, entry = _create_agent_job(owner_key)
                parent_ctx = looker_oauth.get_request_context()
                client_tools_enabled = bool(body.get("clientToolsEnabled"))
                history_in = body.get("history") or []
                canvas_state_in = body.get("canvasState") or {}
                model_in = body.get("model")
                ws_snap = dict(ws)

                def _worker():
                    looker_oauth.set_request_context(
                        parent_ctx.get("access_token"),
                        parent_ctx.get("user"),
                        auth_mode=parent_ctx.get("auth_mode") or "oauth",
                        sid=parent_ctx.get("sid") or "",
                    )
                    try:
                        app_path_w: Path | None = None
                        src_before_w = ""
                        if slug:
                            cand = resolve_app_path(slug, apps_dir=ws_snap["apps_dir"])
                            if cand.is_file():
                                app_path_w = cand
                                src_before_w = cand.read_text(encoding="utf-8")

                        use_client_bridge = (
                            client_tools_enabled
                            and not parent_ctx.get("access_token")
                            and not has_api3_creds()
                        )
                        def _make_filter_fetcher(api_fn_ref):
                            def _fetch(mod: str, exp: str, fld: str) -> list[str]:
                                rows = api_fn_ref(
                                    "/api/4.0/queries/run/json",
                                    method="POST",
                                    payload={
                                        "model": mod,
                                        "view": exp,
                                        "fields": [fld],
                                        "sorts": [f"{fld} asc"],
                                        "limit": "60",
                                    },
                                ) or []
                                out_v: list[str] = []
                                for r in rows:
                                    if isinstance(r, dict) and r.get(fld) not in (None, ""):
                                        out_v.append(str(r[fld]).strip())
                                return out_v
                            return _fetch

                        if use_client_bridge:
                            client_api_fn = _make_client_tool_looker_api(entry)
                            job_explorer = lambda model=None, explore=None, probe_fields=None, search=None: (
                                looker_oauth.explore_looker_model_via_api(
                                    client_api_fn,
                                    model=model,
                                    explore=explore,
                                    search=search,
                                    probe_fields=probe_fields,
                                )
                            )
                            job_verifier = lambda p: looker_oauth.verify_app_oauth(p, client_api_fn)
                            job_filter_fetcher = _make_filter_fetcher(client_api_fn)
                        else:
                            job_explorer = run_explore_active
                            job_verifier = run_verify_active
                            job_filter_fetcher = _make_filter_fetcher(looker_api)

                        def _on_prog(ev: dict[str, Any]):
                            _update_agent_job(
                                entry,
                                phase=ev.get("phase") or "running",
                                statusText=ev.get("statusText") or "",
                                activeTool=ev.get("activeTool") or "",
                                toolEvents=ev.get("toolEvents") or [],
                            )

                        res = agent_engine.run_agent_turn(
                            message=message,
                            history=history_in,
                            app_path=app_path_w,
                            canvas_state=canvas_state_in,
                            model_id=model_in,
                            attachments=attachments,
                            apps_dir=ws_snap["apps_dir"],
                            templates_dir=ws_snap["templates_dir"],
                            skills_dir=ws_snap["skills_dir"],
                            custom_viz_inspector=lambda vid="": inspect_custom_viz_details(
                                vid, custom_viz_dir=ws_snap["custom_viz_dir"]
                            ),
                            github_preparer=lambda target_slug: _prepare_github_package(target_slug, ws_snap),
                            model_explorer=job_explorer,
                            app_verifier=job_verifier,
                            filter_values_fetcher=job_filter_fetcher,
                            on_before_write=(
                                (lambda: push_undo_snapshot(slug, src_before_w, history_prefix=ws_snap["history_prefix"]))
                                if app_path_w is not None
                                else None
                            ),
                            on_progress=_on_prog,
                        )
                        final_slug = res.get("createdAppSlug") or slug
                        final_app_summary = None
                        if final_slug:
                            final_path = resolve_app_path(final_slug, apps_dir=ws_snap["apps_dir"])
                            if final_path.is_file():
                                final_app_summary = build_app_summary(
                                    final_slug, final_path, history_prefix=ws_snap["history_prefix"]
                                )
                        final_payload = {
                            "ok": True,
                            **res,
                            "switchedSlug": res.get("createdAppSlug") or None,
                            "apps": list_local_apps(apps_dir=ws_snap["apps_dir"]) if res.get("createdAppSlug") else None,
                            "app": final_app_summary,
                            "templates": (
                                app_ops.list_templates(templates_dir=ws_snap["templates_dir"])
                                if res.get("templatesChanged")
                                else None
                            ),
                        }
                        _update_agent_job(
                            entry,
                            status="done",
                            phase="done",
                            statusText="Done",
                            activeTool="",
                            pendingTool=None,
                            toolEvents=res.get("toolEvents") or [],
                            result=final_payload,
                        )
                    except looker_oauth.LookerOAuthRequiredError as exc:
                        _update_agent_job(
                            entry,
                            status="error",
                            phase="error",
                            statusText="Looker sign-in required",
                            pendingTool=None,
                            error=str(exc),
                            lookerAuthRequired=True,
                        )
                    except Exception as exc:
                        _update_agent_job(
                            entry,
                            status="error",
                            phase="error",
                            statusText="Error",
                            pendingTool=None,
                            error=str(exc),
                        )
                    finally:
                        looker_oauth.clear_request_context()

                t = threading.Thread(target=_worker, name=f"agent-job-{job_id[:8]}", daemon=True)
                t.start()
                self._send_json({"ok": True, "jobId": job_id, "status": "running"})
                return

            if path == "/api/copilot/agent/chat-tool-result":
                job_id = str(body.get("jobId") or "").strip()
                call_id = str(body.get("callId") or "").strip()
                if not (job_id and call_id):
                    self._send_json({"error": "jobId and callId are required."}, status=400)
                    return
                owner_key = self._iap_user() or ws["user_id"] or ""
                try:
                    ok = _submit_agent_tool_result(job_id, call_id, owner_key, body)
                except PermissionError as exc:
                    self._send_json({"error": str(exc)}, status=403)
                    return
                if not ok:
                    self._send_json({"error": "Agent job not found or expired."}, status=404)
                    return
                self._send_json({"ok": True})
                return

            # 8. Vertex AI Gemini Data Agent Chat (legacy synchronous endpoint kept for compatibility)
            if path == "/api/copilot/agent/chat":
                slug = str(body.get("slug") or "").strip()
                message = str(body.get("message") or "").strip()
                attachments = body.get("attachments") or []
                if not message and not attachments:
                    self._send_json({"error": "Provide a message or attach a photo, video, or voice clip."}, status=400)
                    return
                total_b64 = sum(len(str(a.get("dataBase64") or "")) for a in attachments if isinstance(a, dict))
                if total_b64 > 25_000_000:
                    self._send_json(
                        {"error": "Attached media exceeds Vertex AI's ~18 MB inline request limit. Try a shorter clip or smaller image."},
                        status=413,
                    )
                    return

                app_path: Path | None = None
                src_before = ""
                if slug:
                    cand = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                    if cand.is_file():
                        app_path = cand
                        src_before = cand.read_text(encoding="utf-8")

                res = agent_engine.run_agent_turn(
                    message=message,
                    history=body.get("history") or [],
                    app_path=app_path,
                    canvas_state=body.get("canvasState") or {},
                    model_id=body.get("model"),
                    attachments=attachments,
                    apps_dir=ws["apps_dir"],
                    templates_dir=ws["templates_dir"],
                    skills_dir=ws["skills_dir"],
                    custom_viz_inspector=lambda vid="": inspect_custom_viz_details(vid, custom_viz_dir=ws["custom_viz_dir"]),
                    github_preparer=lambda target_slug: _prepare_github_package(target_slug, ws),
                    model_explorer=run_explore_active,
                    app_verifier=run_verify_active,
                    on_before_write=(
                        (lambda: push_undo_snapshot(slug, src_before, history_prefix=ws["history_prefix"]))
                        if app_path is not None
                        else None
                    ),
                )
                final_slug = res.get("createdAppSlug") or slug
                final_app_summary = None
                if final_slug:
                    final_path = resolve_app_path(final_slug, apps_dir=ws["apps_dir"])
                    if final_path.is_file():
                        final_app_summary = build_app_summary(final_slug, final_path, history_prefix=ws["history_prefix"])
                self._send_json(
                    {
                        "ok": True,
                        **res,
                        "switchedSlug": res.get("createdAppSlug") or None,
                        "apps": list_local_apps(apps_dir=ws["apps_dir"]) if res.get("createdAppSlug") else None,
                        "app": final_app_summary,
                        "templates": app_ops.list_templates(templates_dir=ws["templates_dir"]) if res.get("templatesChanged") else None,
                    }
                )
                return

            # 9. Verify App (supports `skipLooker: true` so Extension mode validates LookML via core40SDK)
            if path == "/api/copilot/verify":
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                ver = run_verify_active(app_path, skip_looker=bool(body.get("skipLooker")))
                self._send_json(ver)
                return

            # 10. Explicit Human-Confirmed Publish / Update back to Looker (under signed-in user's OAuth token!)
            if path == "/api/copilot/republish":
                if not body.get("humanConfirmed"):
                    self._send_json(
                        {"ok": False, "error": "Explicit human confirmation is required before publishing to Looker."},
                        status=400,
                    )
                    return
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                meta = app_ops.parse_app_header(src)
                title = str(body.get("title") or meta.get("title") or slug)
                publish_mode = str(body.get("publishMode") or "").strip().lower()
                if publish_mode == "new":
                    dash_id = None
                else:
                    dash_id = str(body.get("dashboardId") or meta.get("looker-dashboard-id") or "").strip() or None
                folder_id = str(body.get("folderId") or "").strip() or None
                confirm_replace = bool(body.get("confirmReplace"))

                ver = run_verify_active(app_path)
                if not ver["ok"]:
                    self._send_json(
                        {
                            "ok": False,
                            "stage": "verify",
                            "error": "Verification failed before publish. Ask the Agent to fix errors first.",
                            "verifyOutput": ver["output"],
                        },
                        status=422,
                    )
                    return

                ctx = looker_oauth.get_request_context()
                cfg = get_config()
                if ctx.get("access_token") or not has_api3_creds(cfg) or folder_id:
                    pub = looker_oauth.publish_data_app_oauth(
                        app_path=app_path,
                        title=title,
                        api_fn=looker_api,
                        base_url=cfg["base_url"],
                        assets_url=cfg["browser_assets_url"],
                        user=ctx.get("user"),
                        dashboard_id=dash_id,
                        folder_id=folder_id,
                        confirm_replace=confirm_replace,
                    )
                else:
                    pub = app_ops.run_publish_app(
                        app_path,
                        title=title,
                        dashboard_id=dash_id,
                        confirm_replace=confirm_replace,
                    )
                self._send_json({**pub, "app": build_app_summary(slug, app_path, history_prefix=ws["history_prefix"])})
                return

            # 11. GitHub Export — Step A: Proprietary Data Audit (PNG screenshot capture disabled for now)
            if path == "/api/copilot/github/prepare":
                slug = str(body.get("slug") or "")
                pkg = _prepare_github_package(slug, ws, capture_screenshots=bool(body.get("captureScreenshots", False)))
                self._send_json(pkg)
                return

            # 12. GitHub Export — Download Sanitized .zip Bundle (app.js + README.md)
            if path == "/api/copilot/github/download-zip":
                if not body.get("humanConfirmedNoProprietary"):
                    self._send_json(
                        {"ok": False, "error": "Please confirm that app.js contains no proprietary data."},
                        status=400,
                    )
                    return
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                audit = github_export.audit_app_for_github(src)
                if not audit["safeToExport"]:
                    self._send_json({"ok": False, "error": "Hard blocker secret(s) detected in app.js.", "audit": audit}, status=422)
                    return
                sanitize = bool(body.get("sanitize", True))
                export_src = github_export.sanitize_app_for_github(src) if sanitize else src
                selected_names = set(body.get("selectedScreenshots") or [])
                shot_dir = _github_shot_dir(slug, ws)
                shots = _load_cached_shots(shot_dir, selected_names)
                readme = github_export.generate_readme_md(slug=slug, source=export_src, screenshots=shots)
                zbytes = github_export.build_export_zip(slug=slug, app_source=export_src, readme_md=readme, screenshots=shots)
                self._send_json(
                    {
                        "ok": True,
                        "filename": f"{slug}-github-export.zip",
                        "bytes": len(zbytes),
                        "zipBase64": base64.b64encode(zbytes).decode("ascii"),
                    }
                )
                return

            # 13. GitHub Export — Atomic Push / Pull Request via GitHub HTTPS API
            if path == "/api/copilot/github/push":
                if not body.get("humanConfirmedNoProprietary"):
                    self._send_json(
                        {"ok": False, "error": "Please confirm that app.js contains no proprietary data."},
                        status=400,
                    )
                    return
                slug = str(body.get("slug") or "")
                app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
                src = app_path.read_text(encoding="utf-8")
                audit = github_export.audit_app_for_github(src)
                if not audit["safeToExport"]:
                    self._send_json({"ok": False, "error": "Hard blocker secret(s) detected in app.js.", "audit": audit}, status=422)
                    return
                sanitize = bool(body.get("sanitize", True))
                export_src = github_export.sanitize_app_for_github(src) if sanitize else src
                selected_names = set(body.get("selectedScreenshots") or [])
                shot_dir = _github_shot_dir(slug, ws)
                shots = _load_cached_shots(shot_dir, selected_names)
                readme = github_export.generate_readme_md(slug=slug, source=export_src, screenshots=shots)

                files = [
                    {"relPath": "app.js", "contentBytes": export_src.encode("utf-8")},
                    {"relPath": "README.md", "contentBytes": readme.encode("utf-8")},
                ]
                for s in shots:
                    p = Path(s["path"])
                    if p.is_file():
                        files.append({"relPath": f"screenshots/{s['filename']}", "contentBytes": p.read_bytes()})

                token = str(body.get("token") or self.headers.get("X-Github-Token") or os.environ.get("GITHUB_TOKEN") or "").strip()
                res = github_export.push_to_github_api(
                    repo=str(body.get("repo") or ""),
                    branch=str(body.get("branch") or "main"),
                    target_dir=str(body.get("targetDir") or f"apps/{slug}"),
                    files=files,
                    commit_message=str(body.get("commitMessage") or f"Add Looker Data App: {slug}"),
                    token=token,
                    create_pr=bool(body.get("createPr")),
                    pr_title=str(body.get("prTitle") or f"Add Looker Data App: {slug}"),
                )
                self._send_json(res)
                return

            self._send_json({"error": f"Unknown POST route: {path}"}, status=404)
        except looker_oauth.LookerOAuthRequiredError as exc:
            self._send_json({"error": str(exc), "lookerAuthRequired": True}, status=401)
        except Exception as exc:
            self._send_json({"error": str(exc)}, status=500)
        finally:
            looker_oauth.clear_request_context()


def _github_shot_dir(slug: str, ws: dict[str, Any]) -> Path:
    uid_part = ws.get("user_id") or "local"
    return github_export.EXPORT_CACHE_DIR / uid_part / app_ops.slugify(slug, "app")


def _load_cached_shots(shot_dir: Path, selected_names: set[str]) -> list[dict[str, Any]]:
    shots: list[dict[str, Any]] = []
    if not selected_names or not shot_dir.is_dir():
        return shots
    for p in sorted(shot_dir.glob("*.png")):
        if p.name not in selected_names:
            continue
        lbl = re.sub(r"^(?:overview|tab-\d+)-?", "", p.stem).replace("-", " ").title() or "Overview"
        shots.append({"filename": p.name, "label": lbl, "path": str(p)})
    return shots


def _prepare_github_package(slug: str, ws: dict[str, Any], capture_screenshots: bool = False) -> dict[str, Any]:
    app_path = resolve_app_path(slug, apps_dir=ws["apps_dir"])
    if not app_path.is_file():
        raise ValueError(f"App '{slug}' not found.")
    src = app_path.read_text(encoding="utf-8")
    audit = github_export.audit_app_for_github(src)
    pt = mint_preview_token(ws.get("user_id") or "", oauth_sid=looker_oauth.get_request_context().get("sid") or "")
    shot_dir = _github_shot_dir(slug, ws)
    cap_error = ""
    screenshots: list[dict[str, Any]] = []
    tab_count = 0
    if capture_screenshots:
        try:
            cap = github_export.capture_app_screenshots(
                f"http://127.0.0.1:{_ACTIVE_PORT}",
                slug,
                preview_token=pt,
                out_dir=shot_dir,
            )
            screenshots = cap.get("screenshots") or []
            tab_count = cap.get("tabCount", 0)
        except Exception as exc:
            cap_error = str(exc)

    sanitized_src = github_export.sanitize_app_for_github(src)
    readme_preview = github_export.generate_readme_md(slug=slug, source=sanitized_src, screenshots=screenshots)
    return {
        "ok": True,
        "slug": slug,
        "audit": audit,
        "tabCount": tab_count,
        "screenshots": screenshots,
        "captureError": cap_error,
        "readmePreview": readme_preview,
        "defaultRepo": os.environ.get("DEFAULT_GITHUB_REPO", ""),
        "hasServerToken": bool(os.environ.get("GITHUB_TOKEN")),
    }


class ReusableTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser(description="Looker Data App Copilot Extension & Vertex AI Service")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8775")))
    args = parser.parse_args()

    global _ACTIVE_PORT
    _ACTIVE_PORT = args.port
    # Materialize /app/data-apps-config.json on Cloud Run from Secret Manager env vars
    _bootstrap_cloud_run_config()
    # Validate config early so startup errors are crystal clear
    cfg = get_config()
    srv = ReusableTCPServer((args.host, args.port), CopilotHandler)
    sys.stderr.write(
        f"[copilot] Looker Data App Copilot running on http://{args.host}:{args.port}/\n"
        f"[copilot] Looker Instance: {cfg['base_url']} | Default Vertex Model: {agent_engine.DEFAULT_MODEL}\n"
    )
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
