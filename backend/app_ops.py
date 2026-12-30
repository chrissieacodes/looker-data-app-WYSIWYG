#!/usr/bin/env python3
"""Data App source inspection, surgical WYSIWYG tile transforms, template store,
and Looker Data Apps skill tool runners (`verify-app.py`, `explore-model.py`,
`publish-data-app.py`).
"""

from __future__ import annotations

import datetime
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any

COPILOT_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = COPILOT_DIR.parent
APPS_DIR = REPO_ROOT / "apps"
TEMPLATES_DIR = COPILOT_DIR / "user-templates"
USER_SKILLS_DIR = COPILOT_DIR / "user-skills"
CUSTOM_VIZ_DIR = COPILOT_DIR / "user-custom-viz"
SKILLS_DIR = REPO_ROOT / "skills"
VERSION_FILE = REPO_ROOT / "VERSION"

TEMPLATES_DIR.mkdir(parents=True, exist_ok=True)
USER_SKILLS_DIR.mkdir(parents=True, exist_ok=True)
CUSTOM_VIZ_DIR.mkdir(parents=True, exist_ok=True)

# 7 Title-Safe Tile Shapes with smooth morph transitions
TILE_SHAPES: dict[str, dict[str, str]] = {
    "card": {
        "label": "Card",
        "borderRadius": "12px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "sharp": {
        "label": "Sharp",
        "borderRadius": "2px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "soft": {
        "label": "Soft",
        "borderRadius": "28px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "pill": {
        "label": "Pill",
        "borderRadius": "999px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "arch": {
        "label": "Arch",
        "borderRadius": "56px 56px 14px 14px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "organic": {
        "label": "Organic",
        "borderRadius": "38px 12px 38px 12px",
        "clipPath": "polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)",
    },
    "bevel": {
        "label": "Bevel",
        "borderRadius": "0px",
        "clipPath": "polygon(18px 0%, calc(100% - 18px) 0%, 100% 18px, 100% calc(100% - 18px), calc(100% - 18px) 100%, 18px 100%, 0% calc(100% - 18px), 0% 18px)",
    },
}

_SHAPE_MORPH_CSS = """
/* Copilot Tile Shape Morph System */
[data-shape] {
  transition: border-radius 420ms cubic-bezier(0.22, 1, 0.36, 1),
              clip-path 420ms cubic-bezier(0.22, 1, 0.36, 1),
              padding 320ms ease;
  overflow: hidden;
}
[data-shape] > .da-kpi-card,
[data-shape] > .da-chart-card,
[data-shape] > .da-grid-card,
[data-shape] > .kpi-card,
[data-shape] > .chart-card,
[data-shape] > div:first-child {
  border-radius: inherit !important;
  clip-path: inherit !important;
  transition: border-radius 420ms cubic-bezier(0.22, 1, 0.36, 1),
              clip-path 420ms cubic-bezier(0.22, 1, 0.36, 1),
              padding 320ms ease;
}
[data-shape="pill"] > div:first-child { padding-left: 28px !important; padding-right: 28px !important; }
[data-shape="arch"] > div:first-child { padding-top: 22px !important; padding-left: 20px !important; padding-right: 20px !important; }
[data-shape="bevel"] > div:first-child { padding: 18px 22px !important; }
[data-shape="organic"] > div:first-child { padding: 18px 22px !important; }
"""


def get_toolkit_version() -> str:
    if VERSION_FILE.is_file():
        return VERSION_FILE.read_text(encoding="utf-8").strip() or "1.3.0"
    return "1.3.0"


def slugify(text: str, fallback: str = "custom-item") -> str:
    s = re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")
    return s[:64] or fallback


def parse_app_header(source: str) -> dict[str, str]:
    """Extract JSDoc `@tag value` metadata from the top of an `app.js` file."""
    head = source[:2400]
    meta: dict[str, str] = {}
    for m in re.finditer(r"^\s*\*\s*@([a-zA-Z0-9_-]+)\s+(.+?)\s*$", head, re.MULTILINE):
        meta[m.group(1).strip()] = m.group(2).strip()
    m_el = re.search(r"export\s+const\s+elementName\s*=\s*['\"]([^'\"]+)['\"]", source)
    if m_el:
        meta["element_name"] = m_el.group(1)
    m_mod = re.search(r"this\.lookerModel\s*=\s*['\"]([^'\"]+)['\"]", source)
    if m_mod:
        meta["looker_model"] = m_mod.group(1)
    m_exp = re.search(r"this\.explore\s*=\s*['\"]([^'\"]+)['\"]", source)
    if m_exp:
        meta["explore"] = m_exp.group(1)
    return meta


def detect_page_sources(source: str) -> list[dict[str, Any]]:
    """Detect ALL LookML `(model, explore)` pairs used across an `app.js` file,
    ranked by usage frequency so multi-model / multi-explore pages surface all
    of their main sources cleanly.
    """
    consts: dict[str, str] = {}
    for m in re.finditer(r"\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['\"]([a-zA-Z0-9_.-]+)['\"]", source):
        consts[m.group(1)] = m.group(2)

    def _resolve(raw: str | None) -> str:
        if not raw:
            return ""
        s = raw.strip()
        if s.startswith("${") and s.endswith("}"):
            expr = s[2:-1].strip()
            return consts.get(expr, "")
        return s.strip("'\"")

    counts: dict[tuple[str, str], int] = {}

    # 1. Class defaults (`this.lookerModel` / `this.explore`)
    m_mod = re.search(r"this\.lookerModel\s*=\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))", source)
    m_exp = re.search(r"this\.explore\s*=\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))", source)
    default_model = (m_mod.group(1) or consts.get(m_mod.group(2) or "", "")) if m_mod else ""
    default_explore = (m_exp.group(1) or consts.get(m_exp.group(2) or "", "")) if m_exp else ""
    if default_model and default_explore:
        counts[(default_model, default_explore)] = counts.get((default_model, default_explore), 0) + 2

    # 2. Opening tags with `looker-model` and/or `explore`
    for m in re.finditer(r"<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>", source):
        tag_txt = m.group(0)
        if "looker-model" not in tag_txt and "explore=" not in tag_txt:
            continue
        mm = re.search(r"""looker-model\s*=\s*(?:"([^"]*)"|'([^']*)'|(\$\{[^}]+\}))""", tag_txt)
        me = re.search(r"""\bexplore\s*=\s*(?:"([^"]*)"|'([^']*)'|(\$\{[^}]+\}))""", tag_txt)
        mod = _resolve((mm.group(1) or mm.group(2) or mm.group(3)) if mm else "") or default_model
        exp = _resolve((me.group(1) or me.group(2) or me.group(3)) if me else "") or default_explore
        if mod and exp:
            counts[(mod, exp)] = counts.get((mod, exp), 0) + 1

    # 3. Custom `runQuery({ model: ..., view/explore: ... })` calls
    for m in re.finditer(
        r"model\s*:\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))[\s\S]{0,160}?(?:view|explore)\s*:\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))",
        source,
    ):
        mod = m.group(1) or consts.get(m.group(2) or "", "")
        exp = m.group(3) or consts.get(m.group(4) or "", "")
        if mod and exp:
            counts[(mod, exp)] = counts.get((mod, exp), 0) + 1

    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0][0], kv[0][1]))
    return [
        {"model": mod, "explore": exp, "count": cnt, "isPrimary": idx == 0}
        for idx, ((mod, exp), cnt) in enumerate(ordered)
    ]


def build_looker_explore_url(
    instance_url: str,
    model: str,
    explore: str,
    fields: list[str] | None = None,
    *,
    filters: dict[str, Any] | None = None,
    sorts: list[str] | None = None,
    pivots: list[str] | None = None,
    limit: str | int = "500",
) -> str:
    """Build a native Looker 'Explore from here' deep link carrying the exact
    LookML model, explore, fields, filters, sorts, pivots, and row limit.
    """
    base = str(instance_url or "").strip().rstrip("/")
    mod = str(model or "").strip()
    exp = str(explore or "").strip()
    if not (base and mod and exp):
        return ""
    f_list = [str(f).strip() for f in (fields or []) if str(f).strip()]
    params: list[tuple[str, str]] = []
    if f_list:
        params.append(("fields", ",".join(f_list)))
    if pivots:
        p_list = [str(p).strip() for p in pivots if str(p).strip()]
        if p_list:
            params.append(("pivots", ",".join(p_list)))
    if isinstance(filters, dict):
        for fk, fv in filters.items():
            fk_s = str(fk or "").strip()
            fv_s = str(fv if fv is not None else "").strip()
            if fk_s and fv_s:
                params.append((f"f[{fk_s}]", fv_s))
    if sorts:
        s_list = [str(s).strip() for s in sorts if str(s).strip()]
        if s_list:
            params.append(("sorts", ",".join(s_list)))
    if limit is not None and str(limit).strip():
        params.append(("limit", str(limit).strip()))
    params.append(("toggle", "dat,pik,vis"))
    qm = urllib.parse.quote(mod, safe="")
    qe = urllib.parse.quote(exp, safe="")
    return f"{base}/explore/{qm}/{qe}?{urllib.parse.urlencode(params)}"


def _extract_static_filters_from_snippet(snippet: str) -> dict[str, str]:
    """Extract literal key/value filter pairs from `filters: { 'view.field': 'val' }` blocks."""
    out: dict[str, str] = {}
    m = re.search(r"\bfilters\s*:\s*\{([^{}]*)\}", snippet)
    if not m:
        return out
    body = m.group(1)
    for kv in re.finditer(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]\s*:\s*['"]([^'"]+)['"]""", body):
        out[kv.group(1)] = kv.group(2)
    return out


def extract_app_queries(source: str, instance_url: str = "") -> list[dict[str, Any]]:
    """Extract every governed LookML query across an app (both declarative tiles
    and imperative `runQuery(...)` calls) with Looker 'Explore from here' deep links.
    """
    page_sources = detect_page_sources(source)
    default_model = page_sources[0]["model"] if page_sources else ""
    default_explore = page_sources[0]["explore"] if page_sources else ""
    consts: dict[str, str] = {}
    for cm in re.finditer(r"\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['\"]([a-zA-Z0-9_.-]+)['\"]", source):
        consts[cm.group(1)] = cm.group(2)

    tiles = scan_source_tiles(source)
    queries: list[dict[str, Any]] = []
    seen_sigs: set[tuple[str, str, tuple[str, ...]]] = set()

    for t in tiles:
        mod = t.get("model") or default_model
        exp = t.get("explore") or default_explore
        fields = list(t.get("fields") or [])
        if not fields or not (mod and exp):
            continue
        snippet = source[t["start"] : t["end"]]
        filters = _extract_static_filters_from_snippet(snippet)
        sorts = list(t.get("sorts") or [])
        limit = str(t.get("limit") or "500")
        pivots: list[str] = []
        m_piv = re.search(r"pivots\s*:\s*\[([\s\S]*?)\]", snippet)
        if m_piv:
            pivots = re.findall(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", m_piv.group(1))

        tag = t.get("tag") or "tile"
        q_kind = (
            "KPI" if tag == "app-kpi" else
            "Table" if tag == "app-grid" else
            f"Chart ({t.get('type') or 'column'})" if tag == "app-chart" else
            "Custom Visual"
        )
        tid = t.get("id") or f"tile-{t['index']}"
        seen_sigs.add((mod, exp, tuple(sorted(fields))))
        queries.append(
            {
                "queryKey": f"tile:{tid}",
                "tileId": tid,
                "tileIndex": t["index"],
                "title": t.get("title") or tid,
                "tag": tag,
                "kind": q_kind,
                "sourceKind": "tile",
                "model": mod,
                "explore": exp,
                "fields": fields,
                "filters": filters,
                "sorts": sorts,
                "pivots": pivots,
                "limit": limit,
                "exploreUrl": build_looker_explore_url(
                    instance_url,
                    mod,
                    exp,
                    fields,
                    filters=filters,
                    sorts=sorts,
                    pivots=pivots,
                    limit=limit,
                ),
            }
        )

    # Also capture imperative `runQuery({ ... })` blocks (custom interactive visuals / bespoke apps)
    for idx_imp, m in enumerate(re.finditer(r"runQuery\s*\(\s*\{([\s\S]{10,900}?)\}\s*\)", source)):
        blk = m.group(1)
        mm = re.search(r"\bmodel\s*:\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*)|this\.([a-zA-Z0-9_]+))", blk)
        me = re.search(r"\b(?:view|explore)\s*:\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*)|this\.([a-zA-Z0-9_]+))", blk)
        mod = (
            (mm.group(1) or consts.get(mm.group(2) or "", "") or (default_model if mm.group(3) else ""))
            if mm else default_model
        ) or default_model
        exp = (
            (me.group(1) or consts.get(me.group(2) or "", "") or (default_explore if me.group(3) else ""))
            if me else default_explore
        ) or default_explore
        m_f = re.search(r"fields\s*:\s*\[([\s\S]*?)\]", blk)
        if not m_f:
            continue
        fields = list(dict.fromkeys(re.findall(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", m_f.group(1))))
        if not fields or not (mod and exp):
            continue
        sig = (mod, exp, tuple(sorted(fields)))
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)
        sorts: list[str] = []
        m_s = re.search(r"sorts\s*:\s*\[([\s\S]*?)\]", blk)
        if m_s:
            sorts = re.findall(r"""['"]([^'"]+)['"]""", m_s.group(1))
        m_l = re.search(r"""limit\s*:\s*['"]?(\d+)['"]?""", blk)
        limit = m_l.group(1) if m_l else "500"
        filters = _extract_static_filters_from_snippet(blk)
        label_hint = fields[-1].split(".")[-1].replace("_", " ").title()
        queries.append(
            {
                "queryKey": f"script:{idx_imp}",
                "tileId": "",
                "tileIndex": None,
                "title": f"App Query · {label_hint}",
                "tag": "custom",
                "kind": "Custom Query",
                "sourceKind": "script",
                "model": mod,
                "explore": exp,
                "fields": fields,
                "filters": filters,
                "sorts": sorts,
                "pivots": [],
                "limit": limit,
                "exploreUrl": build_looker_explore_url(
                    instance_url,
                    mod,
                    exp,
                    fields,
                    filters=filters,
                    sorts=sorts,
                    limit=limit,
                ),
            }
        )

    return queries


def build_data_tile_snippet(
    *,
    model: str,
    explore: str,
    viz_type: str,
    dimensions: list[str],
    measures: list[str],
    title: str = "",
    color: str = "",
    same_as_page_primary: bool = True,
    limit: str = "20",
) -> tuple[str, int, int]:
    """Generate a clean, tile-sandbox-safe Looker Data App widget snippet."""
    dims = [str(d).strip() for d in (dimensions or []) if str(d).strip()]
    meas = [str(m).strip() for m in (measures or []) if str(m).strip()]
    fields = dims + meas
    if not fields:
        raise ValueError("Select at least one LookML dimension or measure.")

    vtype = str(viz_type or "column").strip().lower()
    safe_title = (title or (meas[0].split(".")[-1] if meas else fields[0].split(".")[-1]).replace("_", " ").title()).replace('"', "&quot;")
    color_attr = f'\n            color="{color}"' if color else ""
    filter_attr = "\n            .filters=${this.getEffectiveFilters()}" if same_as_page_primary else ""
    sorts = [f"{meas[0]} desc"] if meas else [f"{dims[0]} asc"]

    if vtype == "kpi":
        if len(dims) >= 1 and len(meas) >= 1:
            q_fields = [dims[0], meas[0]]
            snippet = f"""<app-kpi
            looker-model="{model}"
            explore="{explore}"
            label="{safe_title}"
            sparkline
            sparkline-agg="sum"{color_attr}
            .query=${{{{ fields: {json.dumps(q_fields)}, sorts: {json.dumps([f"{dims[0]} desc"])}, limit: "12" }}}}{filter_attr}>
          </app-kpi>"""
            return snippet, 24, 20
        single_field = meas[0] if meas else dims[0]
        snippet = f"""<app-kpi
            looker-model="{model}"
            explore="{explore}"
            label="{safe_title}"
            query-field="{single_field}"{color_attr}{filter_attr}>
          </app-kpi>"""
        return snippet, 24, 14

    if vtype == "grid":
        snippet = f"""<app-grid
            looker-model="{model}"
            explore="{explore}"
            title="{safe_title}"
            height="100%"
            show-row-count
            .query=${{{{ fields: {json.dumps(fields)}, sorts: {json.dumps(sorts)}, limit: "{limit or '50'}" }}}}{filter_attr}>
          </app-grid>"""
        return snippet, 96, 40

    # Full Looker standard chart suite (`column`, `bar`, `line`, `spline`, `area`, `areaspline`,
    # `pie`, `donut`, `scatter`, `solidgauge`, `gauge`, `funnel`, `treemap`, `pyramid`)
    is_cat = vtype in ("column", "bar", "donut", "pie", "treemap", "funnel", "pyramid")
    cf_attr = "\n            cross-filter" if (is_cat and same_as_page_primary) else ""
    if vtype in ("line", "spline", "area", "areaspline") and dims:
        sorts = [f"{dims[0]} asc"]
    extra_opts = ""
    if vtype == "pie":
        extra_opts = "\n            .options=${{ plotOptions: { pie: { innerSize: '0%' } } }}"
    if vtype in ("solidgauge", "gauge"):
        def_w, def_h = 32, 30
        q_fields = [meas[0]] if meas else [fields[0]]
        snippet = f"""<app-chart
            looker-model="{model}"
            explore="{explore}"
            type="{vtype}"
            title="{safe_title}"
            height="100%"{color_attr}
            .query=${{{{ fields: {json.dumps(q_fields)}, limit: "1" }}}}{filter_attr}>
          </app-chart>"""
        return snippet, def_w, def_h
    if vtype == "scatter":
        lim = limit or "120"
    else:
        lim = limit or "20"
    snippet = f"""<app-chart
            looker-model="{model}"
            explore="{explore}"
            type="{vtype}"
            title="{safe_title}"
            height="100%"{color_attr}{cf_attr}{extra_opts}
            .query=${{{{ fields: {json.dumps(fields)}, sorts: {json.dumps(sorts)}, limit: "{lim}" }}}}{filter_attr}>
          </app-chart>"""
    return snippet, 48, 36


def append_fields_to_tile(
    source: str,
    selector: dict[str, Any] | str,
    add_fields: list[str],
) -> tuple[str, dict[str, Any]]:
    """Append one or more LookML fields directly into an existing tile's `.query` fields array."""
    clean_add = [str(f).strip() for f in (add_fields or []) if str(f).strip()]
    if not clean_add:
        raise ValueError("Select at least one field to add.")

    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")

    open_tag = source[sp["start"] : sp["open_end"] + 1]
    m_fields = re.search(r"(fields\s*:\s*\[)([\s\S]*?)(\])", open_tag)
    if not m_fields:
        raise ValueError(
            f"Tile '{sp['title']}' does not have an inline `fields: [...]` query array. Add a new Data Tile or ask the Gemini Agent to edit this tile."
        )

    existing = re.findall(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", m_fields.group(2))
    merged = list(existing)
    added_now: list[str] = []
    for f in clean_add:
        if f not in merged:
            merged.append(f)
            added_now.append(f)

    if not added_now:
        return source, {"tile": sp["title"], "added": [], "fields": merged}

    formatted = ", ".join(f"'{f}'" for f in merged)
    new_open = open_tag[: m_fields.start()] + f"{m_fields.group(1)}{formatted}{m_fields.group(3)}" + open_tag[m_fields.end() :]
    new_src = source[: sp["start"]] + new_open + source[sp["open_end"] + 1 :]
    return new_src, {"tile": sp["title"], "added": added_now, "fields": merged}


def has_grid_layout(source: str) -> bool:
    """True when the app uses native `.da-grid` + `cell="x y w h"` positioning
    (including brand-new blank Grid Canvas apps before the first tile is added).
    """
    return bool(
        re.search(r'\bcell\s*=\s*["\']\s*\d+\s+\d+\s+\d+\s+\d+\s*["\']', source)
        or re.search(r'<div\b[^>]*class\s*=\s*["\'][^"\']*\bda-grid\b(?![-_])', source)
    )


def normalize_imported_bundle(bundle_js: str, dashboard_id: str | None = None, instance_url: str | None = None) -> str:
    """Convert a Looker `inline_extension/<uuid>/bundle.js` payload back into clean
    local editable `app.js` source that passes `verify-app.py` and republishes cleanly.
    """
    code = bundle_js.replace("\r\n", "\n")

    # Strip publish-injected window.__lookerDataAppMeta line (publish-data-app.py re-adds it)
    code = re.sub(r"^\s*window\.__lookerDataAppMeta\s*=\s*Object\.assign\([^\n]+\n?", "", code, flags=re.MULTILINE)

    # Rewrite hosted gstatic runtime imports back to local /runtime/data-app.js
    code = re.sub(
        r"""(['"])https?://[^'"]+/data-app\.js\1""",
        "'/runtime/data-app.js'",
        code,
    )
    code = re.sub(
        r"""(['"])https?://[^'"]+/lit\.mjs\1""",
        "'/runtime/lit.mjs'",
        code,
    )

    # Ensure @toolkit-version and @looker-dashboard-id exist in top JSDoc comment
    tk_ver = get_toolkit_version()
    meta = parse_app_header(code)
    header_match = re.match(r"\s*/\*\*([\s\S]*?)\*/", code)
    additions: list[str] = []
    if "toolkit-version" not in meta:
        additions.append(f" * @toolkit-version       {tk_ver}")
    if dashboard_id and "looker-dashboard-id" not in meta:
        additions.append(f" * @looker-dashboard-id   {dashboard_id}")
    if instance_url and "looker-instance" not in meta:
        additions.append(f" * @looker-instance       {instance_url}")

    if additions:
        if header_match:
            end_pos = header_match.end() - 2  # right before */
            code = code[:end_pos] + "\n".join(additions) + "\n " + code[end_pos:]
        else:
            block = "/**\n * @title Imported Data App\n" + "\n".join(additions) + "\n */\n"
            code = block + code

    return code


# ---------------------------------------------------------------------------
# HTML / Lit Tag Span Finder (handles nested tags and `${...}` expressions)
# ---------------------------------------------------------------------------

_WIDGET_TAGS = ("app-kpi", "app-chart", "app-grid")


def _find_tag_end(src: str, start_idx: int) -> int:
    """Find the closing `>` of an HTML opening tag starting at `start_idx`,
    safely skipping quoted strings and `${...}` Lit template expressions.
    """
    n = len(src)
    i = start_idx + 1
    in_quote: str | None = None
    brace_depth = 0
    while i < n:
        ch = src[i]
        if in_quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'", "`"):
            in_quote = ch
            i += 1
            continue
        if ch == "$" and i + 1 < n and src[i + 1] == "{":
            brace_depth += 1
            i += 2
            continue
        if brace_depth > 0:
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth -= 1
            i += 1
            continue
        if ch == ">":
            return i
        i += 1
    return -1


def _find_matching_close(src: str, tag: str, open_end_idx: int) -> int:
    """Given the index of `>` closing `<tag ...>`, return the end index (exclusive)
    of the matching `</tag>`. Returns `open_end_idx + 1` if self-closing `/>`.
    """
    if open_end_idx > 0 and src[open_end_idx - 1] == "/":
        return open_end_idx + 1

    open_pat = re.compile(rf"<{re.escape(tag)}(?=[\s/>])", re.IGNORECASE)
    close_pat = re.compile(rf"</{re.escape(tag)}\s*>", re.IGNORECASE)
    depth = 1
    pos = open_end_idx + 1
    n = len(src)
    while pos < n and depth > 0:
        next_open = open_pat.search(src, pos)
        next_close = close_pat.search(src, pos)
        if not next_close:
            return -1
        if next_open and next_open.start() < next_close.start():
            end_gt = _find_tag_end(src, next_open.start())
            if end_gt == -1:
                return -1
            if src[end_gt - 1] != "/":
                depth += 1
            pos = end_gt + 1
        else:
            depth -= 1
            if depth == 0:
                return next_close.end()
            pos = next_close.end()
    return -1


def _parse_static_attrs(open_tag: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for m in re.finditer(r"""\b([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')""", open_tag):
        attrs[m.group(1)] = m.group(2) if m.group(2) is not None else (m.group(3) or "")
    return attrs


def scan_source_tiles(source: str) -> list[dict[str, Any]]:
    """Scan an `app.js` file for selectable tiles:
      1. Any element with an explicit `cell="x y w h"` attribute (Grid Mode)
      2. Standard Data App widgets (`<app-kpi>`, `<app-chart>`, `<app-grid>`)
         that are not already nested inside a `[cell]` tile wrapper.
    Returns ordered list of spans with start/end indices and parsed metadata
    including resolved LookML `model`, `explore`, and `fields`.
    """
    spans: list[dict[str, Any]] = []

    # Resolve file-level string constants & default class lookerModel / explore
    consts: dict[str, str] = {}
    for cm in re.finditer(r"\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['\"]([a-zA-Z0-9_.-]+)['\"]", source):
        consts[cm.group(1)] = cm.group(2)
    m_dmod = re.search(r"this\.lookerModel\s*=\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))", source)
    m_dexp = re.search(r"this\.explore\s*=\s*(?:['\"]([^'\"]+)['\"]|([A-Za-z_][A-Za-z0-9_]*))", source)
    default_model = (m_dmod.group(1) or consts.get(m_dmod.group(2) or "", "")) if m_dmod else ""
    default_explore = (m_dexp.group(1) or consts.get(m_dexp.group(2) or "", "")) if m_dexp else ""

    def _resolve_val(raw: str | None) -> str:
        if not raw:
            return ""
        s = raw.strip()
        if s.startswith("${") and s.endswith("}"):
            expr = s[2:-1].strip()
            if expr == "this.lookerModel":
                return default_model
            if expr == "this.explore":
                return default_explore
            return consts.get(expr, "")
        return s.strip("'\"")

    # Pass 1: find all elements carrying `cell="x y w h"`
    cell_pat = re.compile(r"<([a-zA-Z][a-zA-Z0-9-]*)")
    idx = 0
    covered: list[tuple[int, int]] = []
    for m in cell_pat.finditer(source):
        tag = m.group(1).lower()
        start = m.start()
        if any(a <= start < b for a, b in covered):
            continue
        open_end = _find_tag_end(source, start)
        if open_end == -1:
            continue
        open_tag = source[start : open_end + 1]
        attrs = _parse_static_attrs(open_tag)
        cell_val = attrs.get("cell", "").strip()
        is_cell = bool(re.match(r"^\d+\s+\d+\s+\d+\s+\d+$", cell_val))
        is_widget = tag in _WIDGET_TAGS

        if not (is_cell or is_widget):
            continue

        close_end = _find_matching_close(source, tag, open_end)
        if close_end == -1:
            continue

        inner_snippet = source[start:close_end]
        # If this is a wrapper div with `cell`, peek at inner widget for title/type
        title = attrs.get("title") or attrs.get("label") or ""
        if not title:
            m_t = re.search(r'\b(?:title|label)\s*=\s*["\']([^"\']+)["\']', inner_snippet)
            if m_t:
                title = m_t.group(1)
            else:
                m_h = re.search(r"<h[1-4][^>]*>([^<${]+)</h[1-4]>", inner_snippet)
                if m_h:
                    title = m_h.group(1).strip()

        # Extract per-tile LookML model, explore, and fields
        mm = re.search(r"""looker-model\s*=\s*(?:"([^"]*)"|'([^']*)'|(\$\{[^}]+\}))""", inner_snippet)
        me = re.search(r"""\bexplore\s*=\s*(?:"([^"]*)"|'([^']*)'|(\$\{[^}]+\}))""", inner_snippet)
        tile_model = (
            _resolve_val((mm.group(1) or mm.group(2) or mm.group(3)) if mm else "")
            or attrs.get("data-model", "")
            or default_model
        )
        tile_explore = (
            _resolve_val((me.group(1) or me.group(2) or me.group(3)) if me else "")
            or attrs.get("data-explore", "")
            or default_explore
        )
        tile_fields: list[str] = []
        for fa in ("query-field", "dim-field", "metric-field"):
            fv = attrs.get(fa)
            if fv and "." in fv and fv not in tile_fields:
                tile_fields.append(fv)
        m_qf = re.search(r"fields\s*:\s*\[([\s\S]*?)\]", inner_snippet)
        if m_qf:
            for fmatch in re.findall(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", m_qf.group(1)):
                if fmatch not in tile_fields:
                    tile_fields.append(fmatch)
        m_lim = re.search(r"""limit\s*:\s*['"]?(\d+)['"]?""", inner_snippet)
        tile_limit = m_lim.group(1) if m_lim else "20"
        tile_sorts: list[str] = []
        m_srts = re.search(r"sorts\s*:\s*\[([\s\S]*?)\]", inner_snippet)
        if m_srts:
            tile_sorts = re.findall(r"""['"]([^'"]+)['"]""", m_srts.group(1))

        # Parse saved format JSON (with graceful fallback to color / style / shape)
        tile_format: dict[str, Any] = {}
        raw_fmt = attrs.get("data-format", "").replace("&quot;", '"')
        if raw_fmt:
            try:
                parsed_fmt = json.loads(raw_fmt)
                if isinstance(parsed_fmt, dict):
                    tile_format = parsed_fmt
            except Exception:
                pass
        if not tile_format.get("primaryColor") and attrs.get("color"):
            tile_format["primaryColor"] = attrs.get("color")
        if not tile_format.get("shape"):
            tile_format["shape"] = attrs.get("data-shape", "card")

        is_empty_chart = bool(attrs.get("data-empty-chart"))
        chart_type = (
            attrs.get("data-empty-chart")
            or attrs.get("type")
            or ("kpi" if tag == "app-kpi" else ("grid" if tag == "app-grid" else "column"))
        )

        tile_id = attrs.get("id") or attrs.get("data-copilot-id") or ""
        cell_nums = [int(x) for x in cell_val.split()] if is_cell else None

        spans.append(
            {
                "index": idx,
                "tag": tag,
                "id": tile_id,
                "title": title or attrs.get("data-chart-label") or f"{tag} #{idx + 1}",
                "cell": cell_nums,
                "cell_str": cell_val if is_cell else None,
                "color": attrs.get("color", "") or tile_format.get("primaryColor", ""),
                "shape": attrs.get("data-shape", "card"),
                "type": chart_type,
                "isEmptyChart": is_empty_chart,
                "model": tile_model,
                "explore": tile_explore,
                "fields": tile_fields,
                "limit": tile_limit,
                "sorts": tile_sorts,
                "format": tile_format,
                "start": start,
                "open_end": open_end,
                "end": close_end,
                "attrs": attrs,
            }
        )
        covered.append((start, close_end))
        idx += 1

    return spans


def _match_tile_span(spans: list[dict[str, Any]], selector: dict[str, Any] | str) -> dict[str, Any] | None:
    """Resolve a tile selector (id, title, tag+index, or numeric index) to a span."""
    if not spans:
        return None
    if isinstance(selector, str):
        selector = {"id": selector, "title": selector}

    raw_id = str(selector.get("id") or selector.get("tile_id") or "").strip()
    raw_title = str(selector.get("title") or "").strip().lower()
    raw_index = selector.get("index")
    raw_tag = str(selector.get("tag") or "").strip().lower()

    # 1. Exact id match
    if raw_id:
        for sp in spans:
            if sp["id"] and sp["id"] == raw_id:
                return sp
        # Support synthetic ids like "tile-0" or "app-kpi-1"
        m_syn = re.match(r"^tile-(\d+)$", raw_id)
        if m_syn:
            i = int(m_syn.group(1))
            if 0 <= i < len(spans):
                return spans[i]

    # 2. Exact title match (optionally scoped by tag)
    if raw_title:
        for sp in spans:
            if sp["title"].lower() == raw_title and (not raw_tag or sp["tag"] == raw_tag):
                return sp
        for sp in spans:
            if raw_title in sp["title"].lower() and (not raw_tag or sp["tag"] == raw_tag):
                return sp

    # 3. Direct numeric index
    if isinstance(raw_index, int) and 0 <= raw_index < len(spans):
        return spans[raw_index]

    return None


def _upsert_attr(open_tag: str, attr_name: str, attr_value: str) -> str:
    safe_val = str(attr_value).replace('"', "&quot;")
    pat = re.compile(rf'(\b{re.escape(attr_name)}\s*=\s*)(?:"[^"]*"|\'[^\']*\')')
    if pat.search(open_tag):
        return pat.sub(rf'\g<1>"{safe_val}"', open_tag, count=1)
    # Insert right after `<tag`
    m = re.match(r"^<([a-zA-Z][a-zA-Z0-9-]*)", open_tag)
    if not m:
        return open_tag
    pos = m.end()
    return open_tag[:pos] + f' {attr_name}="{safe_val}"' + open_tag[pos:]


def _rects_overlap(a: list[int], b: list[int]) -> bool:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    return (ax < bx + bw) and (ax + aw > bx) and (ay < by + bh) and (ay + ah > by)


def _resolve_grid_collisions(source: str, anchor_index: int) -> tuple[str, list[dict[str, Any]]]:
    """Push down any tiles overlapping the anchor tile inside the SAME `.da-grid`
    container (cascading top-to-bottom), so multi-tab apps with one `.da-grid` per
    tab never collide across tabs or bury tiles inside a tab!
    """
    spans = scan_source_tiles(source)
    all_grid = [s for s in spans if s["cell"] is not None]
    anchor_span = next((s for s in all_grid if s["index"] == anchor_index), None)
    if not anchor_span or len(all_grid) < 2:
        return source, [
            {"index": s["index"], "id": s["id"] or f"tile-{s['index']}", "title": s["title"], "cell": s["cell"]}
            for s in all_grid
        ]

    # Group strictly by enclosing `.da-grid` start position so Tab 1 never collides with Tab 2
    def _grid_group(pos: int) -> int:
        m = list(re.finditer(r'class\s*=\s*["\'][^"\']*\bda-grid\b', source[:pos]))
        return m[-1].start() if m else -1

    anchor_group = _grid_group(anchor_span["start"])
    grid_items = [s for s in all_grid if _grid_group(s["start"]) == anchor_group]
    if len(grid_items) < 2:
        return source, [
            {"index": s["index"], "id": s["id"] or f"tile-{s['index']}", "title": s["title"], "cell": s["cell"]}
            for s in grid_items
        ]

    cells: dict[int, list[int]] = {s["index"]: list(s["cell"]) for s in grid_items}
    changed_indices: set[int] = set()

    for _pass in range(len(grid_items) * 3):
        moved_any = False
        ordered = sorted(
            grid_items,
            key=lambda s: (cells[s["index"]][1], cells[s["index"]][0], 0 if s["index"] == anchor_index else 1),
        )
        for i in range(len(ordered)):
            for j in range(i + 1, len(ordered)):
                idx_a = ordered[i]["index"]
                idx_b = ordered[j]["index"]
                ca = cells[idx_a]
                cb = cells[idx_b]
                if not _rects_overlap(ca, cb):
                    continue
                if idx_b == anchor_index:
                    ca[1] = cb[1] + cb[3]
                    changed_indices.add(idx_a)
                else:
                    cb[1] = ca[1] + ca[3]
                    changed_indices.add(idx_b)
                moved_any = True
        if not moved_any:
            break

    if changed_indices:
        new_src = source
        for s in sorted(grid_items, key=lambda item: item["start"], reverse=True):
            if s["index"] not in changed_indices:
                continue
            cx, cy, cw, ch = cells[s["index"]]
            open_tag = new_src[s["start"] : s["open_end"] + 1]
            new_open = _upsert_attr(open_tag, "cell", f"{cx} {cy} {cw} {ch}")
            new_src = new_src[: s["start"]] + new_open + new_src[s["open_end"] + 1 :]
        source = new_src

    all_cells = [
        {
            "index": s["index"],
            "id": s["id"] or f"tile-{s['index']}",
            "title": s["title"],
            "cell": cells[s["index"]],
        }
        for s in grid_items
    ]
    return source, all_cells


def _extract_z_index(style_str: str) -> int:
    m = re.search(r"\bz-index\s*:\s*(-?\d+)", style_str or "", re.IGNORECASE)
    return int(m.group(1)) if m else 0


def _upsert_style_props(open_tag: str, existing_style: str, updates: dict[str, str | None]) -> str:
    style = existing_style or ""
    for prop, val in updates.items():
        style = re.sub(rf"(?:^|;)\s*{re.escape(prop)}\s*:[^;]*;?", ";", style, flags=re.IGNORECASE)
        if val is not None:
            style = f"{style.rstrip('; ')}; {prop}: {val};"
    cleaned = re.sub(r";\s*;+", "; ", style).strip(" ;")
    if cleaned:
        return _upsert_attr(open_tag, "style", cleaned + ";")
    return re.sub(r"""\s+style\s*=\s*(?:"[^"]*"|'[^']*')""", "", open_tag)


def _max_grid_z(spans: list[dict[str, Any]]) -> int:
    mx = 1
    for s in spans:
        z = _extract_z_index(s["attrs"].get("style", ""))
        if z > mx:
            mx = z
    return mx


def update_tile_cell(
    source: str,
    selector: dict[str, Any] | str,
    x: int,
    y: int,
    w: int,
    h: int,
    *,
    allow_overlap: bool = False,
) -> tuple[str, dict[str, Any]]:
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")
    cx = max(0, min(92, int(round(x))))
    cy = max(0, int(round(y)))
    cw = max(8, min(96 - cx, int(round(w))))
    ch = max(8, int(round(h)))
    cell_str = f"{cx} {cy} {cw} {ch}"

    open_tag = source[sp["start"] : sp["open_end"] + 1]
    new_open = _upsert_attr(open_tag, "cell", cell_str)

    if allow_overlap:
        # Check if this new box overlaps any sibling tile; if so, lift it cleanly above!
        overlaps_other = any(
            s["index"] != sp["index"] and s["cell"] is not None and _rects_overlap([cx, cy, cw, ch], s["cell"])
            for s in spans
        )
        cur_z = _extract_z_index(sp["attrs"].get("style", ""))
        new_z = (_max_grid_z(spans) + 1) if overlaps_other else (cur_z if cur_z > 0 else None)
        if new_z is not None:
            new_open = _upsert_style_props(
                new_open,
                sp["attrs"].get("style", ""),
                {"position": "relative", "z-index": str(new_z)},
            )
        new_src = source[: sp["start"]] + new_open + source[sp["open_end"] + 1 :]
        tid = sp["id"] or f"tile-{sp['index']}"
        cell_item: dict[str, Any] = {
            "index": sp["index"],
            "id": tid,
            "title": sp["title"],
            "cell": [cx, cy, cw, ch],
        }
        if new_z is not None:
            cell_item["zIndex"] = new_z
        return new_src, {
            "tile": sp["title"],
            "id": tid,
            "index": sp["index"],
            "cell": [cx, cy, cw, ch],
            "cell_str": cell_str,
            "zIndex": new_z,
            "allowOverlap": True,
            "livePatch": {"kind": "apply_cells", "cells": [cell_item]},
        }

    new_src = source[: sp["start"]] + new_open + source[sp["open_end"] + 1 :]
    new_src, all_cells = _resolve_grid_collisions(new_src, sp["index"])
    return new_src, {
        "tile": sp["title"],
        "id": sp["id"] or f"tile-{sp['index']}",
        "index": sp["index"],
        "cell": [cx, cy, cw, ch],
        "cell_str": cell_str,
        "allCells": all_cells,
        "livePatch": {"kind": "apply_cells", "cells": all_cells},
    }


def update_tile_layer(source: str, selector: dict[str, Any] | str, direction: str = "front") -> tuple[str, dict[str, Any]]:
    """Adjust tile stacking order (`z-index`) for overlapped grid tiles."""
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")
    cur_z = _extract_z_index(sp["attrs"].get("style", ""))
    max_z = _max_grid_z(spans)
    d = str(direction or "front").lower()
    if d == "front":
        new_z = max_z + 1
    elif d == "forward":
        new_z = max(2, cur_z + 1)
    elif d == "backward":
        new_z = max(1, cur_z - 1)
    else:  # "back"
        new_z = 1

    open_tag = source[sp["start"] : sp["open_end"] + 1]
    new_open = _upsert_style_props(
        open_tag,
        sp["attrs"].get("style", ""),
        {"position": "relative", "z-index": str(new_z)},
    )
    new_src = source[: sp["start"]] + new_open + source[sp["open_end"] + 1 :]
    tid = sp["id"] or f"tile-{sp['index']}"
    return new_src, {
        "tile": sp["title"],
        "id": tid,
        "zIndex": new_z,
        "livePatch": {"kind": "patch_layer", "id": tid, "index": sp["index"], "zIndex": new_z},
    }


_FORMAT_SYSTEM_CSS = """
/* Copilot Granular Tile Format System v3 */
[data-format][style*="--cp-card-bg"] {
  background: var(--cp-card-bg) !important;
  background-color: var(--cp-card-bg) !important;
}
[data-format][style*="--cp-card-bg"] > .da-kpi-wrap,
[data-format][style*="--cp-card-bg"] > .da-chart-card,
[data-format][style*="--cp-card-bg"] > .da-grid-card,
[data-format][style*="--cp-card-bg"] > .kpi-card {
  background: var(--cp-card-bg) !important;
}
[data-format][style*="--cp-card-border"] {
  border-color: var(--cp-card-border) !important;
}
[data-format][style*="--cp-spark-line"] .kpi-sparkline-line,
[data-format][style*="--cp-spark-line"] svg path.kpi-sparkline-line {
  stroke: var(--cp-spark-line) !important;
}
[data-format][style*="--cp-spark-line"] .kpi-sparkline-dot {
  background: var(--cp-spark-line) !important;
}
[data-format][style*="--cp-spark-fill"] .kpi-sparkline linearGradient stop,
[data-format][style*="--cp-spark-fill"] svg linearGradient stop {
  stop-color: var(--cp-spark-fill) !important;
}
[data-format][style*="--cp-kpi-value"] .kpi-value,
[data-format][style*="--cp-kpi-value"] .kpi-value-text {
  color: var(--cp-kpi-value) !important;
}
[data-format][style*="--cp-kpi-label"] .kpi-label {
  color: var(--cp-kpi-label) !important;
}
[data-format][style*="--cp-kpi-sub"] .kpi-subtitle {
  color: var(--cp-kpi-sub) !important;
}
[data-format][style*="--cp-kpi-delta"] .kpi-change,
[data-format][style*="--cp-kpi-delta"] .kpi-delta {
  color: var(--cp-kpi-delta) !important;
}
[data-format][style*="--cp-kpi-delta-bg"] .kpi-change,
[data-format][style*="--cp-kpi-delta-bg"] .kpi-delta {
  background: var(--cp-kpi-delta-bg) !important;
  border-color: transparent !important;
}
[data-format][style*="--cp-kpi-icon"] .kpi-icon {
  color: var(--cp-kpi-icon) !important;
  background: color-mix(in srgb, var(--cp-kpi-icon) 14%, transparent) !important;
}
[data-format][style*="--cp-title-color"] .da-chart-title,
[data-format][style*="--cp-title-color"] .chart-title,
[data-format][style*="--cp-title-color"] .da-grid-title,
[data-format][style*="--cp-title-color"] h1,
[data-format][style*="--cp-title-color"] h2,
[data-format][style*="--cp-title-color"] h3,
[data-format][style*="--cp-title-color"] h4 {
  color: var(--cp-title-color) !important;
}
[data-format][style*="--cp-tbl-hdr-bg"] .ag-header,
[data-format][style*="--cp-tbl-hdr-bg"] .ag-header-viewport,
[data-format][style*="--cp-tbl-hdr-bg"] .ag-header-row,
[data-format][style*="--cp-tbl-hdr-bg"] .ag-header-cell,
[data-format][style*="--cp-tbl-hdr-bg"] thead th {
  background: var(--cp-tbl-hdr-bg) !important;
  background-color: var(--cp-tbl-hdr-bg) !important;
  --ag-header-background-color: var(--cp-tbl-hdr-bg) !important;
}
[data-format][style*="--cp-tbl-hdr-bg"] .ag-theme-quartz,
[data-format][style*="--cp-tbl-hdr-bg"] .ag-theme-quartz-dark {
  --ag-row-hover-color: var(--cp-tbl-row-hover, rgba(15, 23, 42, 0.045)) !important;
}
[data-format][style*="--cp-tbl-row-hover"] .ag-theme-quartz,
[data-format][style*="--cp-tbl-row-hover"] .ag-theme-quartz-dark {
  --ag-row-hover-color: var(--cp-tbl-row-hover) !important;
}
[data-format][style*="--cp-tbl-row-hover"] .ag-row-hover,
[data-format][style*="--cp-tbl-row-hover"] tbody tr:hover {
  background-color: var(--cp-tbl-row-hover) !important;
}
[data-format][style*="--cp-tbl-hdr-text"] .ag-header,
[data-format][style*="--cp-tbl-hdr-text"] .ag-header-cell,
[data-format][style*="--cp-tbl-hdr-text"] .ag-header-cell-text,
[data-format][style*="--cp-tbl-hdr-text"] .ag-header-cell-label,
[data-format][style*="--cp-tbl-hdr-text"] .ag-header-icon,
[data-format][style*="--cp-tbl-hdr-text"] thead th {
  color: var(--cp-tbl-hdr-text) !important;
  --ag-header-foreground-color: var(--cp-tbl-hdr-text) !important;
}
[data-format][style*="--cp-tbl-row-bg"] .ag-root-wrapper,
[data-format][style*="--cp-tbl-row-bg"] .ag-body-viewport,
[data-format][style*="--cp-tbl-row-bg"] .ag-center-cols-viewport,
[data-format][style*="--cp-tbl-row-bg"] .ag-row-even,
[data-format][style*="--cp-tbl-row-bg"] tbody tr {
  background-color: var(--cp-tbl-row-bg) !important;
  --ag-background-color: var(--cp-tbl-row-bg) !important;
}
[data-format][style*="--cp-tbl-alt-bg"] .ag-row-odd,
[data-format][style*="--cp-tbl-alt-bg"] tbody tr:nth-child(even) {
  background-color: var(--cp-tbl-alt-bg) !important;
  --ag-odd-row-background-color: var(--cp-tbl-alt-bg) !important;
}
[data-format][style*="--cp-tbl-row-text"] .ag-cell,
[data-format][style*="--cp-tbl-row-text"] .ag-row,
[data-format][style*="--cp-tbl-row-text"] tbody td {
  color: var(--cp-tbl-row-text) !important;
  --ag-foreground-color: var(--cp-tbl-row-text) !important;
}
[data-format][style*="--cp-tbl-row-border"] .ag-row,
[data-format][style*="--cp-tbl-row-border"] .ag-cell,
[data-format][style*="--cp-tbl-row-border"] .ag-header,
[data-format][style*="--cp-tbl-row-border"] td,
[data-format][style*="--cp-tbl-row-border"] th {
  border-color: var(--cp-tbl-row-border) !important;
  --ag-row-border-color: var(--cp-tbl-row-border) !important;
  --da-grid-divider-color: var(--cp-tbl-row-border) !important;
}
/* Copilot Granular Tile Format System END */
"""


def _inject_css_into_main_app(source: str, marker: str, css_block: str) -> str:
    """Inject CSS cleanly inside the main `extends DataApp` class's `<style>` block
    (never inside an earlier helper Shadow-DOM `LitElement` class).
    """
    m_cls = re.search(r"\bextends\s+DataApp\b", source)
    search_start = m_cls.start() if m_cls else 0
    if marker in source[search_start:]:
        return source
    tail = source[search_start:]
    m_st = re.search(r"</style>", tail, re.IGNORECASE)
    if m_st:
        pos = search_start + m_st.start()
        return source[:pos] + "\n" + css_block + "\n        " + source[pos:]
    m_ret = re.search(r"return\s+html`\s*", tail)
    if m_ret:
        pos = search_start + m_ret.end()
        return source[:pos] + f"\n        <style>{css_block}</style>\n" + source[pos:]
    return source


def _ensure_shape_morph_css(source: str) -> str:
    """Inject the tiny Copilot Tile Shape Morph CSS once into the main DataApp `<style>` block."""
    return _inject_css_into_main_app(source, "Copilot Tile Shape Morph System", _SHAPE_MORPH_CSS)


def _ensure_format_system_css(source: str) -> str:
    """Inject Copilot's Granular Tile Format CSS rules once into the main DataApp `<style>` block."""
    return _inject_css_into_main_app(source, "Copilot Granular Tile Format System v3", _FORMAT_SYSTEM_CSS)


_SAFE_CSS_SEL_RE = re.compile(r"^[a-zA-Z0-9_\-.\s#>+~:()\[\]='\"*]+$")
_SAFE_CSS_VAL_RE = re.compile(r"^[#a-zA-Z0-9(),.%\s\-]+$")


def _sync_custom_element_overrides_css(source: str) -> str:
    """Regenerate the managed `/* CP_ELEMENT_OVERRIDES_START */ ... /* CP_ELEMENT_OVERRIDES_END */`
    CSS block from all tiles' `data-format.customOverrides` so individual picked elements
    (including bespoke agent-built HTML/SVG visuals) persist cleanly and undo cleanly.
    """
    spans = scan_source_tiles(source)
    light_rules: list[str] = []
    shadow_by_tag: dict[str, list[str]] = {}

    for sp in spans:
        tid = sp.get("id") or ""
        fmt = sp.get("format") or {}
        ovs = fmt.get("customOverrides") or []
        if not isinstance(ovs, list) or not ovs:
            continue
        for ov in ovs:
            if not isinstance(ov, dict):
                continue
            sel = str(ov.get("selector") or "").strip()
            if not sel or len(sel) > 160 or not _SAFE_CSS_SEL_RE.match(sel) or "{" in sel or "}" in sel:
                continue
            decls: list[str] = []
            for key, css_prop in (
                ("color", "color"),
                ("backgroundColor", "background-color"),
                ("borderColor", "border-color"),
                ("fill", "fill"),
                ("stroke", "stroke"),
            ):
                val = str(ov.get(key) or "").strip()
                if val and _SAFE_CSS_VAL_RE.match(val):
                    decls.append(f"{css_prop}: {val} !important;")
            if not decls:
                continue
            decl_str = " ".join(decls)
            if ov.get("inShadow"):
                shadow_by_tag.setdefault(sp["tag"], []).append(f"{sel} {{ {decl_str} }}")
            elif tid:
                light_rules.append(f"#{tid} {sel} {{ {decl_str} }}")

    # Replace or inject managed light-DOM block in main DataApp <style>
    out = re.sub(
        r"\s*/\*\s*CP_ELEMENT_OVERRIDES_START\s*\*/[\s\S]*?/\*\s*CP_ELEMENT_OVERRIDES_END\s*\*/\s*",
        "\n",
        source,
    )
    if light_rules:
        block = (
            "/* CP_ELEMENT_OVERRIDES_START */\n"
            + "\n".join(light_rules)
            + "\n/* CP_ELEMENT_OVERRIDES_END */"
        )
        out = _inject_css_into_main_app(out, "CP_ELEMENT_OVERRIDES_START", block)

    # Also sync Shadow-DOM overrides into custom element `<style>` blocks when present
    out = re.sub(
        r"\s*/\*\s*CP_SHADOW_OVERRIDES_START:[a-z0-9-]+\s*\*/[\s\S]*?/\*\s*CP_SHADOW_OVERRIDES_END:[a-z0-9-]+\s*\*/\s*",
        "\n",
        out,
    )
    for tag, rules in shadow_by_tag.items():
        m_def = re.search(rf"customElements\.define\(\s*['\"]{re.escape(tag)}['\"]\s*,\s*(\w+)\s*\)", out)
        if not m_def:
            continue
        cls_name = m_def.group(1)
        m_cls = re.search(rf"class\s+{re.escape(cls_name)}\b", out)
        if not m_cls:
            continue
        m_st = re.search(r"</style>", out[m_cls.start() : m_def.start()], re.IGNORECASE)
        if m_st:
            pos = m_cls.start() + m_st.start()
            sblock = (
                f"\n/* CP_SHADOW_OVERRIDES_START:{tag} */\n"
                + "\n".join(rules)
                + f"\n/* CP_SHADOW_OVERRIDES_END:{tag} */\n        "
            )
            out = out[:pos] + sblock + out[pos:]
    return out


def update_tile_shape(
    source: str,
    selector: dict[str, Any] | str,
    *,
    shape: str | None = None,
    radius_px: int | None = None,
) -> tuple[str, dict[str, Any]]:
    """Smoothly morph a tile's shape (`card`, `sharp`, `soft`, `pill`, `arch`,
    `organic`, `bevel`) or custom corner radius (`radius_px`) with title-safe padding.
    """
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")

    shape_key = str(shape or "").strip().lower()
    if radius_px is not None and not shape_key:
        r_clamped = max(0, min(96, int(round(radius_px))))
        shape_key = "pill" if r_clamped >= 90 else ("sharp" if r_clamped <= 3 else "custom")
        br = "999px" if r_clamped >= 90 else f"{r_clamped}px"
        cp = TILE_SHAPES["card"]["clipPath"]
    else:
        spec = TILE_SHAPES.get(shape_key, TILE_SHAPES["card"])
        if shape_key not in TILE_SHAPES:
            shape_key = "card"
        br = spec["borderRadius"]
        cp = spec["clipPath"]

    open_tag = source[sp["start"] : sp["open_end"] + 1]
    new_open = _upsert_attr(open_tag, "data-shape", shape_key)
    new_open = _upsert_style_props(
        new_open,
        sp["attrs"].get("style", ""),
        {
            "border-radius": br,
            "clip-path": cp,
            "overflow": "hidden",
        },
    )
    new_src = source[: sp["start"]] + new_open + source[sp["open_end"] + 1 :]
    new_src = _ensure_shape_morph_css(new_src)
    tid = sp["id"] or f"tile-{sp['index']}"
    return new_src, {
        "tile": sp["title"],
        "id": tid,
        "shape": shape_key,
        "borderRadius": br,
        "clipPath": cp,
        "livePatch": {
            "kind": "patch_shape",
            "id": tid,
            "index": sp["index"],
            "shape": shape_key,
            "borderRadius": br,
            "clipPath": cp,
        },
    }


_EMPTY_CHART_CSS = """
/* Copilot Empty Chart Drop Placeholder */
.cp-empty-chart {
  height: 100%;
  min-height: 180px;
  border-radius: 14px;
  border: 2px dashed #cbd5e1;
  background: var(--app-card-bg, #ffffff);
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease;
}
.cp-empty-chart:hover {
  border-color: #1a73e8;
  box-shadow: 0 6px 20px rgba(26, 115, 232, 0.08);
}
.cp-ec-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 20px 18px;
  gap: 8px;
  max-width: 320px;
}
.cp-ec-badge {
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: #1a73e8;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  padding: 2px 9px;
  border-radius: 999px;
}
.cp-ec-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--app-title, #0f172a);
}
.cp-ec-sub {
  font-size: 12px;
  line-height: 1.45;
  color: var(--app-muted, #64748b);
}
.cp-ec-suggest-btn {
  margin-top: 4px;
  height: 30px;
  padding: 0 13px;
  border-radius: 999px;
  border: 1px solid #bfdbfe;
  background: #eff6ff;
  color: #1a73e8;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background 140ms ease, border-color 140ms ease;
}
.cp-ec-suggest-btn:hover {
  background: #dbeafe;
  border-color: #1a73e8;
}
"""

_CHART_TYPE_META: dict[str, tuple[str, int, int]] = {
    "column": ("Column Chart", 48, 36),
    "bar": ("Bar Chart", 48, 36),
    "line": ("Line Chart", 48, 36),
    "areaspline": ("Area Chart", 48, 36),
    "pie": ("Pie Chart", 40, 34),
    "donut": ("Donut Chart", 40, 34),
    "scatter": ("Scatter Plot", 48, 36),
    "kpi": ("Single Value KPI", 24, 18),
    "solidgauge": ("Gauge Chart", 32, 30),
    "funnel": ("Funnel Chart", 44, 34),
    "treemap": ("Treemap", 48, 36),
    "pyramid": ("Pyramid Chart", 44, 34),
    "grid": ("Data Table", 96, 40),
}


def _ensure_empty_chart_css(source: str) -> str:
    return _inject_css_into_main_app(source, "Copilot Empty Chart Drop Placeholder", _EMPTY_CHART_CSS)


def insert_empty_chart_into_source(
    source: str,
    viz_type: str = "column",
    *,
    title: str = "",
    model: str = "",
    explore: str = "",
    target_x: int | None = None,
    target_y: int | None = None,
    target_tab: str = "",
    allow_overlap: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Drop a live, empty Chart Placeholder tile onto the canvas (at drop coordinates)
    so the user can drag-and-drop LookML fields into it or click '✦ Suggest Data with Gemini'.
    """
    vtype = str(viz_type or "column").strip().lower()
    label, def_w, def_h = _CHART_TYPE_META.get(vtype, ("Chart", 48, 36))
    safe_title = (title or label).replace('"', "&quot;")

    working_src = _ensure_empty_chart_css(source)
    spans = scan_source_tiles(working_src)
    existing_ids = {s["id"] for s in spans if s["id"]}
    n = 1
    new_id = f"empty-{slugify(vtype, 'chart')}-{n}"
    while new_id in existing_ids:
        n += 1
        new_id = f"empty-{slugify(vtype, 'chart')}-{n}"

    if has_grid_layout(working_src):
        grid_bounds = _find_grid_container(working_src, target_tab=target_tab)
        if grid_bounds is not None:
            working_src = _strip_empty_canvas_placeholder(working_src, bounds=grid_bounds)
            grid_bounds = _find_grid_container(working_src, target_tab=target_tab)
            spans = scan_source_tiles(working_src)

        if grid_bounds is not None:
            g_start, g_end = grid_bounds
            tab_spans = [sp for sp in spans if sp["start"] >= g_start and sp["end"] <= g_end]
        else:
            tab_spans = spans

        max_y = 0
        for sp in tab_spans:
            if sp["cell"]:
                max_y = max(max_y, sp["cell"][1] + sp["cell"][3])

        snap_step = 1 if allow_overlap else 4
        if target_x is not None and target_y is not None:
            px = max(0, min(96 - def_w, int(round(int(target_x) / snap_step) * snap_step)))
            py = max(0, int(target_y))
        else:
            px, py = 0, max_y

        style_extra = ""
        if allow_overlap:
            new_z = _max_grid_z(tab_spans) + 1
            style_extra = f' style="position: relative; z-index: {new_z};"'

        snippet = f"""<div
            class="da-tile cp-empty-chart"
            id="{new_id}"
            title="{safe_title}"
            data-empty-chart="{vtype}"
            data-chart-label="{safe_title}"
            data-model="{model}"
            data-explore="{explore}"
            cell="{px} {py} {def_w} {def_h}"{style_extra}>
            <div class="cp-ec-card">
              <div class="cp-ec-badge">{label}</div>
              <div class="cp-ec-title">{safe_title}</div>
              <div class="cp-ec-sub">Drag &amp; drop LookML fields onto this chart, or let Gemini pick fields for you.</div>
              <button
                type="button"
                class="cp-ec-suggest-btn"
                data-cp-suggest-chart="{new_id}"
                data-cp-chart-type="{vtype}">✦ Suggest Data with Gemini</button>
            </div>
          </div>"""

        if tab_spans:
            ins_pos = tab_spans[-1]["end"]
            new_src = working_src[:ins_pos] + "\n\n          " + snippet + working_src[ins_pos:]
        elif grid_bounds is not None:
            ins_pos = grid_bounds[0]
            new_src = working_src[:ins_pos] + "\n          " + snippet + working_src[ins_pos:]
        else:
            raise ValueError("Could not find a grid container on this canvas.")

        if not allow_overlap:
            after_spans = scan_source_tiles(new_src)
            new_sp = next((s for s in after_spans if s["id"] == new_id), None)
            if new_sp:
                new_src, _ = _resolve_grid_collisions(new_src, new_sp["index"])
        return new_src, {"id": new_id, "title": safe_title, "vizType": vtype, "cell": [px, py, def_w, def_h], "tab": target_tab}

    # Fallback for High-Fidelity apps
    snippet = f"""<div
          class="da-tile cp-empty-chart"
          id="{new_id}"
          title="{safe_title}"
          data-empty-chart="{vtype}"
          data-chart-label="{safe_title}"
          data-model="{model}"
          data-explore="{explore}">
          <div class="cp-ec-card">
            <div class="cp-ec-badge">{label}</div>
            <div class="cp-ec-title">{safe_title}</div>
            <div class="cp-ec-sub">Drag &amp; drop LookML fields onto this chart, or let Gemini pick fields for you.</div>
            <button
              type="button"
              class="cp-ec-suggest-btn"
              data-cp-suggest-chart="{new_id}"
              data-cp-chart-type="{vtype}">✦ Suggest Data with Gemini</button>
          </div>
        </div>"""
    if spans:
        ins_pos = spans[-1]["end"]
        new_src = working_src[:ins_pos] + "\n\n        " + snippet + working_src[ins_pos:]
        return new_src, {"id": new_id, "title": safe_title, "vizType": vtype, "mode": "fidelity"}
    raise ValueError("Could not find an insertion point on this canvas.")


def _build_hc_options_from_format(fmt: dict[str, Any]) -> dict[str, Any]:
    """Translate Copilot's user-friendly chart format dict into valid Highcharts `.options`."""
    opts: dict[str, Any] = {}
    palette = [c for c in (fmt.get("palette") or []) if isinstance(c, str) and c.strip()]
    primary = str(fmt.get("primaryColor") or "").strip()
    if primary and (not palette or palette[0].lower() != primary.lower()):
        palette = [primary] + [c for c in palette if c.lower() != primary.lower()]
    if palette:
        opts["colors"] = palette

    bg = str(fmt.get("bgColor") or "").strip()
    if bg:
        opts["chart"] = {"backgroundColor": bg, "plotBackgroundColor": bg}

    axis_line = str(fmt.get("axisLineColor") or "").strip()
    grid_line = str(fmt.get("gridLineColor") or "").strip()
    axis_label = str(fmt.get("axisLabelColor") or "").strip()

    x_axis: dict[str, Any] = {}
    y_axis: dict[str, Any] = {}
    if axis_line:
        x_axis["lineColor"] = axis_line
        x_axis["tickColor"] = axis_line
        y_axis["lineColor"] = axis_line
    if grid_line:
        y_axis["gridLineColor"] = grid_line
        x_axis["gridLineColor"] = grid_line
    if axis_label:
        x_axis["labels"] = {"style": {"color": axis_label}}
        x_axis["title"] = {"style": {"color": axis_label}}
        y_axis["labels"] = {"style": {"color": axis_label}}
        y_axis["title"] = {"style": {"color": axis_label}}
    if x_axis:
        opts["xAxis"] = x_axis
    if y_axis:
        opts["yAxis"] = y_axis

    leg_cfg: dict[str, Any] = {}
    if "legendEnabled" in fmt and fmt["legendEnabled"] is not None:
        leg_cfg["enabled"] = bool(fmt["legendEnabled"])
    pos = str(fmt.get("legendPosition") or "").strip().lower()
    if pos == "top":
        leg_cfg.update({"align": "center", "verticalAlign": "top", "layout": "horizontal"})
    elif pos == "bottom":
        leg_cfg.update({"align": "center", "verticalAlign": "bottom", "layout": "horizontal"})
    elif pos == "right":
        leg_cfg.update({"align": "right", "verticalAlign": "middle", "layout": "vertical"})
    elif pos == "left":
        leg_cfg.update({"align": "left", "verticalAlign": "middle", "layout": "vertical"})
    leg_color = str(fmt.get("legendColor") or "").strip()
    if leg_color:
        leg_cfg["itemStyle"] = {"color": leg_color}
    if leg_cfg:
        opts["legend"] = leg_cfg

    dl_cfg: dict[str, Any] = {}
    if "dataLabelsEnabled" in fmt and fmt["dataLabelsEnabled"] is not None:
        dl_cfg["enabled"] = bool(fmt["dataLabelsEnabled"])
    dl_color = str(fmt.get("dataLabelColor") or "").strip()
    if dl_color:
        dl_cfg["style"] = {"color": dl_color, "textOutline": "none"}
    if dl_cfg:
        opts["plotOptions"] = {"series": {"dataLabels": dl_cfg}}

    return opts


def _upsert_options_prop(open_tag: str, hc_opts: dict[str, Any]) -> str:
    """Insert or replace `.options=${...}` cleanly on an `<app-chart>` opening tag."""
    if not hc_opts:
        return open_tag
    opts_js = json.dumps(hc_opts, ensure_ascii=False)
    expr = f".options=${{{opts_js}}}"
    m = re.search(r"\.options\s*=\s*\$\{", open_tag)
    if m:
        # Match balanced braces from the opening `{` of `${`
        brace_start = m.end() - 1
        depth = 0
        i = brace_start
        in_str: str | None = None
        while i < len(open_tag):
            ch = open_tag[i]
            if in_str:
                if ch == "\\":
                    i += 2
                    continue
                if ch == in_str:
                    in_str = None
            else:
                if ch in ("'", '"', "`"):
                    in_str = ch
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        return open_tag[: m.start()] + expr + open_tag[i + 1 :]
            i += 1
    return open_tag[:-1] + f"\n            {expr}>"


def _apply_format_to_open_tag(open_tag: str, sp: dict[str, Any], fmt: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """Apply full granular formatting dict to a tile's opening tag and return `(new_open, live_patch)`."""
    merged_fmt = {**(sp.get("format") or {}), **{k: v for k, v in fmt.items() if v is not None}}
    new_open = open_tag

    # For KPI sparklines, keep `sparklineColor` and `primaryColor` cleanly synchronized
    spark_line = str(merged_fmt.get("sparklineColor") or "").strip()
    primary = str(merged_fmt.get("primaryColor") or "").strip()
    if sp["tag"] == "app-kpi":
        if fmt.get("sparklineColor"):
            primary = spark_line
            merged_fmt["primaryColor"] = spark_line
        elif fmt.get("primaryColor"):
            spark_line = primary
            merged_fmt["sparklineColor"] = primary
        elif spark_line and not primary:
            primary = spark_line
        elif primary and not spark_line:
            spark_line = primary

    effective_color = spark_line if (sp["tag"] == "app-kpi" and spark_line) else primary
    if effective_color and sp["tag"] in ("app-chart", "app-kpi"):
        new_open = _upsert_attr(new_open, "color", effective_color)

    # Shape / radius
    shape_key = str(merged_fmt.get("shape") or "").strip().lower()
    radius_px = merged_fmt.get("radiusPx")
    br: str | None = None
    cp: str | None = None
    if radius_px is not None and str(radius_px) != "":
        r_clamped = max(0, min(96, int(round(float(radius_px)))))
        shape_key = "pill" if r_clamped >= 90 else ("sharp" if r_clamped <= 3 else "custom")
        br = "999px" if r_clamped >= 90 else f"{r_clamped}px"
        cp = TILE_SHAPES["card"]["clipPath"]
        merged_fmt["shape"] = shape_key
    elif shape_key and shape_key in TILE_SHAPES:
        br = TILE_SHAPES[shape_key]["borderRadius"]
        cp = TILE_SHAPES[shape_key]["clipPath"]

    if shape_key:
        new_open = _upsert_attr(new_open, "data-shape", shape_key)

    # Inline CSS variables + granular `--cp-*` overrides for KPI, Chart & Card elements
    style_updates: dict[str, str | None] = {}
    if effective_color:
        style_updates["--app-primary"] = effective_color
        style_updates["--app-chart-1"] = effective_color
    palette = [c for c in (merged_fmt.get("palette") or []) if isinstance(c, str) and c.strip()]
    if sp["tag"] != "app-kpi":
        for idx_c, col in enumerate(palette[:8], start=1):
            style_updates[f"--app-chart-{idx_c}"] = col

    if spark_line:
        style_updates["--cp-spark-line"] = spark_line
    spark_fill = str(merged_fmt.get("sparklineFillColor") or "").strip() or (spark_line if sp["tag"] == "app-kpi" else "")
    if spark_fill:
        style_updates["--cp-spark-fill"] = spark_fill

    val_c = str(merged_fmt.get("valueColor") or "").strip()
    if val_c:
        style_updates["--cp-kpi-value"] = val_c
        style_updates["--app-text"] = val_c
    lbl_c = str(merged_fmt.get("labelColor") or "").strip()
    if lbl_c:
        style_updates["--cp-kpi-label"] = lbl_c
        style_updates["--app-muted"] = lbl_c
    sub_c = str(merged_fmt.get("subtitleColor") or "").strip()
    if sub_c:
        style_updates["--cp-kpi-sub"] = sub_c
    delta_c = str(merged_fmt.get("deltaColor") or "").strip()
    if delta_c:
        style_updates["--cp-kpi-delta"] = delta_c
    delta_bg = str(merged_fmt.get("deltaBgColor") or "").strip()
    if delta_bg:
        style_updates["--cp-kpi-delta-bg"] = delta_bg
    icon_c = str(merged_fmt.get("iconColor") or "").strip()
    if icon_c:
        style_updates["--cp-kpi-icon"] = icon_c

    # Table (<app-grid> / AG Grid & HTML <table>) granular color variables
    hdr_bg = str(merged_fmt.get("headerBgColor") or "").strip()
    if hdr_bg:
        style_updates["--cp-tbl-hdr-bg"] = hdr_bg
        style_updates["--app-header-bg"] = hdr_bg
        style_updates["--ag-header-background-color"] = hdr_bg
    hdr_txt = str(merged_fmt.get("headerTextColor") or "").strip()
    if hdr_txt:
        style_updates["--cp-tbl-hdr-text"] = hdr_txt
        style_updates["--ag-header-foreground-color"] = hdr_txt
    alt_bg = str(merged_fmt.get("altRowBgColor") or "").strip()
    if alt_bg:
        style_updates["--cp-tbl-alt-bg"] = alt_bg
        style_updates["--ag-odd-row-background-color"] = alt_bg
    row_txt = str(merged_fmt.get("rowTextColor") or "").strip()
    if row_txt:
        style_updates["--cp-tbl-row-text"] = row_txt
        style_updates["--ag-foreground-color"] = row_txt
    row_bd = str(merged_fmt.get("rowBorderColor") or "").strip()
    if row_bd:
        style_updates["--cp-tbl-row-border"] = row_bd
        style_updates["--ag-row-border-color"] = row_bd
        style_updates["--da-grid-divider-color"] = row_bd
    row_hov = str(merged_fmt.get("rowHoverColor") or "").strip()
    if row_hov:
        style_updates["--cp-tbl-row-hover"] = row_hov
        style_updates["--ag-row-hover-color"] = row_hov

    bg = str(merged_fmt.get("bgColor") or "").strip()
    if bg:
        style_updates["--app-card-bg"] = bg
        style_updates["--cp-card-bg"] = bg
        style_updates["background-color"] = bg
        if sp["tag"] == "app-grid":
            style_updates["--cp-tbl-row-bg"] = bg
            style_updates["--ag-background-color"] = bg
    border_c = str(merged_fmt.get("borderColor") or "").strip()
    if border_c:
        style_updates["--app-border"] = border_c
        style_updates["--cp-card-border"] = border_c
        style_updates["border-color"] = border_c
        if sp["tag"] == "app-grid":
            style_updates["--ag-border-color"] = border_c
    title_c = str(merged_fmt.get("titleColor") or "").strip()
    if title_c:
        style_updates["--app-title"] = title_c
        style_updates["--cp-title-color"] = title_c
        if not val_c:
            style_updates["--app-text"] = title_c
    axis_lbl = str(merged_fmt.get("axisLabelColor") or "").strip()
    if axis_lbl:
        style_updates["--app-muted"] = axis_lbl
    grid_c = str(merged_fmt.get("gridLineColor") or "").strip()
    if grid_c:
        style_updates["--app-chart-grid"] = grid_c
    if br is not None:
        style_updates["border-radius"] = br
        style_updates["overflow"] = "hidden"
    if cp is not None:
        style_updates["clip-path"] = cp

    existing_style = sp["attrs"].get("style", "")
    if style_updates:
        new_open = _upsert_style_props(new_open, existing_style, style_updates)

    # Persist structured format JSON cleanly as HTML-safe double-quoted attribute
    fmt_json_raw = json.dumps(merged_fmt, ensure_ascii=False)
    fmt_json_attr = fmt_json_raw.replace('"', "&quot;")
    new_open = _upsert_attr(new_open, "data-format", fmt_json_attr)

    # Highcharts `.options` merge for <app-chart>
    hc_opts = _build_hc_options_from_format(merged_fmt)
    if sp["tag"] == "app-chart" and hc_opts:
        new_open = _upsert_options_prop(new_open, hc_opts)

    tid = sp["id"] or f"tile-{sp['index']}"
    patch = {
        "id": tid,
        "index": sp["index"],
        "tag": sp["tag"],
        "format": merged_fmt,
        "dataFormatJson": fmt_json_raw,
        "styleUpdates": style_updates,
        "hcOptions": hc_opts,
        "shape": shape_key or sp.get("shape", "card"),
        "borderRadius": br,
        "clipPath": cp,
        "primaryColor": effective_color,
        "sparklineColor": spark_line,
        "sparklineFillColor": spark_fill,
    }
    return new_open, patch


def update_tile_format(
    source: str,
    selector: dict[str, Any] | str | None,
    fmt: dict[str, Any],
    *,
    apply_to_all: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Apply comprehensive formatting (colors, hex palette, background, title, axes,
    gridlines, legend, data labels, KPI sparkline/value/label/delta, shape) to a single
    selected tile OR every tile on the page.
    """
    spans = scan_source_tiles(source)
    if not spans:
        raise ValueError("No tiles found on this canvas.")

    if apply_to_all:
        targets = spans
    else:
        sp = _match_tile_span(spans, selector or {})
        if not sp:
            raise ValueError(f"Tile not found for selector: {selector}")
        targets = [sp]

    # Apply from right to left so source offsets stay exact!
    new_src = source
    patches: list[dict[str, Any]] = []
    for sp in sorted(targets, key=lambda x: x["start"], reverse=True):
        open_tag = new_src[sp["start"] : sp["open_end"] + 1]
        new_open, patch = _apply_format_to_open_tag(open_tag, sp, fmt)
        new_src = new_src[: sp["start"]] + new_open + new_src[sp["open_end"] + 1 :]
        patches.append(patch)

    new_src = _ensure_shape_morph_css(new_src)
    new_src = _ensure_format_system_css(new_src)
    new_src = _sync_custom_element_overrides_css(new_src)
    patches.reverse()
    return new_src, {
        "updatedCount": len(patches),
        "applyToAll": apply_to_all,
        "livePatch": {"kind": "patch_format", "items": patches},
    }


def update_tile_data_config(
    source: str,
    selector: dict[str, Any] | str,
    *,
    model: str | None = None,
    explore: str | None = None,
    viz_type: str | None = None,
    dimensions: list[str] | None = None,
    measures: list[str] | None = None,
    title: str | None = None,
    limit: str | None = None,
    sort_field: str | None = None,
    sort_dir: str = "desc",
) -> tuple[str, dict[str, Any]]:
    """Looker Studio-style chart data setup editor:
      - Change chart type (including across `<app-chart>`, `<app-kpi>`, `<app-grid>`, or empty chart)
      - Set/reorder/remove X-axis dimensions & Y-axis measures
      - Update model, explore, title, sort, and row limit
      - Automatically promotes an Empty Chart Placeholder into a live widget in place
        while preserving `id`, `cell`, `data-shape`, `data-format`, and `style`!
    """
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")

    cur_model = str(model if model is not None else sp.get("model") or "").strip()
    cur_explore = str(explore if explore is not None else sp.get("explore") or "").strip()
    cur_vtype = str(viz_type if viz_type is not None else sp.get("type") or "column").strip().lower()
    cur_title = str(title if title is not None else sp.get("title") or "").strip()
    cur_limit = str(limit if limit is not None else sp.get("limit") or "20").strip() or "20"
    cur_color = str(sp.get("color") or (sp.get("format") or {}).get("primaryColor") or "").strip()

    dims = [str(d).strip() for d in (dimensions if dimensions is not None else []) if str(d).strip()]
    meas = [str(m).strip() for m in (measures if measures is not None else []) if str(m).strip()]
    if dimensions is None and measures is None:
        all_fields = list(sp.get("fields") or [])
    else:
        all_fields = dims + [m for m in meas if m not in dims]

    # Case 1: Empty Chart Tile with still 0 fields -> update chart type / title / model / explore in place
    if sp.get("isEmptyChart") and not all_fields:
        label, _, _ = _CHART_TYPE_META.get(cur_vtype, ("Chart", 48, 36))
        new_title = cur_title if (title is not None and title.strip()) else label
        safe_title = new_title.replace('"', "&quot;")
        tid = sp["id"] or f"empty-{cur_vtype}-{sp['index'] + 1}"
        cell_attr = f'\n            cell="{sp["cell_str"]}"' if sp.get("cell_str") else ""
        style_attr = f'\n            style="{sp["attrs"]["style"]}"' if sp["attrs"].get("style") else ""
        shape_attr = f'\n            data-shape="{sp["attrs"]["data-shape"]}"' if sp["attrs"].get("data-shape") else ""
        fmt_attr = f'\n            data-format="{sp["attrs"]["data-format"]}"' if sp["attrs"].get("data-format") else ""
        replacement = f"""<div
            class="da-tile cp-empty-chart"
            id="{tid}"
            title="{safe_title}"
            data-empty-chart="{cur_vtype}"
            data-chart-label="{safe_title}"
            data-model="{cur_model}"
            data-explore="{cur_explore}"{cell_attr}{shape_attr}{fmt_attr}{style_attr}>
            <div class="cp-ec-card">
              <div class="cp-ec-badge">{label}</div>
              <div class="cp-ec-title">{safe_title}</div>
              <div class="cp-ec-sub">Drag &amp; drop LookML fields onto this chart, or let Gemini pick fields for you.</div>
              <button
                type="button"
                class="cp-ec-suggest-btn"
                data-cp-suggest-chart="{tid}"
                data-cp-chart-type="{cur_vtype}">✦ Suggest Data with Gemini</button>
            </div>
          </div>"""
        new_src = source[: sp["start"]] + replacement + source[sp["end"] :]
        return new_src, {"id": tid, "title": new_title, "vizType": cur_vtype, "promoted": False}

    # Case 2: Build or rebuild the live Looker widget (promotes empty charts cleanly in place!)
    if not all_fields:
        raise ValueError("Add at least one dimension or measure to this chart.")
    if not cur_model or not cur_explore:
        raise ValueError("Select a LookML model and explore for this chart.")

    # Infer default dims/meas split if caller passed only raw fields
    if dimensions is None and measures is None:
        if len(all_fields) >= 2:
            dims, meas = [all_fields[0]], all_fields[1:]
        else:
            dims, meas = [], all_fields

    # Avoid generic placeholder title when promoting an empty chart
    default_titles = {lbl for lbl, _, _ in _CHART_TYPE_META.values()}
    effective_title = cur_title
    if sp.get("isEmptyChart") and (not effective_title or effective_title in default_titles):
        effective_title = (meas[0] if meas else all_fields[0]).split(".")[-1].replace("_", " ").title()

    sources = detect_page_sources(source)
    same_primary = bool(sources and sources[0]["model"] == cur_model and sources[0]["explore"] == cur_explore)

    snippet, _, _ = build_data_tile_snippet(
        model=cur_model,
        explore=cur_explore,
        viz_type=cur_vtype,
        dimensions=dims,
        measures=meas,
        title=effective_title,
        color=cur_color,
        same_as_page_primary=same_primary,
        limit=cur_limit,
    )

    # Apply explicit sort override if supplied
    if sort_field:
        s_str = f"{sort_field} {'asc' if str(sort_dir).lower() == 'asc' else 'desc'}"
        if re.search(r"sorts\s*:\s*\[[^\]]*\]", snippet):
            snippet = re.sub(r"sorts\s*:\s*\[[^\]]*\]", f"sorts: {json.dumps([s_str])}", snippet, count=1)

    # Preserve exact id, cell, shape, format, style & Highcharts options from the original tile!
    tid = sp["id"] or f"tile-{slugify(effective_title or cur_vtype)}-{sp['index'] + 1}"
    open_end = _find_tag_end(snippet, 0)
    if open_end != -1:
        new_open = snippet[: open_end + 1]
        new_open = _upsert_attr(new_open, "id", tid)
        if sp.get("cell_str"):
            new_open = _upsert_attr(new_open, "cell", sp["cell_str"])
        if sp["attrs"].get("data-shape"):
            new_open = _upsert_attr(new_open, "data-shape", sp["attrs"]["data-shape"])
        if sp["attrs"].get("data-format"):
            new_open = _upsert_attr(new_open, "data-format", sp["attrs"]["data-format"])
        if sp["attrs"].get("style"):
            new_open = _upsert_attr(new_open, "style", sp["attrs"]["style"])
        # Re-apply Highcharts options from saved format if this is an <app-chart>
        if snippet.lstrip().startswith("<app-chart") and sp.get("format"):
            hc_opts = _build_hc_options_from_format(sp["format"])
            if hc_opts:
                new_open = _upsert_options_prop(new_open, hc_opts)
        snippet = new_open + snippet[open_end + 1 :]

    new_src = source[: sp["start"]] + snippet + source[sp["end"] :]
    return new_src, {
        "id": tid,
        "title": effective_title,
        "vizType": cur_vtype,
        "model": cur_model,
        "explore": cur_explore,
        "fields": all_fields,
        "promoted": bool(sp.get("isEmptyChart")),
    }


def drop_field_on_tile(
    source: str,
    selector: dict[str, Any] | str,
    *,
    field: str,
    kind: str,
    model: str = "",
    explore: str = "",
    known_dims: list[str] | None = None,
    known_measures: list[str] | None = None,
) -> tuple[str, dict[str, Any]]:
    """Handle dragging & dropping a LookML dimension or measure chip directly onto
    either an Empty Chart Tile or an existing chart/KPI/table tile on the canvas.
    """
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")

    clean_field = str(field or "").strip()
    if not clean_field:
        raise ValueError("Missing field name.")
    is_dim = str(kind or "").lower().startswith("dim")

    dim_set = set(known_dims or [])
    meas_set = set(known_measures or [])

    # Keep existing compatible fields if model/explore match (or empty chart has none yet)
    same_source = (
        not sp.get("isEmptyChart")
        and (not model or not sp.get("model") or sp["model"] == model)
        and (not explore or not sp.get("explore") or sp["explore"] == explore)
    )
    existing_fields = list(sp.get("fields") or []) if same_source else []

    dims: list[str] = []
    meas: list[str] = []
    for f in existing_fields:
        if f in dim_set:
            dims.append(f)
        elif f in meas_set:
            meas.append(f)
        elif not dims and len(existing_fields) > 1:
            dims.append(f)
        else:
            meas.append(f)

    if is_dim:
        if clean_field not in dims:
            dims.append(clean_field)
        meas = [m for m in meas if m != clean_field]
    else:
        if clean_field not in meas:
            meas.append(clean_field)
        dims = [d for d in dims if d != clean_field]

    return update_tile_data_config(
        source,
        selector,
        model=model or sp.get("model") or "",
        explore=explore or sp.get("explore") or "",
        viz_type=sp.get("type") or "column",
        dimensions=dims,
        measures=meas,
    )


def update_tile_props(
    source: str,
    selector: dict[str, Any] | str,
    title: str | None = None,
    color: str | None = None,
    chart_type: str | None = None,
) -> tuple[str, dict[str, Any]]:
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")

    open_tag = source[sp["start"] : sp["open_end"] + 1]
    changed: dict[str, Any] = {
        "tile": sp["title"],
        "id": sp["id"] or f"tile-{sp['index']}",
        "index": sp["index"],
    }

    if title is not None:
        attr_key = "label" if sp["tag"] == "app-kpi" else "title"
        open_tag = _upsert_attr(open_tag, attr_key, title)
        changed["title"] = title

    if color is not None:
        if sp["tag"] in ("app-kpi", "app-chart"):
            open_tag = _upsert_attr(open_tag, "color", color)
        existing_style = sp["attrs"].get("style", "")
        cleaned = re.sub(r"(?:--app-primary|--app-chart-1)\s*:[^;]+;?", "", existing_style).strip()
        new_style = f"{cleaned}; --app-primary: {color}; --app-chart-1: {color};".lstrip("; ")
        open_tag = _upsert_attr(open_tag, "style", new_style)
        changed["color"] = color

    if chart_type is not None and sp["tag"] == "app-chart":
        open_tag = _upsert_attr(open_tag, "type", chart_type)
        changed["type"] = chart_type

    new_src = source[: sp["start"]] + open_tag + source[sp["open_end"] + 1 :]
    changed["livePatch"] = {
        "kind": "patch_props",
        "id": changed["id"],
        "index": sp["index"],
        "tag": sp["tag"],
        "title": title,
        "color": color,
        "chartType": chart_type,
    }
    return new_src, changed


def delete_tile_in_source(source: str, selector: dict[str, Any] | str) -> tuple[str, dict[str, Any]]:
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found for selector: {selector}")
    start = sp["start"]
    end = sp["end"]
    line_start = source.rfind("\n", 0, start)
    if line_start != -1 and source[line_start + 1 : start].strip() == "":
        start = line_start + 1
    if end < len(source) and source[end : end + 1] == "\n":
        end += 1
    new_src = source[:start] + source[end:]
    # Clean up empty <section class="da-grid-1"></section> wrappers left behind after deleting added tiles
    new_src = re.sub(r'\n?\s*<section\s+class="da-grid-1">\s*</section>\s*', "\n", new_src)
    tid = sp["id"] or f"tile-{sp['index']}"
    return new_src, {
        "deleted": sp["title"],
        "id": tid,
        "tag": sp["tag"],
        "livePatch": {"kind": "remove_tile", "id": tid, "index": sp["index"]},
    }


def swap_tiles_in_source(
    source: str,
    from_selector: dict[str, Any] | str,
    to_selector: dict[str, Any] | str,
) -> tuple[str, dict[str, Any]]:
    """Swap two tiles in source order (High-Fidelity Mode drag-to-reorder) OR swap
    their `cell` coordinates if both tiles live on a `.da-grid`!
    """
    spans = scan_source_tiles(source)
    a = _match_tile_span(spans, from_selector)
    b = _match_tile_span(spans, to_selector)
    if not a or not b:
        raise ValueError(f"Could not find both tiles to swap ({from_selector} <-> {to_selector}).")
    if a["start"] == b["start"]:
        return source, {"swapped": False}

    aid = a["id"] or f"tile-{a['index']}"
    bid = b["id"] or f"tile-{b['index']}"

    if a["cell_str"] and b["cell_str"]:
        first, second = (a, b) if a["start"] < b["start"] else (b, a)
        cell_first, cell_second = first["cell_str"], second["cell_str"]
        open_first = _upsert_attr(source[first["start"] : first["open_end"] + 1], "cell", cell_second)
        open_second = _upsert_attr(source[second["start"] : second["open_end"] + 1], "cell", cell_first)
        new_src = (
            source[: first["start"]]
            + open_first
            + source[first["open_end"] + 1 : second["start"]]
            + open_second
            + source[second["open_end"] + 1 :]
        )
        all_cells = [
            {"index": a["index"], "id": aid, "title": a["title"], "cell": b["cell"]},
            {"index": b["index"], "id": bid, "title": b["title"], "cell": a["cell"]},
        ]
        return new_src, {
            "swapped": [a["title"], b["title"]],
            "mode": "cell",
            "livePatch": {"kind": "apply_cells", "cells": all_cells},
        }

    first, second = (a, b) if a["start"] < b["start"] else (b, a)
    blk_first = source[first["start"] : first["end"]]
    blk_second = source[second["start"] : second["end"]]
    new_src = (
        source[: first["start"]]
        + blk_second
        + source[first["end"] : second["start"]]
        + blk_first
        + source[second["end"] :]
    )
    return new_src, {
        "swapped": [a["title"], b["title"]],
        "mode": "source-order",
        "livePatch": {
            "kind": "swap_dom",
            "fromId": aid,
            "fromIndex": a["index"],
            "toId": bid,
            "toIndex": b["index"],
        },
    }


def cut_tile_in_source(
    source: str,
    selector: dict[str, Any] | str,
    source_slug: str = "",
) -> tuple[str, dict[str, Any]]:
    """Extract a tile's full markup into portable clipboard data AND delete it
    from `source` in one undoable step (with 0ms live DOM removal).
    """
    spans = scan_source_tiles(source)
    sp = _match_tile_span(spans, selector)
    if not sp:
        raise ValueError(f"Tile not found to cut: {selector}")
    cut_data = {
        "snippet": source[sp["start"] : sp["end"]],
        "tag": sp["tag"],
        "title": sp["title"],
        "id": sp["id"] or f"tile-{sp['index']}",
        "cell": sp["cell"],
        "sourceSlug": source_slug,
        "wasCut": True,
    }
    new_src, del_info = delete_tile_in_source(source, selector)
    return new_src, {
        "cut": sp["title"],
        "id": cut_data["id"],
        "cutData": cut_data,
        "livePatch": del_info.get("livePatch"),
    }


_EMPTY_CANVAS_RE = re.compile(
    r"\s*<!--\s*CP_EMPTY_CANVAS_START(?::[a-zA-Z0-9_-]+)?\s*-->[\s\S]*?<!--\s*CP_EMPTY_CANVAS_END(?::[a-zA-Z0-9_-]+)?\s*-->\s*",
    re.MULTILINE,
)
_BLANK_GUIDE_DIV_RE = re.compile(
    r'\s*<div\b[^>]*class\s*=\s*["\'][^"\']*\bcp-blank-guide\b[^"\']*["\'][^>]*>[\s\S]*?</div>\s*',
    re.MULTILINE,
)


def _strip_empty_canvas_placeholder(source: str, bounds: tuple[int, int] | None = None) -> str:
    """Remove blank-canvas guide markup either globally (single-grid apps) or strictly
    inside `(start, end)` bounds of a specific tab's `.da-grid` container.
    """
    if bounds is None:
        out = _EMPTY_CANVAS_RE.sub("\n", source)
        return _BLANK_GUIDE_DIV_RE.sub("\n", out)
    a, b = bounds
    inner = _EMPTY_CANVAS_RE.sub("\n", source[a:b])
    inner = _BLANK_GUIDE_DIV_RE.sub("\n", inner)
    return source[:a] + inner + source[b:]


def _find_grid_container(source: str, target_tab: str = "") -> tuple[int, int] | None:
    """Return `(open_end_pos, close_start_pos)` for the `.da-grid` container matching
    `target_tab` (by `data-tab="..."`), or the first `.da-grid` if none matches.
    """
    matches = list(re.finditer(r'<div\b[^>]*class\s*=\s*["\'][^"\']*\bda-grid\b(?![-_])[^"\']*["\'][^>]*>', source))
    if not matches:
        return None
    picked = matches[0]
    if target_tab:
        t_clean = target_tab.strip().lower()
        for m in matches:
            tag = m.group(0)
            mt = re.search(r"""data-tab\s*=\s*(?:"([^"]*)"|'([^']*)')""", tag)
            val = (mt.group(1) if mt and mt.group(1) is not None else (mt.group(2) if mt else "")).strip().lower()
            if val and val == t_clean:
                picked = m
                break
    open_end = picked.end()
    close_end = _find_matching_close(source, "div", open_end)
    if close_end == -1:
        return (open_end, len(source))
    return (open_end, max(open_end, close_end - len("</div>")))


def _find_grid_insert_pos(source: str, target_tab: str = "") -> int | None:
    """Return character index right after the matching `<div class="...da-grid...">` open tag."""
    bounds = _find_grid_container(source, target_tab=target_tab)
    return bounds[0] if bounds else None


def duplicate_tile_in_source(
    target_source: str,
    source_app_source: str,
    selector: dict[str, Any] | str,
    *,
    target_x: int | None = None,
    target_y: int | None = None,
    cursor_col: float | None = None,
    after_selector: dict[str, Any] | str | None = None,
    allow_overlap: bool = False,
    clipboard_data: dict[str, Any] | None = None,
    same_app_override: bool | None = None,
) -> tuple[str, dict[str, Any]]:
    """Copy or cut-paste a tile from `source_app_source` (or `clipboard_data`) and paste
    it into `target_source` at the mouse cursor's `(target_x, target_y)` grid cell
    (resolving collisions in Snap mode, or layering on top in Overlap mode)
    or right after `after_selector` in Fidelity Mode.
    """
    was_cut = False
    if clipboard_data and str(clipboard_data.get("snippet") or "").strip():
        raw_block = str(clipboard_data["snippet"])
        sp = {
            "tag": str(clipboard_data.get("tag") or "app-chart"),
            "title": str(clipboard_data.get("title") or "Tile"),
            "id": str(clipboard_data.get("id") or ""),
            "cell": clipboard_data.get("cell"),
            "attrs": {},
        }
        was_cut = bool(clipboard_data.get("wasCut"))
        same_app = bool(same_app_override) if same_app_override is not None else False
    else:
        src_spans = scan_source_tiles(source_app_source)
        sp = _match_tile_span(src_spans, selector)
        if not sp:
            raise ValueError("Copied tile could not be found in source app.")
        raw_block = source_app_source[sp["start"] : sp["end"]]
        same_app = bool(same_app_override) if same_app_override is not None else (target_source == source_app_source)

    working_target = target_source

    if not same_app:
        if sp["tag"] in _WIDGET_TAGS:
            raw_block = _sanitize_widget_snippet(raw_block)
        # If pasting a self-contained `<tpl-*>` custom element across apps, inject its class if needed
        if sp["tag"].startswith("tpl-") and f"'{sp['tag']}'" not in working_target and f'"{sp["tag"]}"' not in working_target:
            matched_tpl = next((t for t in list_templates() if t.get("elementTag") == sp["tag"] and t.get("elementCode")), None)
            if matched_tpl:
                working_target = _ensure_lit_element_import(working_target)
                m_cls = re.search(r"\nexport\s+class\s+\w+\s+extends\s+DataApp\b", working_target)
                if m_cls:
                    working_target = (
                        working_target[: m_cls.start()]
                        + f"\n\n/* === Self-Contained Template Component: {sp['tag']} === */\n"
                        + str(matched_tpl["elementCode"]).strip()
                        + "\n"
                        + working_target[m_cls.start() :]
                    )
        dangling = find_dangling_template_refs(raw_block, working_target)
        if dangling:
            raise ValueError(
                f"Cannot paste '{sp['title']}' into another app directly because it uses host-only symbols ({', '.join(dangling[:4])}). Save it as a Template first."
            )

    # Mint a guaranteed-unique id (keep clean original id on first paste after Cut!)
    tgt_spans = scan_source_tiles(working_target)
    existing_ids = {s["id"] for s in tgt_spans if s["id"]}
    base_id = sp["id"] or f"tile-{slugify(sp['title'])}"
    if was_cut and base_id not in existing_ids:
        new_id = base_id
    else:
        base_clean = re.sub(r"-copy(?:-\d+)?$", "", base_id)
        new_id = f"{base_clean}-copy"
        n = 2
        while new_id in existing_ids:
            new_id = f"{base_clean}-copy-{n}"
            n += 1

    open_end = _find_tag_end(raw_block, 0)
    if open_end == -1:
        raise ValueError("Copied tile markup is malformed.")
    open_tag = raw_block[: open_end + 1]
    body_rest = raw_block[open_end + 1 :]
    open_tag = _upsert_attr(open_tag, "id", new_id)

    # Grid Mode paste -> place at exact mouse cursor (target_x, target_y)
    if has_grid_layout(working_target):
        orig_cell = sp["cell"] or [0, 0, 24 if sp["tag"] == "app-kpi" else 48, 20 if sp["tag"] == "app-kpi" else 36]
        w, h = orig_cell[2], orig_cell[3]
        snap_step = 1.0 if allow_overlap else 4.0
        if cursor_col is not None and target_y is not None:
            raw_x = float(cursor_col) - (w / 2.0)
            px = max(0, min(96 - w, int(round(raw_x / snap_step) * snap_step)))
            py = max(0, int(round(target_y)))
        elif target_x is not None and target_y is not None:
            px = max(0, min(96 - w, int(round(target_x))))
            py = max(0, int(round(target_y)))
        else:
            # Default: right next to original if it fits on the same row, otherwise cleanly below
            if orig_cell[0] + w + w <= 96:
                px, py = orig_cell[0] + w, orig_cell[1]
            else:
                px, py = orig_cell[0], orig_cell[1] + h

        open_tag = _upsert_attr(open_tag, "cell", f"{px} {py} {w} {h}")
        if allow_overlap:
            new_z = _max_grid_z(tgt_spans) + 1
            m_st = re.search(r"""\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')""", open_tag)
            cur_st = (m_st.group(1) if m_st and m_st.group(1) is not None else (m_st.group(2) if m_st else ""))
            open_tag = _upsert_style_props(open_tag, cur_st, {"position": "relative", "z-index": str(new_z)})
        pasted_block = open_tag + body_rest

        # Insert inside the same .da-grid container as the anchor/hovered tile (or last grid tile)
        anchor_sp = (
            _match_tile_span(tgt_spans, after_selector) if after_selector else None
        ) or (_match_tile_span(tgt_spans, selector) if same_app else None) or (tgt_spans[-1] if tgt_spans else None)

        if anchor_sp:
            ins_pos = anchor_sp["end"]
            new_src = working_target[:ins_pos] + "\n\n          " + pasted_block + working_target[ins_pos:]
        else:
            # Grid exists but is currently empty (e.g. blank canvas or user cut the last tile!)
            cleaned = _strip_empty_canvas_placeholder(working_target)
            ins_pos = _find_grid_insert_pos(cleaned)
            if ins_pos is None:
                raise ValueError("No grid container found in target app.")
            new_src = cleaned[:ins_pos] + "\n          " + pasted_block + cleaned[ins_pos:]

        # Resolve collisions in Snap Mode; keep exact layered position in Overlap Mode!
        if not allow_overlap:
            after_spans = scan_source_tiles(new_src)
            pasted_sp = next((s for s in after_spans if s["id"] == new_id), None)
            if pasted_sp:
                new_src, _all_cells = _resolve_grid_collisions(new_src, pasted_sp["index"])
        return new_src, {"pasted": sp["title"], "id": new_id, "cell": [px, py, w, h], "allowOverlap": allow_overlap}

    # High-Fidelity Mode paste -> strip cell and insert right after hovered tile (or original tile)
    open_tag = re.sub(r"""\s+cell\s*=\s*(?:"[^"]*"|'[^']*')""", "", open_tag)
    pasted_block = open_tag + body_rest
    anchor_sp = (
        _match_tile_span(tgt_spans, after_selector) if after_selector else None
    ) or (_match_tile_span(tgt_spans, selector) if same_app else None) or (tgt_spans[-1] if tgt_spans else None)

    if anchor_sp:
        ins_pos = anchor_sp["end"]
        new_src = working_target[:ins_pos] + "\n\n          " + pasted_block + working_target[ins_pos:]
        return new_src, {"pasted": sp["title"], "id": new_id, "mode": "fidelity"}

    m_close = list(re.finditer(r"</div>\s*`;", working_target))
    if m_close:
        ins_pos = m_close[-1].start()
        new_src = (
            working_target[:ins_pos]
            + f'\n        <section class="da-grid-1">\n          {pasted_block}\n        </section>\n      '
            + working_target[ins_pos:]
        )
        return new_src, {"pasted": sp["title"], "id": new_id, "mode": "fidelity"}

    raise ValueError("Could not find a paste insertion point on this canvas.")


_BARRIER_RE = re.compile(
    r"html`|return\s+html|\$\{\s*this\.|</main>|</article>|</aside>|<nav\b|<header\b|<footer\b|<style\b|<app-select\b|<button\b|<svg\b|<canvas\b|<h[1-3]\b",
    re.IGNORECASE,
)


def _build_grid_block(source: str, cluster: list[dict[str, Any]], rect_by_idx: dict[int, dict[str, Any]], container_w: float) -> str:
    tile_blocks: list[str] = []
    cur_y = 0
    kpi_run: list[dict[str, Any]] = []
    chart_row: list[dict[str, Any]] = []

    def _flush_kpis():
        nonlocal cur_y
        if not kpi_run:
            return
        n = len(kpi_run)
        per_w = max(16, 96 // n)
        has_spark = any("sparkline" in source[s["start"] : s["open_end"] + 1] for s in kpi_run)
        h = 20 if has_spark else 14
        x = 0
        for i, sp in enumerate(kpi_run):
            w = 96 - x if i == n - 1 else per_w
            blk = source[sp["start"] : sp["end"]]
            open_tag = source[sp["start"] : sp["open_end"] + 1]
            new_open = _upsert_attr(open_tag, "cell", f"{x} {cur_y} {w} {h}")
            if not sp["id"]:
                new_open = _upsert_attr(new_open, "id", f"tile-kpi-{sp['index'] + 1}")
            tile_blocks.append("          " + new_open + blk[len(open_tag) :])
            x += w
        cur_y += h
        kpi_run.clear()

    def _flush_charts():
        nonlocal cur_y
        if not chart_row:
            return
        n = len(chart_row)
        per_w = 96 // n
        h = 38
        x = 0
        for i, sp in enumerate(chart_row):
            w = 96 - x if i == n - 1 else per_w
            blk = source[sp["start"] : sp["end"]]
            open_tag = source[sp["start"] : sp["open_end"] + 1]
            new_open = _upsert_attr(open_tag, "cell", f"{x} {cur_y} {w} {h}")
            new_open = _upsert_attr(new_open, "height", "100%")
            if not sp["id"]:
                new_open = _upsert_attr(new_open, "id", f"tile-chart-{sp['index'] + 1}")
            tile_blocks.append("          " + new_open + blk[len(open_tag) :])
            x += w
        cur_y += h
        chart_row.clear()

    for sp in cluster:
        if sp["tag"] == "app-kpi":
            _flush_charts()
            kpi_run.append(sp)
            if len(kpi_run) >= 4:
                _flush_kpis()
        elif sp["tag"] == "app-chart":
            _flush_kpis()
            r = rect_by_idx.get(sp["index"])
            is_wide = bool(r and float(r.get("width", 0)) > container_w * 0.65)
            if is_wide:
                _flush_charts()
                chart_row.append(sp)
                _flush_charts()
            else:
                chart_row.append(sp)
                if len(chart_row) >= 2:
                    _flush_charts()
        else:
            _flush_kpis()
            _flush_charts()
            h = 42
            blk = source[sp["start"] : sp["end"]]
            open_tag = source[sp["start"] : sp["open_end"] + 1]
            new_open = _upsert_attr(open_tag, "cell", f"0 {cur_y} 96 {h}")
            new_open = _upsert_attr(new_open, "height", "100%")
            if not sp["id"]:
                new_open = _upsert_attr(new_open, "id", f"tile-grid-{sp['index'] + 1}")
            tile_blocks.append("          " + new_open + blk[len(open_tag) :])
            cur_y += h

    _flush_kpis()
    _flush_charts()
    return '<div class="da-grid">\n' + "\n\n".join(tile_blocks) + "\n        </div>"


def deterministic_convert_to_grid(source: str, dom_rects: list[dict[str, Any]] | None = None) -> tuple[str, list[dict[str, Any]]] | None:
    """Tab-safe, non-destructive deterministic conversion for standard Looker Data Apps.

    Groups `<app-kpi>`, `<app-chart>`, `<app-grid>` widgets into contiguous clusters,
    NEVER crossing tab conditionals (`html\\``), custom render helpers (`${this.*}`),
    custom `<svg>`/`<canvas>` maps, headings, filter bars, or `<main>`/`<nav>` boundaries.
    Each cluster (e.g. inside each tab!) becomes its own draggable 96-column `.da-grid`
    while preserving 100% of tabs, custom visuals, and navigation intact.
    """
    if has_grid_layout(source):
        return source, scan_source_tiles(source)

    spans = scan_source_tiles(source)
    if not spans:
        return None

    # Exclude widgets inside `.map(...)` loops so loops stay intact
    eligible = [
        sp for sp in spans
        if not re.search(r"\.map\s*\(", source[max(0, sp["start"] - 200) : sp["start"]])
    ]
    if not eligible:
        return None

    rect_by_idx: dict[int, dict[str, Any]] = {}
    container_w = 1200.0
    if dom_rects:
        for r in dom_rects:
            if isinstance(r.get("index"), int):
                rect_by_idx[r["index"]] = r
        widths = [float(r.get("containerWidth") or 0) for r in dom_rects if r.get("containerWidth")]
        if widths:
            container_w = max(widths[0], 600.0)

    # Partition widgets into safe contiguous clusters separated by any structural barrier
    clusters: list[list[dict[str, Any]]] = [[eligible[0]]]
    for sp in eligible[1:]:
        prev = clusters[-1][-1]
        gap = source[prev["end"] : sp["start"]]
        # Check for any tab switch, custom helper, heading, wrapper div class, or structural tag
        has_barrier = bool(_BARRIER_RE.search(gap)) or bool(
            re.search(r"<div\b[^>]*class\s*=\s*['\"](?!da-)", gap, re.IGNORECASE)
        )
        if has_barrier:
            clusters.append([sp])
        else:
            clusters[-1].append(sp)

    # Replace each cluster from end to start so character offsets stay valid
    replacements: list[tuple[int, int, str]] = []
    for cluster in clusters:
        c_start = cluster[0]["start"]
        c_end = cluster[-1]["end"]

        # Only absorb wrapping <section class="da-..."> if the ENTIRE section contains only this cluster
        pre_win = source[max(0, c_start - 120) : c_start]
        m_pre = re.search(r"<section\b[^>]*class\s*=\s*['\"][^'\"]*\bda-[^'\"]*['\"][^>]*>\s*$", pre_win)
        post_win = source[c_end : min(len(source), c_end + 80)]
        m_post = re.match(r"\s*</section>", post_win)
        if m_pre and m_post:
            cand_start = c_start - (len(pre_win) - m_pre.start())
            cand_end = c_end + m_post.end()
            # Verify balanced <section> tags inside candidate slice
            cand_txt = source[cand_start:cand_end]
            opens = len(re.findall(r"<section\b", cand_txt, re.IGNORECASE))
            closes = len(re.findall(r"</section>", cand_txt, re.IGNORECASE))
            if opens == closes and not _BARRIER_RE.search(cand_txt):
                c_start, c_end = cand_start, cand_end

        grid_html = _build_grid_block(source, cluster, rect_by_idx, container_w)
        replacements.append((c_start, c_end, grid_html))

    new_src = source
    for s_idx, e_idx, rep in sorted(replacements, key=lambda x: x[0], reverse=True):
        new_src = new_src[:s_idx] + rep + new_src[e_idx:]

    return new_src, scan_source_tiles(new_src)


# ---------------------------------------------------------------------------
# Personal Component Template Store (`data-app-copilot/user-templates/`)
# ---------------------------------------------------------------------------

def list_templates(templates_dir: Path | None = None) -> list[dict[str, Any]]:
    tdir = templates_dir or TEMPLATES_DIR
    tdir.mkdir(parents=True, exist_ok=True)
    items: list[dict[str, Any]] = []
    for p in sorted(tdir.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            items.append(data)
        except Exception:
            continue
    return items


def get_template(template_id: str, templates_dir: Path | None = None) -> dict[str, Any] | None:
    tdir = templates_dir or TEMPLATES_DIR
    safe = slugify(template_id, "")
    p = tdir / f"{safe}.json"
    if not p.is_file():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _sanitize_widget_snippet(snippet: str) -> str:
    """Make a standard `<app-kpi>`/`<app-chart>`/`<app-grid>` snippet portable across apps
    by normalizing local filter variables and removing host-only event/options bindings.
    """
    out = snippet.strip()
    # Normalize `.filters=${effectiveFilters}` / `.filters=${filters}` -> `this.getEffectiveFilters()`
    out = re.sub(
        r"\.filters\s*=\s*\$\{\s*(?!this\.getEffectiveFilters)[a-zA-Z_][a-zA-Z0-9_]*\s*\}",
        ".filters=${this.getEffectiveFilters()}",
        out,
    )
    # Remove host-only local constant bindings like `.options=${TRAJECTORY_OPTIONS}`, `.columnDefs=${...}`, `@app-grid-row-click=${...}`
    out = re.sub(r"\n?\s*\.(?:options|columnDefs|gridOptions)\s*=\s*\$\{\s*[A-Z_][A-Z0-9_]*\s*\}", "", out)
    out = re.sub(r"\n?\s*@[a-zA-Z0-9_-]+\s*=\s*\$\{[^}]*this\.[^}]*\}", "", out)
    return out


def find_dangling_template_refs(snippet: str, target_source: str) -> list[str]:
    """Detect free identifiers or `this._*` helper calls inside `${...}` expressions
    in a template snippet that are NOT defined in `target_source`.
    Prevents pasting raw host-dependent HTML fragments that crash `render()` with ReferenceError!
    """
    allowed_globals = {
        "this", "html", "nothing", "true", "false", "null", "undefined", "Math", "Number",
        "String", "Array", "Object", "Date", "JSON", "Intl", "NaN", "Infinity", "e", "ev",
        "row", "item", "val", "idx", "i", "m", "d", "k", "v", "formatValue", "escapeHtml",
    }
    dangling: list[str] = []

    # 1. Check `this._foo` or `this.foo()` calls not defined in target_source
    for m in re.finditer(r"\bthis\.(_[a-zA-Z0-9_]+|[a-zA-Z][a-zA-Z0-9_]*)\s*\(", snippet):
        method = m.group(1)
        if method in ("getEffectiveFilters", "renderThemeToggle", "clearCrossFilters", "runQuery", "requestUpdate"):
            continue
        if not re.search(rf"\b{re.escape(method)}\s*\(", target_source):
            dangling.append(f"this.{method}()")

    # 2. Check top-level identifiers inside `${...}` blocks
    for m in re.finditer(r"\$\{([\s\S]*?)\}", snippet):
        expr = m.group(1)
        # Strip quoted strings & property keys before scanning identifiers
        cleaned = re.sub(r"""(['"`])(?:\\.|(?!\1)[\s\S])*?\1""", " ", expr)
        cleaned = re.sub(r"\b[a-zA-Z_][a-zA-Z0-9_]*\s*:", " ", cleaned)
        for ident_m in re.finditer(r"(?<![.\w$])([A-Za-z_][A-Za-z0-9_]*)", cleaned):
            ident = ident_m.group(1)
            if ident in allowed_globals:
                continue
            # Check if defined as const/let/var/function/class in target_source
            if not re.search(rf"\b(?:const|let|var|function|class)\s+{re.escape(ident)}\b", target_source):
                if ident not in dangling:
                    dangling.append(ident)

    return dangling[:12]


def save_template(
    name: str,
    snippet: str,
    *,
    description: str = "",
    tag: str = "app-chart",
    source_app: str = "",
    model: str = "",
    explore: str = "",
    fields: list[str] | None = None,
    css: str = "",
    default_w: int = 48,
    default_h: int = 36,
    slots: list[dict[str, str]] | None = None,
    element_code: str = "",
    element_tag: str = "",
    templates_dir: Path | None = None,
) -> dict[str, Any]:
    tdir = templates_dir or TEMPLATES_DIR
    tdir.mkdir(parents=True, exist_ok=True)
    tid = slugify(name, "my-template")
    clean_snippet = _sanitize_widget_snippet(snippet) if tag in _WIDGET_TAGS else snippet.strip()
    if fields is None:
        fields = sorted(set(re.findall(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", clean_snippet)))
    record = {
        "id": tid,
        "name": name.strip() or tid,
        "description": description.strip() or f"Reusable {tag} component extracted from {source_app or 'Data App'}",
        "componentType": "custom-element" if element_code.strip() else "widget",
        "tag": element_tag.strip() or tag,
        "sourceApp": source_app,
        "model": model,
        "explore": explore,
        "fields": fields,
        "slots": slots or [],
        "defaultSize": {"w": int(default_w), "h": int(default_h)},
        "snippet": clean_snippet,
        "elementTag": element_tag.strip(),
        "elementCode": element_code.strip(),
        "css": css.strip(),
        "savedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    (tdir / f"{tid}.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def delete_template(template_id: str, templates_dir: Path | None = None) -> bool:
    tdir = templates_dir or TEMPLATES_DIR
    safe = slugify(template_id, "")
    p = tdir / f"{safe}.json"
    if p.is_file():
        p.unlink()
        return True
    return False


def _ensure_lit_element_import(source: str) -> str:
    """Ensure `LitElement` is imported from `/runtime/data-app.js` for self-contained custom elements."""
    m = re.search(r"import\s*\{([^}]*)\}\s*from\s*['\"]/runtime/data-app\.js['\"]\s*;", source)
    if not m:
        return source
    names = [n.strip() for n in m.group(1).split(",") if n.strip()]
    if "LitElement" in names:
        return source
    names.append("LitElement")
    new_imp = f"import {{ {', '.join(names)} }} from '/runtime/data-app.js';"
    return source[: m.start()] + new_imp + source[m.end() :]


def insert_template_into_source(
    source: str,
    template: dict[str, Any],
    *,
    target_tab: str = "",
) -> tuple[str, dict[str, Any]]:
    """Insert a saved personal template into an `app.js` file safely:
      - Blocks raw HTML fragments with dangling host-only variables/methods.
      - For self-contained custom-element templates (`elementCode`), automatically
        ensures `LitElement` import, injects the element class once, and drops
        the clean custom tag into `.da-grid` (or flow layout).
    """
    snippet = str(template.get("snippet") or "").strip()
    if not snippet:
        raise ValueError("Template has no snippet.")

    element_code = str(template.get("elementCode") or "").strip()
    element_tag = str(template.get("elementTag") or "").strip()

    # Safety guard: never blindly paste raw fragments referencing undeclared host symbols!
    if not element_code:
        if template.get("tag") in _WIDGET_TAGS:
            snippet = _sanitize_widget_snippet(snippet)
        dangling = find_dangling_template_refs(snippet, source)
        if dangling:
            raise ValueError(
                f"Template '{template.get('name')}' references host-only symbols ({', '.join(dangling[:5])}) "
                f"that don't exist in this Data App. Use '✦ Add & Rebind' (Gemini Agent) or re-save it as a self-contained component."
            )

    working_src = source
    # If self-contained custom element, inject its class definition once above `export class ... extends DataApp`
    if element_code and element_tag:
        working_src = _ensure_lit_element_import(working_src)
        if f"'{element_tag}'" not in working_src and f'"{element_tag}"' not in working_src:
            m_cls = re.search(r"\nexport\s+class\s+\w+\s+extends\s+DataApp\b", working_src)
            if m_cls:
                working_src = (
                    working_src[: m_cls.start()]
                    + f"\n\n/* === Self-Contained Template Component: {element_tag} === */\n"
                    + element_code
                    + "\n"
                    + working_src[m_cls.start() :]
                )
            else:
                working_src = working_src + "\n\n" + element_code + "\n"

    # Re-scan spans against updated working_src
    spans = scan_source_tiles(working_src)
    next_num = len(spans) + 1
    new_id = f"tpl-{slugify(template.get('id', 'tile'))}-{next_num}"

    open_end = _find_tag_end(snippet, 0) if snippet.startswith("<") else -1
    w = int((template.get("defaultSize") or {}).get("w") or 48)
    h = int((template.get("defaultSize") or {}).get("h") or 36)

    if has_grid_layout(working_src):
        # If targeting a specific tab (or single-grid blank canvas), scope placement inside that `.da-grid`!
        grid_bounds = _find_grid_container(working_src, target_tab=target_tab)
        if grid_bounds is not None:
            # Strip any blank-canvas guide inside THIS tab's `.da-grid`
            working_src = _strip_empty_canvas_placeholder(working_src, bounds=grid_bounds)
            grid_bounds = _find_grid_container(working_src, target_tab=target_tab)
            spans = scan_source_tiles(working_src)

        if grid_bounds is not None:
            g_start, g_end = grid_bounds
            tab_spans = [sp for sp in spans if sp["start"] >= g_start and sp["end"] <= g_end]
        else:
            tab_spans = spans

        max_y = 0
        for sp in tab_spans:
            if sp["cell"]:
                max_y = max(max_y, sp["cell"][1] + sp["cell"][3])
        if open_end != -1:
            open_tag = snippet[: open_end + 1]
            open_tag = _upsert_attr(open_tag, "cell", f"0 {max_y} {min(96, w)} {h}")
            open_tag = _upsert_attr(open_tag, "id", new_id)
            snippet = open_tag + snippet[open_end + 1 :]
        else:
            snippet = f'<div class="da-tile" id="{new_id}" cell="0 {max_y} {min(96, w)} {h}">\n{snippet}\n</div>'

        if tab_spans:
            ins_pos = tab_spans[-1]["end"]
            new_src = working_src[:ins_pos] + "\n\n          " + snippet + working_src[ins_pos:]
            return new_src, {
                "inserted": template.get("name"),
                "id": new_id,
                "cell": [0, max_y, min(96, w), h],
                "tab": target_tab,
            }

        # Blank Grid Canvas (or blank tab with 0 tiles yet!) — drop cleanly inside that `.da-grid`
        if grid_bounds is not None:
            ins_pos = grid_bounds[0]
            new_src = working_src[:ins_pos] + "\n          " + snippet + working_src[ins_pos:]
            return new_src, {
                "inserted": template.get("name"),
                "id": new_id,
                "cell": [0, 0, min(96, w), h],
                "tab": target_tab,
            }

    # High-fidelity mode
    if open_end != -1:
        open_tag = _upsert_attr(snippet[: open_end + 1], "id", new_id)
        open_tag = re.sub(r"""\s+cell\s*=\s*(?:"[^"]*"|'[^']*')""", "", open_tag)
        snippet = open_tag + snippet[open_end + 1 :]

    if spans:
        ins_pos = spans[-1]["end"]
        new_src = working_src[:ins_pos] + "\n\n        " + snippet + working_src[ins_pos:]
        return new_src, {"inserted": template.get("name"), "id": new_id, "mode": "fidelity"}

    m_close = list(re.finditer(r"</div>\s*`;", working_src))
    if m_close:
        ins_pos = m_close[-1].start()
        new_src = (
            working_src[:ins_pos]
            + f'\n        <section class="da-grid-1">\n          {snippet}\n        </section>\n      '
            + working_src[ins_pos:]
        )
        return new_src, {"inserted": template.get("name"), "id": new_id, "mode": "fidelity"}

    raise ValueError("Could not find an insertion point inside render(). Ask the Agent to insert and wire this template.")


# ---------------------------------------------------------------------------
# Custom Markdown Agent Skills Store (`data-app-copilot/user-skills/*.md`)
# ---------------------------------------------------------------------------

def _parse_skill_md(path: Path) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    name = path.stem.replace("-", " ").title()
    description = ""
    enabled = True
    body = raw

    m_fm = re.match(r"^---\s*\n([\s\S]*?)\n---\s*\n?", raw)
    if m_fm:
        fm = m_fm.group(1)
        body = raw[m_fm.end() :]
        for line in fm.splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            k = k.strip().lower()
            v = v.strip().strip('"').strip("'")
            if k == "name" and v:
                name = v
            elif k == "description" and v:
                description = v
            elif k == "enabled":
                enabled = v.lower() not in ("false", "0", "no", "off")
    else:
        m_h1 = re.search(r"^#\s+(.+)$", raw, re.MULTILINE)
        if m_h1:
            name = m_h1.group(1).strip()

    if not description:
        for ln in body.splitlines():
            s = ln.strip()
            if s and not s.startswith("#") and not s.startswith("-"):
                description = s[:140]
                break

    return {
        "id": path.stem,
        "name": name,
        "description": description,
        "enabled": enabled,
        "content": raw,
        "body": body.strip(),
        "chars": len(raw),
        "updatedAt": datetime.datetime.fromtimestamp(path.stat().st_mtime, datetime.timezone.utc)
        .isoformat()
        .replace("+00:00", "Z"),
    }


def list_user_skills(skills_dir: Path | None = None) -> list[dict[str, Any]]:
    sdir = skills_dir or USER_SKILLS_DIR
    sdir.mkdir(parents=True, exist_ok=True)
    # Seed default built-in starter skills into per-user dirs on first visit
    if sdir != USER_SKILLS_DIR and not any(sdir.glob("*.md")) and USER_SKILLS_DIR.is_dir():
        for src_md in USER_SKILLS_DIR.glob("*.md"):
            try:
                (sdir / src_md.name).write_text(src_md.read_text(encoding="utf-8"), encoding="utf-8")
            except Exception:
                pass
    items: list[dict[str, Any]] = []
    for p in sorted(sdir.glob("*.md"), key=lambda x: x.name.lower()):
        try:
            items.append(_parse_skill_md(p))
        except Exception:
            continue
    return items


def save_user_skill(
    *,
    markdown: str,
    name: str = "",
    description: str = "",
    skill_id: str = "",
    enabled: bool = True,
    skills_dir: Path | None = None,
) -> dict[str, Any]:
    sdir = skills_dir or USER_SKILLS_DIR
    sdir.mkdir(parents=True, exist_ok=True)
    raw = str(markdown or "").strip()
    if not raw:
        raise ValueError("Paste skill Markdown content before saving.")

    # Auto-detect name from YAML frontmatter or first `# Heading` if omitted
    detected_name = name.strip()
    if not detected_name:
        m_n = re.search(r"^name\s*:\s*(.+)$", raw[:600], re.MULTILINE)
        m_h = re.search(r"^#\s+(.+)$", raw, re.MULTILINE)
        detected_name = (m_n.group(1).strip().strip('"\'') if m_n else (m_h.group(1).strip() if m_h else "Custom Skill"))

    sid = slugify(skill_id or detected_name, "custom-skill")
    # Ensure frontmatter records enabled state & clean metadata without duplicating frontmatter
    if re.match(r"^---\s*\n[\s\S]*?\n---\s*\n?", raw):
        if re.search(r"^enabled\s*:", raw[:600], re.MULTILINE):
            final_md = re.sub(
                r"^enabled\s*:.*$",
                f"enabled: {'true' if enabled else 'false'}",
                raw,
                count=1,
                flags=re.MULTILINE,
            )
        else:
            final_md = re.sub(
                r"^---\s*\n",
                f"---\nenabled: {'true' if enabled else 'false'}\n",
                raw,
                count=1,
            )
    else:
        desc_line = f"description: {description.strip()}\n" if description.strip() else ""
        final_md = f"---\nname: {detected_name}\n{desc_line}enabled: {'true' if enabled else 'false'}\n---\n\n{raw}\n"

    target = sdir / f"{sid}.md"
    target.write_text(final_md, encoding="utf-8")
    return _parse_skill_md(target)


def toggle_user_skill(skill_id: str, enabled: bool, skills_dir: Path | None = None) -> dict[str, Any]:
    sdir = skills_dir or USER_SKILLS_DIR
    safe = slugify(skill_id, "")
    p = sdir / f"{safe}.md"
    if not p.is_file():
        raise ValueError(f"Skill '{skill_id}' not found.")
    parsed = _parse_skill_md(p)
    return save_user_skill(
        markdown=parsed["content"],
        name=parsed["name"],
        description=parsed["description"],
        skill_id=safe,
        enabled=bool(enabled),
        skills_dir=sdir,
    )


def delete_user_skill(skill_id: str, skills_dir: Path | None = None) -> bool:
    sdir = skills_dir or USER_SKILLS_DIR
    safe = slugify(skill_id, "")
    p = sdir / f"{safe}.md"
    if p.is_file():
        p.unlink()
        return True
    return False


# Known Looker Marketplace Custom Visualization LookML Manifests (matched dynamically against installed Looker projects!)
LOOKER_MARKETPLACE_VIZ_MANIFESTS: dict[str, dict[str, Any]] = {
    "marketplace_viz_sankey": {
        "id": "sankey-marketplace",
        "label": "Sankey",
        "url": "https://marketplace-api.looker.com/viz-dist/sankey.js",
        "description": "Multi-stage flow diagram connecting 2+ categorical dimensions weighted by a measure.",
        "recommendedFields": "2–4 dimensions + 1 numeric measure",
        "manifestLookml": (
            'project_name: "viz-sankey-marketplace"\n\n'
            'constant: VIS_LABEL { value: "Sankey" export: override_optional }\n'
            'constant: VIS_ID { value: "sankey-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIS_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/sankey.js"\n'
            '  label: "@{VIS_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_chord": {
        "id": "chord-marketplace",
        "label": "Chord",
        "url": "https://marketplace-api.looker.com/viz-dist/chord.js",
        "description": "Circular radial chord diagram showing bidirectional relationships & flow weights between two dimensions.",
        "recommendedFields": "2 dimensions (source, target) + 1 numeric measure",
        "manifestLookml": (
            'project_name: "viz-chord-marketplace"\n\n'
            'constant: VIZ_LABEL { value: "Chord" export: override_optional }\n'
            'constant: VIZ_ID { value: "chord-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIZ_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/chord.js"\n'
            '  label: "@{VIZ_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_packed_bubble": {
        "id": "packed_bubble-marketplace",
        "label": "Packed Bubble",
        "url": "https://marketplace-api.looker.com/viz-dist/packed_bubble.js",
        "description": "Proportional packed circle bubbles sized by a measure and grouped/colored by dimension(s).",
        "recommendedFields": "1–2 dimensions + 1 numeric measure",
        "manifestLookml": (
            'project_name: "viz-packed_bubble-marketplace"\n\n'
            'constant: VIS_LABEL { value: "Packed Bubble" export: override_optional }\n'
            'constant: VIS_ID { value: "packed_bubble-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIS_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/packed_bubble.js"\n'
            '  label: "@{VIS_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_radial_gauge": {
        "id": "radial_gauge-marketplace",
        "label": "Radial Gauge",
        "url": "https://marketplace-api.looker.com/viz-dist/radialgauge_v2.js",
        "description": "Arc/radial gauge comparing a primary KPI measure against target/range thresholds.",
        "recommendedFields": "1–2 numeric measures (value + optional target)",
        "manifestLookml": (
            'project_name: "viz-radial_gauge-marketplace"\n\n'
            'constant: VIS_LABEL { value: "Radial Gauge" export: override_optional }\n'
            'constant: VIS_ID { value: "radial_gauge-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIS_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/radialgauge_v2.js"\n'
            '  label: "@{VIS_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_report_table": {
        "id": "report_table-marketplace",
        "label": "Table (Report)",
        "url": "https://marketplace-api.looker.com/viz-dist/report_table.js",
        "description": "Executive financial/report-style table with subtotals, grouped headers, conditional bars, and variance formatting.",
        "recommendedFields": "1–3 dimensions + 2–6 numeric measures",
        "manifestLookml": (
            'project_name: "viz-report_table-marketplace"\n\n'
            'constant: VIS_LABEL { value: "Table (Report)" export: override_optional }\n'
            'constant: VIS_ID { value: "report_table-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIS_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/report_table.js"\n'
            '  label: "@{VIS_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_multiple_value": {
        "id": "multiple_value-marketplace",
        "label": "Multiple Value",
        "url": "https://marketplace-api.looker.com/viz-dist/multiple_value.js",
        "description": "Multi-KPI summary strip displaying several measures side-by-side with comparison deltas and accents.",
        "recommendedFields": "2–5 numeric measures",
        "manifestLookml": (
            'project_name: "viz-multiple_value-marketplace"\n\n'
            'constant: VIS_LABEL { value: "Multiple Value" export: override_optional }\n'
            'constant: VIS_ID { value: "multiple_value-marketplace" export: override_optional }\n\n'
            'visualization: {\n'
            '  id: "@{VIS_ID}"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/multiple_value.js"\n'
            '  label: "@{VIS_LABEL}"\n'
            '}\n'
        ),
    },
    "marketplace_viz_sunburst": {
        "id": "sunburst-marketplace",
        "label": "Sunburst",
        "url": "https://marketplace-api.looker.com/viz-dist/sunburst.js",
        "description": "Concentric hierarchical ring chart drilling through nested dimensions weighted by a measure.",
        "recommendedFields": "2–4 hierarchical dimensions + 1 numeric measure",
        "manifestLookml": (
            'project_name: "viz-sunburst-marketplace"\n\n'
            'visualization: {\n'
            '  id: "sunburst-marketplace"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/sunburst.js"\n'
            '  label: "Sunburst"\n'
            '}\n'
        ),
    },
    "marketplace_viz_spider": {
        "id": "spider-marketplace",
        "label": "Spider / Radar",
        "url": "https://marketplace-api.looker.com/viz-dist/spider.js",
        "description": "Multi-axis radar / spider chart comparing categories across multiple metrics.",
        "recommendedFields": "1 dimension + 3+ numeric measures",
        "manifestLookml": (
            'project_name: "viz-spider-marketplace"\n\n'
            'visualization: {\n'
            '  id: "spider-marketplace"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/spider.js"\n'
            '  label: "Spider"\n'
            '}\n'
        ),
    },
    "marketplace_viz_calendar": {
        "id": "calendar-marketplace",
        "label": "Calendar Heatmap",
        "url": "https://marketplace-api.looker.com/viz-dist/calendar.js",
        "description": "Daily calendar matrix heatmap colored by a numeric measure over time.",
        "recommendedFields": "1 date dimension + 1 numeric measure",
        "manifestLookml": (
            'project_name: "viz-calendar-marketplace"\n\n'
            'visualization: {\n'
            '  id: "calendar-marketplace"\n'
            '  url: "https://marketplace-api.looker.com/viz-dist/calendar.js"\n'
            '  label: "Calendar"\n'
            '}\n'
        ),
    },
}


def list_user_custom_viz(custom_viz_dir: Path | None = None) -> list[dict[str, Any]]:
    cdir = custom_viz_dir or CUSTOM_VIZ_DIR
    cdir.mkdir(parents=True, exist_ok=True)
    items: list[dict[str, Any]] = []
    for p in sorted(cdir.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            items.append(json.loads(p.read_text(encoding="utf-8")))
        except Exception:
            continue
    return items


def save_user_custom_viz(
    *,
    lookml: str,
    label: str = "",
    viz_id: str = "",
    url: str = "",
    description: str = "",
    custom_viz_dir: Path | None = None,
) -> dict[str, Any]:
    """Parse & save a user-pasted Looker Custom Visualization LookML block
    (`visualization: { id: ... label: ... url: ... }` or dashboard LookML snippet)
    so the Gemini agent can read its LookML and translate it into a native Data App component.
    """
    cdir = custom_viz_dir or CUSTOM_VIZ_DIR
    cdir.mkdir(parents=True, exist_ok=True)
    raw = str(lookml or "").strip()
    if not raw:
        raise ValueError("Paste LookML for the custom visualization first.")

    # Resolve LookML constant: NAME { value: "..." } references
    consts: dict[str, str] = {}
    for cm in re.finditer(r"constant\s*:\s*([A-Za-z0-9_]+)\s*\{[^}]*?value\s*:\s*\"([^\"]*)\"", raw, re.DOTALL):
        consts[cm.group(1)] = cm.group(2)

    def _sub_consts(val: str) -> str:
        return re.sub(r"@\{([A-Za-z0-9_]+)\}", lambda m: consts.get(m.group(1), m.group(0)), val)

    m_lbl = re.search(r'\blabel\s*:\s*"([^"]+)"', raw)
    m_id = re.search(r'\bid\s*:\s*"([^"]+)"', raw)
    m_url = re.search(r'\burl\s*:\s*"([^"]+)"', raw)

    resolved_label = (label.strip() or (_sub_consts(m_lbl.group(1)) if m_lbl else "") or "Custom Looker Viz").strip()
    resolved_id = slugify(viz_id or (_sub_consts(m_id.group(1)) if m_id else "") or resolved_label, "custom-viz")
    resolved_url = (url.strip() or (_sub_consts(m_url.group(1)) if m_url else "")).strip()

    rec = {
        "id": resolved_id,
        "label": resolved_label,
        "url": resolved_url,
        "source": "user-lookml",
        "project": "custom_lookml",
        "description": description.strip() or f"Custom Looker visualization ({resolved_id}) from LookML",
        "manifestLookml": raw,
        "savedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    (cdir / f"{resolved_id}.json").write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")
    return rec


def delete_user_custom_viz(viz_id: str, custom_viz_dir: Path | None = None) -> bool:
    cdir = custom_viz_dir or CUSTOM_VIZ_DIR
    safe = slugify(viz_id, "")
    p = cdir / f"{safe}.json"
    if p.is_file():
        p.unlink()
        return True
    return False


def build_blank_canvas_app(
    title: str,
    *,
    description: str = "",
    theme: str = "light",
    model: str = "",
    explore: str = "",
    tabs: list[str] | None = None,
    slug: str = "",
) -> str:
    """Generate a valid, ready-to-build blank Grid Canvas Looker Data App (`app.js`)
    with native 96-column `.da-grid` layout, optional tabs, and curated theme tokens.
    """
    clean_title = (title or "Untitled Data App").strip()[:90] or "Untitled Data App"
    clean_desc = (description or f"Interactive Looker Data App canvas for {clean_title}.").strip()[:200]
    base_slug = slugify(slug or clean_title, "canvas-app")
    el_name = base_slug if "-" in base_slug else f"{base_slug}-app"
    parts = [p for p in re.split(r"[^a-zA-Z0-9]+", base_slug) if p]
    cls_name = "".join(p[:1].upper() + p[1:] for p in parts) or "Canvas"
    if not cls_name[0].isalpha():
        cls_name = "App" + cls_name
    if not cls_name.endswith("App"):
        cls_name += "App"

    clean_model = str(model or "").strip()
    clean_explore = str(explore or "").strip()
    clean_tabs = [str(t).strip()[:36] for t in (tabs or []) if str(t).strip()][:6]

    theme_key = str(theme or "light").strip().lower()
    themes = {
        "light": {
            "bg": "#f8fafc",
            "surface": "#ffffff",
            "border": "#e2e8f0",
            "ink": "#0f172a",
            "muted": "#64748b",
            "accent": "#1a73e8",
            "emptyBg": "#ffffff",
            "emptyBorder": "#cbd5e1",
        },
        "editorial": {
            "bg": "#faf8f4",
            "surface": "#fffdf9",
            "border": "#e7e0d2",
            "ink": "#1c1917",
            "muted": "#57534e",
            "accent": "#0f766e",
            "emptyBg": "#fffdf9",
            "emptyBorder": "#d6cfc0",
        },
        "dark": {
            "bg": "#0b1120",
            "surface": "#111827",
            "border": "#1e293b",
            "ink": "#f8fafc",
            "muted": "#94a3b8",
            "accent": "#38bdf8",
            "emptyBg": "#0f172a",
            "emptyBorder": "#334155",
        },
    }
    t = themes.get(theme_key, themes["light"])
    created_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    tk_ver = get_toolkit_version()

    empty_banner = """<!-- CP_EMPTY_CANVAS_START -->
          <div class="cp-blank-guide">
            <div class="cp-blank-badge">Blank Canvas · Ready for Looker Data</div>
            <h2>Start building your Data App</h2>
            <p>
              Open the <strong>⊞ Data</strong> panel on the right to pick any LookML model, dimensions, measures, and chart type —
              drop a <strong>Saved Template</strong>, press <strong>Cmd/Ctrl+V</strong> to paste a copied tile, or ask <strong>Gemini</strong> to build tiles for you.
            </p>
          </div>
          <!-- CP_EMPTY_CANVAS_END -->"""

    if len(clean_tabs) >= 2:
        tab_items = [{"id": slugify(lbl, f"tab-{i+1}"), "label": lbl} for i, lbl in enumerate(clean_tabs)]
        first_tab_id = tab_items[0]["id"]
        tab_props = "\n  static properties = {\n    activeTab: { type: String },\n  };\n"
        tab_ctor = f"    this.activeTab = {json.dumps(first_tab_id)};\n"
        tab_btns = "\n            ".join(
            f"""<button
              class="da-tab-btn ${{this.activeTab === {json.dumps(tb['id'])} ? 'active' : ''}}"
              @click=${{() => {{ this.activeTab = {json.dumps(tb['id'])}; }}}}
            >{tb['label']}</button>"""
            for tb in tab_items
        )
        tab_panels = []
        for idx, tb in enumerate(tab_items):
            inner = (
                empty_banner
                if idx == 0
                else f"""<!-- CP_EMPTY_CANVAS_START:{tb['id']} -->
          <div class="cp-blank-guide" style="min-height:220px;">
            <div class="cp-blank-badge">{tb['label']} Tab</div>
            <h2>Ready for {tb['label']} visuals</h2>
            <p>Add tiles from the <strong>⊞ Data</strong> panel or ask Gemini to populate the <strong>{tb['label']}</strong> tab.</p>
          </div>
          <!-- CP_EMPTY_CANVAS_END:{tb['id']} -->"""
            )
            tab_panels.append(
                f"""        ${{this.activeTab === {json.dumps(tb['id'])} ? html`
          <div class="da-grid" data-tab={json.dumps(tb['id'])} style="min-height: 540px;">
          {inner}
          </div>
        ` : ''}}"""
            )
        body_markup = f"""        <div class="da-tabs" role="tablist">
            {tab_btns}
        </div>
{chr(10).join(tab_panels)}"""
    else:
        tab_props = ""
        tab_ctor = ""
        body_markup = f"""        <div class="da-grid" style="min-height: 560px;">
          {empty_banner}
        </div>"""

    title_js = json.dumps(clean_title)
    desc_js = json.dumps(clean_desc)
    model_js = json.dumps(clean_model)
    explore_js = json.dumps(clean_explore)
    source_pill = (
        f'<span class="canvas-meta-pill">{clean_model}{f" · {clean_explore}" if clean_explore else ""}</span>'
        if clean_model
        else ""
    )

    return f"""/**
 * @title {clean_title}
 * @description {clean_desc}
 * @created {created_iso}
 * @toolkit-version {tk_ver}
 */

import {{ DataApp, html }} from '/runtime/data-app.js';

export const elementName = '{el_name}';

export class {cls_name} extends DataApp {{{tab_props}
  constructor() {{
    super();
    this.lookerModel = {model_js};
    this.explore = {explore_js};
{tab_ctor}  }}

  render() {{
    return html`
      <style>
        .canvas-shell {{
          min-height: 100vh;
          background: {t["bg"]};
          color: {t["ink"]};
          padding: 20px 24px 36px;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          box-sizing: border-box;
        }}
        .canvas-header {{
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 16px;
          margin-bottom: 18px;
          padding-bottom: 14px;
          border-bottom: 1px solid {t["border"]};
        }}
        .canvas-title {{
          margin: 0;
          font-size: 24px;
          font-weight: 700;
          letter-spacing: -0.025em;
          color: {t["ink"]};
        }}
        .canvas-sub {{
          margin: 5px 0 0;
          font-size: 13.5px;
          color: {t["muted"]};
        }}
        .canvas-meta-pill {{
          font-size: 11.5px;
          font-weight: 600;
          padding: 4px 10px;
          border-radius: 999px;
          background: {t["surface"]};
          border: 1px solid {t["border"]};
          color: {t["accent"]};
          white-space: nowrap;
        }}
        .da-tabs {{
          display: flex;
          gap: 8px;
          margin-bottom: 16px;
          flex-wrap: wrap;
        }}
        .da-tab-btn {{
          padding: 8px 16px;
          border-radius: 10px;
          border: 1px solid {t["border"]};
          background: {t["surface"]};
          color: {t["muted"]};
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          transition: all 140ms ease;
        }}
        .da-tab-btn:hover {{
          color: {t["ink"]};
          border-color: {t["accent"]};
        }}
        .da-tab-btn.active {{
          background: {t["accent"]};
          border-color: {t["accent"]};
          color: #ffffff;
        }}
        .cp-blank-guide {{
          grid-column: 1 / -1;
          grid-row: 1 / span 24;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          text-align: center;
          padding: 48px 28px;
          border-radius: 18px;
          border: 2px dashed {t["emptyBorder"]};
          background: {t["emptyBg"]};
          color: {t["ink"]};
        }}
        .cp-blank-badge {{
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.06em;
          text-transform: uppercase;
          color: {t["accent"]};
          margin-bottom: 10px;
        }}
        .cp-blank-guide h2 {{
          margin: 0 0 8px;
          font-size: 19px;
          font-weight: 700;
          letter-spacing: -0.015em;
        }}
        .cp-blank-guide p {{
          margin: 0;
          max-width: 560px;
          font-size: 13.5px;
          line-height: 1.6;
          color: {t["muted"]};
        }}
      </style>
      <div class="da-container canvas-shell">
        <header class="canvas-header">
          <div>
            <h1 class="canvas-title">${{{title_js}}}</h1>
            <p class="canvas-sub">${{{desc_js}}}</p>
          </div>
          {source_pill}
        </header>
{body_markup}
      </div>
    `;
  }}
}}

customElements.define(elementName, {cls_name});
"""


def create_new_app_file(title: str, full_source: str, slug: str = "", apps_dir: Path | None = None) -> tuple[str, Path]:
    """Create a brand-new Data App under `<apps_dir>/<unique-slug>/app.js`."""
    target_apps = apps_dir or APPS_DIR
    target_apps.mkdir(parents=True, exist_ok=True)
    base_slug = slugify(slug or title, "new-data-app")
    cand = base_slug
    n = 2
    while (target_apps / cand / "app.js").exists():
        cand = f"{base_slug}-{n}"
        n += 1
    app_dir = target_apps / cand
    app_dir.mkdir(parents=True, exist_ok=True)
    app_path = app_dir / "app.js"
    app_path.write_text(str(full_source or "").strip() + "\n", encoding="utf-8")
    return cand, app_path


# ---------------------------------------------------------------------------
# Looker Data Apps Skill Runners (`verify-app.py`, `explore-model.py`, `publish-data-app.py`)
# ---------------------------------------------------------------------------

def run_verify_app(app_path: Path) -> dict[str, Any]:
    tool = SKILLS_DIR / "data-app-creator" / "tools" / "verify-app.py"
    if not tool.is_file():
        return {"ok": False, "returncode": 1, "output": f"Missing {tool}"}
    cmd = [sys.executable, str(tool), str(app_path), "--no-browser"]
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=60)
    combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "output": combined.strip()[-4000:],
    }


def run_get_recipe(recipes: list[str]) -> dict[str, Any]:
    tool = SKILLS_DIR / "data-app-creator" / "tools" / "get-recipe.py"
    if not tool.is_file():
        return {"ok": False, "output": f"Missing {tool}"}
    if not recipes:
        return {"ok": False, "output": "Provide at least one recipe name."}
    cmd = [sys.executable, str(tool), *recipes[:4]]
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=20)
    combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    return {"ok": proc.returncode == 0, "output": combined.strip()[:16000]}


def run_explore_model(
    model: str | None = None,
    explore: str | None = None,
    probe_fields: list[str] | None = None,
    search: str | None = None,
) -> dict[str, Any]:
    tool = SKILLS_DIR / "data-app-creator" / "tools" / "explore-model.py"
    if not tool.is_file():
        return {"ok": False, "output": f"Missing {tool}"}
    cmd = [sys.executable, str(tool)]
    if model:
        cmd.append(model)
    if explore:
        cmd.append(explore)
    if probe_fields and model and explore:
        cmd.extend(["--probe", "--fields", ",".join(probe_fields)])
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=45)
    combined = ((proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")).strip()
    q = str(search or "").strip().lower()

    # Full instance catalog (`model is None`): NEVER slice `[-8000:]` (that chopped off A..T like `adk_lake_analytics`!)
    if not model and proc.returncode == 0:
        blocks = re.split(r"\n(?=• )", combined)
        header = blocks[0] if blocks and not blocks[0].startswith("• ") else ""
        items = blocks[1:] if header else blocks
        if q:
            tokens = [t for t in re.split(r"[\s,]+", q) if t]
            matched = [b for b in items if any(tok in b.lower() for tok in tokens)]
            if matched:
                out = (header + "\n\n" if header else "") + "\n\n".join(matched)
                return {"ok": True, "returncode": 0, "matched": len(matched), "output": out[:20000]}
        # Compact full A-to-Z index (model.explore + label + description) so ALL models fit cleanly!
        compact: list[str] = []
        if header:
            compact.append(header)
        for b in items:
            lines = [ln.strip() for ln in b.splitlines() if ln.strip()]
            if not lines:
                continue
            head_ln = lines[0]
            desc_ln = next((ln for ln in lines[1:3] if ln.startswith("Description:")), "")
            short_desc = desc_ln[len("Description:") :].strip()[:95] if desc_ln else ""
            compact.append(f"{head_ln} — {short_desc}" if short_desc else head_ln)
        out = "\n".join(compact)
        return {
            "ok": True,
            "returncode": 0,
            "total_explores": len(items),
            "output": out[:36000],
        }

    # Specific model / explore lookup: optionally filter fields by `search`, and slice from the FRONT
    if q and proc.returncode == 0:
        lines = combined.splitlines()
        tokens = [t for t in re.split(r"[\s,]+", q) if t]
        kept = [ln for i, ln in enumerate(lines) if i < 10 or any(tok in ln.lower() for tok in tokens)]
        combined = "\n".join(kept)

    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "output": combined[:24000],
    }


def run_publish_app(
    app_path: Path,
    title: str,
    dashboard_id: str | None = None,
    confirm_replace: bool = False,
) -> dict[str, Any]:
    """Invoke official `publish-data-app.py`.
    MUST ONLY be triggered by an explicit human confirmation action!
    """
    tool = SKILLS_DIR / "data-app-publisher" / "tools" / "publish-data-app.py"
    if not tool.is_file():
        return {"ok": False, "returncode": 1, "output": f"Missing {tool}"}
    cmd = [sys.executable, str(tool), "--def", str(app_path), "--title", str(title or app_path.parent.name)]
    if dashboard_id:
        cmd.extend(["--dashboard-id", str(dashboard_id)])
    if confirm_replace:
        cmd.append("--confirm-replace")
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=90)
    combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")

    envelope = None
    m_env = re.search(r"ERROR_ENVELOPE_JSON:\s*(\{.*\})", combined)
    if m_env:
        try:
            envelope = json.loads(m_env.group(1))
        except Exception:
            envelope = None

    url_match = re.search(r"https?://[^\s]+/dashboards/(\d+)", combined)
    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "output": combined.strip()[-5000:],
        "dashboardUrl": url_match.group(0) if url_match else None,
        "dashboardId": url_match.group(1) if url_match else dashboard_id,
        "errorEnvelope": envelope,
    }


# ---------------------------------------------------------------------------
# Deterministic Managed Page Filter Engine (`<app-select>` + `.da-filter-bar`)
# ---------------------------------------------------------------------------

_CP_FILTERS_RE = re.compile(
    r"/\*\s*CP_FILTERS_START\s*\*/[\s\S]*?const\s+__CP_FILTERS__\s*=\s*(\[[\s\S]*?\]);[\s\S]*?/\*\s*CP_FILTERS_END\s*\*/"
)
_CP_FILTER_METHODS_RE = re.compile(
    r"/\*\s*CP_FILTER_METHODS_START\s*\*/[\s\S]*?/\*\s*CP_FILTER_METHODS_END\s*\*/"
)

DATE_FILTER_PRESETS: list[dict[str, str]] = [
    {"value": "", "label": "All Time"},
    {"value": "7 days", "label": "Last 7 Days"},
    {"value": "30 days", "label": "Last 30 Days"},
    {"value": "90 days", "label": "Last 90 Days"},
    {"value": "12 months", "label": "Last 12 Months"},
    {"value": "this year", "label": "This Year"},
    {"value": "last year", "label": "Last Year"},
]


def list_app_filters(source: str) -> list[dict[str, Any]]:
    """Return all Copilot-managed page filters declared in `app.js`."""
    m = _CP_FILTERS_RE.search(source or "")
    if not m:
        return []
    try:
        items = json.loads(m.group(1))
        if isinstance(items, list):
            return [it for it in items if isinstance(it, dict) and it.get("field")]
    except Exception:
        pass
    return []


def _render_cp_filters_const(filters: list[dict[str, Any]]) -> str:
    return (
        "/* CP_FILTERS_START */\n"
        f"const __CP_FILTERS__ = {json.dumps(filters, indent=2)};\n"
        "/* CP_FILTERS_END */"
    )


def _cp_filter_methods_block(*, include_connected_cb: bool) -> str:
    conn_block = (
        """  connectedCallback() {
    super.connectedCallback();
    this._cpLoadFilterOptions();
  }

"""
        if include_connected_cb
        else ""
    )
    return (
        "  /* CP_FILTER_METHODS_START */\n"
        + conn_block
        + """  _cpInitFilters() {
    const initVals = {};
    const initOpts = {};
    for (const f of __CP_FILTERS__) {
      initVals[f.field] = String(f.defaultValue || '');
      initOpts[f.field] = Array.isArray(f.options) ? f.options : [];
    }
    this.cpFilters = initVals;
    this.cpFilterOptions = initOpts;
  }

  async _cpLoadFilterOptions() {
    const runner = window.DataApps && window.DataApps.queryRunner;
    if (typeof runner !== 'function') return;
    for (const f of __CP_FILTERS__) {
      if (!f.field || f.kind === 'date') continue;
      const mod = f.model || this.lookerModel || '';
      const exp = f.explore || this.explore || '';
      if (!mod || !exp) continue;
      try {
        const rows = await runner({
          model: mod,
          view: exp,
          fields: [f.field],
          sorts: [`${f.field} asc`],
          limit: '60',
        });
        const vals = [];
        const seen = new Set();
        for (const r of rows || []) {
          const raw = r ? r[f.field] : null;
          if (raw === null || raw === undefined) continue;
          const s = String(raw).trim();
          if (!s || seen.has(s)) continue;
          seen.add(s);
          vals.push({ value: s, label: s });
        }
        if (vals.length) {
          this.cpFilterOptions = { ...(this.cpFilterOptions || {}), [f.field]: vals };
        }
      } catch (_err) {
        // Keep pre-populated initial options on transient query failure
      }
    }
  }

  _cpMergeFilters(base = {}, opts = {}) {
    const out = { ...(base || {}) };
    const active = this.cpFilters || {};
    for (const f of __CP_FILTERS__) {
      const val = String(active[f.field] || '').trim();
      if (!val || val.toLowerCase() === 'all') continue;
      if (opts && opts.isTimeSeries && f.kind === 'date') continue;
      out[f.field] = val;
    }
    return out;
  }

  getEffectiveFilters(local = {}, opts = {}) {
    const base =
      typeof this._cpOrigGetEffectiveFilters === 'function'
        ? this._cpOrigGetEffectiveFilters(local, opts)
        : { ...(this.dashboardFilters || {}), ...(this.crossFilters || {}), ...(local || {}) };
    return this._cpMergeFilters(base, opts);
  }

  _cpSetFilter(field, rawVal) {
    const val = rawVal === null || rawVal === undefined ? '' : String(rawVal);
    this.cpFilters = { ...(this.cpFilters || {}), [field]: val };
  }

  _cpResetFilters() {
    const next = {};
    for (const f of __CP_FILTERS__) next[f.field] = '';
    this.cpFilters = next;
    if (typeof this.clearCrossFilters === 'function') this.clearCrossFilters();
  }

  _cpRenderFilterBar() {
    if (!__CP_FILTERS__.length) return '';
    const active = this.cpFilters || {};
    const optMap = this.cpFilterOptions || {};
    const hasActive = __CP_FILTERS__.some((f) => String(active[f.field] || '').trim() !== '');
    return html`
      <div class="da-filter-bar" style="display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;margin:0 0 14px 0;">
        ${__CP_FILTERS__.map((f) => {
          const cur = String(active[f.field] || '');
          const rawOpts = Array.isArray(optMap[f.field]) && optMap[f.field].length
            ? optMap[f.field]
            : (Array.isArray(f.options) ? f.options : []);
          const opts = f.kind === 'date'
            ? rawOpts
            : [{ value: '', label: `All ${f.label || f.field}` }, ...rawOpts.map((o) => (typeof o === 'object' ? o : { value: String(o), label: String(o) }))];
          return html`
            <app-select
              label=${f.label || f.field}
              .value=${cur}
              .options=${opts}
              @change=${(e) => {
                const v = e && e.detail && e.detail.value !== undefined ? e.detail.value : (e && e.target ? e.target.value : '');
                this._cpSetFilter(f.field, v);
              }}
            ></app-select>
          `;
        })}
        ${hasActive
          ? html`<button
              type="button"
              style="height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border-color,#cbd5e1);background:transparent;color:inherit;font-size:12px;font-weight:600;cursor:pointer;"
              @click=${() => this._cpResetFilters()}
            >Reset</button>`
          : ''}
      </div>
    `;
  }
  /* CP_FILTER_METHODS_END */"""
    )


def _wire_tiles_for_filter(source: str, *, model: str, explore: str) -> tuple[str, int]:
    """Ensure every matching `<app-chart>`, `<app-kpi>`, and `<app-grid>` on the page
    reads `this.getEffectiveFilters()` so filter selections always update the visuals.
    """
    meta = parse_app_header(source)
    page_sources = detect_page_sources(source)
    default_model = page_sources[0]["model"] if page_sources else (meta.get("looker_model") or "")
    default_explore = page_sources[0]["explore"] if page_sources else (meta.get("explore") or "")
    spans = scan_source_tiles(source)
    wired = 0
    out = source

    for sp in reversed(spans):
        if sp["tag"] not in ("app-chart", "app-kpi", "app-grid"):
            continue
        t_mod = sp.get("model") or default_model
        t_exp = sp.get("explore") or default_explore
        if model and t_mod and t_mod != model:
            continue
        if explore and t_exp and t_exp != explore:
            continue

        open_tag = out[sp["start"] : sp["open_end"] + 1]
        if "getEffectiveFilters" in open_tag:
            continue

        # Case 1: Hardcoded `filters: { ... }` inside `.query=${{ ... }}` -> wrap in getEffectiveFilters({ ... })
        m_qfilt = re.search(r"(\bfilters\s*:\s*)(\{[^{}]*\})", open_tag)
        if m_qfilt:
            new_open = open_tag[: m_qfilt.start()] + f"{m_qfilt.group(1)}this.getEffectiveFilters({m_qfilt.group(2)})" + open_tag[m_qfilt.end() :]
        else:
            # Case 2: Static `.filters=${...}` -> normalize to `.filters=${this.getEffectiveFilters()}`
            m_attr = re.search(r"\.filters\s*=\s*\$\{[^}]*\}", open_tag)
            if m_attr:
                new_open = open_tag[: m_attr.start()] + ".filters=${this.getEffectiveFilters()}" + open_tag[m_attr.end() :]
            else:
                # Case 3: No filters binding -> attach `.filters=${this.getEffectiveFilters()}` before `>`
                if open_tag.endswith("/>"):
                    new_open = open_tag[:-2].rstrip() + "\n            .filters=${this.getEffectiveFilters()} />"
                else:
                    new_open = open_tag[:-1].rstrip() + "\n            .filters=${this.getEffectiveFilters()}>"
        if new_open != open_tag:
            out = out[: sp["start"]] + new_open + out[sp["open_end"] + 1 :]
            wired += 1

    return out, wired


def _ensure_filter_scaffolding(source: str, filters: list[dict[str, Any]]) -> str:
    """Upsert `__CP_FILTERS__`, reactive `static properties`, constructor/connectedCallback hooks,
    managed filter methods, and `${this._cpRenderFilterBar()}` cleanly in any DataApp class.
    """
    out = source
    class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
    if not class_m:
        raise ValueError("Could not find a `class ... extends DataApp` definition in app.js.")

    # 1. Upsert `__CP_FILTERS__` right above the DataApp class
    const_block = _render_cp_filters_const(filters)
    if _CP_FILTERS_RE.search(out):
        out = _CP_FILTERS_RE.sub(lambda _m: const_block, out, count=1)
    else:
        out = out[: class_m.start()] + const_block + "\n\n" + out[class_m.start() :]

    # Re-locate class start after edit
    class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
    assert class_m is not None
    class_start = class_m.end()
    class_tail = out[class_start:]

    # 2. Ensure `cpFilters` & `cpFilterOptions` are declared in `static properties`
    sp_m = re.search(r"static\s+properties\s*=\s*\{", class_tail)
    if sp_m:
        if "cpFilters" not in class_tail[sp_m.start() : sp_m.start() + 800]:
            ins = class_start + sp_m.end()
            out = out[:ins] + "\n    cpFilters: { type: Object },\n    cpFilterOptions: { type: Object }," + out[ins:]
    else:
        out = (
            out[:class_start]
            + "\n  static properties = {\n    cpFilters: { type: Object },\n    cpFilterOptions: { type: Object },\n  };\n"
            + out[class_start:]
        )

    # 3. Ensure `constructor()` calls `this._cpInitFilters();`
    class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
    assert class_m is not None
    class_start = class_m.end()
    class_tail = out[class_start:]
    if "_cpInitFilters()" not in class_tail:
        ctor_m = re.search(r"constructor\s*\([^)]*\)\s*\{[\s\S]*?super\s*\([^)]*\)\s*;", class_tail)
        if ctor_m:
            ins = class_start + ctor_m.end()
            out = out[:ins] + "\n    this._cpInitFilters();" + out[ins:]
        else:
            out = (
                out[:class_start]
                + "\n  constructor() {\n    super();\n    this._cpInitFilters();\n  }\n"
                + out[class_start:]
            )

    # 4. Handle existing `connectedCallback()` vs injecting our own inside managed block
    class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
    assert class_m is not None
    class_start = class_m.end()
    tail_without_managed = _CP_FILTER_METHODS_RE.sub("", out[class_start:])
    has_user_connected = bool(re.search(r"\bconnectedCallback\s*\(\s*\)\s*\{", tail_without_managed))
    if has_user_connected and "_cpLoadFilterOptions()" not in tail_without_managed:
        class_tail = out[class_start:]
        cc_m = re.search(r"connectedCallback\s*\(\s*\)\s*\{[\s\S]*?super\.connectedCallback\s*\(\s*\)\s*;", class_tail)
        if cc_m:
            ins = class_start + cc_m.end()
            out = out[:ins] + "\n    this._cpLoadFilterOptions();" + out[ins:]
        else:
            cc_open = re.search(r"connectedCallback\s*\(\s*\)\s*\{", class_tail)
            if cc_open:
                ins = class_start + cc_open.end()
                out = out[:ins] + "\n    this._cpLoadFilterOptions();" + out[ins:]

    # 5. If the user's class already has a custom `getEffectiveFilters(...) {` method definition,
    #    preserve it as `_cpOrigGetEffectiveFilters(` (strictly matching definitions, never `this.getEffectiveFilters()` calls!).
    class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
    assert class_m is not None
    class_start = class_m.end()
    managed_m = _CP_FILTER_METHODS_RE.search(out, class_start)
    search_before = out[class_start : managed_m.start()] if managed_m else out[class_start:]
    search_after = out[managed_m.end() :] if managed_m else ""
    orig_gef_before = re.search(r"(?<![A-Za-z0-9_.])getEffectiveFilters(\s*\([^)]*\)\s*\{)", search_before)
    if orig_gef_before:
        s_abs = class_start + orig_gef_before.start()
        e_abs = class_start + orig_gef_before.end()
        out = out[:s_abs] + f"_cpOrigGetEffectiveFilters{orig_gef_before.group(1)}" + out[e_abs:]
    else:
        orig_gef_after = re.search(r"(?<![A-Za-z0-9_.])getEffectiveFilters(\s*\([^)]*\)\s*\{)", search_after)
        if orig_gef_after and managed_m:
            s_abs = managed_m.end() + orig_gef_after.start()
            e_abs = managed_m.end() + orig_gef_after.end()
            out = out[:s_abs] + f"_cpOrigGetEffectiveFilters{orig_gef_after.group(1)}" + out[e_abs:]

    # 6. Upsert managed filter methods block right before `render()`
    methods_block = _cp_filter_methods_block(include_connected_cb=not has_user_connected)
    if _CP_FILTER_METHODS_RE.search(out):
        out = _CP_FILTER_METHODS_RE.sub(lambda _m: methods_block, out, count=1)
    else:
        class_m = re.search(r"(?:export\s+)?class\s+[A-Za-z0-9_]+\s+extends\s+DataApp\s*\{", out)
        assert class_m is not None
        rend_m = re.search(r"\n\s*render\s*\(\s*\)\s*\{", out[class_m.end() :])
        if not rend_m:
            raise ValueError("Could not find `render()` inside DataApp class.")
        ins = class_m.end() + rend_m.start()
        out = out[:ins] + "\n\n" + methods_block + out[ins:]

    # 7. Inject `${this._cpRenderFilterBar()}` into `render()` once
    if "_cpRenderFilterBar()" not in out[out.find("render()") :]:
        rend_idx = out.find("render()")
        if rend_idx < 0:
            rm = re.search(r"\brender\s*\(\s*\)\s*\{", out)
            rend_idx = rm.start() if rm else 0
        rend_body = out[rend_idx:]
        anchor = (
            re.search(r"<div\s+class\s*=\s*['\"][^'\"]*\bda-tabs\b", rend_body)
            or re.search(r"<div\s+class\s*=\s*['\"][^'\"]*\bda-grid\b", rend_body)
            or re.search(r"<div\s+class\s*=\s*['\"][^'\"]*\bda-kpi-grid\b", rend_body)
            or re.search(r"</header>", rend_body)
        )
        if anchor:
            pos = rend_idx + (anchor.end() if anchor.group(0).startswith("</") else anchor.start())
            out = out[:pos] + "\n        ${this._cpRenderFilterBar()}\n        " + out[pos:]
        else:
            # Fallback: right after first `return html\``
            rh = re.search(r"return\s+html`", rend_body)
            if rh:
                pos = rend_idx + rh.end()
                out = out[:pos] + "\n        ${this._cpRenderFilterBar()}\n" + out[pos:]

    return out


def add_filter_to_source(
    source: str,
    *,
    field: str,
    label: str = "",
    model: str = "",
    explore: str = "",
    field_type: str = "string",
    initial_options: list[Any] | None = None,
    default_value: str = "",
) -> tuple[str, dict[str, Any]]:
    """Deterministically add or update a working reactive Looker filter dropdown on any Data App."""
    clean_field = str(field or "").strip()
    if not clean_field or "." not in clean_field:
        raise ValueError("Provide a valid LookML dimension field (e.g. 'orders.region').")

    meta = parse_app_header(source)
    page_sources = detect_page_sources(source)
    eff_model = str(model or "").strip() or (page_sources[0]["model"] if page_sources else meta.get("looker_model") or "")
    eff_explore = str(explore or "").strip() or (page_sources[0]["explore"] if page_sources else meta.get("explore") or "")
    clean_label = str(label or "").strip() or clean_field.split(".")[-1].replace("_", " ").title()
    ft = str(field_type or "string").strip().lower()
    is_date = ft.startswith("date") or ft in ("time", "timestamp") or any(
        clean_field.lower().endswith(suf) for suf in ("_date", "_month", "_year", "_week", "_quarter", "_time")
    )
    kind = "date" if is_date else "string"

    if kind == "date":
        norm_opts: list[dict[str, str]] = list(DATE_FILTER_PRESETS)
    else:
        norm_opts = []
        seen: set[str] = set()
        for raw_o in (initial_options or [])[:60]:
            if isinstance(raw_o, dict):
                v = str(raw_o.get("value") or "").strip()
                l = str(raw_o.get("label") or v).strip()
            else:
                v = str(raw_o or "").strip()
                l = v
            if not v or v.lower() == "all" or v in seen:
                continue
            seen.add(v)
            norm_opts.append({"value": v, "label": l})

    filters = list_app_filters(source)
    new_entry = {
        "field": clean_field,
        "label": clean_label,
        "model": eff_model,
        "explore": eff_explore,
        "kind": kind,
        "defaultValue": str(default_value or "").strip(),
        "options": norm_opts,
    }
    replaced = False
    for idx, existing in enumerate(filters):
        if existing.get("field") == clean_field:
            filters[idx] = new_entry
            replaced = True
            break
    if not replaced:
        filters.append(new_entry)

    updated = _ensure_filter_scaffolding(source, filters)
    updated, wired_count = _wire_tiles_for_filter(updated, model=eff_model, explore=eff_explore)
    return updated, {
        "filter": new_entry,
        "filters": filters,
        "wiredTiles": wired_count,
        "updated": replaced,
    }


def remove_filter_from_source(source: str, field: str) -> tuple[str, dict[str, Any]]:
    """Remove a managed page filter cleanly by LookML field name."""
    clean_field = str(field or "").strip()
    filters = list_app_filters(source)
    next_filters = [f for f in filters if f.get("field") != clean_field]
    if len(next_filters) == len(filters):
        return source, {"removed": False, "filters": filters}
    updated = _ensure_filter_scaffolding(source, next_filters)
    return updated, {"removed": True, "field": clean_field, "filters": next_filters}
