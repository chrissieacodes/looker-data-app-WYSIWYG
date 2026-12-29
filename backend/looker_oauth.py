#!/usr/bin/env python3
"""Per-User Looker OAuth 2.0 PKCE Engine, OAuth API 4.0 Client, OAuth Verifier,
and OAuth Data App Publisher (Zero API3 `client_id`/`client_secret` Required!).

Every Looker API call (LookML discovery, live queries, SQL, folder listing,
Import, Verify, and Publish) executes under the signed-in Looker user's own
short-lived OAuth 2.0 Bearer token — obeying their exact LookML permissions,
row-level security, folder permissions, and recording them as the publisher.
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import json
import os
import re
import secrets
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import app_ops

DEFAULT_OAUTH_CLIENT_ID = os.environ.get("LOOKER_OAUTH_CLIENT_ID", "data-app-copilot").strip() or "data-app-copilot"


class LookerOAuthRequiredError(RuntimeError):
    """Raised when a Looker API call requires the user to complete Looker OAuth 2.0 sign-in."""


def is_oauth_only() -> bool:
    return os.environ.get("LOOKER_OAUTH_ONLY", "").strip().lower() in ("1", "true", "yes")


_SSL = ssl.create_default_context()
_lock = threading.Lock()
_req_local = threading.local()

# Pending PKCE auth handshakes: state -> { code_verifier, redirect_uri, created_at, base_url, client_id }
_pending_pkce: dict[str, dict[str, Any]] = {}
# In-memory cache of OAuth sessions: sid -> { access_token, refresh_token, expires_at, user, base_url, client_id }
_sessions: dict[str, dict[str, Any]] = {}


def _oauth_store_dir() -> Path | None:
    data_dir = os.environ.get("COPILOT_DATA_DIR", "").strip()
    if not data_dir:
        return None
    d = Path(data_dir) / ".oauth"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _session_file(sid: str) -> Path | None:
    d = _oauth_store_dir()
    if not d:
        return None
    safe = re.sub(r"[^a-zA-Z0-9_-]", "", sid)[:80]
    return (d / f"{safe}.json") if safe else None


def _save_session(sid: str, rec: dict[str, Any]):
    with _lock:
        _sessions[sid] = rec
    p = _session_file(sid)
    if p:
        try:
            fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(rec, f)
        except Exception:
            pass


def _load_session(sid: str) -> dict[str, Any] | None:
    if not sid:
        return None
    with _lock:
        hit = _sessions.get(sid)
    if hit:
        return hit
    p = _session_file(sid)
    if p and p.is_file():
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(rec, dict) and rec.get("access_token"):
                with _lock:
                    _sessions[sid] = rec
                return rec
        except Exception:
            pass
    return None


def delete_session(sid: str):
    if not sid:
        return
    with _lock:
        _sessions.pop(sid, None)
    p = _session_file(sid)
    if p and p.is_file():
        try:
            p.unlink()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Thread-Local Active Request Context
# ---------------------------------------------------------------------------

def set_request_context(
    access_token: str | None,
    user: dict[str, Any] | None,
    *,
    auth_mode: str = "oauth",
    sid: str = "",
):
    _req_local.access_token = access_token or ""
    _req_local.user = user or None
    _req_local.auth_mode = auth_mode
    _req_local.sid = sid or ""


def clear_request_context():
    _req_local.access_token = ""
    _req_local.user = None
    _req_local.auth_mode = ""
    _req_local.sid = ""


def get_request_context() -> dict[str, Any]:
    return {
        "access_token": getattr(_req_local, "access_token", "") or "",
        "user": getattr(_req_local, "user", None),
        "auth_mode": getattr(_req_local, "auth_mode", "") or "",
        "sid": getattr(_req_local, "sid", "") or "",
    }


# ---------------------------------------------------------------------------
# Looker OAuth 2.0 PKCE Handshake
# ---------------------------------------------------------------------------

def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def start_pkce_flow(
    base_url: str,
    redirect_uri: str,
    client_id: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, str]:
    cid = (client_id or DEFAULT_OAUTH_CLIENT_ID).strip()
    clean_base = base_url.rstrip("/")
    state = secrets.token_urlsafe(24)
    verifier = _b64url(secrets.token_bytes(48))
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())

    now = time.time()
    rec_data: dict[str, Any] = {
        "code_verifier": verifier,
        "redirect_uri": redirect_uri,
        "base_url": clean_base,
        "client_id": cid,
        "created_at": now,
    }
    if extra:
        rec_data["extra"] = extra
    with _lock:
        # Evict expired pending PKCE states (>15 min)
        for k in [k for k, v in _pending_pkce.items() if now - v.get("created_at", 0) > 900]:
            _pending_pkce.pop(k, None)
        _pending_pkce[state] = rec_data
    # Also persist pending PKCE state if COPILOT_DATA_DIR is mounted (multi-instance Cloud Run safe!)
    d = _oauth_store_dir()
    if d:
        try:
            p = d / f"pkce_{re.sub(r'[^a-zA-Z0-9_-]', '', state)}.json"
            p.write_text(json.dumps(rec_data), encoding="utf-8")
        except Exception:
            pass

    params = urllib.parse.urlencode(
        {
            "response_type": "code",
            "client_id": cid,
            "redirect_uri": redirect_uri,
            "scope": "cors_api",
            "state": state,
            "code_challenge_method": "S256",
            "code_challenge": challenge,
        }
    )
    return {
        "authorizeUrl": f"{clean_base}/auth?{params}",
        "state": state,
        "clientId": cid,
        "redirectUri": redirect_uri,
    }


def _pop_pkce_state(state: str) -> dict[str, Any] | None:
    with _lock:
        rec = _pending_pkce.pop(state, None)
    d = _oauth_store_dir()
    if d:
        p = d / f"pkce_{re.sub(r'[^a-zA-Z0-9_-]', '', state)}.json"
        if rec is None and p.is_file():
            try:
                rec = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                rec = None
        if p.is_file():
            try:
                p.unlink()
            except Exception:
                pass
    if rec and (time.time() - rec.get("created_at", 0)) > 900:
        return None
    return rec


def _post_looker_token(base_url: str, payload: dict[str, str]) -> dict[str, Any]:
    url = f"{base_url.rstrip('/')}/api/token"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, context=_SSL, timeout=25) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Looker OAuth token exchange failed (HTTP {e.code}): {err[:300]}") from e


def exchange_code_for_session(code: str, state: str) -> dict[str, Any]:
    pkce = _pop_pkce_state(state)
    if not pkce:
        raise ValueError("OAuth state expired or invalid. Please click Sign in with Looker again.")

    base_url = pkce["base_url"]
    client_id = pkce["client_id"]
    tok = _post_looker_token(
        base_url,
        {
            "grant_type": "authorization_code",
            "client_id": client_id,
            "redirect_uri": pkce["redirect_uri"],
            "code": code,
            "code_verifier": pkce["code_verifier"],
        },
    )
    access_token = str(tok.get("access_token") or "")
    if not access_token:
        raise RuntimeError("Looker OAuth did not return an access_token.")
    refresh_token = str(tok.get("refresh_token") or "")
    expires_in = int(tok.get("expires_in") or 3600)

    # Fetch verified Looker user identity under this exact OAuth token
    me = looker_bearer_api(
        base_url,
        access_token,
        "/api/4.0/user?fields=id,display_name,email,personal_folder_id,home_folder_id,role_ids",
    )
    user_info = {
        "id": str(me.get("id") or ""),
        "display_name": str(me.get("display_name") or me.get("email") or "Looker User"),
        "email": str(me.get("email") or ""),
        "personal_folder_id": str(me.get("personal_folder_id") or me.get("home_folder_id") or ""),
        "role_ids": [str(r) for r in (me.get("role_ids") or [])],
    }

    sid = secrets.token_urlsafe(32)
    rec = {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": time.time() + expires_in,
        "base_url": base_url,
        "client_id": client_id,
        "user": user_info,
    }
    _save_session(sid, rec)
    return {"sessionId": sid, "user": user_info, "extra": pkce.get("extra") or {}}


# ---------------------------------------------------------------------------
# Cookie-Free Looker Extension OAuth Handoff (Multi-Instance Safe)
# ---------------------------------------------------------------------------

_ext_handoffs: dict[str, dict[str, Any]] = {}


def _handoff_file(hid: str) -> Path | None:
    d = _oauth_store_dir()
    if not d:
        return None
    safe = re.sub(r"[^a-zA-Z0-9_-]", "", str(hid or ""))
    return (d / f"handoff_{safe}.json") if safe else None


def create_ext_handoff(iap_email: str = "") -> str:
    hid = secrets.token_urlsafe(24)
    now = time.time()
    rec = {
        "handoff_id": hid,
        "iap_email": (iap_email or "").strip().lower(),
        "created_at": now,
        "ready": False,
        "sessionId": "",
        "user": None,
    }
    with _lock:
        for k in [k for k, v in _ext_handoffs.items() if now - v.get("created_at", 0) > 600]:
            _ext_handoffs.pop(k, None)
        _ext_handoffs[hid] = rec
    p = _handoff_file(hid)
    if p:
        try:
            p.write_text(json.dumps(rec), encoding="utf-8")
        except Exception:
            pass
    return hid


def complete_ext_handoff(hid: str, session_id: str, user: dict[str, Any]) -> bool:
    if not hid:
        return False
    rec = None
    with _lock:
        rec = _ext_handoffs.get(hid)
    p = _handoff_file(hid)
    if rec is None and p and p.is_file():
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            rec = None
    if not rec:
        return False
    rec["ready"] = True
    rec["sessionId"] = session_id
    rec["user"] = user
    rec["completed_at"] = time.time()
    with _lock:
        _ext_handoffs[hid] = rec
    if p:
        try:
            p.write_text(json.dumps(rec), encoding="utf-8")
        except Exception:
            pass
    return True


def poll_ext_handoff(hid: str, caller_iap_email: str = "") -> dict[str, Any]:
    if not hid:
        return {"ok": False, "expired": True}
    rec = None
    p = _handoff_file(hid)
    # Prefer shared file on multi-instance Cloud Run so callback written on instance B is visible on instance A
    if p and p.is_file():
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            rec = None
    if rec is None:
        with _lock:
            rec = _ext_handoffs.get(hid)
    if not rec or (time.time() - rec.get("created_at", 0)) > 600:
        with _lock:
            _ext_handoffs.pop(hid, None)
        if p and p.is_file():
            try:
                p.unlink()
            except Exception:
                pass
        return {"ok": False, "expired": True}
    expected_email = (rec.get("iap_email") or "").strip().lower()
    actual_email = (caller_iap_email or "").strip().lower()
    if expected_email and actual_email and expected_email != actual_email:
        raise PermissionError("OAuth handoff belongs to a different signed-in user.")
    if not rec.get("ready"):
        return {"ok": True, "ready": False}
    # Single-use consumption once ready
    result = {
        "ok": True,
        "ready": True,
        "sessionId": rec.get("sessionId") or "",
        "user": rec.get("user"),
    }
    with _lock:
        _ext_handoffs.pop(hid, None)
    if p and p.is_file():
        try:
            p.unlink()
        except Exception:
            pass
    return result


def adopt_token_session(
    base_url: str,
    access_token: str,
    *,
    refresh_token: str = "",
    expires_in: int = 3600,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Verify a Looker OAuth 2.0 PKCE token obtained inside Looker Extension Framework
    against `/api/4.0/user` and persist a cookie-free server session (`X-Copilot-Looker-Session`).
    """
    tok = str(access_token or "").strip()
    if not tok:
        raise ValueError("access_token is required.")
    clean_base = base_url.rstrip("/")
    cid = (client_id or DEFAULT_OAUTH_CLIENT_ID).strip()

    me = looker_bearer_api(
        clean_base,
        tok,
        "/api/4.0/user?fields=id,display_name,email,personal_folder_id,home_folder_id,role_ids",
    )
    user_info = {
        "id": str(me.get("id") or ""),
        "display_name": str(me.get("display_name") or me.get("email") or "Looker User"),
        "email": str(me.get("email") or ""),
        "personal_folder_id": str(me.get("personal_folder_id") or me.get("home_folder_id") or ""),
        "role_ids": [str(r) for r in (me.get("role_ids") or [])],
    }
    sid = secrets.token_urlsafe(32)
    rec = {
        "access_token": tok,
        "refresh_token": str(refresh_token or ""),
        "expires_at": time.time() + int(expires_in or 3600),
        "base_url": clean_base,
        "client_id": cid,
        "user": user_info,
    }
    _save_session(sid, rec)
    return {"sessionId": sid, "user": user_info, "extra": pkce.get("extra") or {}}


# ---------------------------------------------------------------------------
# Cookie-Free Looker Extension OAuth Handoff (Multi-Instance Safe)
# ---------------------------------------------------------------------------

_ext_handoffs: dict[str, dict[str, Any]] = {}


def _handoff_file(hid: str) -> Path | None:
    d = _oauth_store_dir()
    if not d:
        return None
    safe = re.sub(r"[^a-zA-Z0-9_-]", "", str(hid or ""))
    return (d / f"handoff_{safe}.json") if safe else None


def create_ext_handoff(iap_email: str = "") -> str:
    hid = secrets.token_urlsafe(24)
    now = time.time()
    rec = {
        "handoff_id": hid,
        "iap_email": (iap_email or "").strip().lower(),
        "created_at": now,
        "ready": False,
        "sessionId": "",
        "user": None,
    }
    with _lock:
        for k in [k for k, v in _ext_handoffs.items() if now - v.get("created_at", 0) > 600]:
            _ext_handoffs.pop(k, None)
        _ext_handoffs[hid] = rec
    p = _handoff_file(hid)
    if p:
        try:
            p.write_text(json.dumps(rec), encoding="utf-8")
        except Exception:
            pass
    return hid


def complete_ext_handoff(hid: str, session_id: str, user: dict[str, Any]) -> bool:
    if not hid:
        return False
    rec = None
    with _lock:
        rec = _ext_handoffs.get(hid)
    p = _handoff_file(hid)
    if rec is None and p and p.is_file():
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            rec = None
    if not rec:
        return False
    rec["ready"] = True
    rec["sessionId"] = session_id
    rec["user"] = user
    rec["completed_at"] = time.time()
    with _lock:
        _ext_handoffs[hid] = rec
    if p:
        try:
            p.write_text(json.dumps(rec), encoding="utf-8")
        except Exception:
            pass
    return True


def poll_ext_handoff(hid: str, caller_iap_email: str = "") -> dict[str, Any]:
    if not hid:
        return {"ok": False, "expired": True}
    rec = None
    p = _handoff_file(hid)
    # Prefer shared file on multi-instance Cloud Run so callback written on instance B is visible on instance A
    if p and p.is_file():
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            rec = None
    if rec is None:
        with _lock:
            rec = _ext_handoffs.get(hid)
    if not rec or (time.time() - rec.get("created_at", 0)) > 600:
        with _lock:
            _ext_handoffs.pop(hid, None)
        if p and p.is_file():
            try:
                p.unlink()
            except Exception:
                pass
        return {"ok": False, "expired": True}
    expected_email = (rec.get("iap_email") or "").strip().lower()
    actual_email = (caller_iap_email or "").strip().lower()
    if expected_email and actual_email and expected_email != actual_email:
        raise PermissionError("OAuth handoff belongs to a different signed-in user.")
    if not rec.get("ready"):
        return {"ok": True, "ready": False}
    # Single-use consumption once ready
    result = {
        "ok": True,
        "ready": True,
        "sessionId": rec.get("sessionId") or "",
        "user": rec.get("user"),
    }
    with _lock:
        _ext_handoffs.pop(hid, None)
    if p and p.is_file():
        try:
            p.unlink()
        except Exception:
            pass
    return result


def get_valid_session(sid: str) -> tuple[str | None, dict[str, Any] | None]:
    """Return `(access_token, user)` for a Looker OAuth session cookie, auto-refreshing if near expiry."""
    rec = _load_session(sid)
    if not rec:
        return None, None
    now = time.time()
    if now < float(rec.get("expires_at") or 0) - 90:
        return rec["access_token"], rec.get("user")

    refresh_token = str(rec.get("refresh_token") or "")
    if not refresh_token:
        delete_session(sid)
        return None, None

    try:
        tok = _post_looker_token(
            rec["base_url"],
            {
                "grant_type": "refresh_token",
                "client_id": rec.get("client_id") or DEFAULT_OAUTH_CLIENT_ID,
                "refresh_token": refresh_token,
            },
        )
        new_access = str(tok.get("access_token") or "")
        if not new_access:
            delete_session(sid)
            return None, None
        rec["access_token"] = new_access
        if tok.get("refresh_token"):
            rec["refresh_token"] = str(tok["refresh_token"])
        rec["expires_at"] = time.time() + int(tok.get("expires_in") or 3600)
        _save_session(sid, rec)
        return rec["access_token"], rec.get("user")
    except Exception:
        delete_session(sid)
        return None, None


# ---------------------------------------------------------------------------
# Pure OAuth Looker API 4.0 Request Helper
# ---------------------------------------------------------------------------

def looker_bearer_api(
    base_url: str,
    access_token: str,
    path: str,
    method: str = "GET",
    payload: Any = None,
    raw_text: bool = False,
    timeout: int = 45,
) -> Any:
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": f"Bearer {access_token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, context=_SSL, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return raw if raw_text else (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        if e.code == 401:
            raise LookerOAuthRequiredError(
                "Your Looker OAuth session expired or was revoked. Please sign in with Looker again."
            ) from e
        raise RuntimeError(f"Looker HTTP {e.code}: {err_body[:360]}") from e


# ---------------------------------------------------------------------------
# OAuth-Native Folders, LookML Exploration, Verification & Publishing
# ---------------------------------------------------------------------------

def list_editable_folders(api_fn, user: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """List all Looker folders the signed-in user has permission to publish into."""
    raw = api_fn("/api/4.0/folders?fields=id,name,parent_id,is_personal,is_personal_descendant,can") or []
    personal_id = str((user or {}).get("personal_folder_id") or "")
    out: list[dict[str, Any]] = []
    for f in raw:
        if not isinstance(f, dict) or not f.get("id"):
            continue
        can = f.get("can") or {}
        fid = str(f["id"])
        is_mine = bool(personal_id and fid == personal_id)
        if not (is_mine or can.get("edit_content") or can.get("create")):
            continue
        # Skip other users' personal folders unless explicitly owned by this user
        if f.get("is_personal") and not is_mine:
            continue
        out.append(
            {
                "id": fid,
                "name": "My Folder (Personal)" if is_mine else str(f.get("name") or f"Folder {fid}"),
                "isPersonal": is_mine,
                "parentId": str(f.get("parent_id") or ""),
            }
        )
    out.sort(key=lambda x: (0 if x["isPersonal"] else 1, x["name"].lower()))
    return out


def explore_looker_model_via_api(
    api_fn,
    model: str | None = None,
    explore: str | None = None,
    search: str | None = None,
    probe_fields: list[str] | None = None,
) -> dict[str, Any]:
    """OAuth-safe replacement for `explore-model.py` using the signed-in user's Looker API session."""
    q = str(search or "").strip().lower()
    tokens = [t for t in re.split(r"[\s,]+", q) if t]

    if not model:
        raw_models = api_fn("/api/4.0/lookml_models?fields=name,label,explores") or []
        lines: list[str] = ["LookML Models & Explores visible to the signed-in Looker user:"]
        items: list[str] = []
        for m in sorted(raw_models, key=lambda x: str(x.get("name") or "").lower()):
            mname = m.get("name") or ""
            for e in (m.get("explores") or []):
                if not e or e.get("hidden"):
                    continue
                ename = e.get("name") or ""
                elabel = e.get("label") or ename
                desc = str(e.get("description") or "").strip().replace("\n", " ")[:95]
                entry = f"• {mname}.{ename} ({elabel})" + (f" — {desc}" if desc else "")
                items.append(entry)
        if tokens:
            matched = [it for it in items if any(tok in it.lower() for tok in tokens)]
            if matched:
                return {"ok": True, "returncode": 0, "matched": len(matched), "output": "\n".join(lines + matched)[:24000]}
        return {"ok": True, "returncode": 0, "total_explores": len(items), "output": "\n".join(lines + items)[:36000]}

    if not explore:
        qm = urllib.parse.quote(model, safe="")
        m_obj = api_fn(f"/api/4.0/lookml_models/{qm}?fields=name,label,explores") or {}
        exps = [e for e in (m_obj.get("explores") or []) if e and not e.get("hidden")]
        out_lines = [f"Model: {m_obj.get('name') or model} ({m_obj.get('label') or model}) — {len(exps)} explores:"]
        for e in exps:
            out_lines.append(f"• {model}.{e.get('name')} ({e.get('label') or e.get('name')})")
        return {"ok": True, "returncode": 0, "output": "\n".join(out_lines)[:24000]}

    qm = urllib.parse.quote(model, safe="")
    qe = urllib.parse.quote(explore, safe="")
    raw = api_fn(f"/api/4.0/lookml_models/{qm}/explores/{qe}?fields=name,label,description,fields") or {}
    fobj = raw.get("fields") or {}
    dims = [d for d in (fobj.get("dimensions") or []) if d and not d.get("hidden") and d.get("name")]
    meas = [m for m in (fobj.get("measures") or []) if m and not m.get("hidden") and m.get("name")]
    out_lines = [f"Explore: {model}.{explore} ({raw.get('label') or explore})"]
    if raw.get("description"):
        out_lines.append(f"Description: {str(raw['description']).strip()[:240]}")

    def _fmt_fields(kind: str, flist: list[dict[str, Any]]):
        out_lines.append(f"\n{kind} ({len(flist)}):")
        for f in flist:
            nm = f.get("name") or ""
            lbl = f.get("label_short") or f.get("label") or nm
            tp = f.get("type") or ""
            line = f"  - {nm} [{tp}] — {lbl}"
            if not tokens or any(tok in line.lower() for tok in tokens):
                out_lines.append(line)

    _fmt_fields("Measures", meas)
    _fmt_fields("Dimensions", dims)

    if probe_fields:
        try:
            sample = api_fn(
                "/api/4.0/queries/run/json",
                method="POST",
                payload={"model": model, "view": explore, "fields": probe_fields, "limit": "5"},
            ) or []
            out_lines.append(f"\nSample probe ({len(sample)} rows):")
            out_lines.append(json.dumps(sample[:5], indent=2)[:4000])
        except Exception as exc:
            out_lines.append(f"\nProbe error: {exc}")

    return {"ok": True, "returncode": 0, "output": "\n".join(out_lines)[:24000]}


def verify_app_oauth(app_path: Path, api_fn) -> dict[str, Any]:
    """OAuth-native Data App verifier (works with ZERO `data-apps-config.json`):
      1. JavaScript ES module syntax check (`node --check`)
      2. `@toolkit-version` pin check against installed `VERSION`
      3. Tile sandbox safety checks (no external `<script>`, no `document.cookie`, no `window.top`)
      4. Live LookML field validation under the signed-in user's Looker permissions
    """
    src = app_path.read_text(encoding="utf-8", errors="replace")
    errors: list[str] = []
    warnings: list[str] = []
    notes: list[str] = []

    # 1. JS syntax check via Node
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False, encoding="utf-8") as tf:
        tf.write(src)
        tmp_path = tf.name
    try:
        proc = subprocess.run(["node", "--check", tmp_path], capture_output=True, text=True, timeout=15)
        if proc.returncode != 0:
            errors.append(f"JavaScript syntax error:\n{(proc.stderr or proc.stdout).strip()[:800]}")
        else:
            notes.append("✓ JavaScript ES module syntax valid")
    except Exception as exc:
        warnings.append(f"Skipped node --check: {exc}")
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    # 2. Toolkit version check
    tk_ver = app_ops.get_toolkit_version()
    meta = app_ops.parse_app_header(src)
    app_ver = meta.get("toolkit-version") or ""
    if not app_ver:
        warnings.append(f"Missing @toolkit-version header (recommended: {tk_ver}).")
    elif app_ver != tk_ver:
        warnings.append(f"@toolkit-version is {app_ver}, installed toolkit is {tk_ver}.")
    else:
        notes.append(f"✓ @toolkit-version matches v{tk_ver}")

    # 3. Tile sandbox safety checks
    if re.search(r"<script\b[^>]*\bsrc\s*=", src, re.IGNORECASE):
        errors.append("Tile sandbox violation: external <script src=...> tags are forbidden in Data Apps.")
    if re.search(r"\bdocument\.cookie\b", src):
        errors.append("Tile sandbox violation: document.cookie is forbidden in Data Apps.")
    if re.search(r"\bwindow\.top\b", src):
        errors.append("Tile sandbox violation: window.top access is forbidden in Data Apps.")
    if len(src.encode("utf-8")) > 900_000:
        errors.append(f"Bundle exceeds 900 KB limit ({len(src.encode('utf-8')) // 1024} KB).")
    if not errors:
        notes.append("✓ Tile sandbox safety checks passed")

    # 4. Validate every LookML query's model/explore/fields under this user's OAuth token
    queries = app_ops.extract_app_queries(src)
    explore_fields_cache: dict[tuple[str, str], set[str]] = {}
    checked_q = 0
    for q in queries:
        mod, exp = q.get("model") or "", q.get("explore") or ""
        fields = q.get("fields") or []
        if not (mod and exp and fields):
            continue
        key = (mod, exp)
        if key not in explore_fields_cache:
            try:
                qm = urllib.parse.quote(mod, safe="")
                qe = urllib.parse.quote(exp, safe="")
                raw = api_fn(f"/api/4.0/lookml_models/{qm}/explores/{qe}?fields=fields") or {}
                fobj = raw.get("fields") or {}
                valid_set: set[str] = set()
                for grp in ("dimensions", "measures", "filters", "parameters"):
                    for item in (fobj.get(grp) or []):
                        if item and item.get("name"):
                            valid_set.add(item["name"])
                explore_fields_cache[key] = valid_set
            except Exception as exc:
                errors.append(f"LookML access check failed for {mod}.{exp}: {exc}")
                explore_fields_cache[key] = set()
                continue
        valid = explore_fields_cache[key]
        missing = [f for f in fields if valid and f not in valid]
        if missing:
            errors.append(f"Unknown or inaccessible LookML field(s) in '{q.get('title')}' ({mod}.{exp}): {', '.join(missing)}")
        checked_q += 1

    if checked_q and not errors:
        notes.append(f"✓ Verified {checked_q} LookML quer{'y' if checked_q == 1 else 'ies'} under signed-in Looker user")

    out_lines = notes + [f"⚠ {w}" for w in warnings] + [f"✕ {e}" for e in errors]
    return {
        "ok": len(errors) == 0,
        "returncode": 0 if len(errors) == 0 else 1,
        "output": "\n".join(out_lines),
    }


def _update_app_jsdoc_metadata(
    source: str,
    *,
    dashboard_id: str,
    instance_url: str,
    author: str,
    now_iso: str,
    toolkit_version: str,
    is_update: bool,
) -> str:
    """Stamp @looker-dashboard-id, @looker-instance, @created-by/@updated-by, @toolkit-version into app.js."""
    meta = app_ops.parse_app_header(source)
    header_m = re.match(r"\s*/\*\*([\s\S]*?)\*/", source)

    def _upsert_tag(block: str, tag: str, val: str) -> str:
        pat = re.compile(rf"^(\s*\*\s*@{re.escape(tag)}\s+).*$", re.MULTILINE)
        if pat.search(block):
            return pat.sub(rf"\g<1>{val}", block, count=1)
        return block.rstrip() + f"\n * @{tag:<21} {val}\n "

    if header_m:
        blk = header_m.group(0)
        inner = blk[:-2]  # drop trailing */
        inner = _upsert_tag(inner, "toolkit-version", toolkit_version)
        inner = _upsert_tag(inner, "looker-dashboard-id", str(dashboard_id))
        inner = _upsert_tag(inner, "looker-instance", instance_url.rstrip("/"))
        if not meta.get("created-at"):
            inner = _upsert_tag(inner, "created-at", now_iso)
        if not meta.get("created-by") and author:
            inner = _upsert_tag(inner, "created-by", author)
        if is_update:
            inner = _upsert_tag(inner, "updated-at", now_iso)
            if author:
                inner = _upsert_tag(inner, "updated-by", author)
        return inner.rstrip() + "\n */" + source[header_m.end() :]

    lines = [
        "/**",
        f" * @toolkit-version       {toolkit_version}",
        f" * @looker-dashboard-id   {dashboard_id}",
        f" * @looker-instance       {instance_url.rstrip('/')}",
        f" * @created-at            {now_iso}",
    ]
    if author:
        lines.append(f" * @created-by            {author}")
    lines.append(" */")
    return "\n".join(lines) + "\n" + source


def _prepare_hosted_bundle(source: str, *, toolkit_version: str, assets_url: str, published_at: str) -> str:
    """Rewrite local `/runtime/data-app.js` & `/runtime/lit.mjs` to hosted gstatic CDN URLs
    and prepend `window.__lookerDataAppMeta` for Looker's native tile runtime.
    """
    base_assets = assets_url.rstrip("/")
    hosted_rt = f"{base_assets}/versions/{toolkit_version}/data-app.js"
    hosted_lit = f"{base_assets}/vendor/lit/3.3.1/lit.mjs"

    code = re.sub(
        r"""(['"])(?:\.\./)*\/?runtime/data-app\.js\1""",
        f"'{hosted_rt}'",
        source,
    )
    code = re.sub(
        r"""(['"])(?:\.\./)*\/?runtime/lit\.mjs\1""",
        f"'{hosted_lit}'",
        code,
    )
    # Remove any prior injected __lookerDataAppMeta line
    code = re.sub(r"^\s*window\.__lookerDataAppMeta\s*=\s*Object\.assign\([^\n]+\n?", "", code, flags=re.MULTILINE)
    meta_line = f'window.__lookerDataAppMeta = Object.assign(window.__lookerDataAppMeta || {{}}, {json.dumps({"publishedAt": published_at})});\n'

    # Insert right after leading JSDoc header comment if present
    hm = re.match(r"(\s*/\*\*[\s\S]*?\*/\s*\n?)", code)
    if hm:
        return code[: hm.end()] + meta_line + code[hm.end() :]
    return meta_line + code


def publish_data_app_oauth(
    *,
    app_path: Path,
    title: str,
    api_fn,
    base_url: str,
    assets_url: str,
    user: dict[str, Any] | None = None,
    dashboard_id: str | None = None,
    folder_id: str | None = None,
    confirm_replace: bool = False,
) -> dict[str, Any]:
    """Publish or update a Looker Data App directly via Looker API 4.0 under the
    signed-in Looker user's OAuth 2.0 Bearer token — ZERO API3 keys or `data-apps-config.json`!
    """
    src = app_path.read_text(encoding="utf-8")
    tk_ver = app_ops.get_toolkit_version()
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Fetch live user identity if not already supplied
    me = user
    if not me or not me.get("id"):
        me = api_fn("/api/4.0/user?fields=id,display_name,email,personal_folder_id,home_folder_id") or {}
    author_name = str(me.get("display_name") or me.get("email") or "").strip()
    target_folder = str(folder_id or me.get("personal_folder_id") or me.get("home_folder_id") or "").strip()

    clean_title = str(title or app_ops.parse_app_header(src).get("title") or app_path.parent.name).strip()
    dash_id = str(dashboard_id or "").strip() or None

    existing_dash = None
    existing_el = None
    existing_ext_uuid = None

    if dash_id:
        existing_dash = api_fn(f"/api/4.0/dashboards/{urllib.parse.quote(dash_id, safe='')}")
        if not isinstance(existing_dash, dict):
            return {"ok": False, "returncode": 1, "output": f"Data App #{dash_id} not found or not accessible."}

        for el in (existing_dash.get("dashboard_elements") or []):
            eid = str(el.get("extension_id") or "")
            if eid.startswith("db::"):
                existing_el = el
                existing_ext_uuid = eid.split("db::", 1)[1]
                break

        # Overwrite protection (matching official publisher user_mismatch behavior)
        if not confirm_replace and author_name:
            last_updater = ""
            if existing_ext_uuid:
                try:
                    prev_bundle = api_fn(f"/api/4.0/inline_extension/{existing_ext_uuid}/bundle.js", raw_text=True) or ""
                    pmeta = app_ops.parse_app_header(prev_bundle)
                    last_updater = pmeta.get("updated-by") or pmeta.get("created-by") or ""
                except Exception:
                    pass
            if not last_updater and existing_dash.get("user_id") and str(existing_dash.get("user_id")) != str(me.get("id") or ""):
                last_updater = f"Looker User #{existing_dash.get('user_id')}"
            if last_updater and last_updater.lower() != author_name.lower():
                env = {
                    "error_type": "user_mismatch",
                    "last_updater": last_updater,
                    "current_user": author_name,
                    "message": (
                        f"Data App #{dash_id} was last updated by '{last_updater}', but you are signed in as "
                        f"'{author_name}'. Confirm Overwrite to update it."
                    ),
                }
                return {"ok": False, "returncode": 1, "output": env["message"], "errorEnvelope": env}

    # Register saved queries for each widget so Looker native "Explore from here" works on the published app
    app_queries = app_ops.extract_app_queries(src, instance_url=base_url)
    data_app_queries: list[dict[str, Any]] = []
    registered_count = 0
    for q in app_queries:
        wid = q.get("tileId") or ""
        if not wid or not (q.get("model") and q.get("explore") and q.get("fields")):
            continue
        try:
            q_body: dict[str, Any] = {
                "model": q["model"],
                "view": q["explore"],
                "fields": q["fields"],
                "limit": str(q.get("limit") or "500"),
            }
            if q.get("filters"):
                q_body["filters"] = q["filters"]
            if q.get("sorts"):
                q_body["sorts"] = q["sorts"]
            if q.get("pivots"):
                q_body["pivots"] = q["pivots"]
            created_q = api_fn("/api/4.0/queries", method="POST", payload=q_body) or {}
            qid = str(created_q.get("id") or created_q.get("slug") or "")
            if qid:
                data_app_queries.append(
                    {
                        "widget_id": wid,
                        "title": str(q.get("title") or wid),
                        "model": q["model"],
                        "explore": q["explore"],
                        "query_id": qid,
                    }
                )
                registered_count += 1
        except Exception:
            pass

    # Prepare updated source + production hosted bundle
    temp_dash_id = dash_id or "pending"
    stamped_src = _update_app_jsdoc_metadata(
        src,
        dashboard_id=temp_dash_id,
        instance_url=base_url,
        author=author_name,
        now_iso=now_iso,
        toolkit_version=tk_ver,
        is_update=bool(dash_id),
    )
    bundle_code = _prepare_hosted_bundle(
        stamped_src,
        toolkit_version=tk_ver,
        assets_url=assets_url,
        published_at=now_iso,
    )
    if len(bundle_code.encode("utf-8")) > 900_000:
        return {"ok": False, "returncode": 1, "output": "Data App bundle exceeds 900 KB limit."}

    # Create or update inline Data App extension (`PATCH` if owned/writable, else `POST` new extension owned by this user)
    slug_part = app_ops.slugify(clean_title, app_path.parent.name)[:36]
    ext_uuid = ""
    if existing_ext_uuid:
        try:
            ext_res = api_fn(
                f"/api/4.0/data_app_extension/{urllib.parse.quote(existing_ext_uuid, safe='')}",
                method="PATCH",
                payload={
                    "label": clean_title,
                    "description": f"Data App: {clean_title}",
                    "code": bundle_code,
                },
            )
            ext_uuid = str((ext_res or {}).get("id") or existing_ext_uuid)
        except Exception:
            # Collaborative update on a shared Data App owned by another user -> create fresh inline extension owned by current user
            ext_uuid = ""
    if not ext_uuid:
        ext_res = api_fn(
            "/api/4.0/data_app_extension",
            method="POST",
            payload={
                "name": f"data-app-{slug_part}-{uuid.uuid4()}",
                "label": clean_title,
                "description": f"Data App: {clean_title}",
                "code": bundle_code,
            },
        )
        ext_uuid = str((ext_res or {}).get("id") or "")
        if not ext_uuid:
            return {"ok": False, "returncode": 1, "output": "Looker did not return a data_app_extension id."}

    appearance_cfg = {
        "show_dashboard_header": False,
        "page_side_margins": 0,
        "tile_space_between": 0,
        "tile_shadow": False,
    }
    rich_json = (
        json.dumps({"data_app_queries_version": 1, "data_app_queries": data_app_queries})
        if data_app_queries
        else None
    )

    # Create or update Looker Dashboard mounting the extension full-bleed
    if dash_id and existing_dash:
        api_fn(
            f"/api/4.0/dashboards/{urllib.parse.quote(dash_id, safe='')}",
            method="PATCH",
            payload={"title": clean_title, "appearance": appearance_cfg},
        )
        if existing_el:
            el_payload: dict[str, Any] = {
                "title": clean_title,
                "title_hidden": True,
                "extension_id": f"db::{ext_uuid}",
            }
            if rich_json:
                el_payload["rich_content_json"] = rich_json
            api_fn(
                f"/api/4.0/dashboard_elements/{existing_el['id']}",
                method="PATCH",
                payload=el_payload,
            )
        else:
            el_payload = {
                "dashboard_id": dash_id,
                "type": "extension",
                "title": clean_title,
                "title_hidden": True,
                "extension_id": f"db::{ext_uuid}",
            }
            if rich_json:
                el_payload["rich_content_json"] = rich_json
            api_fn("/api/4.0/dashboard_elements", method="POST", payload=el_payload)
        final_dash_id = dash_id
    else:
        if not target_folder:
            return {"ok": False, "returncode": 1, "output": "Could not determine a target Looker folder for this user."}
        created_dash = api_fn(
            "/api/4.0/dashboards",
            method="POST",
            payload={
                "title": clean_title,
                "folder_id": target_folder,
                "appearance": appearance_cfg,
            },
        ) or {}
        final_dash_id = str(created_dash.get("id") or "")
        if not final_dash_id:
            return {"ok": False, "returncode": 1, "output": "Looker did not return a dashboard id on creation."}

        el_payload = {
            "dashboard_id": final_dash_id,
            "type": "extension",
            "title": clean_title,
            "title_hidden": True,
            "extension_id": f"db::{ext_uuid}",
        }
        if rich_json:
            el_payload["rich_content_json"] = rich_json
        api_fn("/api/4.0/dashboard_elements", method="POST", payload=el_payload)

        # Ensure full-bleed `extension` layout is active
        try:
            fresh_dash = api_fn(f"/api/4.0/dashboards/{final_dash_id}") or {}
            lays = fresh_dash.get("dashboard_layouts") or []
            if lays:
                api_fn(
                    f"/api/4.0/dashboard_layouts/{lays[0]['id']}",
                    method="PATCH",
                    payload={"type": "extension", "active": True},
                )
        except Exception:
            pass

        # Re-stamp final dashboard ID into the uploaded extension header cleanly
        final_stamped = _update_app_jsdoc_metadata(
            src,
            dashboard_id=final_dash_id,
            instance_url=base_url,
            author=author_name,
            now_iso=now_iso,
            toolkit_version=tk_ver,
            is_update=False,
        )
        final_bundle = _prepare_hosted_bundle(
            final_stamped,
            toolkit_version=tk_ver,
            assets_url=assets_url,
            published_at=now_iso,
        )
        try:
            api_fn(
                f"/api/4.0/data_app_extension/{ext_uuid}",
                method="PATCH",
                payload={"code": final_bundle},
            )
        except Exception:
            pass
        stamped_src = final_stamped

    # Persist updated JSDoc metadata back into local app.js
    app_path.write_text(stamped_src, encoding="utf-8")
    dash_url = f"{base_url.rstrip('/')}/dashboards/{final_dash_id}"
    return {
        "ok": True,
        "returncode": 0,
        "dashboardId": final_dash_id,
        "dashboardUrl": dash_url,
        "extensionUuid": ext_uuid,
        "publishedBy": author_name,
        "folderId": target_folder,
        "registeredQueries": registered_count,
        "output": (
            f"✓ Published as {author_name or 'Looker User'} -> {dash_url}\n"
            f"✓ Registered {registered_count} widget quer{'y' if registered_count == 1 else 'ies'} for Explore from here."
        ),
    }
