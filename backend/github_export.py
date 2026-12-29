#!/usr/bin/env python3
"""GitHub Export, Proprietary Data Privacy Scanner, Multi-Tab PNG Capture,
Bundle Zip Packager, and Atomic GitHub REST API Committer for Looker Data Apps.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import ssl
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import app_ops

BACKEND_DIR = Path(__file__).resolve().parent
COPILOT_DIR = BACKEND_DIR.parent
CAPTURE_SCRIPT = BACKEND_DIR / "capture-tabs.mjs"
EXPORT_CACHE_DIR = COPILOT_DIR / "export-cache"
EXPORT_CACHE_DIR.mkdir(parents=True, exist_ok=True)

# Known public / synthetic demo LookML model prefixes safe for public showcase
KNOWN_PUBLIC_DEMO_PREFIXES = (
    "adk_lake",
    "thelook",
    "cymbal",
    "world_taekwondo",
    "suny",
    "data_block_",
    "ecommerce",
    "databeans",
    "coffee",
    "public_",
    "demo_",
    "sample_",
)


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


# ---------------------------------------------------------------------------
# 1. Proprietary Data & Secret Audit
# ---------------------------------------------------------------------------

def audit_app_for_github(source: str) -> dict[str, Any]:
    """Scan a Data App `app.js` for secrets (hard blockers), internal URLs/author
    metadata (auto-sanitizable warnings), and non-public LookML models (requiring
    explicit human sign-off that live PNG screenshots contain no proprietary data).
    """
    blockers: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []

    # Hard blockers: credentials, tokens, private keys
    secret_checks = [
        (r"client_secret\s*[:=]\s*['\"][^'\"]{6,}['\"]", "Looker client_secret found in source"),
        (r"\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b", "GitHub personal access token found in source"),
        (r"\bAIza[0-9A-Za-z\-_]{30,}\b", "Google API key (AIza...) found in source"),
        (r"-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE KEY-----", "Private key material found in source"),
        (r"\bBearer\s+[A-Za-z0-9\-._~+/]{24,}=*", "Hardcoded Bearer auth token found in source"),
        (r"(?:password|api_key|secret_key)\s*[:=]\s*['\"][^'\"]{6,}['\"]", "Hardcoded credential/password string found"),
    ]
    for pat, msg in secret_checks:
        if re.search(pat, source, re.IGNORECASE):
            blockers.append({"code": "secret_detected", "message": msg})

    # Metadata & internal host warnings (can be cleanly scrubbed in exported copy!)
    meta = app_ops.parse_app_header(source)
    can_sanitize = False

    inst = meta.get("looker-instance", "")
    if inst:
        can_sanitize = True
        warnings.append(
            {
                "code": "internal_instance",
                "sanitizable": True,
                "message": f"Header includes Looker instance URL ({inst}) — enable Sanitize to strip before export.",
            }
        )
    if meta.get("looker-dashboard-id"):
        can_sanitize = True
        warnings.append(
            {
                "code": "dashboard_id",
                "sanitizable": True,
                "message": f"Header includes internal Dashboard ID (#{meta['looker-dashboard-id']}) — Sanitize strips this.",
            }
        )
    if meta.get("published-by"):
        can_sanitize = True
        warnings.append(
            {
                "code": "author_metadata",
                "sanitizable": True,
                "message": f"Header includes publisher name ({meta['published-by']}) — Sanitize strips this.",
            }
        )

    # Check corporate internal domains or email addresses anywhere in source
    corp_urls = sorted(
        set(re.findall(r"https?://[^\s'\"`)]*(?:\.corp\.google\.com|\.internal|\.googlers\.com|cloud-bi-opm\.com)[^\s'\"`)]*", source, re.IGNORECASE))
    )
    if corp_urls:
        can_sanitize = True
        warnings.append(
            {
                "code": "internal_urls",
                "sanitizable": True,
                "message": f"Found {len(corp_urls)} internal URL reference(s) ({corp_urls[0][:60]}) — Sanitize replaces these.",
            }
        )

    emails = sorted(set(re.findall(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b", source)))
    if emails:
        warnings.append(
            {
                "code": "emails",
                "sanitizable": False,
                "message": f"Found email address(es) in source ({', '.join(emails[:3])}) — review before making public.",
            }
        )

    # Classify LookML models referenced in app.js (critical because PNGs show live query values!)
    page_sources = app_ops.detect_page_sources(source)
    models_seen: list[str] = []
    for ps in page_sources:
        if ps["model"] and ps["model"] not in models_seen:
            models_seen.append(ps["model"])

    model_classifications: list[dict[str, Any]] = []
    for m in models_seen:
        low = m.lower()
        is_demo = any(low.startswith(pref) for pref in KNOWN_PUBLIC_DEMO_PREFIXES)
        model_classifications.append({"model": m, "classification": "public-demo" if is_demo else "review-required"})
        if not is_demo:
            warnings.append(
                {
                    "code": "proprietary_model_check",
                    "sanitizable": False,
                    "message": f"LookML model `{m}` is not on the known public/demo allowlist — confirm its chart data & PNG screenshots contain NO proprietary or customer data.",
                }
            )

    return {
        "safeToExport": len(blockers) == 0,
        "blockers": blockers,
        "warnings": warnings,
        "models": model_classifications,
        "canSanitize": can_sanitize,
    }


def sanitize_app_for_github(source: str) -> str:
    """Produce a clean public-safe copy of `app.js` without modifying the user's
    working local file: strips `@looker-instance`, `@looker-dashboard-id`,
    `@published-by`, `@published-at`, and replaces internal hostnames.
    """
    out = source
    out = re.sub(r"^\s*\*\s*@(?:looker-instance|looker-dashboard-id|published-by|published-at)\b[^\n]*\n", "", out, flags=re.MULTILINE)
    out = re.sub(
        r"https?://[^\s'\"`)]*(?:\.corp\.google\.com|\.internal|\.googlers\.com|looker\.cloud-bi-opm\.com)",
        "https://your-looker-instance.example.com",
        out,
        flags=re.IGNORECASE,
    )
    return out


# ---------------------------------------------------------------------------
# 2. Multi-Tab Headless Chrome PNG Capture
# ---------------------------------------------------------------------------

def capture_app_screenshots(
    base_url: str,
    slug: str,
    *,
    preview_token: str = "",
    out_dir: Path | None = None,
) -> dict[str, Any]:
    """Launch headless Chrome via `capture-tabs.mjs` against `/preview-frame?slug=...&edit=0`
    and capture crisp full-page PNGs of the main view AND every tab.
    """
    if not CAPTURE_SCRIPT.is_file():
        raise RuntimeError(f"Missing screenshot script: {CAPTURE_SCRIPT}")
    target_dir = out_dir or (EXPORT_CACHE_DIR / app_ops.slugify(slug, "app"))
    target_dir.mkdir(parents=True, exist_ok=True)
    # Clear stale PNGs from previous capture runs for this slug
    for old_png in target_dir.glob("*.png"):
        try:
            old_png.unlink()
        except OSError:
            pass

    qs = f"slug={urllib.parse.quote(slug, safe='')}&edit=0&v={int(os.times().elapsed * 1000)}"
    if preview_token:
        qs += f"&pt={urllib.parse.quote(preview_token, safe='')}"
    preview_url = f"{base_url.rstrip('/')}/preview-frame?{qs}"

    proc = subprocess.run(
        ["node", str(CAPTURE_SCRIPT), preview_url, str(target_dir)],
        capture_output=True,
        text=True,
        timeout=90,
    )
    if proc.returncode != 0:
        err_txt = (proc.stderr or proc.stdout or "Screenshot capture failed").strip()
        raise RuntimeError(f"Screenshot capture failed: {err_txt[-500:]}")

    parsed = json.loads((proc.stdout or "{}").strip().splitlines()[-1])
    shots = parsed.get("screenshots") or []
    enriched: list[dict[str, Any]] = []
    for s in shots:
        p = Path(s["path"])
        if not p.is_file():
            continue
        raw = p.read_bytes()
        b64 = base64.b64encode(raw).decode("ascii")
        enriched.append(
            {
                "filename": s["filename"],
                "label": s["label"],
                "bytes": len(raw),
                "width": s.get("width", 1440),
                "height": s.get("height", 900),
                "path": str(p),
                "dataUrl": f"data:image/png;base64,{b64}",
            }
        )
    return {"ok": True, "tabCount": parsed.get("tabCount", 0), "screenshots": enriched, "outDir": str(target_dir)}


# ---------------------------------------------------------------------------
# 3. README Generator & Downloadable .zip Bundle
# ---------------------------------------------------------------------------

def generate_readme_md(
    *,
    slug: str,
    source: str,
    screenshots: list[dict[str, Any]],
) -> str:
    meta = app_ops.parse_app_header(source)
    title = meta.get("title") or slug.replace("-", " ").title()
    desc = meta.get("description") or "Interactive Looker Data App built with Lit and Looker Data Apps."
    tk_ver = meta.get("toolkit-version") or app_ops.get_toolkit_version()
    sources = app_ops.detect_page_sources(source)

    lines: list[str] = [f"# {title}", "", desc, ""]
    if screenshots:
        hero = screenshots[0]
        lines.extend([f"![{title} — {hero['label']}](screenshots/{hero['filename']})", ""])
        if len(screenshots) > 1:
            lines.extend(["## Tabs & Views", ""])
            for s in screenshots[1:]:
                lines.extend([f"### {s['label']}", "", f"![{s['label']}](screenshots/{s['filename']})", ""])

    if sources:
        lines.extend(["## LookML Data Sources", ""])
        for src_item in sources:
            lines.append(f"- `{src_item['model']}.{src_item['explore']}`")
        lines.append("")

    lines.extend(
        [
            "## Running Locally",
            "",
            f"Built for Looker Data Apps Toolkit `v{tk_ver}`.",
            "",
            "1. Copy `app.js` into `apps/" + slug + "/app.js` inside your Looker Data Apps workspace.",
            "2. Preview locally or publish to a Looker dashboard using `publish-data-app.py`.",
            "",
        ]
    )
    return "\n".join(lines)


def build_export_zip(
    *,
    slug: str,
    app_source: str,
    readme_md: str,
    screenshots: list[dict[str, Any]],
) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{slug}/app.js", app_source.encode("utf-8"))
        zf.writestr(f"{slug}/README.md", readme_md.encode("utf-8"))
        for s in screenshots:
            p = Path(s["path"])
            if p.is_file():
                zf.write(p, f"{slug}/screenshots/{s['filename']}")
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 4. Atomic GitHub REST Git Data API Push (or Pull Request!)
# ---------------------------------------------------------------------------

def _github_api(path: str, token: str, method: str = "GET", payload: Any = None) -> Any:
    url = f"https://api.github.com{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Looker-Data-App-Copilot/1.0",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, context=_SSL, timeout=45) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        try:
            err_msg = json.loads(err).get("message") or err[:260]
        except Exception:
            err_msg = err[:260]
        raise RuntimeError(f"GitHub API HTTP {e.code}: {err_msg}") from e


def push_to_github_api(
    *,
    repo: str,
    branch: str,
    target_dir: str,
    files: list[dict[str, Any]],  # [{ "relPath": "app.js", "contentBytes": bytes }, ...]
    commit_message: str,
    token: str,
    create_pr: bool = False,
    pr_title: str = "",
    pr_body: str = "",
) -> dict[str, Any]:
    """Push `app.js`, `README.md`, and all approved tab PNG screenshots to GitHub
    in a single clean atomic commit (either directly to `branch` or onto a new
    branch + Pull Request).
    """
    clean_repo = re.sub(r"^https?://github\.com/", "", str(repo or "").strip()).strip("/")
    if clean_repo.endswith(".git"):
        clean_repo = clean_repo[:-4]
    if not re.match(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", clean_repo):
        raise ValueError("GitHub repository must be in `owner/repo` format (e.g. `my-org/looker-data-apps`).")

    tok = str(token or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not tok:
        raise ValueError(
            "Provide a GitHub Personal Access Token (with Contents: Read & Write permission) or set GITHUB_TOKEN on the server."
        )

    base_branch = str(branch or "main").strip() or "main"
    prefix = str(target_dir or "").strip().strip("/")

    # 1. Resolve base branch ref -> base commit -> base tree
    ref = _github_api(f"/repos/{clean_repo}/git/ref/heads/{urllib.parse.quote(base_branch, safe='')}", tok)
    base_commit_sha = ref["object"]["sha"]
    base_commit = _github_api(f"/repos/{clean_repo}/git/commits/{base_commit_sha}", tok)
    base_tree_sha = base_commit["tree"]["sha"]

    # 2. Upload all blobs (app.js, README.md, screenshots/*.png)
    tree_entries: list[dict[str, Any]] = []
    committed_paths: list[str] = []
    for f in files:
        rel = str(f["relPath"]).lstrip("/")
        full_path = f"{prefix}/{rel}" if prefix else rel
        b64 = base64.b64encode(f["contentBytes"]).decode("ascii")
        blob = _github_api(
            f"/repos/{clean_repo}/git/blobs",
            tok,
            method="POST",
            payload={"content": b64, "encoding": "base64"},
        )
        tree_entries.append({"path": full_path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
        committed_paths.append(full_path)

    # 3. Create new tree & commit atomically
    new_tree = _github_api(
        f"/repos/{clean_repo}/git/trees",
        tok,
        method="POST",
        payload={"base_tree": base_tree_sha, "tree": tree_entries},
    )
    new_commit = _github_api(
        f"/repos/{clean_repo}/git/commits",
        tok,
        method="POST",
        payload={
            "message": commit_message or f"Add Looker Data App ({prefix})",
            "tree": new_tree["sha"],
            "parents": [base_commit_sha],
        },
    )
    new_commit_sha = new_commit["sha"]

    target_branch = base_branch
    pr_url = None
    if create_pr:
        slug_part = app_ops.slugify(prefix.split("/")[-1] if prefix else "data-app", "data-app")
        target_branch = f"data-app/{slug_part}-{new_commit_sha[:7]}"
        _github_api(
            f"/repos/{clean_repo}/git/refs",
            tok,
            method="POST",
            payload={"ref": f"refs/heads/{target_branch}", "sha": new_commit_sha},
        )
        pr = _github_api(
            f"/repos/{clean_repo}/pulls",
            tok,
            method="POST",
            payload={
                "title": pr_title or commit_message or f"Add Looker Data App: {slug_part}",
                "body": pr_body or "Exported via Looker Data App Copilot (audited for secrets & proprietary data).",
                "head": target_branch,
                "base": base_branch,
            },
        )
        pr_url = pr.get("html_url")
    else:
        _github_api(
            f"/repos/{clean_repo}/git/refs/heads/{urllib.parse.quote(base_branch, safe='')}",
            tok,
            method="PATCH",
            payload={"sha": new_commit_sha},
        )

    return {
        "ok": True,
        "repo": clean_repo,
        "branch": target_branch,
        "commitSha": new_commit_sha,
        "commitUrl": f"https://github.com/{clean_repo}/commit/{new_commit_sha}",
        "folderUrl": f"https://github.com/{clean_repo}/tree/{urllib.parse.quote(target_branch, safe='')}/{prefix}" if prefix else f"https://github.com/{clean_repo}",
        "prUrl": pr_url,
        "filesCommitted": committed_paths,
    }
