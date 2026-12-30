#!/usr/bin/env python3
"""Vertex AI Gemini 3 Tool-Calling Data Agent for Looker Data App Copilot.

Runs with zero external Python packages:
  - Locally (Cloudtop/Laptop): uses `gcloud auth application-default print-access-token`
  - On Cloud Run / GCE: uses GCP Instance Metadata Server automatically
Supports `gemini-3-flash-preview` (fast canvas moves) and `gemini-3.1-pro-preview`
(deep Lit authoring, grid conversion & componentizing), preserving Gemini 3
`thoughtSignature` and `functionCall.id` across tool turns.
"""

from __future__ import annotations

import json
import os
import random
import re
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

import app_ops

COPILOT_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = COPILOT_DIR.parent

DEFAULT_MODEL = os.environ.get("VERTEX_GEMINI_MODEL", "gemini-4-neon")
ALLOWED_MODELS = [
    {"id": "gemini-4-neon", "label": "Gemini 4 Neon (Fast Coding)", "region": "global", "thinkingLevel": "LOW"},
    {"id": "gemini-4-carbon", "label": "Gemini 4 Carbon (Deep Reasoning)", "region": "global", "thinkingLevel": "MEDIUM"},
    {"id": "gemini-4-hydrogen", "label": "Gemini 4 Hydrogen (Fast Agent)", "region": "global", "thinkingLevel": "LOW"},
    {"id": "gemini-helium", "label": "Gemini Helium (Ultra-Fast)", "region": "global", "thinkingLevel": "LOW"},
    {"id": "gemini-4-argon", "label": "Gemini 4 Argon (Deep Research)", "region": "global", "thinkingLevel": "HIGH"},
    {"id": "gemini-3.1-pro-preview", "label": "Gemini 3.1 Pro", "region": "global"},
    {"id": "gemini-3-flash-preview", "label": "Gemini 3 Flash", "region": "global"},
]

_auth_lock = threading.Lock()
_auth_cache: dict[str, Any] = {"token": None, "expires_at": 0.0, "project": None}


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


def _is_cloud_run() -> bool:
    return bool(os.environ.get("K_SERVICE") or os.environ.get("CLOUD_RUN_JOB"))


def get_gcp_project() -> str:
    env_proj = os.environ.get("GOOGLE_CLOUD_PROJECT") or os.environ.get("GCP_PROJECT")
    if env_proj:
        return env_proj.strip()
    if _auth_cache["project"]:
        return _auth_cache["project"]
    # Only query GCE metadata server when actually running on Cloud Run (avoids Cloudtop VM host project!)
    if _is_cloud_run():
        try:
            req = urllib.request.Request(
                "http://metadata.google.internal/computeMetadata/v1/project/project-id",
                headers={"Metadata-Flavor": "Google"},
            )
            with urllib.request.urlopen(req, timeout=1.5) as resp:
                proj = resp.read().decode("utf-8").strip()
                if proj:
                    _auth_cache["project"] = proj
                    return proj
        except Exception:
            pass
    # Local gcloud config project (e.g. looker-gde-instance)
    proj = subprocess.check_output(["gcloud", "config", "get-value", "project"], text=True, timeout=5).strip()
    if not proj:
        raise RuntimeError("No GCP project configured. Set GOOGLE_CLOUD_PROJECT or run `gcloud config set project <id>`.")
    _auth_cache["project"] = proj
    return proj


def get_gcp_access_token(force: bool = False) -> str:
    now = time.time()
    with _auth_lock:
        if not force and _auth_cache["token"] and now < _auth_cache["expires_at"] - 60:
            return _auth_cache["token"]
        # 1. On Cloud Run -> use Cloud Run service account metadata server (zero user OAuth!)
        if _is_cloud_run():
            req = urllib.request.Request(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
                headers={"Metadata-Flavor": "Google"},
            )
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                tok = data["access_token"]
                _auth_cache["token"] = tok
                _auth_cache["expires_at"] = now + int(data.get("expires_in", 3000))
                return tok

        # 2. Local dev (Cloudtop / laptop) -> use ADC (`gcloud auth application-default print-access-token`)
        tok = subprocess.check_output(
            ["gcloud", "auth", "application-default", "print-access-token"],
            text=True,
            timeout=10,
        ).strip()
        _auth_cache["token"] = tok
        _auth_cache["expires_at"] = now + 2400
        return tok


def call_vertex_generate(model_id: str, payload: dict[str, Any], timeout: int = 120) -> dict[str, Any]:
    project = get_gcp_project()
    region = "global"
    for m in ALLOWED_MODELS:
        if m["id"] == model_id:
            region = m["region"]
            break
    host = "aiplatform.googleapis.com" if region == "global" else f"{region}-aiplatform.googleapis.com"
    url = f"https://{host}/v1/projects/{project}/locations/{region}/publishers/google/models/{model_id}:generateContent"
    body = json.dumps(payload).encode("utf-8")

    max_attempts = 4
    force_refresh = False
    last_err: Exception | None = None
    for attempt in range(max_attempts):
        token = get_gcp_access_token(force=force_refresh)
        force_refresh = False
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, context=_SSL, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            err_txt = e.read().decode("utf-8", errors="replace")
            if e.code == 401 and attempt < max_attempts - 1:
                force_refresh = True
                continue
            if e.code in (429, 500, 502, 503, 504) and attempt < max_attempts - 1:
                last_err = RuntimeError(f"Vertex AI HTTP {e.code} ({model_id}): {err_txt[:400]}")
                delay = min(12.0, (2.0 ** attempt) * 1.5 + random.uniform(0.2, 0.9))
                time.sleep(delay)
                continue
            raise RuntimeError(f"Vertex AI HTTP {e.code} ({model_id}): {err_txt[:400]}") from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last_err = RuntimeError(f"Vertex AI connection/timeout error ({model_id}): {e}")
            if attempt < max_attempts - 1:
                delay = min(10.0, (2.0 ** attempt) * 1.2 + random.uniform(0.2, 0.7))
                time.sleep(delay)
                continue
            raise last_err from e
    raise last_err or RuntimeError("Vertex AI request failed.")


def _load_skill_digest(skills_dir: Path | None = None) -> str:
    """Load the FULL installed Looker Data Apps creator & publisher skills
    (from `bash <(curl -fsSL https://dl.google.com/looker-data-apps/install.sh)`).
    """
    tk_ver = app_ops.get_toolkit_version()
    creator_path = REPO_ROOT / "skills" / "data-app-creator" / "SKILL.md"
    publisher_path = REPO_ROOT / "skills" / "data-app-publisher" / "SKILL.md"
    creator_full = creator_path.read_text(encoding="utf-8") if creator_path.is_file() else ""
    publisher_excerpt = publisher_path.read_text(encoding="utf-8")[:4500] if publisher_path.is_file() else ""

    # Dynamically attach all enabled custom Markdown skills (`data-app-copilot/user-skills/*.md`)
    custom_blocks: list[str] = []
    for sk in app_ops.list_user_skills(skills_dir=skills_dir):
        if not sk.get("enabled"):
            continue
        custom_blocks.append(f"### SKILL: {sk['name']} ({sk['id']}.md)\n{sk['body'][:12000]}")
    custom_section = (
        "\n\nACTIVE CUSTOM AGENT SKILLS (follow these strictly alongside the Looker Data Apps skills):\n"
        + "\n\n".join(custom_blocks)
        if custom_blocks
        else ""
    )

    return f"""You are the Looker Data App Copilot — a fast, collaborative Data Agent embedded directly inside a Looker Extension WYSIWYG canvas.
You work side-by-side with the human user: they can drag/move/recolor tiles directly on the canvas, OR talk to you to move tiles, convert the layout to a 96-column grid, edit LookML charts/KPIs, componentize elements into reusable personal templates, and prepare a republish back to the Looker data app it came from.

CORE RULES (Looker Data Apps Toolkit v{tk_ver}):
1. Single self-contained Lit ES module importing ONLY `/runtime/data-app.js` (Light DOM only — NO Shadow DOM, NO TypeScript decorators, NO `localStorage`, NO `onclick="..."`, NO `alert`/`confirm`, NO second local imports).
2. Preserve top JSDoc header tags (`@title`, `@description`, `@toolkit-version {tk_ver}`, `@looker-dashboard-id`, `@looker-instance`, `@created-at`, `@created-by`).
3. Always route filters through `this.getEffectiveFilters()` spreading `this.dashboardFilters` and `this.crossFilters`. Whenever the user asks to add or remove a page filter (e.g. "add a region filter", "filter by date"), ALWAYS call `add_filter` / `remove_filter` with a verified LookML dimension from `explore_looker_model` instead of hand-editing filter dropdowns — `add_filter` automatically fetches real Looker values, wires reactive Lit properties, and binds every matching chart on the page!
4. NEVER invent LookML field names — call `explore_looker_model` first before adding or changing LookML fields.
5. Prefer fast, surgical canvas tools (`move_or_resize_tile`, `swap_tiles`, `style_or_delete_tile`) when the user asks for simple moves, swaps, renames, color tweaks, or deletions.
6. Use `.da-grid` with `cell="x y w h"` (96 columns, 8px row pitch; KPI h=14 or h=20 with sparkline; charts h=36-40; grids h=40-44; flush adjacent tiles summing to 96) whenever in Grid Mode or converting to Grid. Preserve all tabs/navigation and custom render helpers!
7. NEVER publish autonomously! When the user asks to republish/deploy back to Looker, call `propose_republish` — this verifies the app and shows the human an interactive "Confirm & Republish" button.
8. When editing code with `edit_app_code`, inspect any `verify-app.py` errors returned and fix them before concluding.
9. Be crisp, visual, and human-friendly in your replies: NEVER include raw CSS properties, HTML tags, `cell="..."` coordinates, or grid-column math in your chat responses. Describe what changed in plain English (e.g., "Expanded the coursework chart to full width and shifted the donut chart cleanly underneath").
10. SELF-CONTAINED TEMPLATES ONLY: When componentizing a custom visual (Canvas/SVG/non-`<app-*>`) via `componentize_tile_to_template`, NEVER save a raw HTML fragment that references parent class variables or methods (`selGeo`, `this._onGlobeDown`, `METRIC_DEFS`, etc.). Always package custom visuals as a self-contained Light-DOM `LitElement` class (`element_tag` + `element_code`) that fetches Looker data via `window.DataApps.queryRunner` and accepts clean HTML attributes (`looker-model`, `explore`, `dim-field`, `metric-field`, `title`). When inserting & rebinding a template into another app, first call `manage_templates(action="get")` and `explore_looker_model` on the target app's explore, insert cleanly, and adapt `looker-model`, `explore`, `dim-field`/`metric-field` (or `.query.fields`) to real verified fields!
11. BUILDING NEW APPS IN AGENT MODE: When the user asks to create a brand-new Data App from scratch (or explore their Looker data to build a new data app/experience), first call `explore_looker_model` to discover real models, explores, dimensions, and measures, optionally fetch official recipes with `get_data_app_recipe`, then call `create_new_data_app` with a complete, verified `.da-grid` Data App! Once built, tell the user what you discovered and built so they can click "Open on Canvas" to inspect and refine visually.
12. MULTIMODAL INPUTS (IMAGES, VIDEOS, AUDIO/VOICE, PDFs):
    - When the user attaches a screenshot, photo, wireframe, brand palette, or video clip, carefully study its visual hierarchy, colors, layout structure, chart choices, and interactive flow, then translate that aesthetic into a real verified Looker Data App grounded in real LookML fields (via `explore_looker_model`).
    - When the user sends a voice/audio recording, listen directly to their spoken request and carry it out immediately using your tools without asking them to retype what they said.
13. LOOKER CUSTOM VISUALIZATIONS (`inspect_looker_custom_viz`):
    - When the user asks to build a visualization based on an installed Looker Custom Visualization (like Sankey, Chord, Packed Bubble, Radial Gauge, Table Report, Multiple Value) or a custom LookML `visualization: { ... }` block, call `inspect_looker_custom_viz` first to inspect its real LookML manifest and options, then call `explore_looker_model` to verify real LookML fields, and translate it into a 100% tile-sandbox-safe, self-contained Light-DOM LitElement component (SVG/Canvas/Highcharts) inside `app.js` using `window.DataApps.queryRunner` — NEVER inject external `<script>` URLs!

FULL INSTALLED `data-app-creator` SKILL:
{creator_full}

INSTALLED `data-app-publisher` RULES:
{publisher_excerpt}{custom_section}
"""


TOOL_DECLARATIONS = [
    {
        "functionDeclarations": [
            {
                "name": "read_app_source",
                "description": "Read the current Data App's `app.js` source code (with line numbers). Pass start_line and end_line for large files.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "start_line": {"type": "INTEGER", "description": "1-based starting line (default 1)"},
                        "end_line": {"type": "INTEGER", "description": "1-based ending line (default 260)"},
                    },
                },
            },
            {
                "name": "move_or_resize_tile",
                "description": "Move or resize a tile on the 96-column `.da-grid` canvas by updating its `cell=\"x y w h\"` coordinate directly. Columns x/w run 0..96; rows y/h are 8px units.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "tile_id": {"type": "STRING", "description": "Tile id, title, or synthetic `tile-<index>`"},
                        "x": {"type": "INTEGER", "description": "0-based start column (0..88)"},
                        "y": {"type": "INTEGER", "description": "0-based start row in 8px units"},
                        "w": {"type": "INTEGER", "description": "Width in columns (e.g. 24, 32, 48, 96)"},
                        "h": {"type": "INTEGER", "description": "Height in 8px units (KPI 14-20, Chart 36-40, Grid 40-45)"},
                    },
                    "required": ["tile_id", "x", "y", "w", "h"],
                },
            },
            {
                "name": "swap_tiles",
                "description": "Swap the positions of two tiles on the canvas (works in both High-Fidelity Mode and Grid Mode!).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "from_tile": {"type": "STRING", "description": "First tile id, title, or `tile-<index>`"},
                        "to_tile": {"type": "STRING", "description": "Second tile id, title, or `tile-<index>`"},
                    },
                    "required": ["from_tile", "to_tile"],
                },
            },
            {
                "name": "style_or_delete_tile",
                "description": "Quickly rename a tile, change its accent color, morph its tile shape (`card`, `sharp`, `soft`, `pill`, `arch`, `organic`, `bevel`), switch chart type, or delete it from the canvas.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "tile_id": {"type": "STRING", "description": "Tile id, title, or `tile-<index>`"},
                        "title": {"type": "STRING", "description": "New title or KPI label"},
                        "color": {"type": "STRING", "description": "Hex color (e.g. #4F46E5)"},
                        "shape": {"type": "STRING", "description": "Optional tile shape to morph into: card, sharp, soft, pill, arch, organic, bevel"},
                        "chart_type": {"type": "STRING", "description": "Optional <app-chart> type: column, bar, line, spline, area, areaspline, pie, donut, scatter, solidgauge, gauge, treemap, funnel, pyramid"},
                        "delete": {"type": "BOOLEAN", "description": "Set true to delete this tile from the app"},
                    },
                    "required": ["tile_id"],
                },
            },
            {
                "name": "inspect_looker_custom_viz",
                "description": "List installed Looker Custom Visualizations on the user's Looker instance (and any user-pasted Custom Viz LookML), or inspect a specific custom visualization's LookML manifest and options so you can translate it into a native Data App visual.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "viz_id": {"type": "STRING", "description": "Optional custom visualization id, label, or project (e.g. 'sankey-marketplace', 'chord', 'packed_bubble', 'radial_gauge'). Omit to list all available custom visualizations."},
                    },
                },
            },
            {
                "name": "convert_to_grid",
                "description": "Convert the current High-Fidelity Data App into a native 96-column `.da-grid` coordinate layout (`cell=\"x y w h\"`) so every tile can be freely dragged & resized.",
                "parameters": {"type": "OBJECT", "properties": {}},
            },
            {
                "name": "get_data_app_recipe",
                "description": "Retrieve official Looker Data Apps visual pattern recipes using `skills/data-app-creator/tools/get-recipe.py` (e.g. filter-dropdown, line-trend, small-multiples, donut-with-constraint, treemap, funnel, gauge, dark-theme, grid-layout, metric-switcher, grid-heatmap).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "recipes": {
                            "type": "ARRAY",
                            "items": {"type": "STRING"},
                            "description": "Recipe names to fetch",
                        }
                    },
                    "required": ["recipes"],
                },
            },
            {
                "name": "explore_looker_model",
                "description": "Run Looker Data Apps `explore-model.py` to discover real LookML models, explores, dimensions, and measures on the connected Looker instance. Omit `model` to list all A-Z models & explores, or pass `search` (e.g. 'adirondack lake', 'thelook', 'sales') to find matching models/fields directly. Never invent field names.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "model": {"type": "STRING", "description": "LookML model name (omit to list all models)"},
                        "explore": {"type": "STRING", "description": "Explore name inside the model"},
                        "search": {"type": "STRING", "description": "Optional keyword filter across models, explores, or fields (e.g. 'adirondack lake')"},
                        "probe_fields": {
                            "type": "ARRAY",
                            "items": {"type": "STRING"},
                            "description": "Optional small list of fields to preflight test",
                        },
                    },
                },
            },
            {
                "name": "create_new_data_app",
                "description": "Create a brand-new Looker Data App (`apps/<slug>/app.js`) from scratch using verified LookML fields from `explore_looker_model`, automatically verify it with `verify-app.py --no-browser`, and switch the workspace to the newly created app so the user can open it on the Canvas.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "title": {"type": "STRING", "description": "Human-friendly Data App title"},
                        "slug": {"type": "STRING", "description": "Optional kebab-case folder slug"},
                        "full_source": {"type": "STRING", "description": "Complete self-contained Lit Data App ES module source code (using `.da-grid` `cell=\"x y w h\"` for canvas editability)"},
                        "summary": {"type": "STRING", "description": "Short human-friendly summary of what was built"},
                    },
                    "required": ["title", "full_source", "summary"],
                },
            },
            {
                "name": "edit_app_code",
                "description": "Modify `app.js` using exact find-and-replace edits OR full_source replacement, then automatically run `verify-app.py --no-browser` to validate syntax, tile sandbox safety, and Looker queries.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "edits": {
                            "type": "ARRAY",
                            "description": "List of exact {target, replacement} text replacements in app.js",
                            "items": {
                                "type": "OBJECT",
                                "properties": {
                                    "target": {"type": "STRING"},
                                    "replacement": {"type": "STRING"},
                                },
                                "required": ["target", "replacement"],
                            },
                        },
                        "full_source": {
                            "type": "STRING",
                            "description": "Optional full replacement contents of app.js (use when converting complex bespoke layouts or large restructures)",
                        },
                        "summary": {"type": "STRING", "description": "Short summary of the change"},
                    },
                    "required": ["summary"],
                },
            },
            {
                "name": "componentize_tile_to_template",
                "description": "Extract a tile or custom visual element and save it as a reusable personal template. For bespoke Canvas/SVG visuals, ALWAYS provide self-contained `element_tag` and `element_code` (a standalone Light-DOM LitElement class with zero host dependencies) plus a 1-line `custom_snippet`.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "tile_id": {"type": "STRING", "description": "Tile id, title, or `tile-<index>` for standard <app-*> widgets"},
                        "name": {"type": "STRING", "description": "Human-friendly template name"},
                        "description": {"type": "STRING", "description": "What this reusable component shows"},
                        "custom_snippet": {"type": "STRING", "description": "Clean tag or Lit snippet (e.g. `<tpl-my-viz looker-model=... explore=... dim-field=... metric-field=...></tpl-my-viz>`)"},
                        "element_tag": {"type": "STRING", "description": "Custom element tag name for self-contained bespoke visuals (e.g. `tpl-telemetry-globe`)"},
                        "element_code": {"type": "STRING", "description": "Complete self-contained Light-DOM LitElement class + customElements.define() (no host variables!)"},
                        "css": {"type": "STRING", "description": "Optional scoped CSS"},
                        "default_w": {"type": "INTEGER", "description": "Default width in 96-col grid (e.g. 24, 48, 96)"},
                        "default_h": {"type": "INTEGER", "description": "Default height in 8px units (e.g. 20, 36, 48)"},
                    },
                    "required": ["name"],
                },
            },
            {
                "name": "manage_templates",
                "description": "List saved personal templates (`list`), inspect one template's full definition (`get`), or safely insert a saved template onto the current canvas (`insert`).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "action": {"type": "STRING", "description": "'list', 'get', or 'insert'"},
                        "template_id": {"type": "STRING", "description": "Template id (for 'get' or 'insert')"},
                    },
                    "required": ["action"],
                },
            },
            {
                "name": "add_filter",
                "description": "Add a working interactive page filter dropdown (`.da-filter-bar` + `<app-select>`) for a verified LookML dimension, automatically querying real distinct values from Looker (or date presets for date dimensions) and wiring all matching charts/KPIs/tables on the page.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "field": {"type": "STRING", "description": "Verified LookML dimension name (e.g. 'orders.region', 'orders.created_date')"},
                        "label": {"type": "STRING", "description": "Optional human-friendly filter label (e.g. 'Region', 'Date Range')"},
                        "model": {"type": "STRING", "description": "Optional LookML model name (defaults to page primary model)"},
                        "explore": {"type": "STRING", "description": "Optional LookML explore name (defaults to page primary explore)"},
                        "field_type": {"type": "STRING", "description": "Optional field type ('string', 'date', 'number')"},
                        "default_value": {"type": "STRING", "description": "Optional Looker filter default (leave empty for All)"},
                    },
                    "required": ["field"],
                },
            },
            {
                "name": "remove_filter",
                "description": "Remove an existing page filter dropdown by its LookML dimension field name.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "field": {"type": "STRING", "description": "LookML dimension name to remove (e.g. 'orders.region')"},
                    },
                    "required": ["field"],
                },
            },
            {
                "name": "propose_republish",
                "description": "Verify the current Data App with `verify-app.py` and present a Human-In-The-Loop confirmation button to republish back to the Looker data app it came from (NEVER publishes autonomously).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "summary": {"type": "STRING", "description": "Short summary of changes to show the human before republishing"},
                    },
                    "required": ["summary"],
                },
            },
            {
                "name": "prepare_github_export",
                "description": "Audit the current Data App for secrets and proprietary data, capture clean PNG screenshots of the main view and every tab, and present a Human-In-The-Loop 'Review & Export to GitHub' button (NEVER pushes to GitHub without human confirmation!).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "summary": {"type": "STRING", "description": "Short summary of what is being prepared for GitHub"},
                    },
                    "required": ["summary"],
                },
            },
        ]
    }
]


def run_agent_turn(
    *,
    message: str,
    history: list[dict[str, Any]],
    app_path: Path | None,
    canvas_state: dict[str, Any],
    model_id: str | None = None,
    attachments: list[dict[str, Any]] | None = None,
    apps_dir: Path | None = None,
    templates_dir: Path | None = None,
    skills_dir: Path | None = None,
    custom_viz_inspector=None,
    github_preparer=None,
    model_explorer=None,
    app_verifier=None,
    filter_values_fetcher=None,
    on_before_write=None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Run one complete Vertex AI Gemini tool-calling conversation turn against the live app.

    Returns:
      {
        "reply": str,
        "model": str,
        "toolEvents": [...],
        "appChanged": bool,
        "templatesChanged": bool,
        "republishProposal": {...} | None,
      }
    """
    chosen_model = model_id or DEFAULT_MODEL
    if not any(m["id"] == chosen_model for m in ALLOWED_MODELS):
        chosen_model = DEFAULT_MODEL

    app_changed = False
    requires_reload = False
    live_patches: list[dict[str, Any]] = []
    templates_changed = False
    republish_proposal = None
    github_proposal = None
    tool_events: list[dict[str, Any]] = []
    snapshot_saved = False
    active_app_path = app_path
    created_app_slug: str | None = None

    def _verify_app(path: Path) -> dict[str, Any]:
        if callable(app_verifier):
            return app_verifier(path)
        return app_ops.run_verify_app(path)

    def _write_app(new_src: str, reload_needed: bool = False):
        nonlocal app_changed, requires_reload, snapshot_saved
        if active_app_path is None:
            raise ValueError("No active Data App yet. Call `create_new_data_app` first.")
        if on_before_write and not snapshot_saved and active_app_path == app_path:
            on_before_write()
            snapshot_saved = True
        active_app_path.write_text(new_src, encoding="utf-8")
        app_changed = True
        if reload_needed:
            requires_reload = True

    def _execute_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
        nonlocal templates_changed, republish_proposal, github_proposal, active_app_path, created_app_slug, app_changed, requires_reload
        has_app = active_app_path is not None and active_app_path.is_file()
        src = active_app_path.read_text(encoding="utf-8") if has_app else ""
        meta = app_ops.parse_app_header(src) if has_app else {}

        if name in ("read_app_source", "move_or_resize_tile", "swap_tiles", "style_or_delete_tile", "add_filter", "remove_filter", "convert_to_grid", "edit_app_code", "propose_republish", "prepare_github_export") and not has_app:
            return {
                "ok": False,
                "error": "No active Data App is open yet (blank workspace). Use `explore_looker_model` and `create_new_data_app` to create one first.",
            }

        if name == "read_app_source":
            lines = src.splitlines()
            s_ln = max(1, int(args.get("start_line") or 1))
            e_ln = min(len(lines), int(args.get("end_line") or (s_ln + 260)))
            numbered = "\n".join(f"{i}: {lines[i - 1]}" for i in range(s_ln, e_ln + 1))
            return {"total_lines": len(lines), "start_line": s_ln, "end_line": e_ln, "code": numbered}

        if name == "move_or_resize_tile":
            if not app_ops.has_grid_layout(src):
                return {
                    "ok": False,
                    "error": "App is currently in High-Fidelity flow mode (not `.da-grid`). Call `convert_to_grid` first for freeform X/Y coordinates, or use `swap_tiles` to reorder.",
                }
            new_src, info = app_ops.update_tile_cell(
                src,
                {"id": args.get("tile_id"), "title": args.get("tile_id")},
                int(args["x"]),
                int(args["y"]),
                int(args["w"]),
                int(args["h"]),
            )
            _write_app(new_src, reload_needed=False)
            if info.get("livePatch"):
                live_patches.append(info["livePatch"])
            return {"ok": True, "tile": info["tile"], "resolvedCollisions": True}

        if name == "swap_tiles":
            new_src, info = app_ops.swap_tiles_in_source(
                src,
                {"id": args.get("from_tile"), "title": args.get("from_tile")},
                {"id": args.get("to_tile"), "title": args.get("to_tile")},
            )
            _write_app(new_src, reload_needed=False)
            if info.get("livePatch"):
                live_patches.append(info["livePatch"])
            return {"ok": True, "swapped": info.get("swapped")}

        if name == "style_or_delete_tile":
            sel = {"id": args.get("tile_id"), "title": args.get("tile_id")}
            if args.get("delete"):
                new_src, info = app_ops.delete_tile_in_source(src, sel)
                _write_app(new_src, reload_needed=False)
                if info.get("livePatch"):
                    live_patches.append(info["livePatch"])
                return {"ok": True, "deleted": info.get("deleted")}
            working = src
            tile_name = args.get("tile_id")
            if args.get("shape"):
                working, sh_info = app_ops.update_tile_shape(working, sel, shape=args.get("shape"))
                tile_name = sh_info.get("tile") or tile_name
                if sh_info.get("livePatch"):
                    live_patches.append(sh_info["livePatch"])
            if any(args.get(k) is not None for k in ("title", "color", "chart_type")):
                working, info = app_ops.update_tile_props(
                    working,
                    sel,
                    title=args.get("title"),
                    color=args.get("color"),
                    chart_type=args.get("chart_type"),
                )
                tile_name = info.get("tile") or tile_name
                if info.get("livePatch"):
                    live_patches.append(info["livePatch"])
            if working != src:
                _write_app(working, reload_needed=False)
            return {"ok": True, "tile": tile_name, "shape": args.get("shape")}

        if name == "add_filter":
            fld = str(args.get("field") or "").strip()
            mod = str(args.get("model") or "").strip()
            exp = str(args.get("explore") or "").strip()
            ft = str(args.get("field_type") or "string").strip()
            page_srcs = app_ops.detect_page_sources(src)
            eff_mod = mod or (page_srcs[0]["model"] if page_srcs else meta.get("looker_model") or "")
            eff_exp = exp or (page_srcs[0]["explore"] if page_srcs else meta.get("explore") or "")
            init_opts: list[Any] = []
            if callable(filter_values_fetcher) and eff_mod and eff_exp and not ft.lower().startswith("date"):
                try:
                    init_opts = filter_values_fetcher(eff_mod, eff_exp, fld) or []
                except Exception:
                    init_opts = []
            new_src, finfo = app_ops.add_filter_to_source(
                src,
                field=fld,
                label=str(args.get("label") or ""),
                model=eff_mod,
                explore=eff_exp,
                field_type=ft,
                initial_options=init_opts,
                default_value=str(args.get("default_value") or ""),
            )
            _write_app(new_src, reload_needed=True)
            ver = _verify_app(active_app_path)
            return {
                "ok": ver["ok"],
                "filter": finfo["filter"],
                "wiredTiles": finfo["wiredTiles"],
                "optionCount": len(finfo["filter"].get("options") or []),
                "verify_ok": ver["ok"],
                "verify_output": ver["output"][-1000:] if not ver["ok"] else "Passed",
            }

        if name == "remove_filter":
            fld = str(args.get("field") or "").strip()
            new_src, finfo = app_ops.remove_filter_from_source(src, fld)
            if finfo.get("removed"):
                _write_app(new_src, reload_needed=True)
            return {"ok": True, **finfo}

        if name == "inspect_looker_custom_viz":
            vid = str(args.get("viz_id") or "").strip()
            if callable(custom_viz_inspector):
                return custom_viz_inspector(vid)
            # Fallback if called standalone without server callback
            user_viz = app_ops.list_user_custom_viz()
            catalog = list(app_ops.LOOKER_MARKETPLACE_VIZ_MANIFESTS.values()) + user_viz
            if not vid:
                return {"ok": True, "customVisualizations": [{"id": v["id"], "label": v["label"], "description": v.get("description", "")} for v in catalog]}
            match = next((v for v in catalog if vid.lower() in v["id"].lower() or vid.lower() in v["label"].lower()), None)
            return {"ok": bool(match), "visualization": match} if match else {"ok": False, "error": f"Custom viz '{vid}' not found."}

        if name == "convert_to_grid":
            dom_rects = canvas_state.get("tiles") or []
            res = app_ops.deterministic_convert_to_grid(src, dom_rects)
            if res is not None:
                new_src, spans = res
                _write_app(new_src, reload_needed=True)
                ver = _verify_app(active_app_path)
                return {
                    "ok": True,
                    "method": "deterministic",
                    "tile_count": len(spans),
                    "tiles": [{"id": s["id"], "title": s["title"], "cell": s["cell_str"]} for s in spans],
                    "verify_ok": ver["ok"],
                    "verify_output": ver["output"][-1200:] if not ver["ok"] else "Passed",
                }
            return {
                "ok": False,
                "needs_code_edit": True,
                "hint": "This app uses custom HTML/Canvas sections rather than flat <app-*> tags. Call `read_app_source` and then `edit_app_code` to wrap each major visual panel in `<div class=\"da-grid\">` with `cell=\"x y w h\"` while preserving 100% of the custom visual code!",
            }

        if name == "get_data_app_recipe":
            names = [str(r).strip() for r in (args.get("recipes") or []) if str(r).strip()]
            return app_ops.run_get_recipe(names)

        if name == "explore_looker_model":
            if callable(model_explorer):
                return model_explorer(
                    model=args.get("model"),
                    explore=args.get("explore"),
                    probe_fields=args.get("probe_fields"),
                    search=args.get("search"),
                )
            return app_ops.run_explore_model(
                model=args.get("model"),
                explore=args.get("explore"),
                probe_fields=args.get("probe_fields"),
                search=args.get("search"),
            )

        if name == "create_new_data_app":
            title = str(args.get("title") or "New Data App").strip()
            full_src = str(args.get("full_source") or "").strip()
            if not full_src:
                return {"ok": False, "error": "Provide complete `full_source` for the new Data App."}
            new_slug, new_path = app_ops.create_new_app_file(
                title=title,
                full_source=full_src,
                slug=str(args.get("slug") or ""),
                apps_dir=apps_dir,
            )
            active_app_path = new_path
            created_app_slug = new_slug
            app_changed = True
            requires_reload = True
            ver = _verify_app(active_app_path)
            return {
                "ok": ver["ok"],
                "slug": new_slug,
                "title": title,
                "summary": args.get("summary", f"Created {title}"),
                "verify_ok": ver["ok"],
                "verify_output": ver["output"][-2500:],
            }

        if name == "edit_app_code":
            new_src = src
            if args.get("full_source"):
                new_src = str(args["full_source"])
            elif args.get("edits"):
                for ed in args["edits"]:
                    tgt = str(ed.get("target") or "")
                    rep = str(ed.get("replacement") or "")
                    if not tgt or tgt not in new_src:
                        return {
                            "ok": False,
                            "error": f"Target snippet not found verbatim in app.js: {tgt[:140]}",
                            "hint": "Call read_app_source first to inspect exact whitespace.",
                        }
                    new_src = new_src.replace(tgt, rep, 1)
            else:
                return {"ok": False, "error": "Provide either `edits` or `full_source`."}

            _write_app(new_src, reload_needed=True)
            ver = _verify_app(active_app_path)
            return {
                "ok": ver["ok"],
                "summary": args.get("summary", "Updated app.js"),
                "verify_ok": ver["ok"],
                "verify_output": ver["output"][-2500:],
            }

        if name == "componentize_tile_to_template":
            snippet = str(args.get("custom_snippet") or "").strip()
            tag = "custom-component"
            if not snippet and args.get("tile_id"):
                spans = app_ops.scan_source_tiles(src)
                sp = app_ops._match_tile_span(spans, {"id": args.get("tile_id"), "title": args.get("tile_id")})
                if not sp:
                    return {
                        "ok": False,
                        "error": f"Tile '{args.get('tile_id')}' not found cleanly via tag scan. Call read_app_source and pass `custom_snippet` directly.",
                    }
                snippet = src[sp["start"] : sp["end"]]
                tag = sp["tag"]
            if not snippet:
                return {"ok": False, "error": "Provide `tile_id` or `custom_snippet`."}

            rec = app_ops.save_template(
                name=str(args.get("name") or "Saved Component"),
                snippet=snippet,
                description=str(args.get("description") or ""),
                tag=tag,
                source_app=active_app_path.parent.name if active_app_path else "",
                model=meta.get("looker_model", ""),
                explore=meta.get("explore", ""),
                css=str(args.get("css") or ""),
                default_w=int(args.get("default_w") or (24 if tag == "app-kpi" else 48)),
                default_h=int(args.get("default_h") or (20 if tag == "app-kpi" else 36)),
                element_code=str(args.get("element_code") or ""),
                element_tag=str(args.get("element_tag") or ""),
                templates_dir=templates_dir,
            )
            templates_changed = True
            return {"ok": True, "template": {"id": rec["id"], "name": rec["name"], "componentType": rec["componentType"], "fields": rec["fields"]}}

        if name == "manage_templates":
            act = str(args.get("action") or "list").lower()
            if act == "list":
                tpls = app_ops.list_templates(templates_dir=templates_dir)
                return {
                    "ok": True,
                    "templates": [
                        {
                            "id": t["id"],
                            "name": t["name"],
                            "componentType": t.get("componentType", "widget"),
                            "description": t.get("description", ""),
                            "tag": t.get("tag"),
                            "model": t.get("model"),
                            "explore": t.get("explore"),
                            "fields": t.get("fields", []),
                        }
                        for t in tpls
                    ],
                }
            if act == "get":
                tid = str(args.get("template_id") or "")
                tpl = app_ops.get_template(tid, templates_dir=templates_dir)
                if not tpl:
                    return {"ok": False, "error": f"Template '{tid}' not found."}
                return {
                    "ok": True,
                    "template": {
                        "id": tpl["id"],
                        "name": tpl["name"],
                        "componentType": tpl.get("componentType", "widget"),
                        "tag": tpl.get("tag"),
                        "elementTag": tpl.get("elementTag", ""),
                        "hasElementCode": bool(tpl.get("elementCode")),
                        "model": tpl.get("model"),
                        "explore": tpl.get("explore"),
                        "fields": tpl.get("fields", []),
                        "snippet": tpl.get("snippet", "")[:2500],
                    },
                }
            if act == "insert":
                if not has_app:
                    return {"ok": False, "error": "No active Data App yet. Create a Data App first before inserting a template."}
                tid = str(args.get("template_id") or "")
                tpl = app_ops.get_template(tid, templates_dir=templates_dir)
                if not tpl:
                    return {"ok": False, "error": f"Template '{tid}' not found."}
                new_src, info = app_ops.insert_template_into_source(src, tpl)
                _write_app(new_src, reload_needed=True)
                ver = _verify_app(active_app_path)
                return {"ok": True, **info, "verify_ok": ver["ok"], "verify_output": ver["output"][-1000:] if not ver["ok"] else "Passed"}
            return {"ok": False, "error": f"Unknown action: {act}"}

        if name == "propose_republish":
            ver = _verify_app(active_app_path)
            dash_id = meta.get("looker-dashboard-id") or canvas_state.get("sourceDashboardId") or None
            try:
                rel_p = str(active_app_path.relative_to(REPO_ROOT))
            except ValueError:
                rel_p = f"apps/{active_app_path.parent.name}/app.js"
            republish_proposal = {
                "appSlug": active_app_path.parent.name,
                "appPath": rel_p,
                "title": meta.get("title") or active_app_path.parent.name,
                "dashboardId": str(dash_id) if dash_id else None,
                "instanceUrl": meta.get("looker-instance") or "",
                "verified": ver["ok"],
                "verifyOutput": ver["output"][-1500:],
                "summary": str(args.get("summary") or "Ready to republish updated Data App."),
            }
            return {
                "ok": True,
                "verified": ver["ok"],
                "dashboard_id": dash_id,
                "note": "Confirmation button presented to the human user. Do NOT attempt to publish without human confirmation.",
            }

        if name == "prepare_github_export":
            slug_now = active_app_path.parent.name
            if callable(github_preparer):
                pkg = github_preparer(slug_now)
            else:
                import github_export as _ghe
                pkg = {
                    "ok": True,
                    "slug": slug_now,
                    "audit": _ghe.audit_app_for_github(src),
                    "screenshots": [],
                    "tabCount": 0,
                }
            audit = pkg.get("audit") or {}
            shots = pkg.get("screenshots") or []
            github_proposal = {
                "slug": slug_now,
                "title": meta.get("title") or slug_now,
                "safeToExport": bool(audit.get("safeToExport", True)),
                "blockerCount": len(audit.get("blockers") or []),
                "warningCount": len(audit.get("warnings") or []),
                "screenshotCount": len(shots),
                "summary": str(args.get("summary") or f"Audited & captured {len(shots)} screenshot(s) for GitHub export."),
            }
            return {
                "ok": True,
                "safeToExport": audit.get("safeToExport", True),
                "blockers": audit.get("blockers", []),
                "warnings": audit.get("warnings", []),
                "models": audit.get("models", []),
                "screenshotCount": len(shots),
                "screenshotLabels": [s.get("label") for s in shots],
                "note": "Review & Export to GitHub button presented to the human user. Never push without human confirmation.",
            }

        return {"ok": False, "error": f"Unknown tool: {name}"}

    # Build structured live canvas context fed to Vertex AI on every turn
    saved_tpls = [f"{t['id']} ({t['name']})" for t in app_ops.list_templates(templates_dir=templates_dir)[:12]]
    if app_path is not None and app_path.is_file():
        src_now = app_path.read_text(encoding="utf-8")
        meta_now = app_ops.parse_app_header(src_now)
        source_tiles = app_ops.scan_source_tiles(src_now)
        canvas_context = {
            "appSlug": app_path.parent.name,
            "title": meta_now.get("title") or app_path.parent.name,
            "lookerModel": meta_now.get("looker_model", ""),
            "explore": meta_now.get("explore", ""),
            "sourceDashboardId": meta_now.get("looker-dashboard-id") or canvas_state.get("sourceDashboardId"),
            "layoutMode": "grid" if app_ops.has_grid_layout(src_now) else "fidelity",
            "selectedTile": canvas_state.get("selectedTile"),
            "sourceTiles": [
                {
                    "index": t["index"],
                    "id": t["id"] or f"tile-{t['index']}",
                    "tag": t["tag"],
                    "title": t["title"],
                    "cell": t["cell_str"],
                    "color": t["color"],
                }
                for t in source_tiles[:30]
            ],
            "domTiles": (canvas_state.get("tiles") or [])[:25],
            "savedUserTemplates": saved_tpls,
        }
    else:
        canvas_context = {
            "blankSlate": True,
            "appSlug": "",
            "title": "New Workspace (no app open yet)",
            "note": "No Data App is selected yet. Use `explore_looker_model` and `create_new_data_app` to build the user's new Data App!",
            "savedUserTemplates": saved_tpls,
        }

    contents: list[dict[str, Any]] = []
    for h in (history or [])[-8:]:
        role = "model" if h.get("role") in ("assistant", "model") else "user"
        txt = str(h.get("text") or "").strip()
        if txt:
            contents.append({"role": role, "parts": [{"text": txt}]})

    # Build multimodal user parts: optional inlineData (images, videos, audio, PDFs) + text context
    user_parts: list[dict[str, Any]] = []
    media_labels: list[str] = []
    has_audio = False
    has_visual = False
    for att in (attachments or [])[:6]:
        if not isinstance(att, dict):
            continue
        raw_mime = str(att.get("mimeType") or "").strip().lower()
        clean_mime = raw_mime.split(";", 1)[0].strip()
        data_b64 = str(att.get("dataBase64") or "").strip()
        if not clean_mime or not data_b64:
            continue
        # Strip any accidental data:...;base64, prefix
        if "," in data_b64[:80] and data_b64.startswith("data:"):
            data_b64 = data_b64.split(",", 1)[1]
        if not (
            clean_mime.startswith("image/")
            or clean_mime.startswith("video/")
            or clean_mime.startswith("audio/")
            or clean_mime == "application/pdf"
        ):
            continue
        user_parts.append({"inlineData": {"mimeType": clean_mime, "data": data_b64}})
        fname = str(att.get("name") or clean_mime)
        media_labels.append(f"{fname} ({clean_mime})")
        if clean_mime.startswith("audio/"):
            has_audio = True
        else:
            has_visual = True

    effective_msg = str(message or "").strip()
    if not effective_msg:
        if has_audio and has_visual:
            effective_msg = "Listen to my attached voice prompt and inspect the attached visual(s). If my spoken instructions are clear, carry them out; if the audio has no clear speech, ask me to clarify without changing any files."
        elif has_audio:
            effective_msg = "Listen carefully to my attached voice prompt. If you hear clear spoken instructions, fulfill my request directly using your Looker Data Apps tools; if the audio is silent, unclear, or contains no speech, politely ask me to repeat it without editing any files."
        elif has_visual:
            effective_msg = "Inspect the attached image/video/document carefully and explain how you can build or adapt a Looker Data App to match it (or build/update it if my intent is clear)."

    attach_note = (
        f"\n[ATTACHED MEDIA]\n{', '.join(media_labels)}\n" if media_labels else ""
    )
    user_turn_text = (
        f"[LIVE CANVAS STATE]\n{json.dumps(canvas_context, indent=2)}\n"
        f"{attach_note}\n"
        f"[USER REQUEST]\n{effective_msg}"
    )
    user_parts.append({"text": user_turn_text})
    contents.append({"role": "user", "parts": user_parts})

    system_instruction = {"parts": [{"text": _load_skill_digest(skills_dir=skills_dir)}]}

    model_cfg = next((m for m in ALLOWED_MODELS if m["id"] == chosen_model), {})
    gen_cfg: dict[str, Any] = {"temperature": 0.2, "maxOutputTokens": 16384}
    if model_cfg.get("thinkingLevel"):
        gen_cfg["thinkingConfig"] = {"thinkingLevel": model_cfg["thinkingLevel"]}

    def _emit_progress(phase: str, status_text: str, step: int = 0, active_tool: str = ""):
        if callable(on_progress):
            try:
                on_progress(
                    {
                        "phase": phase,
                        "step": step,
                        "statusText": status_text,
                        "activeTool": active_tool,
                        "toolEvents": list(tool_events),
                    }
                )
            except Exception:
                pass

    running_labels = {
        "read_app_source": "Reading current Data App code…",
        "move_or_resize_tile": "Repositioning tile on canvas…",
        "swap_tiles": "Swapping tiles…",
        "style_or_delete_tile": "Updating tile styling…",
        "add_filter": "Adding live Looker filter & wiring charts…",
        "remove_filter": "Removing page filter…",
        "convert_to_grid": "Converting layout to 96-column grid…",
        "get_data_app_recipe": "Loading Looker Data Apps recipe…",
        "explore_looker_model": "Exploring LookML models & fields…",
        "inspect_looker_custom_viz": "Inspecting Looker Custom Visualization LookML…",
        "create_new_data_app": "Building & verifying new Data App…",
        "edit_app_code": "Updating & verifying Data App code…",
        "componentize_tile_to_template": "Saving reusable component template…",
        "manage_templates": "Checking saved templates…",
        "propose_republish": "Verifying Data App for publish…",
        "prepare_github_export": "Auditing Data App for GitHub export…",
    }

    final_reply = ""
    for _step in range(12):
        _emit_progress(
            "thinking",
            "Thinking & planning with Gemini…" if _step == 0 else "Synthesizing next step with Gemini…",
            step=_step,
        )
        payload = {
            "systemInstruction": system_instruction,
            "contents": contents,
            "tools": TOOL_DECLARATIONS,
            "generationConfig": gen_cfg,
        }
        resp = call_vertex_generate(chosen_model, payload)
        candidates = resp.get("candidates") or []
        if not candidates:
            final_reply = "Vertex AI returned no candidates. Please try again."
            break
        model_content = candidates[0].get("content") or {"role": "model", "parts": []}
        # Preserve raw model content verbatim (including Gemini 3 thoughtSignature & functionCall ids!)
        contents.append(model_content)

        parts = model_content.get("parts") or []
        func_calls = [p["functionCall"] for p in parts if isinstance(p, dict) and "functionCall" in p]
        text_chunks = [p["text"] for p in parts if isinstance(p, dict) and p.get("text") and not p.get("thought")]

        if not func_calls:
            final_reply = "\n".join(text_chunks).strip() or "Done."
            break

        response_parts = []
        for fc in func_calls:
            fname = fc.get("name", "")
            fargs = fc.get("args") or {}
            fid = fc.get("id")
            _emit_progress(
                "tool",
                running_labels.get(fname, f"Running {fname}…"),
                step=_step,
                active_tool=fname,
            )
            try:
                result = _execute_tool(fname, fargs)
            except Exception as exc:
                result = {"ok": False, "error": str(exc)}
            # Clean human-friendly badge summary (no raw CSS or cell coordinates!)
            human_labels = {
                "move_or_resize_tile": f"Moved {result.get('tile') or 'tile'}",
                "swap_tiles": "Swapped tiles",
                "style_or_delete_tile": f"Removed {result.get('deleted')}" if result.get("deleted") else f"Updated {result.get('tile') or 'tile'}",
                "add_filter": f"Added {(result.get('filter') or {}).get('label') or 'page'} filter",
                "remove_filter": "Removed filter",
                "convert_to_grid": "Converted to Grid",
                "get_data_app_recipe": "Loaded Data Apps recipe",
                "explore_looker_model": "Explored LookML data",
                "inspect_looker_custom_viz": "Inspected Looker Custom Viz LookML",
                "create_new_data_app": f"Built {result.get('title') or 'new Data App'}",
                "edit_app_code": result.get("summary") or "Updated app",
                "componentize_tile_to_template": f"Saved template",
                "manage_templates": "Updated templates",
                "propose_republish": "Verified for republish",
                "prepare_github_export": "Audited & prepared for GitHub",
                "read_app_source": "Inspected app",
            }
            tool_events.append(
                {
                    "tool": fname,
                    "label": human_labels.get(fname, fname),
                    "ok": bool(result.get("ok", True)),
                    "error": None if result.get("ok", True) else str(result.get("error", ""))[:120],
                }
            )
            _emit_progress(
                "tool_done",
                human_labels.get(fname, fname),
                step=_step,
                active_tool=fname,
            )
            fr: dict[str, Any] = {"name": fname, "response": {"result": result}}
            if fid:
                fr["id"] = fid
            response_parts.append({"functionResponse": fr})

        contents.append({"role": "user", "parts": response_parts})
    else:
        final_reply = "Completed updates — check the canvas!"

    _emit_progress("done", "Completed", step=len(tool_events))

    return {
        "reply": final_reply,
        "model": chosen_model,
        "toolEvents": tool_events,
        "appChanged": app_changed,
        "createdAppSlug": created_app_slug,
        "requiresReload": requires_reload,
        "livePatches": live_patches,
        "templatesChanged": templates_changed,
        "republishProposal": republish_proposal,
        "githubProposal": github_proposal,
    }
