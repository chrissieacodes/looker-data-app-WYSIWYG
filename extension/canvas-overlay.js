/**
 * Lightweight Direct-Manipulation WYSIWYG Overlay injected into the Live Data App frame.
 *
 * Key guarantees:
 *   1. ZERO iframe reloads for drag/move, resize, swap, rename, recolor, or delete —
 *      all visual updates patch the live mounted DOM & reflow Highcharts in 0ms!
 *   2. ZERO raw CSS or `cell="x y w h"` coordinate jargon shown to the user.
 *   3. Automatic Highcharts ResizeObserver keeps charts strictly inside grid cells.
 */

export function initCanvasOverlay({ slug, appElement, editMode = true, allowOverlap: initOverlap = false }) {
  let isEditMode = Boolean(editMode);
  let allowOverlap = Boolean(initOverlap);
  let selectedTile = null;
  let hoveredEl = null;
  let selectedPart = null;
  let pickElementMode = false;
  let tiles = [];
  let dragState = null;
  let lastPointer = { clientX: null, clientY: null };
  let queryIndex = new Map(); // tileId -> { model, explore, fields, filters, sorts, limit, exploreUrl }
  let lookerInstanceUrl = '';
  let exploreHoverTile = null;

  function computePasteTarget(copiedWidthCols = null) {
    const px = lastPointer.clientX;
    const py = lastPointer.clientY;
    const hoverHit = px !== null && py !== null ? findTileAtPoint(px, py) : null;
    // Find the `.da-grid` under the cursor (supports multi-tab apps with multiple `.da-grid`s!)
    const grids = Array.from(appElement.querySelectorAll('.da-grid'));
    let gridEl = null;
    if (px !== null && py !== null) {
      gridEl = grids.find((g) => {
        const r = g.getBoundingClientRect();
        return r.width > 0 && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      });
    }
    if (!gridEl && selectedTile?.el) gridEl = selectedTile.el.closest('.da-grid');
    if (!gridEl) gridEl = grids.find((g) => g.getBoundingClientRect().width > 0) || null;

    let gridPos = null;
    if (gridEl && px !== null && py !== null) {
      const r = gridEl.getBoundingClientRect();
      if (r.width > 40) {
        const colW = r.width / 96;
        const cursorCol = Math.max(0, Math.min(96, (px - r.left) / colW));
        const wCols = copiedWidthCols || selectedTile?.cell?.[2] || 48;
        const colStep = allowOverlap ? 1 : 4;
        const rowStep = allowOverlap ? 1 : 2;
        const rawCol = cursorCol - wCols / 2;
        const snappedX = Math.max(0, Math.min(96 - wCols, Math.round(rawCol / colStep) * colStep));
        const rawRow = (py - r.top) / 8;
        const snappedY = Math.max(0, Math.round(rawRow / rowStep) * rowStep);
        gridPos = { x: snappedX, y: snappedY, cursorCol: Number(cursorCol.toFixed(2)) };
      }
    }
    // If cursor is in empty space inside a multi-tab `.da-grid`, anchor to a tile in THAT grid
    let anchorTile = hoverHit;
    if (!anchorTile && gridEl) {
      const inGrid = tiles.filter((t) => gridEl.contains(t.el));
      if (inGrid.length) anchorTile = inGrid[inGrid.length - 1];
    }
    return {
      gridPos,
      hoverTile: anchorTile ? serializeTile(anchorTile) : null,
    };
  }

  const style = document.createElement('style');
  style.textContent = `
    #cp-overlay-root {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483000;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .cp-hover-box {
      position: fixed;
      border: 1.5px dashed rgba(79, 70, 229, 0.72);
      background: rgba(79, 70, 229, 0.035);
      border-radius: 12px;
      pointer-events: none;
      transition: all 60ms ease-out;
      display: none;
    }
    .cp-select-box {
      position: fixed;
      border: 2px solid #4f46e5;
      box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.14);
      border-radius: 12px;
      pointer-events: none;
      display: none;
    }
    .cp-drag-handle {
      position: absolute;
      top: -13px;
      left: 10px;
      background: #4f46e5;
      color: #fff;
      font-size: 11px;
      font-weight: 600;
      padding: 3px 10px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      cursor: grab;
      pointer-events: auto;
      user-select: none;
      box-shadow: 0 3px 10px rgba(15, 23, 42, 0.18);
      white-space: nowrap;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .cp-drag-handle:active { cursor: grabbing; }
    .cp-explore-btn {
      position: fixed;
      z-index: 2147483005;
      pointer-events: auto;
      display: none;
      align-items: center;
      gap: 4px;
      height: 24px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid rgba(26, 115, 232, 0.28);
      background: rgba(255, 255, 255, 0.96);
      color: #1a73e8;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(6px);
      white-space: nowrap;
      transition: background 120ms ease, transform 120ms ease, box-shadow 120ms ease;
    }
    .cp-explore-btn:hover {
      background: #1a73e8;
      color: #ffffff;
      border-color: #1a73e8;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(26, 115, 232, 0.28);
    }
    /* 8-Way All-Sides & Corners Resize Handles */
    .cp-rh {
      position: absolute;
      background: #ffffff;
      border: 2px solid #4f46e5;
      pointer-events: auto;
      box-shadow: 0 2px 6px rgba(15, 23, 42, 0.22);
      display: none;
      transition: transform 100ms ease, background 100ms ease;
    }
    .cp-rh:hover { background: #eef2ff; transform: scale(1.16); }
    .cp-rh-corner { width: 12px; height: 12px; border-radius: 4px; }
    .cp-rh-nw { left: -6px; top: -6px; cursor: nwse-resize; }
    .cp-rh-ne { right: -6px; top: -6px; cursor: nesw-resize; }
    .cp-rh-sw { left: -6px; bottom: -6px; cursor: nesw-resize; }
    .cp-rh-se { right: -6px; bottom: -6px; cursor: nwse-resize; }
    .cp-rh-n { left: 50%; top: -4px; width: 32px; height: 7px; margin-left: -16px; border-radius: 999px; cursor: ns-resize; }
    .cp-rh-s { left: 50%; bottom: -4px; width: 32px; height: 7px; margin-left: -16px; border-radius: 999px; cursor: ns-resize; }
    .cp-rh-w { top: 50%; left: -4px; width: 7px; height: 32px; margin-top: -16px; border-radius: 999px; cursor: ew-resize; }
    .cp-rh-e { top: 50%; right: -4px; width: 7px; height: 32px; margin-top: -16px; border-radius: 999px; cursor: ew-resize; }
    /* Smooth Animated Tile Shape Morphing (title-safe!) */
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
    /* Copilot Granular Tile Format System (0ms live preview) */
    [data-format][style*="--cp-card-bg"] { background: var(--cp-card-bg) !important; background-color: var(--cp-card-bg) !important; }
    [data-format][style*="--cp-card-bg"] > .da-kpi-wrap,
    [data-format][style*="--cp-card-bg"] > .da-chart-card,
    [data-format][style*="--cp-card-bg"] > .da-grid-card,
    [data-format][style*="--cp-card-bg"] > .kpi-card { background: var(--cp-card-bg) !important; }
    [data-format][style*="--cp-card-border"] { border-color: var(--cp-card-border) !important; }
    [data-format][style*="--cp-spark-line"] .kpi-sparkline-line,
    [data-format][style*="--cp-spark-line"] svg path.kpi-sparkline-line { stroke: var(--cp-spark-line) !important; }
    [data-format][style*="--cp-spark-line"] .kpi-sparkline-dot { background: var(--cp-spark-line) !important; }
    [data-format][style*="--cp-spark-fill"] .kpi-sparkline linearGradient stop,
    [data-format][style*="--cp-spark-fill"] svg linearGradient stop { stop-color: var(--cp-spark-fill) !important; }
    [data-format][style*="--cp-kpi-value"] .kpi-value,
    [data-format][style*="--cp-kpi-value"] .kpi-value-text { color: var(--cp-kpi-value) !important; }
    [data-format][style*="--cp-kpi-label"] .kpi-label { color: var(--cp-kpi-label) !important; }
    [data-format][style*="--cp-kpi-sub"] .kpi-subtitle { color: var(--cp-kpi-sub) !important; }
    [data-format][style*="--cp-kpi-delta"] .kpi-change,
    [data-format][style*="--cp-kpi-delta"] .kpi-delta { color: var(--cp-kpi-delta) !important; }
    [data-format][style*="--cp-kpi-delta-bg"] .kpi-change,
    [data-format][style*="--cp-kpi-delta-bg"] .kpi-delta { background: var(--cp-kpi-delta-bg) !important; border-color: transparent !important; }
    [data-format][style*="--cp-kpi-icon"] .kpi-icon { color: var(--cp-kpi-icon) !important; background: color-mix(in srgb, var(--cp-kpi-icon) 14%, transparent) !important; }
    [data-format][style*="--cp-title-color"] .da-chart-title,
    [data-format][style*="--cp-title-color"] .chart-title,
    [data-format][style*="--cp-title-color"] .da-grid-title,
    [data-format][style*="--cp-title-color"] h1,
    [data-format][style*="--cp-title-color"] h2,
    [data-format][style*="--cp-title-color"] h3,
    [data-format][style*="--cp-title-color"] h4 { color: var(--cp-title-color) !important; }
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
    .cp-sub-ring {
      position: fixed;
      border: 1px solid rgba(51, 65, 85, 0.28);
      background: rgba(51, 65, 85, 0.055);
      border-radius: 6px;
      pointer-events: none;
      display: none;
      z-index: 2147483003;
      transition: opacity 260ms ease;
    }
    .cp-pick-tag {
      position: fixed;
      background: rgba(15, 23, 42, 0.88);
      color: #f8fafc;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      pointer-events: none;
      display: none;
      z-index: 2147483004;
      white-space: nowrap;
      box-shadow: 0 3px 10px rgba(15, 23, 42, 0.22);
    }
    body.cp-picking, body.cp-picking * { cursor: crosshair !important; }
    .cp-ghost-box {
      position: fixed;
      border: 2px solid #059669;
      background: rgba(16, 185, 129, 0.12);
      border-radius: 12px;
      pointer-events: none;
      display: none;
      z-index: 2147483002;
    }
    .cp-ghost-pill {
      position: absolute;
      top: 8px;
      left: 8px;
      background: #065f46;
      color: #ecfdf5;
      font-size: 11px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
    }
    .cp-drop-target {
      position: fixed;
      border: 2.5px solid #0ea5e9;
      background: rgba(14, 165, 233, 0.12);
      border-radius: 12px;
      pointer-events: none;
      display: none;
      z-index: 2147483001;
    }
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'cp-overlay-root';
  root.innerHTML = `
    <div class="cp-hover-box"></div>
    <div class="cp-drop-target"></div>
    <div class="cp-select-box">
      <div class="cp-drag-handle" title="Drag to move">⋮⋮ <span class="cp-handle-label"></span></div>
      <div class="cp-rh cp-rh-corner cp-rh-nw" data-dir="nw" title="Resize top-left"></div>
      <div class="cp-rh cp-rh-n" data-dir="n" title="Resize top edge"></div>
      <div class="cp-rh cp-rh-corner cp-rh-ne" data-dir="ne" title="Resize top-right"></div>
      <div class="cp-rh cp-rh-e" data-dir="e" title="Resize right edge"></div>
      <div class="cp-rh cp-rh-corner cp-rh-se" data-dir="se" title="Resize bottom-right"></div>
      <div class="cp-rh cp-rh-s" data-dir="s" title="Resize bottom edge"></div>
      <div class="cp-rh cp-rh-corner cp-rh-sw" data-dir="sw" title="Resize bottom-left"></div>
      <div class="cp-rh cp-rh-w" data-dir="w" title="Resize left edge"></div>
    </div>
    <div class="cp-ghost-box"><div class="cp-ghost-pill"></div></div>
    <div class="cp-sub-ring"></div>
    <div class="cp-pick-tag"></div>
    <button type="button" class="cp-explore-btn" title="Open this exact query in Looker Explore">↗ Explore from here</button>
  `;
  document.body.appendChild(root);

  const hoverBox = root.querySelector('.cp-hover-box');
  const selectBox = root.querySelector('.cp-select-box');
  const dragHandle = root.querySelector('.cp-drag-handle');
  const handleLabel = root.querySelector('.cp-handle-label');
  const resizeHandles = Array.from(root.querySelectorAll('.cp-rh'));
  const ghostBox = root.querySelector('.cp-ghost-box');
  const ghostPill = root.querySelector('.cp-ghost-pill');
  const dropTargetBox = root.querySelector('.cp-drop-target');
  const subRing = root.querySelector('.cp-sub-ring');
  const pickTag = root.querySelector('.cp-pick-tag');
  const exploreBtn = root.querySelector('.cp-explore-btn');

  function buildExploreUrlFromQuery(q) {
    if (!q || !q.model || !q.explore) return '';
    const base = String(lookerInstanceUrl || '').trim().replace(/\/+$/, '');
    if (!base) return q.exploreUrl || '';
    const params = new URLSearchParams();
    if (Array.isArray(q.fields) && q.fields.length) params.set('fields', q.fields.join(','));
    if (Array.isArray(q.pivots) && q.pivots.length) params.set('pivots', q.pivots.join(','));
    if (q.filters && typeof q.filters === 'object') {
      for (const [k, v] of Object.entries(q.filters)) {
        if (k && v !== undefined && v !== null && String(v).trim() !== '') {
          params.set(`f[${k}]`, String(v));
        }
      }
    }
    if (Array.isArray(q.sorts) && q.sorts.length) params.set('sorts', q.sorts.join(','));
    if (q.limit) params.set('limit', String(q.limit));
    params.set('toggle', 'dat,pik,vis');
    return `${base}/explore/${encodeURIComponent(q.model)}/${encodeURIComponent(q.explore)}?${params.toString()}`;
  }

  function resolveLiveTileQuery(tile) {
    if (!tile || !tile.el) return null;
    const saved = queryIndex.get(tile.id) || null;
    const w = ['app-kpi', 'app-chart', 'app-grid'].includes(tile.tag)
      ? tile.el
      : tile.el.querySelector('app-kpi, app-chart, app-grid') || tile.el;
    const model = w.getAttribute?.('looker-model') || w.lookerModel || saved?.model || appElement?.lookerModel || '';
    const explore = w.getAttribute?.('explore') || w.explore || saved?.explore || appElement?.explore || '';
    const liveFields = Array.isArray(w.query?.fields) && w.query.fields.length ? w.query.fields : null;
    const attrFields = [
      w.getAttribute?.('dim-field'),
      w.getAttribute?.('metric-field'),
      w.getAttribute?.('query-field'),
    ].filter((x) => x && x.includes('.'));
    const fields = liveFields || (attrFields.length ? attrFields : null) || saved?.fields || [];
    if (!model || !explore || !fields.length) return null;
    const mergedFilters = {
      ...(saved?.filters || {}),
      ...(w.filters && typeof w.filters === 'object' ? w.filters : {}),
      ...(w.query?.filters && typeof w.query.filters === 'object' ? w.query.filters : {}),
    };
    const sorts = Array.isArray(w.query?.sorts) && w.query.sorts.length ? w.query.sorts : (saved?.sorts || []);
    const pivots = Array.isArray(w.query?.pivots) && w.query.pivots.length ? w.query.pivots : (saved?.pivots || []);
    const limit = String(w.query?.limit || saved?.limit || '500');
    const qObj = {
      tileId: tile.id,
      title: tile.title,
      model,
      explore,
      fields,
      filters: mergedFilters,
      sorts,
      pivots,
      limit,
      exploreUrl: saved?.exploreUrl || '',
    };
    qObj.exploreUrl = buildExploreUrlFromQuery(qObj) || saved?.exploreUrl || '';
    return qObj;
  }

  function syncExplorePill() {
    if (dragState || pickElementMode) {
      exploreBtn.style.display = 'none';
      return;
    }
    const targetTile = exploreHoverTile || selectedTile;
    if (!targetTile || !targetTile.el || !targetTile.el.isConnected) {
      exploreBtn.style.display = 'none';
      return;
    }
    const q = resolveLiveTileQuery(targetTile);
    if (!q) {
      exploreBtn.style.display = 'none';
      return;
    }
    const r = targetTile.el.getBoundingClientRect();
    if (r.width < 80 || r.height < 40 || r.bottom < 0 || r.top > window.innerHeight) {
      exploreBtn.style.display = 'none';
      return;
    }
    exploreBtn.style.display = 'inline-flex';
    const topPos = Math.max(4, Math.min(window.innerHeight - 30, r.top - 11));
    const rightSpace = Math.max(8, window.innerWidth - r.right + 10);
    exploreBtn.style.top = `${topPos}px`;
    exploreBtn.style.right = `${rightSpace}px`;
    exploreBtn.style.left = 'auto';
    exploreBtn.title = `Explore "${targetTile.title}" in Looker (${q.model} / ${q.explore})`;
    exploreBtn._activeTile = targetTile;
  }

  exploreBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  exploreBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const t = exploreBtn._activeTile || exploreHoverTile || selectedTile;
    const q = resolveLiveTileQuery(t);
    if (!q) return;
    window.parent.postMessage(
      {
        type: 'copilot:explore-from-here',
        slug,
        tileId: t.id,
        title: t.title,
        query: q,
        exploreUrl: q.exploreUrl,
      },
      '*'
    );
  });

  function friendlyWidthLabel(w) {
    if (w >= 90) return 'Full width';
    if (w >= 68) return '3/4 width';
    if (w >= 56) return '2/3 width';
    if (w >= 44) return 'Half width';
    if (w >= 28) return '1/3 width';
    return '1/4 width';
  }

  function reflowChartsSoon() {
    const run = () => {
      try {
        if (window.Highcharts && Array.isArray(window.Highcharts.charts)) {
          for (const c of window.Highcharts.charts) {
            if (c && typeof c.reflow === 'function') c.reflow();
          }
        }
      } catch (_e) {}
      syncOverlayBoxes();
    };
    requestAnimationFrame(() => {
      run();
      setTimeout(run, 120);
    });
  }

  // Keep Highcharts strictly inside their .da-grid cells whenever grid tiles resize
  let resizeTimer = null;
  const tileRO = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(reflowChartsSoon, 60);
  });

  function getTitleForElement(el, idx) {
    const attrTitle = el.getAttribute('title') || el.getAttribute('label');
    if (attrTitle) return attrTitle.trim();
    const innerWidget = el.querySelector('app-kpi, app-chart, app-grid');
    if (innerWidget) {
      const t = innerWidget.getAttribute('title') || innerWidget.getAttribute('label');
      if (t) return t.trim();
    }
    const heading = el.querySelector('h1, h2, h3, h4, .chart-header, .kpi-label');
    if (heading && heading.textContent.trim()) {
      return heading.textContent.trim().slice(0, 48);
    }
    return `Tile ${idx + 1}`;
  }

  function parseCell(el) {
    const raw = (el.getAttribute('cell') || '').trim();
    const m = raw.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
  }

  function applyCellToElement(el, cell) {
    if (!el || !Array.isArray(cell) || cell.length !== 4) return;
    const [x, y, w, h] = cell;
    el.setAttribute('cell', `${x} ${y} ${w} ${h}`);
    el.style.gridColumn = `${x + 1} / span ${w}`;
    el.style.gridRow = `${y + 1} / span ${h}`;
    el.style.minWidth = '0';
    el.dataset.wBucket = w <= 28 ? 'quarter' : w <= 56 ? 'half' : 'full';
  }

  function discoverTiles() {
    const prevSelectedId = selectedTile?.id || null;
    const found = [];
    const seen = new Set();
    const container = appElement.querySelector('.da-grid, .da-container') || appElement;
    const containerRect = container.getBoundingClientRect();

    const cellNodes = Array.from(appElement.querySelectorAll('[cell]')).filter((el) => parseCell(el));
    const candidates =
      cellNodes.length > 0
        ? cellNodes
        : Array.from(appElement.querySelectorAll('app-kpi, app-chart, app-grid'));

    let finalNodes = candidates;
    if (finalNodes.length === 0) {
      const bespoke = Array.from(
        appElement.querySelectorAll(
          '.da-section-card, .da-tile, section, article, [class*="card"], [class*="panel"], [class*="chart"], [class*="viz"]'
        )
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 140 && r.height >= 80 && r.width < window.innerWidth * 0.99;
      });
      finalNodes = bespoke.filter((el) => !bespoke.some((other) => other !== el && other.contains(el)));
    }

    tileRO.disconnect();
    finalNodes.forEach((el, idx) => {
      if (seen.has(el)) return;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 24) return;
      const cell = parseCell(el);
      if (cell) {
        el.style.minWidth = '0';
        tileRO.observe(el);
      }
      const id = el.getAttribute('id') || `tile-${idx}`;
      const title = getTitleForElement(el, idx);
      found.push({
        index: idx,
        id,
        tag: el.tagName.toLowerCase(),
        title,
        cell,
        cellStr: cell ? cell.join(' ') : null,
        color: el.getAttribute('color') || '',
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        containerWidth: Math.round(containerRect.width || window.innerWidth),
        el,
      });
    });

    tiles = found;
    if (prevSelectedId) {
      selectedTile = tiles.find((t) => t.id === prevSelectedId) || null;
    }
    postState();
    syncOverlayBoxes();
  }

  function syncLiveCustomOverrides(tileEl, tid, customOverrides) {
    if (!tileEl || !tid) return;
    const ovs = Array.isArray(customOverrides) ? customOverrides : [];
    const lightRules = [];
    const shadowRules = [];
    for (const ov of ovs) {
      if (!ov || !ov.selector) continue;
      const decls = [];
      if (ov.color) decls.push(`color: ${ov.color} !important;`);
      if (ov.backgroundColor) decls.push(`background-color: ${ov.backgroundColor} !important;`);
      if (ov.borderColor) decls.push(`border-color: ${ov.borderColor} !important;`);
      if (ov.fill) decls.push(`fill: ${ov.fill} !important;`);
      if (ov.stroke) decls.push(`stroke: ${ov.stroke} !important;`);
      if (!decls.length) continue;
      const d = decls.join(' ');
      if (ov.inShadow) shadowRules.push(`${ov.selector} { ${d} }`);
      else lightRules.push(`#${CSS.escape(tid)} ${ov.selector} { ${d} }`);
    }
    const styleId = `cp-live-ov-${tid}`;
    let stEl = document.getElementById(styleId);
    if (lightRules.length) {
      if (!stEl) {
        stEl = document.createElement('style');
        stEl.id = styleId;
        document.head.appendChild(stEl);
      }
      stEl.textContent = lightRules.join('\n');
    } else if (stEl) {
      stEl.remove();
    }
    if (tileEl.shadowRoot) {
      let shEl = tileEl.shadowRoot.getElementById('cp-shadow-overrides');
      if (shadowRules.length) {
        if (!shEl) {
          shEl = document.createElement('style');
          shEl.id = 'cp-shadow-overrides';
          tileEl.shadowRoot.appendChild(shEl);
        }
        shEl.textContent = shadowRules.join('\n');
      } else if (shEl) {
        shEl.remove();
      }
    }
  }

  function findLiveTile(id, index) {
    if (id) {
      const byId = tiles.find((t) => t.id === id);
      if (byId) return byId;
    }
    if (typeof index === 'number' && tiles[index]) return tiles[index];
    return null;
  }

  // Apply server-confirmed live patches directly to mounted DOM (0ms, ZERO reload!)
  function applyLivePatches(patches) {
    if (!Array.isArray(patches) || !patches.length) return;
    for (const p of patches) {
      if (!p || !p.kind) continue;

      if (p.kind === 'apply_cells' && Array.isArray(p.cells)) {
        for (const item of p.cells) {
          const t = findLiveTile(item.id, item.index);
          if (t && t.el && Array.isArray(item.cell)) {
            applyCellToElement(t.el, item.cell);
            t.cell = [...item.cell];
            t.cellStr = item.cell.join(' ');
            if (item.zIndex != null) {
              t.el.style.position = 'relative';
              t.el.style.zIndex = String(item.zIndex);
            } else if ('zIndex' in item && item.zIndex === null) {
              t.el.style.removeProperty('z-index');
            }
          }
        }
        reflowChartsSoon();
      } else if (p.kind === 'patch_layer') {
        const t = findLiveTile(p.id, p.index);
        if (t && t.el && p.zIndex != null) {
          t.el.style.position = 'relative';
          t.el.style.zIndex = String(p.zIndex);
          syncOverlayBoxes();
        }
      } else if (p.kind === 'patch_shape') {
        const t = findLiveTile(p.id, p.index);
        if (t && t.el) {
          if (p.shape) t.el.setAttribute('data-shape', p.shape);
          if (p.borderRadius != null) t.el.style.borderRadius = p.borderRadius;
          if (p.clipPath != null) t.el.style.clipPath = p.clipPath;
          t.el.style.overflow = 'hidden';
          t.shape = p.shape || t.shape || 'card';
          reflowChartsSoon();
        }
      } else if (p.kind === 'patch_format' && Array.isArray(p.items)) {
        for (const it of p.items) {
          const t = findLiveTile(it.id, it.index);
          if (!t || !t.el) continue;
          if (it.dataFormatJson) t.el.setAttribute('data-format', it.dataFormatJson);
          else if (!t.el.hasAttribute('data-format')) t.el.setAttribute('data-format', '{}');
          if (it.shape) t.el.setAttribute('data-shape', it.shape);
          if (it.styleUpdates && typeof it.styleUpdates === 'object') {
            for (const [k, v] of Object.entries(it.styleUpdates)) {
              if (v == null || v === '') t.el.style.removeProperty(k);
              else t.el.style.setProperty(k, String(v));
            }
          }
          // Live 0ms KPI sparkline & nested widget recoloring
          const kpiNodes = t.tag === 'app-kpi' ? [t.el] : Array.from(t.el.querySelectorAll('app-kpi'));
          const sparkCol = it.sparklineColor || it.primaryColor || '';
          const sparkFill = it.sparklineFillColor || sparkCol;
          for (const kn of kpiNodes) {
            if (sparkCol) {
              kn.setAttribute('color', sparkCol);
              if ('color' in kn) kn.color = sparkCol;
              kn.querySelectorAll('.kpi-sparkline-line, svg path.kpi-sparkline-line').forEach((pathEl) => {
                pathEl.setAttribute('stroke', sparkCol);
                pathEl.style.stroke = sparkCol;
              });
            }
            if (sparkFill) {
              kn.querySelectorAll('.kpi-sparkline linearGradient stop, svg linearGradient stop').forEach((stEl) => {
                stEl.setAttribute('stop-color', sparkFill);
                stEl.style.stopColor = sparkFill;
              });
            }
            if (typeof kn.requestUpdate === 'function') kn.requestUpdate();
          }
          if (it.primaryColor && t.tag === 'app-chart') {
            t.el.setAttribute('color', it.primaryColor);
            if ('color' in t.el) t.el.color = it.primaryColor;
          }
          if (it.format && Array.isArray(it.format.customOverrides)) {
            syncLiveCustomOverrides(t.el, t.id || it.id, it.format.customOverrides);
          }
          if (it.hcOptions && t.tag === 'app-chart') {
            if ('options' in t.el) {
              t.el.options = { ...(t.el.options || {}), ...it.hcOptions };
            }
            const charts = window.Highcharts?.charts || [];
            const hc = charts.find((c) => c && c.renderTo && t.el.contains(c.renderTo));
            if (hc && typeof hc.update === 'function') {
              try {
                hc.update(it.hcOptions, true, false, false);
              } catch (_e) {}
            }
          }
        }
        reflowChartsSoon();
        syncOverlayBoxes();
        setTimeout(() => postState(), 80);
      } else if (p.kind === 'restore_tile_styles' && Array.isArray(p.items)) {
        for (const it of p.items) {
          const t = findLiveTile(it.id, it.index);
          if (!t || !t.el) continue;
          if (it.style) t.el.setAttribute('style', it.style);
          else t.el.removeAttribute('style');
          if (Array.isArray(it.cell)) applyCellToElement(t.el, it.cell);
          if (it.shape) t.el.setAttribute('data-shape', it.shape);
          else t.el.removeAttribute('data-shape');
          if (it.dataFormat) {
            t.el.setAttribute('data-format', it.dataFormat);
            try {
              const parsed = JSON.parse(it.dataFormat);
              syncLiveCustomOverrides(t.el, t.id || it.id, parsed?.customOverrides || []);
            } catch (_e) {}
          } else {
            t.el.removeAttribute('data-format');
            syncLiveCustomOverrides(t.el, t.id || it.id, []);
          }

          const kpiNodes = t.tag === 'app-kpi' ? [t.el] : Array.from(t.el.querySelectorAll('app-kpi'));
          for (const kn of kpiNodes) {
            if (it.color) {
              kn.setAttribute('color', it.color);
              if ('color' in kn) kn.color = it.color;
            } else {
              kn.removeAttribute('color');
              if ('color' in kn) kn.color = null;
            }
            // Clear any direct inline overrides on sparkline SVG so restored color/CSS takes effect!
            kn.querySelectorAll('.kpi-sparkline-line, svg path.kpi-sparkline-line').forEach((pathEl) => {
              pathEl.style.removeProperty('stroke');
              if (it.color) pathEl.setAttribute('stroke', it.color);
              else pathEl.removeAttribute('stroke');
            });
            kn.querySelectorAll('.kpi-sparkline linearGradient stop, svg linearGradient stop').forEach((stEl) => {
              stEl.style.removeProperty('stop-color');
              if (it.color) stEl.setAttribute('stop-color', it.color);
            });
            if (typeof kn.requestUpdate === 'function') kn.requestUpdate();
          }
        }
        reflowChartsSoon();
        syncOverlayBoxes();
        setTimeout(() => postState(), 100);
      } else if (p.kind === 'swap_dom') {
        const a = findLiveTile(p.fromId, p.fromIndex);
        const b = findLiveTile(p.toId, p.toIndex);
        if (a && b && a.el && b.el && a.el.parentNode && b.el.parentNode) {
          const marker = document.createComment('cp-swap');
          a.el.parentNode.insertBefore(marker, a.el);
          b.el.parentNode.insertBefore(a.el, b.el);
          marker.parentNode.insertBefore(b.el, marker);
          marker.remove();
          reflowChartsSoon();
        }
      } else if (p.kind === 'patch_props') {
        const t = findLiveTile(p.id, p.index);
        if (t && t.el) {
          const el = t.el;
          if (p.title != null) {
            if (t.tag === 'app-kpi') {
              el.setAttribute('label', p.title);
              el.label = p.title;
            } else {
              el.setAttribute('title', p.title);
              el.title = p.title;
            }
            const hdr = el.querySelector('.chart-header-title, .chart-title, .kpi-label, .da-kpi-label');
            if (hdr) hdr.textContent = p.title;
            t.title = p.title;
          }
          if (p.color != null) {
            el.setAttribute('color', p.color);
            if ('color' in el) el.color = p.color;
            el.style.setProperty('--app-primary', p.color);
            el.style.setProperty('--app-chart-1', p.color);
            t.color = p.color;
            // Also tint live Highcharts single-series or first series immediately
            try {
              const chartContainer = el.querySelector('.highcharts-container')?.parentElement;
              const hc = window.Highcharts?.charts?.find(
                (c) => c && c.renderTo && (c.renderTo === chartContainer || el.contains(c.renderTo))
              );
              if (hc && hc.series && hc.series.length === 1) {
                hc.series[0].update({ color: p.color }, true);
              }
            } catch (_e) {}
          }
          if (p.chartType != null && t.tag === 'app-chart') {
            el.setAttribute('type', p.chartType);
            el.type = p.chartType;
          }
          if (typeof el.requestUpdate === 'function') el.requestUpdate();
          reflowChartsSoon();
        }
      } else if (p.kind === 'remove_tile') {
        const t = findLiveTile(p.id, p.index);
        if (t && t.el) {
          if (selectedTile && selectedTile.el === t.el) selectedTile = null;
          t.el.remove();
          reflowChartsSoon();
        }
      }
    }
    setTimeout(discoverTiles, 40);
  }

  function cssColorToHex(raw) {
    if (!raw || raw === 'none' || raw === 'transparent' || raw === 'rgba(0, 0, 0, 0)') return '';
    const s = String(raw).trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    const hex = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0');
    const ms = s.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
    if (ms) {
      return `#${hex(parseFloat(ms[1]) * 255)}${hex(parseFloat(ms[2]) * 255)}${hex(parseFloat(ms[3]) * 255)}`;
    }
    const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!m) return '';
    return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
  }

  function extractComputedColors(el) {
    if (!el || !el.isConnected) return {};
    const out = {};
    try {
      const st = getComputedStyle(el);
      const bg = cssColorToHex(st.backgroundColor);
      if (bg) out.bgColor = bg;
      const bd = cssColorToHex(st.borderTopColor || st.borderColor);
      if (bd) out.borderColor = bd;

      const sparkLine = el.querySelector('.kpi-sparkline-line, svg path.kpi-sparkline-line');
      if (sparkLine) {
        const sc = cssColorToHex(getComputedStyle(sparkLine).stroke);
        if (sc) {
          out.sparklineColor = sc;
          out.primaryColor = sc;
        }
      }
      const sparkStop = el.querySelector('.kpi-sparkline linearGradient stop, svg linearGradient stop');
      if (sparkStop) {
        const fc = cssColorToHex(getComputedStyle(sparkStop).stopColor) || cssColorToHex(sparkStop.getAttribute('stop-color'));
        if (fc) out.sparklineFillColor = fc;
      }
      const valEl = el.querySelector('.kpi-value-text, .kpi-value');
      if (valEl) {
        const vc = cssColorToHex(getComputedStyle(valEl).color);
        if (vc) {
          out.valueColor = vc;
          out.titleColor = vc;
        }
      }
      const lblEl = el.querySelector('.kpi-label');
      if (lblEl) {
        const lc = cssColorToHex(getComputedStyle(lblEl).color);
        if (lc) out.labelColor = lc;
      }
      const subEl = el.querySelector('.kpi-subtitle');
      if (subEl) {
        const sc = cssColorToHex(getComputedStyle(subEl).color);
        if (sc) out.subtitleColor = sc;
      }
      const deltaEl = el.querySelector('.kpi-change, .kpi-delta');
      if (deltaEl) {
        const ds = getComputedStyle(deltaEl);
        const dc = cssColorToHex(ds.color);
        const dbg = cssColorToHex(ds.backgroundColor);
        if (dc) out.deltaColor = dc;
        if (dbg) out.deltaBgColor = dbg;
      }
      const titleEl = el.querySelector('.da-chart-title, .chart-title, .highcharts-title, h1, h2, h3, h4');
      if (titleEl && !out.titleColor) {
        const tc = cssColorToHex(getComputedStyle(titleEl).color);
        if (tc) out.titleColor = tc;
      }
      const seriesEl = el.querySelector('.highcharts-series path.highcharts-graph, .highcharts-series rect.highcharts-point, .highcharts-series path.highcharts-point');
      if (seriesEl && !out.primaryColor) {
        const ss = getComputedStyle(seriesEl);
        const sc = cssColorToHex(ss.fill) || cssColorToHex(ss.stroke);
        if (sc) out.primaryColor = sc;
      }
      const axisLbl = el.querySelector('.highcharts-axis-labels text');
      if (axisLbl) {
        const ac = cssColorToHex(getComputedStyle(axisLbl).fill || getComputedStyle(axisLbl).color);
        if (ac) out.axisLabelColor = ac;
      }
      const legEl = el.querySelector('.highcharts-legend-item text');
      if (legEl) {
        const lc = cssColorToHex(getComputedStyle(legEl).fill || getComputedStyle(legEl).color);
        if (lc) out.legendColor = lc;
      }
      // Table (<app-grid> / AG Grid & HTML <table>) live computed colors
      const agHdr = el.querySelector('.ag-header, thead th');
      if (agHdr) {
        const hbg = cssColorToHex(getComputedStyle(agHdr).backgroundColor);
        if (hbg) out.headerBgColor = hbg;
      }
      const agHdrTxt = el.querySelector('.ag-header-cell-text, .ag-header-cell-label, thead th');
      if (agHdrTxt) {
        const htc = cssColorToHex(getComputedStyle(agHdrTxt).color);
        if (htc) out.headerTextColor = htc;
      }
      const agCell = el.querySelector('.ag-cell, tbody td');
      if (agCell) {
        const rtc = cssColorToHex(getComputedStyle(agCell).color);
        if (rtc) out.rowTextColor = rtc;
      }
      const agRowEven = el.querySelector('.ag-row-even, .ag-body-viewport');
      if (agRowEven && !out.bgColor) {
        const rbg = cssColorToHex(getComputedStyle(agRowEven).backgroundColor);
        if (rbg) out.bgColor = rbg;
      }
      const agRowOdd = el.querySelector('.ag-row-odd');
      if (agRowOdd) {
        const abg = cssColorToHex(getComputedStyle(agRowOdd).backgroundColor);
        if (abg) out.altRowBgColor = abg;
      }
      const agRow = el.querySelector('.ag-row, tbody tr');
      if (agRow) {
        const rbd = cssColorToHex(getComputedStyle(agRow).borderBottomColor);
        if (rbd) out.rowBorderColor = rbd;
      }
    } catch (_e) {}
    return out;
  }

  function deepElementAtPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    let inShadow = false;
    let depth = 0;
    while (el && el.shadowRoot && depth < 6) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
      inShadow = true;
      depth++;
    }
    return { el, inShadow };
  }

  function buildRelativeSelector(rootEl, targetEl, preferGroup = false) {
    if (!targetEl || targetEl === rootEl) return { specific: '', group: '' };
    const cleanClasses = (node) =>
      Array.from(node.classList || []).filter(
        (c) => c && !/^(active|hover|selected|focused|open|is-|cp-|ag-cell-focus|highcharts-point-hover)/i.test(c)
      );
    const tClasses = cleanClasses(targetEl);
    const tag = targetEl.tagName.toLowerCase();
    const groupSel = tClasses.length ? `${tag}.${tClasses[0]}` : '';

    const parts = [];
    let cur = targetEl;
    let steps = 0;
    while (cur && cur !== rootEl && cur.nodeType === 1 && steps < 5) {
      const cTag = cur.tagName.toLowerCase();
      if (cur.id && cur !== rootEl && /^[a-zA-Z][\w-]*$/.test(cur.id)) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const cls = cleanClasses(cur);
      const parent = cur.parentElement;
      if (cls.length) {
        const seg = `${cTag}.${cls[0]}`;
        const matches = parent ? Array.from(parent.children).filter((ch) => ch.matches(seg)) : [];
        if (matches.length <= 1) {
          parts.unshift(seg);
          // Stop early if already unique within rootEl
          try {
            if (rootEl.querySelectorAll(parts.join(' > ')).length === 1) break;
          } catch (_e) {}
        } else {
          const idx = Array.from(parent.children).indexOf(cur) + 1;
          parts.unshift(`${seg}:nth-child(${idx})`);
        }
      } else {
        const sameTag = parent ? Array.from(parent.children).filter((ch) => ch.tagName === cur.tagName) : [];
        if (sameTag.length <= 1) {
          parts.unshift(cTag);
        } else {
          const idx = sameTag.indexOf(cur) + 1;
          parts.unshift(`${cTag}:nth-of-type(${idx})`);
        }
      }
      cur = parent;
      steps++;
    }
    const specific = parts.join(' > ');
    return {
      specific: specific || groupSel || tag,
      group: groupSel && groupSel !== specific ? groupSel : '',
    };
  }

  function describePickedElement(tile, el, inShadow) {
    if (!tile || !tile.el || !el) return null;
    const isSvg = Boolean(el.namespaceURI && el.namespaceURI.includes('svg'));
    const tag = el.tagName.toLowerCase();

    // 1. Highcharts individual series detection -> Primary / Secondary / Tertiary / Accent N!
    const hcSeries = el.closest?.('.highcharts-series');
    if (hcSeries && tile.el.contains(hcSeries)) {
      const m = Array.from(hcSeries.classList).join(' ').match(/highcharts-series-(\d+)/);
      if (m) {
        const sIdx = Number(m[1]);
        const roles = ['Primary Color', 'Secondary Color', 'Tertiary Color', 'Accent 4', 'Accent 5', 'Accent 6'];
        const roleName = roles[sIdx] || `Series ${sIdx + 1}`;
        const st = getComputedStyle(el);
        const hex = cssColorToHex(st.fill) || cssColorToHex(st.stroke) || '';
        return {
          kind: 'series',
          seriesIndex: sIdx,
          key: sIdx === 0 ? 'primaryColor' : `palette:${sIdx}`,
          label: `${roleName} (Series ${sIdx + 1})`,
          color: hex,
        };
      }
    }

    // 2. Standard KPI / Table / Chart sub-elements (only when not in shadow)
    if (!inShadow && (tile.tag === 'app-kpi' || tile.tag === 'app-grid' || tile.tag === 'app-chart')) {
      const std = detectClickedPart(tile, el, false);
      if (std && std.key !== 'bgColor') return { kind: 'standard', ...std };
    }

    // 3. Universal custom HTML / SVG / Shadow-DOM element!
    const rootNode = inShadow && tile.el.shadowRoot ? tile.el.shadowRoot : tile.el;
    const { specific, group } = buildRelativeSelector(rootNode, el);
    const st = getComputedStyle(el);
    const txt = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 32);
    const firstCls = Array.from(el.classList || []).find((c) => c && !c.startsWith('cp-')) || '';
    const humanizeCls = (cls) => {
      if (!cls) return '';
      const cleaned = cls.replace(/^(mv|da|viz|kpi|tpl|hc|ag|chart)[-_]+/i, '').replace(/[-_]+/g, ' ').trim();
      return cleaned ? cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase()) : '';
    };
    const tagNames = {
      h1: 'Heading', h2: 'Heading', h3: 'Heading', h4: 'Heading', h5: 'Heading',
      p: 'Text', span: 'Text', label: 'Label', small: 'Caption',
      button: 'Button', a: 'Link', th: 'Header Cell', td: 'Table Cell',
      path: 'Shape / Path', line: 'Line', polyline: 'Line',
      circle: 'Point / Circle', ellipse: 'Shape', rect: 'Bar / Shape',
      polygon: 'Shape', text: 'Graphic Label', tspan: 'Graphic Label',
      svg: 'Graphic', canvas: 'Canvas', div: 'Container', section: 'Section',
    };
    const roleHint = humanizeCls(firstCls) || tagNames[tag] || (isSvg ? 'Graphic Shape' : 'Element');
    const friendlyLabel = txt ? `${roleHint} · "${txt}"` : roleHint;

    return {
      kind: 'custom',
      selector: specific,
      groupSelector: group,
      inShadow: Boolean(inShadow),
      tag,
      isSvg,
      label: friendlyLabel,
      colors: {
        color: cssColorToHex(st.color),
        backgroundColor: cssColorToHex(st.backgroundColor),
        borderColor: cssColorToHex(st.borderTopColor || st.borderColor),
        fill: isSvg ? cssColorToHex(st.fill) : '',
        stroke: isSvg ? cssColorToHex(st.stroke) : '',
      },
    };
  }

  function detectClickedPart(tile, rawTarget, doFlash = true) {
    if (!tile || !tile.el || !rawTarget) return null;
    const target = rawTarget.nodeType === 1 ? rawTarget : rawTarget.parentElement;
    if (!target || !tile.el.contains(target)) return null;

    const flashSub = (el) => {
      if (!doFlash || !el) return;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      subRing.style.display = 'block';
      subRing.style.opacity = '1';
      subRing.style.left = `${r.left - 3}px`;
      subRing.style.top = `${r.top - 3}px`;
      subRing.style.width = `${r.width + 6}px`;
      subRing.style.height = `${r.height + 6}px`;
      clearTimeout(subRing._t);
      subRing._t = setTimeout(() => {
        subRing.style.opacity = '0';
        setTimeout(() => { subRing.style.display = 'none'; }, 260);
      }, 1400);
    };

    const hit = (sel) => {
      const m = target.closest(sel);
      return m && tile.el.contains(m) ? m : null;
    };

    const isKpi = tile.tag === 'app-kpi' || Boolean(tile.el.querySelector('.da-kpi-wrap'));
    if (isKpi) {
      let m;
      if ((m = hit('.kpi-sparkline, .kpi-sparkline-line, .kpi-sparkline-area, svg'))) {
        flashSub(m);
        return { key: 'sparklineColor', label: 'Sparkline Line' };
      }
      if ((m = hit('.kpi-change, .kpi-delta'))) {
        flashSub(m);
        return { key: 'deltaColor', label: 'Trend / Delta Badge' };
      }
      if ((m = hit('.kpi-value, .kpi-value-text'))) {
        flashSub(m);
        return { key: 'valueColor', label: 'KPI Value Number' };
      }
      if ((m = hit('.kpi-label'))) {
        flashSub(m);
        return { key: 'labelColor', label: 'KPI Label' };
      }
      if ((m = hit('.kpi-subtitle'))) {
        flashSub(m);
        return { key: 'subtitleColor', label: 'KPI Subtitle' };
      }
      if ((m = hit('.kpi-icon'))) {
        flashSub(m);
        return { key: 'iconColor', label: 'KPI Icon' };
      }
      return { key: 'bgColor', label: 'Card Background' };
    }

    const isTable = tile.tag === 'app-grid' || Boolean(tile.el.querySelector('.ag-root-wrapper, table'));
    if (isTable) {
      let m;
      if ((m = hit('.ag-header-cell-text, .ag-header-cell-label'))) {
        flashSub(m);
        return { key: 'headerTextColor', label: 'Table Header Text' };
      }
      if ((m = hit('.ag-header, .ag-header-cell, .ag-header-row, thead th'))) {
        flashSub(m);
        return { key: 'headerBgColor', label: 'Table Header Background' };
      }
      if ((m = hit('.ag-row-odd'))) {
        const cellM = hit('.ag-cell');
        flashSub(cellM || m);
        return { key: 'rowTextColor', label: 'Table Row Text' };
      }
      if ((m = hit('.ag-cell, .ag-row, tbody td'))) {
        flashSub(m);
        return { key: 'rowTextColor', label: 'Table Row Text' };
      }
      if ((m = hit('.da-grid-title, h1, h2, h3, h4'))) {
        flashSub(m);
        return { key: 'titleColor', label: 'Table Title' };
      }
      return { key: 'bgColor', label: 'Table Background' };
    }

    let m;
    if ((m = hit('.highcharts-legend, .highcharts-legend-item'))) {
      flashSub(m);
      return { key: 'legendColor', label: 'Legend' };
    }
    if ((m = hit('.highcharts-data-label, .highcharts-data-labels'))) {
      flashSub(m);
      return { key: 'dataLabelColor', label: 'Data Labels' };
    }
    if ((m = hit('.highcharts-axis-labels, .highcharts-axis-title'))) {
      flashSub(m);
      return { key: 'axisLabelColor', label: 'Axis Labels' };
    }
    if ((m = hit('.highcharts-grid-line, .highcharts-grid'))) {
      flashSub(m);
      return { key: 'gridLineColor', label: 'Gridlines' };
    }
    if ((m = hit('.highcharts-axis-line, .highcharts-tick'))) {
      flashSub(m);
      return { key: 'axisLineColor', label: 'Axis Line' };
    }
    if ((m = hit('.highcharts-series, .highcharts-point, .highcharts-graph, .highcharts-area'))) {
      flashSub(m);
      return { key: 'primaryColor', label: 'Chart Series' };
    }
    if ((m = hit('.da-chart-title, .chart-title, .highcharts-title, h1, h2, h3, h4'))) {
      flashSub(m);
      return { key: 'titleColor', label: 'Title & Text' };
    }
    return { key: 'bgColor', label: 'Card Background' };
  }

  function serializeTile(t) {
    const rawBr = t.el ? parseInt(getComputedStyle(t.el).borderRadius || '12', 10) : 12;
    return {
      index: t.index,
      id: t.id,
      tag: t.tag,
      title: t.title,
      cell: t.cell,
      cellStr: t.cellStr,
      color: t.color,
      hasSparkline: Boolean(t.el && (t.el.hasAttribute('sparkline') || t.el.querySelector('.kpi-sparkline'))),
      computedColors: t.el ? extractComputedColors(t.el) : {},
      shape: t.el?.getAttribute('data-shape') || 'card',
      radiusPx: Number.isFinite(rawBr) ? Math.min(96, rawBr) : 12,
      rect: t.rect,
      containerWidth: t.containerWidth,
    };
  }

  function getActiveTab() {
    const visibleGrid = appElement.querySelector('.da-grid[data-tab]');
    if (visibleGrid) return visibleGrid.getAttribute('data-tab') || '';
    if (typeof appElement.activeTab === 'string' && appElement.activeTab) return appElement.activeTab;
    if (typeof appElement.currentTab === 'string' && appElement.currentTab) return appElement.currentTab;
    if (typeof appElement.activeLayer === 'string' && appElement.activeLayer) return appElement.activeLayer;
    return '';
  }

  function postState() {
    window.parent.postMessage(
      {
        type: 'copilot:canvas-state',
        slug,
        hasGrid: tiles.some((t) => Boolean(t.cell)),
        activeTab: getActiveTab(),
        tiles: tiles.map(serializeTile),
        selectedTile: selectedTile ? serializeTile(selectedTile) : null,
        clickedPart: selectedTile ? selectedPart : null,
      },
      '*'
    );
  }

  function positionBox(box, el) {
    if (!el || !el.isConnected) {
      box.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
  }

  function syncOverlayBoxes() {
    if (!isEditMode) {
      hoverBox.style.display = 'none';
      selectBox.style.display = 'none';
      syncExplorePill();
      return;
    }
    if (hoveredEl && (!selectedTile || hoveredEl !== selectedTile.el)) {
      positionBox(hoverBox, hoveredEl);
    } else {
      hoverBox.style.display = 'none';
    }
    if (selectedTile && selectedTile.el.isConnected) {
      positionBox(selectBox, selectedTile.el);
      // Clean human title only — never show raw CSS or grid coordinates
      handleLabel.textContent = selectedTile.title;
      const showHandles = Boolean(selectedTile.cell);
      for (const h of resizeHandles) h.style.display = showHandles ? 'block' : 'none';
    } else {
      selectBox.style.display = 'none';
    }
    syncExplorePill();
  }

  function getEffectiveZ(el) {
    const raw = el?.style?.zIndex || (el ? getComputedStyle(el).zIndex : '0');
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : 0;
  }

  function findTileAtPoint(clientX, clientY, excludeEl = null) {
    const hits = [];
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      if (t.el === excludeEl) continue;
      const r = t.el.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        hits.push({ tile: t, z: getEffectiveZ(t.el), order: i });
      }
    }
    if (!hits.length) return null;
    hits.sort((a, b) => b.z - a.z || b.order - a.order);
    return hits[0].tile;
  }

  document.addEventListener(
    'mousemove',
    (e) => {
      lastPointer = { clientX: e.clientX, clientY: e.clientY };
      if (pickElementMode) {
        if (e.target.closest?.('#cp-overlay-root')) return;
        const hitTile = findTileAtPoint(e.clientX, e.clientY);
        const { el, inShadow } = deepElementAtPoint(e.clientX, e.clientY);
        if (hitTile && el && (inShadow || hitTile.el.contains(el))) {
          const r = el.getBoundingClientRect();
          if (r.width >= 3 && r.height >= 3) {
            subRing.style.display = 'block';
            subRing.style.opacity = '1';
            subRing.style.left = `${r.left - 2}px`;
            subRing.style.top = `${r.top - 2}px`;
            subRing.style.width = `${r.width + 4}px`;
            subRing.style.height = `${r.height + 4}px`;
            const desc = describePickedElement(hitTile, el, inShadow);
            if (desc?.label) {
              pickTag.textContent = desc.label;
              pickTag.style.display = 'block';
              pickTag.style.left = `${Math.max(6, Math.min(window.innerWidth - 220, r.left))}px`;
              pickTag.style.top = `${Math.max(6, r.top - 24)}px`;
            }
          }
        } else {
          subRing.style.display = 'none';
          pickTag.style.display = 'none';
        }
        return;
      }
      if (dragState) return;
      if (e.target.closest?.('.cp-explore-btn')) return;
      const hit = findTileAtPoint(e.clientX, e.clientY);
      exploreHoverTile = hit || null;
      if (!isEditMode) {
        syncExplorePill();
        return;
      }
      if (e.target.closest('#cp-overlay-root')) return;
      hoveredEl = hit ? hit.el : null;
      syncOverlayBoxes();
    },
    true
  );

  let pendingDrag = null;

  document.addEventListener(
    'mousedown',
    (e) => {
      if (pickElementMode && e.button === 0) {
        if (e.target.closest?.('#cp-overlay-root')) return;
        e.preventDefault();
        e.stopPropagation();
        const hitTile = findTileAtPoint(e.clientX, e.clientY);
        const { el, inShadow } = deepElementAtPoint(e.clientX, e.clientY);
        pickElementMode = false;
        document.body.classList.remove('cp-picking');
        pickTag.style.display = 'none';
        clearTimeout(subRing._t);
        subRing._t = setTimeout(() => {
          subRing.style.opacity = '0';
          setTimeout(() => { subRing.style.display = 'none'; }, 240);
        }, 900);
        if (hitTile && el) {
          selectedTile = hitTile;
          const picked = describePickedElement(hitTile, el, inShadow);
          selectedPart = picked?.kind === 'standard' ? { key: picked.key, label: picked.label } : null;
          syncOverlayBoxes();
          window.parent.postMessage(
            {
              type: 'copilot:element-picked',
              slug,
              tile: serializeTile(hitTile),
              picked,
            },
            '*'
          );
          postState();
        }
        return;
      }
      if (!isEditMode || dragState || e.button !== 0) return;
      if (e.target.closest('#cp-overlay-root')) return;
      // Let interactive controls inside tiles (Orbit toggle, dropdowns, filter buttons) work cleanly!
      if (e.target.closest('button, input, select, textarea, a, label')) return;
      const hit = findTileAtPoint(e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      selectedTile = hit;
      selectedPart = detectClickedPart(hit, e.target);
      syncOverlayBoxes();
      postState();
      pendingDrag = { tile: hit, startX: e.clientX, startY: e.clientY };
      const onMoveCheck = (mv) => {
        if (!pendingDrag) return;
        const dist = Math.hypot(mv.clientX - pendingDrag.startX, mv.clientY - pendingDrag.startY);
        if (dist >= 6) {
          const pd = pendingDrag;
          pendingDrag = null;
          window.removeEventListener('mousemove', onMoveCheck, true);
          window.removeEventListener('mouseup', onUpCancel, true);
          selectedTile = pd.tile;
          startPointerOp('move', mv, pd.startX, pd.startY);
        }
      };
      const onUpCancel = () => {
        pendingDrag = null;
        window.removeEventListener('mousemove', onMoveCheck, true);
        window.removeEventListener('mouseup', onUpCancel, true);
      };
      window.addEventListener('mousemove', onMoveCheck, true);
      window.addEventListener('mouseup', onUpCancel, true);
    },
    true
  );

  document.addEventListener(
    'click',
    (e) => {
      const sugBtn = e.target.closest?.('[data-cp-suggest-chart]');
      if (sugBtn) {
        e.preventDefault();
        e.stopPropagation();
        window.parent.postMessage(
          {
            type: 'copilot:suggest-chart-data',
            tileId: sugBtn.getAttribute('data-cp-suggest-chart') || '',
            chartType: sugBtn.getAttribute('data-cp-chart-type') || 'column',
          },
          '*'
        );
        return;
      }
      if (!isEditMode || dragState) return;
      if (e.target.closest('#cp-overlay-root')) return;
      if (e.target.closest('button, input, select, textarea, a, label')) return;
      const hit = findTileAtPoint(e.clientX, e.clientY);
      if (hit) {
        e.preventDefault();
        e.stopPropagation();
      } else if (selectedTile) {
        selectedTile = null;
        syncOverlayBoxes();
        postState();
      }
    },
    true
  );

  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
    const key = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    const hasTextSel = Boolean(window.getSelection && String(window.getSelection()).trim());

    if (mod && key === 'z') {
      e.preventDefault();
      window.parent.postMessage({ type: e.shiftKey ? 'copilot:key-redo' : 'copilot:key-undo' }, '*');
      return;
    }
    if (mod && key === 'c' && isEditMode && selectedTile && !hasTextSel) {
      e.preventDefault();
      window.parent.postMessage({ type: 'copilot:key-copy', selector: serializeTile(selectedTile) }, '*');
      return;
    }
    if (mod && key === 'x' && isEditMode && selectedTile && !hasTextSel) {
      e.preventDefault();
      window.parent.postMessage({ type: 'copilot:key-cut', selector: serializeTile(selectedTile) }, '*');
      return;
    }
    if (mod && key === 'v' && isEditMode) {
      e.preventDefault();
      const target = computePasteTarget();
      window.parent.postMessage({ type: 'copilot:key-paste', ...target }, '*');
      return;
    }
    if (mod && key === 'd' && isEditMode && selectedTile) {
      e.preventDefault();
      window.parent.postMessage(
        { type: 'copilot:key-duplicate', selector: serializeTile(selectedTile) },
        '*'
      );
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && isEditMode && selectedTile) {
      e.preventDefault();
      window.parent.postMessage(
        { type: 'copilot:delete-tile', selector: serializeTile(selectedTile) },
        '*'
      );
    }
  });

  function startPointerOp(kind, e, originX = null, originY = null, resizeDir = 'se') {
    if (!selectedTile) return;
    e.preventDefault();
    e.stopPropagation();
    const el = selectedTile.el;
    const rect = el.getBoundingClientRect();
    const gridEl = el.closest('.da-grid') || appElement.querySelector('.da-grid');
    const gridRect = gridEl ? gridEl.getBoundingClientRect() : null;
    const colW = gridRect ? gridRect.width / 96 : 12;
    const rowH = 8;

    dragState = {
      kind,
      resizeDir,
      tile: selectedTile,
      startX: originX !== null ? originX : e.clientX,
      startY: originY !== null ? originY : e.clientY,
      startRect: rect,
      gridRect,
      colW,
      rowH,
      origCell: selectedTile.cell ? [...selectedTile.cell] : null,
      nextCell: selectedTile.cell ? [...selectedTile.cell] : null,
      swapTarget: null,
    };

    if (dragState.origCell) {
      ghostBox.style.display = 'block';
      updateGhostBox(dragState.origCell);
    }

    window.addEventListener('mousemove', onPointerMove, true);
    window.addEventListener('mouseup', onPointerUp, true);
  }

  function updateGhostBox(cell) {
    if (!dragState?.gridRect) return;
    const [x, y, w, h] = cell;
    const left = dragState.gridRect.left + x * dragState.colW;
    const top = dragState.gridRect.top + y * dragState.rowH;
    ghostBox.style.left = `${left}px`;
    ghostBox.style.top = `${top}px`;
    ghostBox.style.width = `${w * dragState.colW}px`;
    ghostBox.style.height = `${h * dragState.rowH}px`;
    ghostBox.style.borderColor = allowOverlap ? '#0284c7' : '#059669';
    ghostBox.style.background = allowOverlap ? 'rgba(14, 165, 233, 0.14)' : 'rgba(16, 185, 129, 0.12)';
    ghostPill.style.background = allowOverlap ? '#0369a1' : '#065f46';
    ghostPill.textContent = allowOverlap ? `Layer · ${friendlyWidthLabel(w)}` : friendlyWidthLabel(w);
  }

  function onPointerMove(e) {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;

    if (dragState.origCell) {
      const [ox, oy, ow, oh] = dragState.origCell;
      const colStep = allowOverlap ? 1 : 4;
      const rowStep = allowOverlap ? 1 : 2;
      const minW = allowOverlap ? 8 : 16;
      const minH = allowOverlap ? 8 : 12;
      const dCols = Math.round(dx / dragState.colW / colStep) * colStep;
      const dRows = Math.round(dy / dragState.rowH / rowStep) * rowStep;
      if (dragState.kind === 'move') {
        const nx = Math.max(0, Math.min(96 - ow, ox + dCols));
        const ny = Math.max(0, oy + dRows);
        dragState.nextCell = [nx, ny, ow, oh];
      } else {
        // 8-way resize from ANY edge or corner (n, s, e, w, nw, ne, sw, se)
        const dir = dragState.resizeDir || 'se';
        let nx = ox;
        let ny = oy;
        let nw = ow;
        let nh = oh;
        if (dir.includes('e')) {
          nw = Math.max(minW, Math.min(96 - ox, ow + dCols));
        }
        if (dir.includes('w')) {
          const rightEdge = ox + ow;
          nx = Math.max(0, Math.min(rightEdge - minW, ox + dCols));
          nw = rightEdge - nx;
        }
        if (dir.includes('s')) {
          nh = Math.max(minH, oh + dRows);
        }
        if (dir.includes('n')) {
          const bottomEdge = oy + oh;
          ny = Math.max(0, Math.min(bottomEdge - minH, oy + dRows));
          nh = bottomEdge - ny;
        }
        dragState.nextCell = [nx, ny, nw, nh];
      }
      updateGhostBox(dragState.nextCell);
    } else {
      const target = findTileAtPoint(e.clientX, e.clientY, dragState.tile.el);
      dragState.swapTarget = target;
      if (target) positionBox(dropTargetBox, target.el);
      else dropTargetBox.style.display = 'none';
    }
  }

  function onPointerUp() {
    window.removeEventListener('mousemove', onPointerMove, true);
    window.removeEventListener('mouseup', onPointerUp, true);
    ghostBox.style.display = 'none';
    dropTargetBox.style.display = 'none';
    if (!dragState) return;
    const ds = dragState;
    dragState = null;

    if (ds.origCell && ds.nextCell) {
      const changed = ds.origCell.some((v, i) => v !== ds.nextCell[i]);
      if (changed) {
        const [x, y, w, h] = ds.nextCell;
        // Optimistically update live DOM in 0ms before server collision confirmation!
        applyCellToElement(ds.tile.el, ds.nextCell);
        ds.tile.cell = [...ds.nextCell];
        ds.tile.cellStr = ds.nextCell.join(' ');
        if (allowOverlap) {
          const maxZ = tiles.reduce((m, t) => Math.max(m, getEffectiveZ(t.el)), 1);
          ds.tile.el.style.position = 'relative';
          ds.tile.el.style.zIndex = String(maxZ + 1);
        }
        reflowChartsSoon();
        window.parent.postMessage(
          { type: 'copilot:move-cell', selector: serializeTile(ds.tile), x, y, w, h, allowOverlap },
          '*'
        );
      }
    } else if (ds.swapTarget) {
      window.parent.postMessage(
        {
          type: 'copilot:swap-tiles',
          fromSelector: serializeTile(ds.tile),
          toSelector: serializeTile(ds.swapTarget),
        },
        '*'
      );
    }
  }

  dragHandle.addEventListener('mousedown', (e) => startPointerOp('move', e));
  for (const h of resizeHandles) {
    h.addEventListener('mousedown', (e) => startPointerOp('resize', e, null, null, h.dataset.dir || 'se'));
  }

  window.addEventListener('message', (e) => {
    if (!e.data || typeof e.data !== 'object') return;
    if (e.data.type === 'copilot:set-edit-mode') {
      isEditMode = Boolean(e.data.editMode);
      if (!isEditMode) selectedTile = null;
      syncOverlayBoxes();
      postState();
    } else if (e.data.type === 'copilot:set-overlap-mode') {
      allowOverlap = Boolean(e.data.allowOverlap);
    } else if (e.data.type === 'copilot:preview-shape') {
      // Live 60fps corner-roundness morph while dragging slider (saved on mouseup)
      const t = findLiveTile(e.data.id, e.data.index) || selectedTile;
      if (t && t.el && e.data.radiusPx != null) {
        const r = Math.max(0, Math.min(96, Number(e.data.radiusPx)));
        t.el.setAttribute('data-shape', r >= 90 ? 'pill' : r <= 3 ? 'sharp' : 'custom');
        t.el.style.borderRadius = r >= 90 ? '999px' : `${r}px`;
        t.el.style.clipPath = 'polygon(0px 0%, 100% 0%, 100% 0%, 100% 100%, 100% 100%, 0% 100%, 0% 100%, 0% 0%)';
        t.el.style.overflow = 'hidden';
      }
    } else if (e.data.type === 'copilot:apply-patches') {
      applyLivePatches(e.data.patches || []);
    } else if (e.data.type === 'copilot:rescan') {
      discoverTiles();
    } else if (e.data.type === 'copilot:request-paste-target') {
      const target = computePasteTarget(e.data.copiedWidthCols || null);
      window.parent.postMessage({ type: 'copilot:paste-target-reply', ...target }, '*');
    } else if (e.data.type === 'copilot:set-queries') {
      lookerInstanceUrl = String(e.data.instanceUrl || lookerInstanceUrl || '');
      queryIndex = new Map();
      for (const q of e.data.queries || []) {
        if (q && q.tileId) queryIndex.set(q.tileId, q);
      }
      syncExplorePill();
    } else if (e.data.type === 'copilot:select-tile') {
      const targetId = e.data.id;
      selectedTile = tiles.find((t) => t.id === targetId || t.title === targetId) || null;
      if (selectedTile && e.data.scrollIntoView && selectedTile.el?.scrollIntoView) {
        try {
          selectedTile.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch (_err) {}
      }
      syncOverlayBoxes();
      postState();
    } else if (e.data.type === 'copilot:set-pick-element') {
      pickElementMode = Boolean(e.data.enabled);
      document.body.classList.toggle('cp-picking', pickElementMode);
      if (!pickElementMode) {
        subRing.style.display = 'none';
        pickTag.style.display = 'none';
      }
    } else if (e.data.type === 'copilot:set-tab' && e.data.tab) {
      const targetTab = String(e.data.tab);
      if ('activeTab' in appElement) {
        appElement.activeTab = targetTab;
      } else if ('currentTab' in appElement) {
        appElement.currentTab = targetTab;
      } else if ('activeLayer' in appElement) {
        appElement.activeLayer = targetTab;
      }
      setTimeout(() => {
        discoverTiles();
        reflowChartsSoon();
      }, 150);
    }
  });

  window.addEventListener('scroll', syncOverlayBoxes, true);
  window.addEventListener('resize', () => {
    discoverTiles();
    reflowChartsSoon();
  });

  const mo = new MutationObserver(() => {
    clearTimeout(mo._t);
    mo._t = setTimeout(() => {
      discoverTiles();
      reflowChartsSoon();
    }, 250);
  });
  mo.observe(appElement, { childList: true, subtree: true });

  setTimeout(() => {
    discoverTiles();
    reflowChartsSoon();
  }, 400);
  setTimeout(() => {
    discoverTiles();
    reflowChartsSoon();
  }, 1400);
}
