#!/usr/bin/env python3
"""Full-App Template Library for Looker Data App Copilot.

Implements PRD: Data Apps Studio Template Library (P0/P1):
  - 3 Looker-managed starter templates (focused on visual style & standout layouts)
  - Customer full-app templates saved by users with the `save_template` permission
  - Saves ONLY design, layout, and editable prompt (never query data or hardcoded rows)
  - Supports preview thumbnails (live PNG capture or crisp auto-generated SVG preview)
  - Supports instant field rebinding to any target LookML model + explore
"""

from __future__ import annotations

import base64
import datetime
import json
import re
from pathlib import Path
from typing import Any

import app_ops

COPILOT_DIR = Path(__file__).resolve().parents[1]
APP_TEMPLATES_DIR = COPILOT_DIR / "app-templates"
APP_TEMPLATES_DIR.mkdir(parents=True, exist_ok=True)


def _svg_to_data_url(svg: str) -> str:
    b64 = base64.b64encode(svg.strip().encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{b64}"


def generate_svg_thumbnail(
    title: str,
    palette: list[str] | None = None,
    *,
    dark: bool = False,
    kpis: int = 4,
    charts: int = 2,
    tables: int = 1,
    accent_label: str = "Looker Data App",
) -> str:
    """Generate a crisp, clean architectural wireframe preview thumbnail (640x380 SVG)
    showing the template's color palette, theme surface, and layout composition.
    """
    pal = [c for c in (palette or []) if isinstance(c, str) and c.startswith("#")]
    if len(pal) < 4:
        pal = (pal + ["#1a73e8", "#0d9488", "#f59e0b", "#6366f1"])[:4]
    c1, c2, c3, c4 = pal[0], pal[1], pal[2], pal[3]

    bg = "#0f172a" if dark else "#f8f7f4"
    card = "#1e293b" if dark else "#ffffff"
    border = "#334155" if dark else "#e2e8f0"
    ink = "#f8fafc" if dark else "#0f172a"
    muted = "#94a3b8" if dark else "#64748b"
    safe_title = (
        str(title or "App Template")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")[:38]
    )
    safe_sub = (
        str(accent_label or "Looker Data App")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")[:36]
    )

    # KPI boxes across top
    kpi_n = max(1, min(4, kpis or 4))
    kpi_w = int((592 - (kpi_n - 1) * 10) / kpi_n)
    kpi_svg = []
    kpi_cols = [c1, c2, c3, c4]
    for i in range(kpi_n):
        x = 24 + i * (kpi_w + 10)
        kc = kpi_cols[i % len(kpi_cols)]
        kpi_svg.append(
            f'<rect x="{x}" y="66" width="{kpi_w}" height="64" rx="10" fill="{card}" stroke="{border}" stroke-width="1.2"/>'
            f'<rect x="{x + 12}" y="78" width="52" height="6" rx="3" fill="{muted}" opacity="0.55"/>'
            f'<rect x="{x + 12}" y="92" width="68" height="12" rx="4" fill="{ink}" opacity="0.88"/>'
            f'<path d="M {x + 12} 118 Q {x + kpi_w * 0.38:.0f} 108, {x + kpi_w * 0.65:.0f} 114 T {x + kpi_w - 14} 106" '
            f'fill="none" stroke="{kc}" stroke-width="2.2" stroke-linecap="round"/>'
        )

    # Middle charts row
    chart_svg = (
        f'<rect x="24" y="142" width="376" height="136" rx="12" fill="{card}" stroke="{border}" stroke-width="1.2"/>'
        f'<rect x="38" y="156" width="110" height="7" rx="3.5" fill="{ink}" opacity="0.72"/>'
        f'<path d="M 40 248 C 95 212, 130 232, 185 196 C 240 168, 290 205, 382 174 L 382 260 L 40 260 Z" fill="{c1}" opacity="0.14"/>'
        f'<path d="M 40 248 C 95 212, 130 232, 185 196 C 240 168, 290 205, 382 174" fill="none" stroke="{c1}" stroke-width="3" stroke-linecap="round"/>'
        f'<path d="M 40 254 C 100 238, 150 246, 210 220 C 265 204, 315 224, 382 204" fill="none" stroke="{c2}" stroke-width="2.2" stroke-dasharray="4 3" stroke-linecap="round"/>'
        f'<rect x="412" y="142" width="204" height="136" rx="12" fill="{card}" stroke="{border}" stroke-width="1.2"/>'
        f'<rect x="426" y="156" width="88" height="7" rx="3.5" fill="{ink}" opacity="0.72"/>'
        f'<rect x="430" y="212" width="24" height="48" rx="4" fill="{c1}"/>'
        f'<rect x="464" y="190" width="24" height="70" rx="4" fill="{c2}"/>'
        f'<rect x="498" y="202" width="24" height="58" rx="4" fill="{c3}"/>'
        f'<rect x="532" y="178" width="24" height="82" rx="4" fill="{c4}"/>'
        f'<rect x="566" y="218" width="24" height="42" rx="4" fill="{c1}" opacity="0.65"/>'
    )

    # Bottom table / detail card
    tbl_svg = (
        f'<rect x="24" y="290" width="592" height="70" rx="10" fill="{card}" stroke="{border}" stroke-width="1.2"/>'
        f'<rect x="24" y="290" width="592" height="22" rx="10" fill="{c1}" opacity="{0.22 if dark else 0.12}"/>'
        f'<rect x="38" y="298" width="64" height="6" rx="3" fill="{ink}" opacity="0.7"/>'
        f'<rect x="190" y="298" width="54" height="6" rx="3" fill="{ink}" opacity="0.7"/>'
        f'<rect x="340" y="298" width="60" height="6" rx="3" fill="{ink}" opacity="0.7"/>'
        f'<rect x="490" y="298" width="70" height="6" rx="3" fill="{ink}" opacity="0.7"/>'
        f'<rect x="38" y="324" width="110" height="6" rx="3" fill="{muted}" opacity="0.5"/>'
        f'<rect x="190" y="324" width="76" height="6" rx="3" fill="{muted}" opacity="0.45"/>'
        f'<rect x="340" y="324" width="82" height="6" rx="3" fill="{muted}" opacity="0.45"/>'
        f'<rect x="490" y="324" width="60" height="6" rx="3" fill="{c2}" opacity="0.75"/>'
        f'<rect x="38" y="342" width="96" height="6" rx="3" fill="{muted}" opacity="0.4"/>'
        f'<rect x="190" y="342" width="64" height="6" rx="3" fill="{muted}" opacity="0.35"/>'
        f'<rect x="340" y="342" width="74" height="6" rx="3" fill="{muted}" opacity="0.35"/>'
        f'<rect x="490" y="342" width="52" height="6" rx="3" fill="{c3}" opacity="0.75"/>'
    )

    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 380" width="640" height="380">
  <rect width="640" height="380" fill="{bg}"/>
  <rect x="24" y="18" width="10" height="32" rx="5" fill="{c1}"/>
  <text x="44" y="33" font-family="Inter,system-ui,sans-serif" font-size="14" font-weight="700" fill="{ink}">{safe_title}</text>
  <text x="44" y="48" font-family="Inter,system-ui,sans-serif" font-size="10.5" font-weight="600" fill="{muted}">{safe_sub}</text>
  <circle cx="562" cy="34" r="6" fill="{c1}"/>
  <circle cx="578" cy="34" r="6" fill="{c2}"/>
  <circle cx="594" cy="34" r="6" fill="{c3}"/>
  <circle cx="610" cy="34" r="6" fill="{c4}"/>
  {''.join(kpi_svg)}
  {chart_svg}
  {tbl_svg}
</svg>"""
    return _svg_to_data_url(svg)


# ---------------------------------------------------------------------------
# 3 Looker-Managed Launch Starter Templates (PRD P0/P1)
# ---------------------------------------------------------------------------

_STARTER_EXECUTIVE_CODE = """/**
 * @title           {{TITLE}}
 * @description     Executive KPI & Trend Briefing powered by Looker Data Apps.
 * @toolkit-version {{TOOLKIT_VERSION}}
 */

import { DataApp, html } from '/runtime/data-app.js';

export class {{CLASS_NAME}} extends DataApp {
  constructor() {
    super();
    this.lookerModel = '{{MODEL}}';
    this.explore = '{{EXPLORE}}';
  }

  render() {
    const effectiveFilters = this.getEffectiveFilters();
    return html`
      <style>
        .tpl-exec-page {
          min-height: 100vh;
          background: #f8fafc;
          color: #0f172a;
          font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          padding: 24px 28px 36px;
        }
        .tpl-exec-header {
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 16px;
          margin-bottom: 18px;
          padding-bottom: 14px;
          border-bottom: 1px solid #e2e8f0;
        }
        .tpl-exec-kicker {
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #1a73e8;
          margin-bottom: 4px;
        }
        .tpl-exec-title {
          margin: 0;
          font-size: 24px;
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #0f172a;
        }
        .tpl-exec-sub {
          margin: 4px 0 0;
          font-size: 13px;
          color: #64748b;
        }
      </style>
      <div class="tpl-exec-page">
        <header class="tpl-exec-header">
          <div>
            <div class="tpl-exec-kicker">Executive Briefing · {{MODEL}} / {{EXPLORE}}</div>
            <h1 class="tpl-exec-title">{{TITLE}}</h1>
            <p class="tpl-exec-sub">Live governed LookML metrics, performance trends, and segment breakdown</p>
          </div>
        </header>

        <div class="da-grid">
          <app-kpi
            id="kpi-primary"
            cell="0 0 24 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M1_LABEL}}"
            subtitle="Primary KPI"
            color="#1a73e8"
            sparkline
            .query=${{
              fields: [{{KPI1_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="kpi-secondary"
            cell="24 0 24 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M2_LABEL}}"
            subtitle="Secondary Metric"
            color="#0d9488"
            sparkline
            .query=${{
              fields: [{{KPI2_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="kpi-tertiary"
            cell="48 0 24 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M3_LABEL}}"
            subtitle="Performance Signal"
            color="#6366f1"
            sparkline
            .query=${{
              fields: [{{KPI3_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="kpi-accent"
            cell="72 0 24 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M4_LABEL}}"
            subtitle="Tracking Metric"
            color="#f59e0b"
            sparkline
            .query=${{
              fields: [{{KPI4_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-chart
            id="chart-trend"
            cell="0 20 60 40"
            type="areaspline"
            title="{{M1_LABEL}} Trend"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#1a73e8"
            .query=${{
              fields: ['{{TREND_DIM}}', '{{M1}}'],
              sorts: ['{{TREND_DIM}} asc'],
              limit: '24',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-chart
            id="chart-breakdown"
            cell="60 20 36 40"
            type="bar"
            title="Top {{CAT_DIM_LABEL}}"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#0d9488"
            .query=${{
              fields: ['{{CAT_DIM}}', '{{M1}}'],
              sorts: ['{{M1}} desc'],
              limit: '10',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-grid
            id="table-detail"
            cell="0 62 96 42"
            title="Detailed Breakdown by {{CAT_DIM_LABEL}}"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            .query=${{
              fields: [{{TABLE_FIELDS}}],
              sorts: ['{{M1}} desc'],
              limit: '30',
            }}
            .filters=${effectiveFilters}
          ></app-grid>
        </div>
      </div>
    `;
  }
}

customElements.define('{{ELEMENT_NAME}}', {{CLASS_NAME}});
"""

_STARTER_COMMAND_DARK_CODE = """/**
 * @title           {{TITLE}}
 * @description     Operational Pulse Command Center (Dark Telemetry) powered by Looker Data Apps.
 * @toolkit-version {{TOOLKIT_VERSION}}
 */

import { DataApp, html } from '/runtime/data-app.js';

export class {{CLASS_NAME}} extends DataApp {
  constructor() {
    super();
    this.lookerModel = '{{MODEL}}';
    this.explore = '{{EXPLORE}}';
  }

  render() {
    const effectiveFilters = this.getEffectiveFilters();
    return html`
      <style>
        .tpl-cmd-page {
          min-height: 100vh;
          background: radial-gradient(circle at top right, #1e293b 0%, #0f172a 55%, #020617 100%);
          color: #f8fafc;
          font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          padding: 24px 28px 36px;
        }
        .tpl-cmd-page app-kpi,
        .tpl-cmd-page app-chart,
        .tpl-cmd-page app-grid {
          --da-card-bg: #111c33;
          --da-surface: #111c33;
          --da-border-color: #26344f;
          --da-text-primary: #f8fafc;
          --da-text-secondary: #94a3b8;
        }
        .tpl-cmd-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 20px;
          padding: 16px 20px;
          background: rgba(30, 41, 59, 0.72);
          border: 1px solid #334155;
          border-radius: 14px;
        }
        .tpl-cmd-badge {
          font-size: 11px;
          font-weight: 700;
          color: #38bdf8;
          background: rgba(56, 189, 248, 0.12);
          border: 1px solid rgba(56, 189, 248, 0.35);
          padding: 4px 10px;
          border-radius: 999px;
        }
        .tpl-cmd-title {
          margin: 0;
          font-size: 22px;
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #f8fafc;
        }
        .tpl-cmd-sub {
          margin: 3px 0 0;
          font-size: 12.5px;
          color: #94a3b8;
        }
      </style>
      <div class="tpl-cmd-page" data-theme="dark">
        <header class="tpl-cmd-header">
          <div>
            <h1 class="tpl-cmd-title">{{TITLE}}</h1>
            <p class="tpl-cmd-sub">Operational Telemetry · Live LookML Feed ({{MODEL}}.{{EXPLORE}})</p>
          </div>
          <span class="tpl-cmd-badge">LIVE TELEMETRY</span>
        </header>

        <div class="da-grid">
          <app-kpi
            id="cmd-kpi-1"
            cell="0 0 32 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M1_LABEL}}"
            subtitle="Primary Signal"
            color="#38bdf8"
            sparkline
            .query=${{
              fields: [{{KPI1_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="cmd-kpi-2"
            cell="32 0 32 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M2_LABEL}}"
            subtitle="Throughput"
            color="#2dd4bf"
            sparkline
            .query=${{
              fields: [{{KPI2_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="cmd-kpi-3"
            cell="64 0 32 18"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M3_LABEL}}"
            subtitle="Efficiency"
            color="#a78bfa"
            sparkline
            .query=${{
              fields: [{{KPI3_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-chart
            id="cmd-chart-column"
            cell="0 20 56 40"
            type="column"
            title="{{M1_LABEL}} Comparison"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#38bdf8"
            .query=${{
              fields: ['{{TREND_DIM}}', '{{M1}}'],
              sorts: ['{{TREND_DIM}} asc'],
              limit: '20',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-chart
            id="cmd-chart-donut"
            cell="56 20 40 40"
            type="donut"
            title="Share by {{CAT_DIM_LABEL}}"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#a78bfa"
            .query=${{
              fields: ['{{CAT_DIM}}', '{{M1}}'],
              sorts: ['{{M1}} desc'],
              limit: '8',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-grid
            id="cmd-table-ledger"
            cell="0 62 96 42"
            title="Operational Ledger"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            .query=${{
              fields: [{{TABLE_FIELDS}}],
              sorts: ['{{M1}} desc'],
              limit: '40',
            }}
            .filters=${effectiveFilters}
          ></app-grid>
        </div>
      </div>
    `;
  }
}

customElements.define('{{ELEMENT_NAME}}', {{CLASS_NAME}});
"""

_STARTER_EDITORIAL_CODE = """/**
 * @title           {{TITLE}}
 * @description     Editorial Deep-Dive Narrative powered by Looker Data Apps.
 * @toolkit-version {{TOOLKIT_VERSION}}
 */

import { DataApp, html } from '/runtime/data-app.js';

export class {{CLASS_NAME}} extends DataApp {
  constructor() {
    super();
    this.lookerModel = '{{MODEL}}';
    this.explore = '{{EXPLORE}}';
  }

  render() {
    const effectiveFilters = this.getEffectiveFilters();
    return html`
      <style>
        .tpl-ed-page {
          min-height: 100vh;
          background: #faf8f4;
          color: #1c1917;
          font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          padding: 28px 34px 44px;
        }
        .tpl-ed-masthead {
          border-top: 3px solid #1c1917;
          border-bottom: 1px solid #d6d3cd;
          padding: 16px 0 14px;
          margin-bottom: 22px;
        }
        .tpl-ed-eyebrow {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.12em;
          text-transform: uppercase;
          color: #b4532a;
          margin-bottom: 6px;
        }
        .tpl-ed-headline {
          margin: 0;
          font-family: Georgia, "Times New Roman", serif;
          font-size: 30px;
          font-weight: 700;
          letter-spacing: -0.02em;
          color: #1c1917;
        }
        .tpl-ed-dek {
          margin: 6px 0 0;
          font-size: 14px;
          color: #57534e;
          max-width: 720px;
        }
      </style>
      <div class="tpl-ed-page">
        <header class="tpl-ed-masthead">
          <div class="tpl-ed-eyebrow">Data Briefing · {{MODEL}} / {{EXPLORE}}</div>
          <h1 class="tpl-ed-headline">{{TITLE}}</h1>
          <p class="tpl-ed-dek">An editorial overview of headline metrics, trajectory over time, and leading segments.</p>
        </header>

        <div class="da-grid">
          <app-kpi
            id="ed-hero-kpi"
            cell="0 0 48 22"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M1_LABEL}}"
            subtitle="Headline Figure"
            color="#b4532a"
            sparkline
            .query=${{
              fields: [{{KPI1_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="ed-sub-kpi-1"
            cell="48 0 24 22"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M2_LABEL}}"
            subtitle="Supporting Metric"
            color="#2f6657"
            sparkline
            .query=${{
              fields: [{{KPI2_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-kpi
            id="ed-sub-kpi-2"
            cell="72 0 24 22"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            label="{{M3_LABEL}}"
            subtitle="Secondary Indicator"
            color="#3d5a80"
            sparkline
            .query=${{
              fields: [{{KPI3_FIELDS}}],
              sorts: [{{KPI_SORT}}],
              limit: '12',
            }}
            .filters=${effectiveFilters}
          ></app-kpi>

          <app-chart
            id="ed-chart-line"
            cell="0 24 52 40"
            type="spline"
            title="Trajectory: {{M1_LABEL}}"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#b4532a"
            .query=${{
              fields: ['{{TREND_DIM}}', '{{M1}}'],
              sorts: ['{{TREND_DIM}} asc'],
              limit: '24',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-chart
            id="ed-chart-rank"
            cell="52 24 44 40"
            type="bar"
            title="Leaders by {{CAT_DIM_LABEL}}"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            color="#2f6657"
            .query=${{
              fields: ['{{CAT_DIM}}', '{{M1}}'],
              sorts: ['{{M1}} desc'],
              limit: '10',
            }}
            .filters=${effectiveFilters}
          ></app-chart>

          <app-grid
            id="ed-table-summary"
            cell="0 66 96 40"
            title="Full Segment Table"
            looker-model="{{MODEL}}"
            explore="{{EXPLORE}}"
            .query=${{
              fields: [{{TABLE_FIELDS}}],
              sorts: ['{{M1}} desc'],
              limit: '25',
            }}
            .filters=${effectiveFilters}
          ></app-grid>
        </div>
      </div>
    `;
  }
}

customElements.define('{{ELEMENT_NAME}}', {{CLASS_NAME}});
"""


def get_looker_starter_templates() -> list[dict[str, Any]]:
    """Return the 3 official Looker-managed full-app starter templates."""
    return [
        {
            "id": "looker-executive-briefing",
            "name": "Executive KPI & Trend Briefing",
            "description": "Clean boardroom briefing with 4 sparkline KPI cards, an area trend chart, top-segment bar chart, and interactive detail table.",
            "category": "Executive",
            "source": "looker",
            "managedBy": "Looker",
            "author": "Looker Team",
            "prompt": (
                "Build a clean Executive KPI & Trend Briefing on a light slate surface (#f8fafc) with "
                "Looker Classic colors (#1a73e8, #0d9488, #6366f1, #f59e0b). Place 4 equal sparkline KPI cards "
                "across the top row, a wide area-spline trend chart beside a top-10 horizontal bar ranking in the "
                "middle, and a full-width sortable detail table at the bottom."
            ),
            "palette": ["#1a73e8", "#0d9488", "#6366f1", "#f59e0b"],
            "dark": False,
            "tileSummary": {"kpis": 4, "charts": 2, "tables": 1, "total": 7},
            "thumbnailDataUrl": generate_svg_thumbnail(
                "Executive KPI & Trend Briefing",
                ["#1a73e8", "#0d9488", "#6366f1", "#f59e0b"],
                dark=False,
                kpis=4,
                charts=2,
                tables=1,
                accent_label="Looker Starter · 4 KPIs · 2 Charts · Table",
            ),
            "templateCode": _STARTER_EXECUTIVE_CODE,
            "isStarterSlotTemplate": True,
            "savedAt": "2026-11-04T00:00:00Z",
        },
        {
            "id": "looker-operational-command",
            "name": "Operational Pulse Dark Command",
            "description": "High-contrast midnight telemetry command center with 3 wide KPI signals, column comparison, share donut, and operational ledger.",
            "category": "Operations",
            "source": "looker",
            "managedBy": "Looker",
            "author": "Looker Team",
            "prompt": (
                "Create a dark-mode Operational Pulse Command Center on a deep midnight navy gradient (#0f172a) "
                "with electric sky, teal, and violet accents (#38bdf8, #2dd4bf, #a78bfa, #f472b6). Feature 3 wide "
                "sparkline KPI telemetry cards, a column comparison chart paired with a share-of-total donut chart, "
                "and a full-width operational ledger table."
            ),
            "palette": ["#38bdf8", "#2dd4bf", "#a78bfa", "#f472b6"],
            "dark": True,
            "tileSummary": {"kpis": 3, "charts": 2, "tables": 1, "total": 6},
            "thumbnailDataUrl": generate_svg_thumbnail(
                "Operational Pulse Dark Command",
                ["#38bdf8", "#2dd4bf", "#a78bfa", "#f472b6"],
                dark=True,
                kpis=3,
                charts=2,
                tables=1,
                accent_label="Looker Starter · Dark Telemetry",
            ),
            "templateCode": _STARTER_COMMAND_DARK_CODE,
            "isStarterSlotTemplate": True,
            "savedAt": "2026-11-04T00:00:00Z",
        },
        {
            "id": "looker-editorial-narrative",
            "name": "Editorial Deep-Dive Narrative",
            "description": "Warm broadsheet magazine layout with Georgia serif masthead, hero spotlight KPI, smooth trajectory spline, and ranked leaders.",
            "category": "Editorial",
            "source": "looker",
            "managedBy": "Looker",
            "author": "Looker Team",
            "prompt": (
                "Design a warm Editorial Deep-Dive Narrative on paper cream (#faf8f4) with a newspaper masthead "
                "and terracotta, pine, and slate accents (#b4532a, #2f6657, #3d5a80, #c88a2e). Lead with a double-wide "
                "hero KPI alongside two supporting metrics, followed by a trajectory spline chart, a ranked leaders bar "
                "chart, and a clean full-segment summary table."
            ),
            "palette": ["#b4532a", "#2f6657", "#3d5a80", "#c88a2e"],
            "dark": False,
            "tileSummary": {"kpis": 3, "charts": 2, "tables": 1, "total": 6},
            "thumbnailDataUrl": generate_svg_thumbnail(
                "Editorial Deep-Dive Narrative",
                ["#b4532a", "#2f6657", "#3d5a80", "#c88a2e"],
                dark=False,
                kpis=3,
                charts=2,
                tables=1,
                accent_label="Looker Starter · Broadsheet Editorial",
            ),
            "templateCode": _STARTER_EDITORIAL_CODE,
            "isStarterSlotTemplate": True,
            "savedAt": "2026-11-04T00:00:00Z",
        },
    ]


# ---------------------------------------------------------------------------
# Usage Counters + Sanitization + Auto Prompt Extraction
# ---------------------------------------------------------------------------

def _load_usage_map(tdir: Path) -> dict[str, int]:
    p = tdir / "_usage.json"
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _bump_usage(template_id: str, tdir: Path) -> int:
    tdir.mkdir(parents=True, exist_ok=True)
    m = _load_usage_map(tdir)
    m[template_id] = int(m.get(template_id, 0)) + 1
    (tdir / "_usage.json").write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")
    # Also persist inside customer JSON file if it exists
    cust = tdir / f"{app_ops.slugify(template_id, '')}.json"
    if cust.is_file():
        try:
            rec = json.loads(cust.read_text(encoding="utf-8"))
            rec["usageCount"] = m[template_id]
            cust.write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")
        except Exception:
            pass
    return m[template_id]


def sanitize_app_for_template(source: str) -> str:
    """Strip Looker dashboard binding, internal URLs, and personal metadata so a saved
    App Template stores ONLY reusable design, layout, and component structure (no data!).
    """
    code = source
    code = re.sub(r"^\s*\*\s*@looker-dashboard-id[^\n]*\n?", "", code, flags=re.MULTILINE)
    code = re.sub(r"^\s*\*\s*@looker-instance[^\n]*\n?", "", code, flags=re.MULTILINE)
    code = re.sub(r"^\s*\*\s*@created-by[^\n]*\n?", "", code, flags=re.MULTILINE)
    code = re.sub(r"^\s*\*\s*@created-at[^\n]*\n?", "", code, flags=re.MULTILINE)
    code = re.sub(r"^\s*window\.__lookerDataAppMeta\s*=\s*Object\.assign\([^\n]+\n?", "", code, flags=re.MULTILINE)
    return code


def extract_palette_from_source(source: str) -> list[str]:
    """Pull up to 4 representative non-gray accent hex colors from an app's source."""
    found = re.findall(r"#[0-9a-fA-F]{6}\b", source)
    out: list[str] = []
    neutrals = {"#ffffff", "#000000", "#f8fafc", "#f1f5f9", "#e2e8f0", "#cbd5e1", "#94a3b8", "#64748b", "#475569", "#334155", "#1e293b", "#0f172a", "#020617", "#faf8f4", "#f8f7f4", "#1c1917"}
    for hx in found:
        low = hx.lower()
        if low in neutrals or low in out:
            continue
        out.append(low)
        if len(out) >= 4:
            break
    return out or ["#1a73e8", "#0d9488", "#6366f1", "#f59e0b"]


def build_default_design_prompt(source: str, title: str = "") -> str:
    """Generate a clean, editable design prompt describing an app's visual layout,
    palette, and component composition — with zero proprietary data or field values.
    """
    tiles = app_ops.scan_source_tiles(source)
    kpis = [t for t in tiles if t["tag"] == "app-kpi"]
    charts = [t for t in tiles if t["tag"] == "app-chart"]
    tables = [t for t in tiles if t["tag"] == "app-grid"]
    custom = [t for t in tiles if t["tag"] not in ("app-kpi", "app-chart", "app-grid")]
    pal = extract_palette_from_source(source)
    chart_types = sorted({str(c.get("type") or "column") for c in charts})
    is_dark = bool(re.search(r'data-theme\s*=\s*["\']dark["\']|background:\s*#0[0-9a-f]{5}', source, re.IGNORECASE))

    parts = [
        f"Build a {'dark-themed' if is_dark else 'light-themed'} Data App inspired by \"{title or 'this layout'}\" "
        f"using palette {', '.join(pal)}."
    ]
    comp_bits = []
    if kpis:
        comp_bits.append(f"{len(kpis)} KPI card{'s' if len(kpis) != 1 else ''}")
    if charts:
        ct = f" ({', '.join(chart_types[:4])})" if chart_types else ""
        comp_bits.append(f"{len(charts)} chart{'s' if len(charts) != 1 else ''}{ct}")
    if tables:
        comp_bits.append(f"{len(tables)} data table{'s' if len(tables) != 1 else ''}")
    if custom:
        comp_bits.append(f"{len(custom)} custom visual component{'s' if len(custom) != 1 else ''}")
    if comp_bits:
        parts.append(f"Preserve the layout structure featuring {', '.join(comp_bits)}.")
    parts.append("Bind every visual slot to verified LookML dimensions and measures from the chosen model and explore.")
    return " ".join(parts)


def summarize_tiles(source: str) -> dict[str, int]:
    tiles = app_ops.scan_source_tiles(source)
    return {
        "kpis": sum(1 for t in tiles if t["tag"] == "app-kpi"),
        "charts": sum(1 for t in tiles if t["tag"] == "app-chart"),
        "tables": sum(1 for t in tiles if t["tag"] == "app-grid"),
        "custom": sum(1 for t in tiles if t["tag"] not in ("app-kpi", "app-chart", "app-grid")),
        "total": len(tiles),
    }


# ---------------------------------------------------------------------------
# Full-App Template Store CRUD
# ---------------------------------------------------------------------------

def list_app_templates(app_templates_dir: Path | None = None) -> list[dict[str, Any]]:
    tdir = app_templates_dir or APP_TEMPLATES_DIR
    tdir.mkdir(parents=True, exist_ok=True)
    usage = _load_usage_map(tdir)

    starters = []
    for st in get_looker_starter_templates():
        item = {k: v for k, v in st.items() if k != "templateCode"}
        item["usageCount"] = int(usage.get(st["id"], 0))
        starters.append(item)

    customs: list[dict[str, Any]] = []
    for p in sorted(tdir.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        if p.name.startswith("_"):
            continue
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
            if not isinstance(rec, dict) or not rec.get("id"):
                continue
            item = {k: v for k, v in rec.items() if k != "templateCode"}
            item["source"] = "customer"
            item["usageCount"] = int(usage.get(rec["id"], rec.get("usageCount", 0)))
            customs.append(item)
        except Exception:
            continue

    return starters + customs


def get_app_template(template_id: str, app_templates_dir: Path | None = None) -> dict[str, Any] | None:
    for st in get_looker_starter_templates():
        if st["id"] == template_id:
            return st
    tdir = app_templates_dir or APP_TEMPLATES_DIR
    safe = app_ops.slugify(template_id, "")
    p = tdir / f"{safe}.json"
    if not p.is_file():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def save_app_template(
    *,
    name: str,
    source_code: str,
    description: str = "",
    prompt: str = "",
    category: str = "Team Template",
    author: str = "Creator",
    source_app: str = "",
    thumbnail_data_url: str = "",
    app_templates_dir: Path | None = None,
) -> dict[str, Any]:
    tdir = app_templates_dir or APP_TEMPLATES_DIR
    tdir.mkdir(parents=True, exist_ok=True)

    clean_name = name.strip() or "Untitled App Template"
    tid = app_ops.slugify(clean_name, "app-template")
    # Avoid colliding with reserved Looker starter IDs
    if tid in {s["id"] for s in get_looker_starter_templates()}:
        tid = f"custom-{tid}"

    sanitized_code = sanitize_app_for_template(source_code)
    palette = extract_palette_from_source(sanitized_code)
    tsum = summarize_tiles(sanitized_code)
    is_dark = bool(re.search(r'data-theme\s*=\s*["\']dark["\']|background:\s*#0[0-9a-f]{5}', sanitized_code, re.IGNORECASE))

    thumb = thumbnail_data_url.strip()
    if not thumb.startswith("data:image/"):
        thumb = generate_svg_thumbnail(
            clean_name,
            palette,
            dark=is_dark,
            kpis=tsum["kpis"],
            charts=tsum["charts"],
            tables=tsum["tables"],
            accent_label=f"Team Template · {tsum['total']} tiles",
        )

    record = {
        "id": tid,
        "name": clean_name,
        "description": description.strip() or f"Reusable full-app design ({tsum['total']} visuals · design & prompt only, no data).",
        "category": category.strip() or "Team Template",
        "source": "customer",
        "managedBy": "Customer",
        "author": author.strip() or "Creator",
        "sourceApp": source_app,
        "prompt": prompt.strip(),  # Author may explicitly clear/remove the prompt!
        "palette": palette,
        "dark": is_dark,
        "tileSummary": tsum,
        "thumbnailDataUrl": thumb,
        "templateCode": sanitized_code,
        "isStarterSlotTemplate": False,
        "usageCount": 0,
        "savedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    (tdir / f"{tid}.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return {k: v for k, v in record.items() if k != "templateCode"}


def delete_app_template(template_id: str, app_templates_dir: Path | None = None) -> bool:
    if template_id in {s["id"] for s in get_looker_starter_templates()}:
        raise ValueError("Looker-managed starter templates cannot be deleted.")
    tdir = app_templates_dir or APP_TEMPLATES_DIR
    safe = app_ops.slugify(template_id, "")
    p = tdir / f"{safe}.json"
    if p.is_file():
        p.unlink()
        return True
    return False


# ---------------------------------------------------------------------------
# Smart Instant Field Mapping when Applying a Full-App Template
# ---------------------------------------------------------------------------

def _pick_target_fields(explore_schema: dict[str, Any] | None) -> dict[str, Any]:
    """Select verified LookML dimensions (time + category) and up to 4 numeric measures
    from a target LookML explore schema so applied templates render real live data immediately.
    """
    dims = list((explore_schema or {}).get("dimensions") or [])
    meas = list((explore_schema or {}).get("measures") or [])

    # Prefer month/date/year time dimension for trends & sparklines
    time_dims = [
        d for d in dims
        if d.get("isTime") or any(k in str(d.get("name", "")).lower() for k in ("month", "date", "week", "year", "quarter"))
    ]
    time_dims.sort(
        key=lambda d: (
            0 if "month" in d["name"].lower() else
            1 if "date" in d["name"].lower() else
            2 if "year" in d["name"].lower() else 3
        )
    )
    time_dim = time_dims[0] if time_dims else None

    # Prefer clean business categorical dimensions (never raw coordinates, zipcodes, IDs, or emails!)
    cat_dims = [
        d for d in dims
        if d is not time_dim
        and not d.get("isTime")
        and str(d.get("type") or "").lower() not in ("location", "zipcode", "yesno", "number", "tier")
        and not re.search(
            r"(\.id$|_id$|uuid|email|phone|address|street|location|lat|lon|coord|zip|postal|ip_)",
            str(d.get("name", "")).lower(),
        )
    ]

    def _dim_rank(d: dict[str, Any]) -> tuple[int, str]:
        nm = str(d.get("name", "")).lower()
        if any(k in nm for k in ("category", "brand", "department", "channel", "segment")):
            return (0, nm)
        if any(k in nm for k in ("region", "country", "state", "traffic_source", "status", "type")):
            return (1, nm)
        if "name" in nm:
            return (2, nm)
        return (3, nm)

    cat_dims.sort(key=_dim_rank)
    cat_dim = cat_dims[0] if cat_dims else (dims[0] if dims else None)
    trend_dim = time_dim or cat_dim

    # Pick up to 4 distinct numeric measures (prefer headline totals/revenue/sales ahead of averages/margins)
    def _m_rank(m: dict[str, Any]) -> tuple[int, str]:
        nm = str(m.get("name", "")).lower()
        if any(k in nm for k in ("total_sale", "gross_sales", "total_revenue", "net_revenue", "revenue", "sales")):
            return (0, nm)
        if any(k in nm for k in ("total", "amount", "gross", "profit")):
            return (1, nm)
        if any(k in nm for k in ("count", "orders", "users", "volume")):
            return (2, nm)
        if any(k in nm for k in ("avg", "average", "margin", "rate", "mean")):
            return (3, nm)
        return (4, nm)

    sorted_meas = sorted(meas, key=_m_rank)
    picked_meas = sorted_meas[:4]
    while len(picked_meas) < 4 and picked_meas:
        picked_meas.append(picked_meas[len(picked_meas) % len(sorted_meas)])

    return {
        "timeDim": time_dim,
        "trendDim": trend_dim,
        "catDim": cat_dim,
        "measures": picked_meas,
        "allDims": dims,
        "allMeasures": sorted_meas,
    }


def _rebind_customer_template_code(
    code: str,
    *,
    target_title: str,
    target_slug: str,
    target_model: str,
    target_explore: str,
    explore_schema: dict[str, Any] | None,
) -> str:
    """Rebind a saved customer full-app template's LookML model, explore, and fields
    to a target model/explore while preserving 100% of its CSS, theme, and layout.
    """
    out = sanitize_app_for_template(code)
    tk_ver = app_ops.get_toolkit_version()
    el_name = app_ops.slugify(target_slug or target_title, "data-app")
    if "-" not in el_name:
        el_name = f"da-{el_name}"
    cls_name = "".join(p.capitalize() for p in re.split(r"[^a-zA-Z0-9]+", el_name) if p) + "App"

    # Update header @title and @toolkit-version
    if re.search(r"@title\s+", out):
        out = re.sub(r"(@title\s+)[^\n]+", rf"\g<1>{target_title}", out, count=1)
    else:
        out = f"/**\n * @title           {target_title}\n * @toolkit-version {tk_ver}\n */\n" + out

    # Ensure unique class & custom element name so new apps never collide
    m_cls = re.search(r"export\s+class\s+([A-Za-z0-9_]+)\s+extends\s+DataApp", out)
    if m_cls and m_cls.group(1) != cls_name:
        old_cls = m_cls.group(1)
        out = re.sub(rf"\b{re.escape(old_cls)}\b", cls_name, out)
    out = re.sub(
        r"customElements\.define\(\s*['\"][^'\"]+['\"]\s*,\s*([A-Za-z0-9_]+)\s*\)",
        f"customElements.define('{el_name}', {cls_name})",
        out,
        count=1,
    )

    if not target_model or not target_explore:
        return out

    # Replace model & explore assignments and attributes
    out = re.sub(r"(this\.lookerModel\s*=\s*)['\"][^'\"]*['\"]", rf"\g<1>'{target_model}'", out)
    out = re.sub(r"(this\.explore\s*=\s*)['\"][^'\"]*['\"]", rf"\g<1>'{target_explore}'", out)
    out = re.sub(r"""(looker-model\s*=\s*)(?:"[^"]*"|'[^']*')""", rf'\g<1>"{target_model}"', out)
    out = re.sub(r"""(\bexplore\s*=\s*)(?:"[^"]*"|'[^']*')""", rf'\g<1>"{target_explore}"', out)
    out = re.sub(r"""(\bmodel\s*:\s*)(?:"[^"]*"|'[^']*')""", rf"\g<1>'{target_model}'", out)

    # Map existing LookML fields found in source -> verified target fields
    picked = _pick_target_fields(explore_schema)
    all_dims = picked["allDims"]
    all_meas = picked["allMeasures"]
    if not all_dims and not all_meas:
        return out

    # Detect existing `view.field` references inside query blocks / attributes
    old_fields: list[str] = []
    for m in re.finditer(r"""['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]""", out):
        f = m.group(1)
        if f not in old_fields and not f.startswith(("http", "www.", "data-app")):
            # Skip file extensions like `.js`, `.css`, `.png`
            if f.split(".")[-1].lower() in ("js", "mjs", "css", "png", "jpg", "svg", "json", "html", "com", "org", "net"):
                continue
            old_fields.append(f)

    if not old_fields:
        return out

    # Classify old fields heuristically into time dims, categorical dims, and measures
    time_re = re.compile(r"(date|month|year|week|quarter|time|day|created|updated)", re.IGNORECASE)
    meas_re = re.compile(r"(total|sum|avg|average|mean|count|revenue|sales|price|cost|margin|rate|amount|profit|qty|quantity|score|pct|percent|ratio|min_|max_)", re.IGNORECASE)

    mapping: dict[str, str] = {}
    dim_idx = 0
    meas_idx = 0
    for old_f in old_fields:
        short = old_f.split(".")[-1]
        if time_re.search(short) and picked["timeDim"]:
            mapping[old_f] = picked["timeDim"]["name"]
        elif meas_re.search(short) and all_meas:
            mapping[old_f] = all_meas[meas_idx % len(all_meas)]["name"]
            meas_idx += 1
        elif all_dims:
            non_time = [d for d in all_dims if d is not picked["timeDim"]] or all_dims
            mapping[old_f] = non_time[dim_idx % len(non_time)]["name"]
            dim_idx += 1
        elif all_meas:
            mapping[old_f] = all_meas[meas_idx % len(all_meas)]["name"]
            meas_idx += 1

    # Replace exact quoted field references and sort expressions
    for old_f, new_f in mapping.items():
        out = re.sub(rf"""(['"]){re.escape(old_f)}(\s+(?:asc|desc))?\1""", rf"\g<1>{new_f}\g<2>\g<1>", out)

    return out


def render_app_from_template(
    template: dict[str, Any],
    *,
    target_title: str,
    target_slug: str,
    target_model: str,
    target_explore: str,
    explore_schema: dict[str, Any] | None = None,
    app_templates_dir: Path | None = None,
) -> str:
    """Instantiate a full-app template (Looker starter or customer template) bound cleanly
    to the target LookML model & explore with real verified fields.
    """
    tdir = app_templates_dir or APP_TEMPLATES_DIR
    _bump_usage(str(template.get("id") or ""), tdir)

    raw_code = str(template.get("templateCode") or "")
    if not template.get("isStarterSlotTemplate"):
        return _rebind_customer_template_code(
            raw_code,
            target_title=target_title,
            target_slug=target_slug,
            target_model=target_model,
            target_explore=target_explore,
            explore_schema=explore_schema,
        )

    picked = _pick_target_fields(explore_schema)
    trend_dim = picked["trendDim"]
    cat_dim = picked["catDim"] or trend_dim
    meas = picked["measures"]

    m1 = meas[0] if len(meas) > 0 else {"name": f"{target_explore}.count", "label": "Total Count"}
    m2 = meas[1] if len(meas) > 1 else m1
    m3 = meas[2] if len(meas) > 2 else m1
    m4 = meas[3] if len(meas) > 3 else m2

    trend_name = trend_dim["name"] if trend_dim else (cat_dim["name"] if cat_dim else m1["name"])
    cat_name = cat_dim["name"] if cat_dim else trend_name
    cat_label = (cat_dim.get("label") if cat_dim else "Segment") or "Segment"

    def _kpi_fields(m_obj: dict[str, Any]) -> str:
        if picked["timeDim"]:
            return f"'{picked['timeDim']['name']}', '{m_obj['name']}'"
        return f"'{m_obj['name']}'"

    kpi_sort = f"'{picked['timeDim']['name']} desc'" if picked["timeDim"] else f"'{m1['name']} desc'"

    tbl_fields_list: list[str] = []
    for f in [cat_name, m1["name"], m2["name"], m3["name"], m4["name"]]:
        if f and f not in tbl_fields_list:
            tbl_fields_list.append(f)
    table_fields_js = ", ".join(f"'{f}'" for f in tbl_fields_list)

    el_name = app_ops.slugify(target_slug or target_title, "data-app")
    if "-" not in el_name:
        el_name = f"da-{el_name}"
    cls_name = "".join(p.capitalize() for p in re.split(r"[^a-zA-Z0-9]+", el_name) if p) + "App"

    replacements = {
        "{{TITLE}}": target_title.replace("'", "\\'"),
        "{{TOOLKIT_VERSION}}": app_ops.get_toolkit_version(),
        "{{MODEL}}": target_model,
        "{{EXPLORE}}": target_explore,
        "{{CLASS_NAME}}": cls_name,
        "{{ELEMENT_NAME}}": el_name,
        "{{TREND_DIM}}": trend_name,
        "{{CAT_DIM}}": cat_name,
        "{{CAT_DIM_LABEL}}": cat_label,
        "{{M1}}": m1["name"],
        "{{M1_LABEL}}": m1.get("label") or m1["name"].split(".")[-1].replace("_", " ").title(),
        "{{M2}}": m2["name"],
        "{{M2_LABEL}}": m2.get("label") or m2["name"].split(".")[-1].replace("_", " ").title(),
        "{{M3}}": m3["name"],
        "{{M3_LABEL}}": m3.get("label") or m3["name"].split(".")[-1].replace("_", " ").title(),
        "{{M4}}": m4["name"],
        "{{M4_LABEL}}": m4.get("label") or m4["name"].split(".")[-1].replace("_", " ").title(),
        "{{KPI1_FIELDS}}": _kpi_fields(m1),
        "{{KPI2_FIELDS}}": _kpi_fields(m2),
        "{{KPI3_FIELDS}}": _kpi_fields(m3),
        "{{KPI4_FIELDS}}": _kpi_fields(m4),
        "{{KPI_SORT}}": kpi_sort,
        "{{TABLE_FIELDS}}": table_fields_js,
    }
    rendered = raw_code
    for k, v in replacements.items():
        rendered = rendered.replace(k, str(v))
    return rendered
