---
name: componentize-data-app-templates
description: Safely extract, package, and rebind both standard Looker Data App widgets and bespoke Canvas/SVG visuals across different LookML models and explores without runtime errors.
enabled: false
---

# Componentizing & Rebinding Data App Visuals

Follow these rules whenever creating, saving, or inserting reusable Data App templates.

## 1. Standard Looker Widgets (`<app-kpi>`, `<app-chart>`, `<app-grid>`)
- Strip host-specific local variable bindings before saving:
  - Replace `.filters=${effectiveFilters}` or `.filters=${filters}` with `.filters=${this.getEffectiveFilters()}`.
  - Remove host-local constants like `.options=${LOCAL_OPTIONS}`, `.columnDefs=${LOCAL_COLS}`, or `@app-grid-row-click=${(e) => this._localHandler(e)}` unless inlined as self-contained literals.
- When rebinding to a different target LookML model/explore:
  1. Call `explore_looker_model` on the target app's model and explore first — **never invent field names**.
  2. Replace `looker-model`, `explore`, and every field in `.query.fields` and `.query.sorts` with verified target fields of matching type (dimension -> dimension, measure -> measure).
  3. Update `title` / `label` and `format` / `value-format` to match the new metric.

## 2. Bespoke Custom Visuals (3D Globe, Canvas, SVG, Scrollytelling, Custom Panels)
- **NEVER save a raw HTML fragment** (`<div class="...">...`) that references parent class variables (`selGeo`, `METRIC_DEFS`, `fmtMetric`) or parent methods (`this._onGlobeDown()`, `this._draw()`). Pasting raw host HTML into another app causes a runtime `ReferenceError` inside `render()`.
- **ALWAYS package bespoke visuals as a self-contained Light-DOM `LitElement` custom element**:
  1. Define a unique custom element tag (`tpl-<slug>`, e.g. `tpl-telemetry-globe`).
  2. Use ONLY `LitElement`, `html`, and `nothing` (already exported by `/runtime/data-app.js`) — **zero extra imports**.
  3. Set `createRenderRoot() { return this; }` (Light DOM) and scope all `<style>` rules under `tpl-<slug>`.
  4. Expose clean semantic attributes (`looker-model`, `explore`, `dim-field`, `metric-field`, `title`, `color`) and fetch Looker rows internally via `window.DataApps.queryRunner({ model, view, fields, sorts, limit })`.
  5. Coerce every incoming metric with `parseFloat()` + `Number.isFinite()` and gracefully handle unknown/missing dimension values so arbitrary LookML explores never produce `NaN` coordinates.
  6. Save with `componentize_tile_to_template` passing `element_tag`, `element_code`, and a clean 1-line `custom_snippet` (`<tpl-... looker-model="..." explore="..." dim-field="..." metric-field="..." title="..."></tpl-...>`).

## 3. Rebinding & Post-Insert QA
- Before rebinding any inserted template, inspect the template with `manage_templates(action="get")` and discover target fields with `explore_looker_model`.
- After editing `app.js`, always verify via `verify-app.py` and confirm zero undeclared variables remain inside `render()`.