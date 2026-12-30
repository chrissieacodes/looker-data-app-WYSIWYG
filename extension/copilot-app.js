/**
 * Looker Data App Copilot — Pared-Down MVP Extension UI
 *
 * Dual-control collaborative workspace:
 *   - Left: Live High-Fidelity Data App canvas with lightweight WYSIWYG drag/resize/recolor/delete
 *           + 1-click "Convert to Grid" (native 96-column `.da-grid` `cell="x y w h"`).
 *   - Right: Integrated Vertex AI Gemini 3 Data Agent (fast tool-calling + Data Apps Skill)
 *            & Personal Saved Component Templates.
 */

import { CopilotSdkBridge } from './sdk-bridge.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdownLite(text) {
  const safe = esc(text || '');
  return safe
    .replace(/```[\s\S]*?```/g, (m) => {
      const inner = m.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '');
      return `<pre class="cp-code">${inner}</pre>`;
    })
    .replace(/`([^`]+)`/g, '<code class="cp-inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br />');
}

const GEMINI_SPARKLE_SVG = `
  <svg viewBox="0 0 28 28" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="cp-gem-grad" x1="3" y1="3" x2="25" y2="25" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1a73e8" />
        <stop offset="55%" stop-color="#3b82f6" />
        <stop offset="100%" stop-color="#0ea5e9" />
      </linearGradient>
    </defs>
    <path d="M14 2C14.8 9.2 18.8 13.2 26 14C18.8 14.8 14.8 18.8 14 26C13.2 18.8 9.2 14.8 2 14C9.2 13.2 13.2 9.2 14 2Z" fill="url(#cp-gem-grad)" />
  </svg>
`;

const MIC_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>`;
const SPEAKER_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;

const COLOR_PALETTE_TEMPLATES = [
  { id: 'looker', name: 'Looker Classic', colors: ['#1a73e8', '#12b5cb', '#e37400', '#d93025', '#9334e6', '#1e8e3e'] },
  { id: 'editorial', name: 'Editorial', colors: ['#b6583a', '#3a6050', '#a67736', '#4a5c6a', '#7c4d59', '#606f4b'] },
  { id: 'oceanic', name: 'Oceanic', colors: ['#0284c7', '#0d9488', '#38bdf8', '#0f766e', '#6366f1', '#14b8a6'] },
  { id: 'botanical', name: 'Botanical', colors: ['#15803d', '#65a30d', '#ca8a04', '#0f766e', '#78716c', '#059669'] },
  { id: 'midnight', name: 'Midnight', colors: ['#4f46e5', '#7c3aed', '#0ea5e9', '#ec4899', '#14b8a6', '#f59e0b'] },
  { id: 'sunset', name: 'Warm Sunset', colors: ['#ea580c', '#d97706', '#e11d48', '#9333ea', '#f59e0b', '#0891b2'] },
  { id: 'mono', name: 'Monochrome', colors: ['#0f172a', '#334155', '#64748b', '#94a3b8', '#cbd5e1', '#1e293b'] },
  { id: 'prism', name: 'Vivid Prism', colors: ['#2563eb', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899'] },
];

const COLOR_ROLE_LABELS = ['Primary', 'Secondary', 'Tertiary', 'Accent 4', 'Accent 5', 'Accent 6', 'Accent 7', 'Accent 8', 'Accent 9', 'Accent 10'];

export class DataAppCopilot extends HTMLElement {
  constructor() {
    super();
    this.sdk = new CopilotSdkBridge();
    this.sdk.onIapAuthRequired = () => {
      if (!this.state.iapAuthRequired) {
        this.state.iapAuthRequired = true;
        this.render();
      }
    };
    this.sdk.onLookerAuthRequired = () => {
      if (this.sdk.mode === 'looker-extension') {
        // Inside Looker Extension, never lock the user out of the workspace behind a second
        // Sign-In screen — core40SDK handles browsing/queries/agent, and Publish/Import prompts
        // Looker OAuth on demand.
        this.state.authMode = 'unauthenticated';
        this.render();
        return;
      }
      if (!this.state.lookerAuthRequired) {
        this.state.lookerAuthRequired = true;
        this.state.lookerOAuthUser = null;
        this.state.authMode = 'unauthenticated';
        this.render();
      }
    };
    this.state = {
      booting: true,
      mode: 'local',
      iapAuthRequired: false,
      iapRetried: false,
      lookerAuthRequired: false,
      lookerOAuthUser: null,
      authMode: 'unauthenticated',
      publishFolders: [],
      publishFoldersLoading: false,
      workspaceView: 'agent', // 'agent' (Gemini Agent-Only Mode) | 'canvas' (WYSIWYG + Agent Split)
      status: null,
      apps: [],
      publishedDashboards: [],
      currentSlug: '',
      currentApp: null,
      frameVersion: Date.now(),
      editMode: true,
      allowOverlap: false, // false = Snap to Grid (auto-push), true = Free Overlap layering
      domTiles: [],
      activeCanvasTab: '',
      selectedTile: null,
      clickedPart: null, // { key, label } from direct click on sparkline/value/label/legend/axis/bg
      pickElementMode: false,
      pickedElement: null, // { kind: 'custom'|'series'|'standard', selector, groupSelector, useGroup, inShadow, label, isSvg, colors, seriesIndex }
      clipboard: null, // { slug, selector, cutData? }
      sidebarTab: 'agent', // 'agent' | 'data' | 'format' | 'queries' | 'templates'
      panelDocks: {
        agent: 'right',
        data: 'right',
        format: 'right',
        queries: 'right',
        templates: 'right',
        preview: 'bottom',
      },
      activeEdgeTab: {
        left: '',
        right: 'agent',
        top: '',
        bottom: 'preview',
      },
      edgeCollapsed: {
        left: false,
        right: false,
        top: false,
        bottom: false,
      },
      dockSizes: {
        left: 360,
        right: 380,
        top: 265,
        bottom: 300,
      },
      undockedTabs: {}, // { [tabId]: { x, y, w, h, z } }
      undockTopZ: 520,
      formatSubTab: 'setup', // 'setup' (Chart Type / X-Y Data) | 'style' (Colors / Legend / Axes / Shape)
      copiedFormat: null, // Format Painter clipboard
      selectedModel: 'gemini-4-neon',
      messages: [
        {
          role: 'assistant',
          isWelcome: true,
          text: 'Import a Looker Data App or pick an app above. Drag tiles directly on the canvas, open **Data** to add metrics from any LookML model, click **Convert to Grid** for freeform placement, or ask me to edit and publish.',
          toolEvents: [],
        },
      ],
      chatBusy: false,
      chatProgress: null,
      converting: false,
      permissions: { canSaveTemplate: true, permissionName: 'save_template', source: 'default' },
      templates: [],
      appTemplates: [],
      templateSubTab: 'apps', // 'apps' (Full-App Templates) | 'tiles' (Component Tiles)
      templateFilter: 'all', // 'all' | 'looker' | 'customer'
      expandedPromptId: '',
      queriesPanel: {
        search: '',
        sqlByKey: {},
        sqlLoadingKey: '',
        previewByKey: {},
        previewLoadingKey: '',
      },
      saveAppTplState: {
        loading: false,
        saving: false,
        name: '',
        description: '',
        category: 'Team Template',
        prompt: '',
        thumbnailDataUrl: '',
        tileSummary: null,
        palette: [],
      },
      useAppTplState: {
        template: null,
        mode: 'new', // 'new' | 'replace'
        title: '',
        model: '',
        explore: '',
        busy: false,
        showPrompt: false,
      },
      builtInSkills: [],
      userSkills: [],
      skillEditor: { id: '', name: '', markdown: '', busy: false },
      runtimeError: '',
      lookmlModels: [],
      modelsLoading: false,
      customVisualizations: [],
      customVizLoaded: false,
      shapeDrawerOpen: false,
      dataBuilder: {
        pinnedModels: [],       // Models attached to this page (auto-detected + user-added via + Model)
        pinnedExplores: [],     // Extra { model, explore } pinned via + Explore
        activeModel: '',        // Active LookML model being browsed
        activeExplore: '',      // '' = All explores in activeModel, or a specific explore name
        pickerMode: null,       // null | 'add-model' | 'add-explore' | 'paste-viz-lookml'
        pickerSearch: '',
        modelSchemas: {},       // Cache: { [model]: { label, totalExplores, explores: [...] } }
        loadingFields: false,
        search: '',
        selectedExplore: '',    // Auto-filtered explore for currently selected fields
        selectedDims: [],
        selectedMeasures: [],
        vizType: 'column',      // Standard Looker chart type
        customVizId: '',        // Selected Looker Custom Viz id (when building via Gemini from LookML)
        showVizLookml: false,
        title: '',
        color: '#4f46e5',
        busy: false,
        preview: {
          open: false,
          loading: false,
          rows: [],
          fields: [],
          model: '',
          explore: '',
          filters: {},
          sorts: [],
          title: '',
          limit: 50,
          durationMs: 0,
          viewMode: 'table', // 'table' | 'stats' | 'sql'
          search: '',
          sortCol: '',
          sortDir: 'desc',
          sql: '',
          sqlLoading: false,
          sqlError: '',
          error: '',
        },
      },
      modal: null, // null | 'import' | 'new-app' | 'republish' | 'template-name' | 'skills' | 'github-export'
      newAppState: {
        title: '',
        description: '',
        theme: 'light', // 'light' | 'editorial' | 'dark'
        model: '',
        explore: '',
        tabs: '',
        busy: false,
      },
      githubState: {
        loading: false,
        pushing: false,
        downloading: false,
        audit: null,
        screenshots: [],
        selectedShots: [],
        captureError: '',
        sanitize: true,
        confirmedNoProprietary: false,
        repo: '',
        branch: 'main',
        targetDir: '',
        commitMessage: '',
        createPr: true,
        token: '',
        hasServerToken: false,
        result: null,
      },
      republishState: {
        busy: false,
        verifying: false,
        verifyOk: null,
        verifyOutput: '',
        publishMode: 'update', // 'update' | 'new'
        dashboardId: '',
        sourceDashboardId: '',
        folderId: '',
        publisherName: '',
        title: '',
        result: null,
        userMismatchMsg: '',
      },
      toast: null,
      pendingAttachments: [], // { id, name, mimeType, kind, sizeBytes, dataUrl, dataBase64, durationSec? }
      isDragOverAgent: false,
      voice: {
        recording: false,
        elapsedSec: 0,
        liveTranscript: '',
        speakReplies: false,
      },
    };
    this._mediaRecorder = null;
    this._mediaStream = null;
    this._audioChunks = [];
    this._voiceTimer = null;
    this._speechRec = null;
    this._mountedShell = false;
    this._mountedFrameKey = '';
    this._onWindowMessage = this._onWindowMessage.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
  }

  async connectedCallback() {
    window.addEventListener('message', this._onWindowMessage);
    window.addEventListener('keydown', this._onKeyDown);
    this._mountShellOnce();
    await this._bootstrapApp();
  }

  async _bootstrapApp(isRetry = false) {
    this.state.booting = true;
    if (isRetry) this.state.iapRetried = true;
    this.render();
    try {
      const initRes = await this.sdk.init();
      this.state.iapAuthRequired = false;
      this.state.mode = initRes.mode;
      this.state.status = initRes.status;
      this.state.lookerAuthRequired = Boolean(this.sdk.lookerAuthRequired);
      this.state.lookerOAuthUser = initRes.status?.lookerUser || initRes.user || null;
      this.state.authMode = initRes.status?.authMode || 'unauthenticated';
      if (initRes.status?.defaultModel) {
        this.state.selectedModel = initRes.status.defaultModel;
      }
      if (initRes.status?.permissions) {
        this.state.permissions = initRes.status.permissions;
      }
      if (this.state.lookerAuthRequired) {
        this.state.apps = [];
        this.state.currentSlug = '';
        this.state.currentApp = null;
        return;
      }
      const [appsRes, tplRes, appTplRes, skRes] = await Promise.all([
        this.sdk.listApps(),
        this.sdk.listTemplates(),
        this.sdk.listAppTemplates().catch(() => ({ templates: [], permissions: null })),
        this.sdk.listSkills().catch(() => ({ builtIn: [], skills: [] })),
      ]);
      this.state.apps = appsRes.apps || [];
      this.state.templates = tplRes.templates || [];
      this.state.appTemplates = appTplRes.templates || [];
      if (appTplRes.permissions) this.state.permissions = appTplRes.permissions;
      this.state.builtInSkills = skRes.builtIn || [];
      this.state.userSkills = skRes.skills || [];

      // Pick a crisp default 1.3.0 app to load first
      const preferred =
        this.state.apps.find((a) => a.slug === 'thelook-merchandising-atelier') ||
        this.state.apps.find((a) => a.slug === 'cymbal-global-globe') ||
        this.state.apps.find((a) => a.dashboardId) ||
        this.state.apps[0];
      if (preferred) {
        await this.loadApp(preferred.slug, false);
      }
    } catch (err) {
      if (err?.isIapAuthRequired || this.sdk.iapAuthRequired) {
        this.state.iapAuthRequired = true;
      } else {
        this.showToast(`Startup error: ${err.message}`, 'error');
      }
    } finally {
      this.state.booting = false;
      this.render();
    }
  }

  _getCspNonce() {
    if (window.__LOOKER_CSP_NONCE__) return window.__LOOKER_CSP_NONCE__;
    if (document.currentScript?.nonce) return document.currentScript.nonce;
    for (const s of document.querySelectorAll('script')) {
      if (s.nonce) return s.nonce;
    }
    return '';
  }

  _applyCspNonceToHtml(rawHtml) {
    let html = String(rawHtml || '');
    if (!html) return html;
    // Patch blob-unsafe import.meta.url/resolve calls inside embedded runtime/data-app.js
    // (works immediately even against a backend deployed before the server-side patch!)
    html = html
      .replaceAll("new URL('./', import.meta.url).href", "(window.__LOOKER_DATA_APPS_ASSETS_URL__ + '/runtime/')")
      .replaceAll("import.meta.resolve('../vendor/')", "(window.__LOOKER_DATA_APPS_ASSETS_URL__ + '/vendor/')")
      .replaceAll("new URL('../vendor/', import.meta.url).href", "(window.__LOOKER_DATA_APPS_ASSETS_URL__ + '/vendor/')");
    const nonce = this._getCspNonce();
    if (!nonce) return html;
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const s of doc.querySelectorAll('script')) {
        s.setAttribute('nonce', nonce);
      }
      return `<!doctype html>\n${doc.documentElement.outerHTML}`;
    } catch (_e) {
      return html.replace(/<script(?=\s|>)/gi, `<script nonce="${nonce.replace(/"/g, '&quot;')}"`);
    }
  }

  async _mountSrcdocPreview(iframe, slug, expectedKey) {
    try {
      const res = await this.sdk.getPreviewBundle(slug, {
        editMode: this.state.editMode,
        allowOverlap: this.state.allowOverlap,
      });
      if (this._mountedFrameKey !== expectedKey) return;
      iframe.removeAttribute('src');
      iframe.srcdoc = this._applyCspNonceToHtml(res.html || '');
    } catch (err) {
      if (this._mountedFrameKey !== expectedKey) return;
      iframe.srcdoc = `<html><body style="font-family:Inter,sans-serif;padding:24px;color:#991b1b;">Could not load live canvas preview: ${esc(
        err.message
      )}</body></html>`;
    }
  }

  disconnectedCallback() {
    window.removeEventListener('message', this._onWindowMessage);
    window.removeEventListener('keydown', this._onKeyDown);
  }

  showToast(text, tone = 'info') {
    this.state.toast = { text, tone };
    this.render();
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.state.toast = null;
      this.render();
    }, 4200);
  }

  _initDataSourcesForApp(app) {
    const db = this.state.dataBuilder;
    const pageModels = [...(app?.pageModels || [])];
    if (!pageModels.length && app?.lookerModel) pageModels.push(app.lookerModel);
    db.pinnedModels = [...new Set(pageModels)];
    db.pinnedExplores = [];
    db.pickerMode = null;
    db.pickerSearch = '';
    db.selectedExplore = '';
    db.selectedDims = [];
    db.selectedMeasures = [];
    db.activeModel = db.pinnedModels[0] || '';
    db.activeExplore = ''; // Default to whole-model view so user can browse all explores!
  }

  _enrichTileWithSource(tile) {
    if (!tile) return null;
    const srcTiles = this.state.currentApp?.sourceTiles || [];
    const match =
      srcTiles.find((s) => tile.id && s.id === tile.id) ||
      srcTiles.find((s) => tile.title && s.title === tile.title && (!tile.tag || s.tag === tile.tag)) ||
      (typeof tile.index === 'number' ? srcTiles[tile.index] : null);
    if (!match) {
      return {
        ...tile,
        model: this.state.currentApp?.lookerModel || '',
        explore: this.state.currentApp?.explore || '',
        fields: [],
        type: tile.tag === 'app-kpi' ? 'kpi' : tile.tag === 'app-grid' ? 'grid' : 'column',
        isEmptyChart: false,
        shape: tile.shape || 'card',
        limit: '20',
        sorts: [],
        format: {},
      };
    }
    return {
      ...tile,
      model: match.model || this.state.currentApp?.lookerModel || '',
      explore: match.explore || this.state.currentApp?.explore || '',
      fields: match.fields || [],
      type: match.type || (tile.tag === 'app-kpi' ? 'kpi' : tile.tag === 'app-grid' ? 'grid' : 'column'),
      isEmptyChart: Boolean(match.isEmptyChart),
      shape: match.shape || tile.shape || 'card',
      limit: match.limit || '20',
      sorts: match.sorts || [],
      format: match.format || {},
      exploreUrl: match.exploreUrl || '',
    };
  }

  pushQueriesToFrame() {
    const iframe = this.querySelector('#cp-live-frame');
    if (!iframe?.contentWindow) return;
    const app = this.state.currentApp;
    const instUrl = app?.lookerInstance || this.state.status?.instanceUrl || '';
    iframe.contentWindow.postMessage(
      {
        type: 'copilot:set-queries',
        instanceUrl: instUrl,
        queries: app?.queries || [],
      },
      '*'
    );
  }

  async syncDataTabToTile(tile) {
    if (!tile || !tile.model) return;
    const db = this.state.dataBuilder;
    if (!db.pinnedModels.includes(tile.model)) {
      db.pinnedModels = [...db.pinnedModels, tile.model];
    }
    const targetExplore = tile.explore || '';
    const changed = db.activeModel !== tile.model || db.activeExplore !== targetExplore;
    db.activeModel = tile.model;
    db.activeExplore = targetExplore;
    if (changed) {
      db.selectedDims = [];
      db.selectedMeasures = [];
      db.selectedExplore = targetExplore;
    }
    if (this._isPanelVisible('data')) {
      if (!db.modelSchemas[tile.model]) {
        await this.loadModelSchema(tile.model, targetExplore);
      } else {
        this.render();
      }
    }
  }

  async loadApp(slug, doRender = true) {
    if (!slug) return;
    const app = await this.sdk.getApp(slug);
    this.state.currentSlug = slug;
    this.state.currentApp = app;
    this.state.selectedTile = null;
    this.state.domTiles = [];
    this.state.runtimeError = '';
    this.state.frameVersion = Date.now();
    this.state.queriesPanel = { search: '', sqlByKey: {}, sqlLoadingKey: '', previewByKey: {}, previewLoadingKey: '' };
    this._initDataSourcesForApp(app);
    if (this._isPanelVisible('data') && this.state.dataBuilder.activeModel) {
      this.loadModelSchema(this.state.dataBuilder.activeModel, '');
    }
    if (doRender) this.render();
    setTimeout(() => this.pushQueriesToFrame(), 250);
  }

  async ensureLookmlModelsLoaded() {
    if (this.state.lookmlModels.length || this.state.modelsLoading) return;
    this.state.modelsLoading = true;
    this.render();
    try {
      const res = await this.sdk.listModels();
      this.state.lookmlModels = res.models || [];
    } catch (err) {
      this.showToast(`Could not load LookML models: ${err.message}`, 'error');
    } finally {
      this.state.modelsLoading = false;
      this.render();
    }
  }

  async ensureCustomVizLoaded(force = false) {
    if (this.state.customVizLoaded && !force) return;
    try {
      const res = await this.sdk.listCustomViz(force);
      this.state.customVisualizations = res.customViz || [];
      this.state.customVizLoaded = true;
      this.render();
    } catch (_err) {
      // Non-fatal
    }
  }

  async openDataTab(keepFloating = false) {
    if (!keepFloating) {
      this.focusPanel('data', false);
    }
    const db = this.state.dataBuilder;
    if (this.state.selectedTile?.model) {
      if (!db.pinnedModels.includes(this.state.selectedTile.model)) {
        db.pinnedModels = [...db.pinnedModels, this.state.selectedTile.model];
      }
      db.activeModel = this.state.selectedTile.model;
      db.activeExplore = this.state.selectedTile.explore || '';
    } else if (!db.activeModel && this.state.currentApp) {
      this._initDataSourcesForApp(this.state.currentApp);
    }
    this.render();
    await Promise.all([this.ensureLookmlModelsLoaded(), this.ensureCustomVizLoaded()]);
    if (!db.activeModel && this.state.lookmlModels.length) {
      db.activeModel = this.state.lookmlModels[0].name;
      if (!db.pinnedModels.includes(db.activeModel)) db.pinnedModels = [db.activeModel];
    }
    if (db.activeModel && !db.modelSchemas[db.activeModel] && !db.loadingFields) {
      await this.loadModelSchema(db.activeModel, db.activeExplore);
    } else {
      this.render();
    }
  }

  async handleAddPageFilter({ field, label = '', model = '', explore = '', fieldType = 'string' } = {}) {
    if (!this.state.currentSlug || !field) return;
    const db = this.state.dataBuilder;
    if (db.busy) return;
    const effModel = model || db.activeModel || this.state.currentApp?.lookerModel || '';
    const effExplore =
      explore ||
      db.activeExplore ||
      db.selectedExplore ||
      this._computeCompatibleExplores(effModel)[0]?.name ||
      this.state.currentApp?.explore ||
      '';
    db.busy = true;
    this.render();
    try {
      // Pre-populate real distinct values via Looker SDK / query runner (zero made-up values!)
      let initialOptions = [];
      const isDate =
        String(fieldType || '').toLowerCase().startsWith('date') ||
        /(_date|_month|_year|_week|_quarter|_time)$/i.test(field);
      if (!isDate && effModel && effExplore) {
        try {
          const rows = await this.sdk.previewData({
            model: effModel,
            explore: effExplore,
            fields: [field],
            sorts: [`${field} asc`],
            limit: 60,
          });
          const seen = new Set();
          for (const r of rows || []) {
            const raw = r ? r[field] : null;
            if (raw === null || raw === undefined) continue;
            const s = String(raw).trim();
            if (!s || seen.has(s)) continue;
            seen.add(s);
            initialOptions.push(s);
          }
        } catch (_qErr) {
          // `_cpLoadFilterOptions` in the Data App also fetches live options on mount
        }
      }
      const res = await this.sdk.addFilter({
        slug: this.state.currentSlug,
        field,
        label,
        model: effModel,
        explore: effExplore,
        fieldType: isDate ? 'date' : fieldType,
        initialOptions,
      });
      if (res.app) this.state.currentApp = res.app;
      this.showToast(
        `Added "${res.info?.filter?.label || label || field}" filter${
          initialOptions.length ? ` (${initialOptions.length} live values)` : ''
        }`,
        'success'
      );
      this.reloadFrame();
      this.render();
    } catch (err) {
      this.showToast(`Could not add filter: ${err.message}`, 'error');
    } finally {
      db.busy = false;
      this.render();
    }
  }

  async handleRemovePageFilter(field) {
    if (!this.state.currentSlug || !field) return;
    try {
      const res = await this.sdk.removeFilter(this.state.currentSlug, field);
      if (res.app) this.state.currentApp = res.app;
      this.showToast('Removed page filter', 'info');
      if (res.requiresReload) this.reloadFrame();
      this.render();
    } catch (err) {
      this.showToast(`Could not remove filter: ${err.message}`, 'error');
    }
  }

  async handleBuildCustomVizWithAgent() {
    const db = this.state.dataBuilder;
    const viz = (this.state.customVisualizations || []).find((v) => v.id === db.customVizId);
    if (!viz) return;
    const model = db.activeModel || this.state.currentApp?.lookerModel || '';
    const compatExps = this._computeCompatibleExplores(model);
    const explore =
      db.selectedExplore ||
      db.activeExplore ||
      (compatExps.length ? this._expName(compatExps[0]) : '') ||
      this.state.currentApp?.explore ||
      '';
    const fields = [...db.selectedDims, ...db.selectedMeasures];
    const titleHint = db.title.trim() ? ` titled "${db.title.trim()}"` : '';
    const fieldHint = fields.length
      ? ` using fields [${fields.join(', ')}]`
      : ' using the most relevant verified fields from that explore';

    this.focusPanel('agent', false);
    this.render();
    await this.sendChatMessage(
      `Inspect the Looker Custom Visualization "${viz.label}" (id: "${viz.id}") with \`inspect_looker_custom_viz\` to read its LookML manifest and options, then build a clean, self-contained Data App visualization${titleHint} inspired by it on this canvas using LookML model "${model}"${
        explore ? ` and explore "${explore}"` : ''
      }${fieldHint}. Keep it 100% tile-sandbox-safe with verified queries.`
    );
  }

  async handleSaveCustomVizLookml() {
    const lookml = this.querySelector('#cp-cviz-lookml')?.value || '';
    const label = this.querySelector('#cp-cviz-label')?.value || '';
    if (!lookml.trim()) {
      this.showToast('Paste LookML for your custom visualization first.', 'error');
      return;
    }
    try {
      const res = await this.sdk.saveCustomViz({ lookml, label });
      this.state.customVisualizations = res.customViz || [];
      this.state.dataBuilder.pickerMode = null;
      if (res.viz?.id) this.state.dataBuilder.customVizId = res.viz.id;
      this.render();
      this.showToast(`Saved Custom Viz "${res.viz?.label || 'LookML Viz'}"`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  _expName(e) {
    return (e && (e.name || e.explore)) || '';
  }

  _computeCompatibleExplores(model) {
    const db = this.state.dataBuilder;
    const schema = model ? db.modelSchemas[model] : null;
    const allExps = schema?.explores || [];
    if (db.activeExplore) {
      return allExps.filter((e) => this._expName(e) === db.activeExplore);
    }
    const picked = [...db.selectedDims, ...db.selectedMeasures];
    if (!picked.length) return allExps;
    return allExps.filter((exp) => {
      const names = new Set([
        ...(exp.measures || []).map((f) => f.name),
        ...(exp.dimensions || []).map((f) => f.name),
      ]);
      return picked.every((p) => names.has(p));
    });
  }

  async loadModelSchema(model, exploreFilter = '') {
    if (!model) return;
    const db = this.state.dataBuilder;
    if (!db.pinnedModels.includes(model)) {
      db.pinnedModels = [...db.pinnedModels, model];
    }
    const modelChanged = db.activeModel !== model;
    db.activeModel = model;
    db.activeExplore = exploreFilter || '';
    if (modelChanged || (exploreFilter && db.selectedExplore && db.selectedExplore !== exploreFilter)) {
      db.selectedDims = [];
      db.selectedMeasures = [];
      db.selectedExplore = exploreFilter || '';
    }
    const existing = db.modelSchemas[model];
    if (existing && Array.isArray(existing.explores) && existing.explores.length > 0) {
      // If the user explicitly asked for an explore beyond the first 16, fetch & merge it on demand
      if (exploreFilter && !existing.explores.some((e) => this._expName(e) === exploreFilter)) {
        db.loadingFields = true;
        this.render();
        try {
          const single = await this.sdk.getExploreFields(model, exploreFilter);
          if (single) {
            existing.explores = [single, ...existing.explores];
          }
        } catch (err) {
          this.showToast(`Explore load failed: ${err.message}`, 'error');
        } finally {
          db.loadingFields = false;
          this.render();
        }
        return;
      }
      this.render();
      return;
    }
    db.loadingFields = true;
    this.render();
    try {
      const schema = await this.sdk.getModelFields(model, false, exploreFilter);
      if (schema && Array.isArray(schema.explores) && schema.explores.length > 0) {
        db.modelSchemas[model] = schema;
      } else {
        delete db.modelSchemas[model];
        this.showToast(`No accessible explores or fields returned for model '${model}'.`, 'error');
      }
    } catch (err) {
      delete db.modelSchemas[model];
      this.showToast(`Model load failed: ${err.message}`, 'error');
    } finally {
      db.loadingFields = false;
      this.render();
    }
  }

  async runDataPreview(toggleIfOpen = false, customSpec = null) {
    const db = this.state.dataBuilder;
    const prev = db.preview || {};
    if (toggleIfOpen && !customSpec && prev.open && !prev.loading) {
      this.closeDataPreview();
      return;
    }

    let model = '';
    let explore = '';
    let fields = [];
    let filters = {};
    let sorts = [];
    let title = '';
    const limit = Number(customSpec?.limit || prev.limit || 50);

    if (customSpec && customSpec.model && customSpec.explore) {
      model = String(customSpec.model);
      explore = String(customSpec.explore);
      fields = Array.isArray(customSpec.fields) ? [...customSpec.fields] : [];
      filters = customSpec.filters && typeof customSpec.filters === 'object' ? { ...customSpec.filters } : {};
      sorts = Array.isArray(customSpec.sorts) ? [...customSpec.sorts] : [];
      title = String(customSpec.title || '');
    } else if (!toggleIfOpen && prev.open && prev.model && prev.explore && (prev.fields || []).length && !db.selectedDims.length && !db.selectedMeasures.length) {
      // Refreshing an already-loaded preview (e.g. from a chart or Queries card)
      model = prev.model;
      explore = prev.explore;
      fields = [...prev.fields];
      filters = { ...(prev.filters || {}) };
      sorts = [...(prev.sorts || [])];
      title = prev.title || '';
    } else {
      model = db.activeModel;
      const compat = this._computeCompatibleExplores(model);
      const expObj =
        (db.activeExplore ? compat.find((e) => this._expName(e) === db.activeExplore) : null) ||
        compat[0] ||
        db.modelSchemas[model]?.explores?.[0];
      explore = this._expName(expObj);
      if (!model || !explore) {
        this.showToast('Select a LookML model & explore first to preview data.', 'info');
        return;
      }
      fields = [...db.selectedDims, ...db.selectedMeasures];
      if (!fields.length) {
        const sampleDims = (expObj?.dimensions || []).slice(0, 4).map((d) => d.name);
        const sampleMeas = (expObj?.measures || []).slice(0, 3).map((m) => m.name);
        fields = [...sampleDims, ...sampleMeas];
      }
    }

    if (!fields.length) {
      this.showToast('No previewable fields found in this explore.', 'info');
      return;
    }

    db.preview = {
      ...prev,
      open: true,
      loading: true,
      rows: [],
      fields,
      model,
      explore,
      filters,
      sorts,
      title,
      limit,
      durationMs: 0,
      sql: '',
      sqlLoading: false,
      sqlError: '',
      error: '',
    };
    this.focusPanel('preview', false);
    this.render();

    const t0 = performance.now();
    try {
      const rows = await this.sdk.previewData({ model, explore, fields, filters, sorts, limit });
      const durationMs = Math.max(1, Math.round(performance.now() - t0));
      db.preview = {
        ...db.preview,
        open: true,
        loading: false,
        rows: Array.isArray(rows) ? rows : [],
        durationMs,
        error: '',
      };
    } catch (err) {
      db.preview = {
        ...db.preview,
        open: true,
        loading: false,
        rows: [],
        durationMs: Math.max(1, Math.round(performance.now() - t0)),
        error: err.message || 'Data preview failed',
      };
    }
    this.render();
  }

  closeDataPreview() {
    const db = this.state.dataBuilder;
    if (db?.preview) db.preview.open = false;
    if (this.state.undockedTabs?.preview) {
      const u = { ...this.state.undockedTabs };
      delete u.preview;
      this.state.undockedTabs = u;
    }
    const edge = this.state.panelDocks?.preview || 'bottom';
    if (this.state.activeEdgeTab?.[edge] === 'preview') {
      const rem = this._tabsOnEdge(edge);
      this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [edge]: rem[0] || '' };
    }
    this.render();
  }

  async loadDataPreviewSql() {
    const pv = this.state.dataBuilder?.preview;
    if (!pv || !pv.model || !pv.explore || !(pv.fields || []).length) return;
    if (pv.sql || pv.sqlLoading) return;
    pv.sqlLoading = true;
    pv.sqlError = '';
    this.render();
    try {
      const res = await this.sdk.getQuerySql({
        model: pv.model,
        explore: pv.explore,
        fields: pv.fields,
        filters: pv.filters || {},
        sorts: pv.sorts || [],
        limit: String(pv.limit || 50),
      });
      pv.sql = res?.sql || '';
    } catch (err) {
      pv.sqlError = err.message || 'Could not fetch SQL';
    } finally {
      pv.sqlLoading = false;
      this.render();
    }
  }

  exportDataPreviewCsv() {
    const pv = this.state.dataBuilder?.preview;
    if (!pv || !(pv.fields || []).length) return;
    const rows = this._getFilteredSortedPreviewRows();
    if (!rows.length) {
      this.showToast('No rows to export.', 'info');
      return;
    }
    const escCsv = (val) => {
      if (val === null || val === undefined) return '';
      const s = String(val);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = pv.fields.map((f) => escCsv(f)).join(',');
    const body = rows.map((r) => pv.fields.map((f) => escCsv(r[f])).join(',')).join('\n');
    const blob = new Blob([`${header}\n${body}\n`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(pv.explore || 'data-preview').replace(/[^a-z0-9_-]+/gi, '_')}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.showToast(`Exported ${rows.length} rows to CSV`, 'success');
  }

  _getFilteredSortedPreviewRows() {
    const pv = this.state.dataBuilder?.preview;
    if (!pv || !Array.isArray(pv.rows)) return [];
    const fields = pv.fields || [];
    const q = String(pv.search || '').trim().toLowerCase();
    let list = q
      ? pv.rows.filter((row) =>
          fields.some((f) => {
            const v = row[f];
            return v !== null && v !== undefined && String(v).toLowerCase().includes(q);
          })
        )
      : [...pv.rows];
    if (pv.sortCol) {
      const col = pv.sortCol;
      const mult = pv.sortDir === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        const av = a[col];
        const bv = b[col];
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        const an = typeof av === 'number' ? av : Number(av);
        const bn = typeof bv === 'number' ? bv : Number(bv);
        if (!Number.isNaN(an) && !Number.isNaN(bn) && av !== '' && bv !== '') {
          return (an - bn) * mult;
        }
        return String(av).localeCompare(String(bv)) * mult;
      });
    }
    return list;
  }

  _computePreviewColumnProfiles(rows, fields) {
    return (fields || []).map((f) => {
      let nonNull = 0;
      let numCount = 0;
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      const freq = new Map();
      for (const r of rows || []) {
        const v = r[f];
        if (v === null || v === undefined || v === '') continue;
        nonNull++;
        const key = String(v);
        freq.set(key, (freq.get(key) || 0) + 1);
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isNaN(n) && typeof v !== 'boolean') {
          numCount++;
          if (n < min) min = n;
          if (n > max) max = n;
          sum += n;
        }
      }
      const isNum = nonNull > 0 && numCount / nonNull >= 0.8;
      const topVals = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([val, cnt]) => `${val} (${cnt})`);
      const total = (rows || []).length;
      return {
        field: f,
        shortName: f.split('.').pop().replace(/_/g, ' '),
        isNum,
        nonNull,
        nullPct: total ? Math.round(((total - nonNull) / total) * 100) : 0,
        completeness: total ? Math.round((nonNull / total) * 100) : 0,
        distinct: freq.size,
        min: isNum && min !== Infinity ? min : null,
        max: isNum && max !== -Infinity ? max : null,
        avg: isNum && numCount ? sum / numCount : null,
        sum: isNum && numCount ? sum : null,
        topVals,
      };
    });
  }

  async handleCreateChartFromPreview() {
    const pv = this.state.dataBuilder?.preview;
    if (!pv || !pv.model || !pv.explore || !(pv.fields || []).length) return;
    const db = this.state.dataBuilder;
    db.activeModel = pv.model;
    db.activeExplore = pv.explore;
    const profiles = this._computePreviewColumnProfiles(pv.rows, pv.fields);
    const dims = profiles.filter((p) => !p.isNum).map((p) => p.field);
    const meas = profiles.filter((p) => p.isNum).map((p) => p.field);
    db.selectedDims = dims.length ? dims.slice(0, 2) : pv.fields.slice(0, 1);
    db.selectedMeasures = meas.length ? meas.slice(0, 2) : pv.fields.slice(1, 2);
    db.title = pv.title || `${pv.explore.replace(/_/g, ' ')} Overview`;
    await this.handleAddDataTile('new');
  }

  handleAskGeminiAboutPreview() {
    const pv = this.state.dataBuilder?.preview;
    if (!pv || !pv.model || !pv.explore) return;
    const fieldNames = (pv.fields || []).join(', ');
    const prompt = `Using ${pv.model}.${pv.explore} with fields (${fieldNames}), analyze the previewed ${pv.rows.length} rows and add a crisp visualization highlighting the top takeaway.`;
    this.focusPanel('agent', true);
    requestAnimationFrame(() => {
      const inp = this.querySelector('#cp-chat-input');
      if (inp) {
        inp.value = prompt;
        inp.focus();
      }
    });
  }

  async handleAddEmptyChart(vizType = 'column', { targetX = null, targetY = null, title = '' } = {}) {
    if (!this.state.currentSlug) return;
    const db = this.state.dataBuilder;
    const targetTab = this.state.activeCanvasTab || '';
    try {
      const res = await this.sdk.canvasAction({
        slug: this.state.currentSlug,
        action: 'add_empty_chart',
        vizType,
        title,
        model: db.activeModel || this.state.currentApp?.lookerModel || '',
        explore: db.activeExplore || db.selectedExplore || this.state.currentApp?.explore || '',
        targetX,
        targetY,
        targetTab,
        allowOverlap: this.state.allowOverlap,
      });
      this.state.currentApp = res.app;
      if (res.info?.id) this._pendingSelectId = res.info.id;
      if (targetTab) this._pendingRestoreTab = targetTab;
      this.render();
      this.reloadFrame();
      this.showToast(`Dropped empty ${res.info?.title || vizType} — drag fields onto it or click ✦ Suggest Data`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleDropFieldOnTile(targetTile, payload) {
    if (!this.state.currentSlug || !targetTile || !payload?.field) return;
    const db = this.state.dataBuilder;
    const targetTab = this.state.activeCanvasTab || '';
    const model = payload.model || db.activeModel || targetTile.model || '';
    const explore = payload.explore || db.activeExplore || targetTile.explore || '';
    const schema = model ? db.modelSchemas[model] : null;
    const knownDims = [];
    const knownMeasures = [];
    for (const exp of schema?.explores || []) {
      for (const d of exp.dimensions || []) knownDims.push(d.name);
      for (const m of exp.measures || []) knownMeasures.push(m.name);
    }
    try {
      const res = await this.sdk.canvasAction({
        slug: this.state.currentSlug,
        action: 'drop_field',
        selector: targetTile,
        field: payload.field,
        kind: payload.fieldKind || 'measure',
        model,
        explore,
        knownDims,
        knownMeasures,
      });
      this.state.currentApp = res.app;
      if (res.info?.id) this._pendingSelectId = res.info.id;
      if (targetTab) this._pendingRestoreTab = targetTab;
      this.render();
      this.reloadFrame();
      this.showToast(
        res.info?.promoted
          ? `Bound "${payload.label || payload.field}" — chart is now live!`
          : `Added "${payload.label || payload.field}" to "${res.info?.title || targetTile.title}"`,
        'success'
      );
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleSuggestDataForChart(tileId = '', chartType = 'column') {
    const db = this.state.dataBuilder;
    const tile =
      (tileId && (this.state.currentApp?.sourceTiles || []).find((t) => t.id === tileId)) ||
      this.state.selectedTile ||
      null;
    const model = tile?.model || db.activeModel || this.state.currentApp?.lookerModel || '';
    const explore = tile?.explore || db.activeExplore || db.selectedExplore || this.state.currentApp?.explore || '';
    const vtype = chartType || tile?.type || db.vizType || 'column';
    const tabHint = this.state.activeCanvasTab ? ` on the "${this.state.activeCanvasTab}" tab` : '';

    // Make sure Agent pane is visible (docked on any edge or floating)
    this.focusPanel('agent', false);
    this.render();

    const prompt = tileId
      ? `Inspect LookML model "${model}"${explore ? ` (explore "${explore}")` : ''} and replace the empty ${vtype} chart tile (id: "${tileId}"${
          tile?.cellStr ? `, cell: "${tile.cellStr}"` : ''
        })${tabHint} with a real, verified Looker "${vtype}" visualization using the best matching dimension(s) and measure(s) for a ${vtype} chart. Preserve its exact grid cell position and verify the query.`
      : `Inspect LookML model "${model}"${explore ? ` (explore "${explore}")` : ''} and add a real, verified Looker "${vtype}" chart${tabHint} using the best matching dimension(s) and measure(s) for a ${vtype} chart.`;
    await this.sendChatMessage(prompt);
  }

  _setCanvasDropShield(active) {
    const shield = this.querySelector('#cp-canvas-drop-shield');
    if (!shield) return;
    shield.style.display = active ? 'block' : 'none';
    if (!active) {
      const ind = shield.querySelector('#cp-drop-indicator');
      if (ind) ind.style.display = 'none';
    }
  }

  async handleAddDataTile(mode = 'new') {
    const db = this.state.dataBuilder;
    if (!this.state.currentSlug || db.busy) return;
    if (!db.selectedDims.length && !db.selectedMeasures.length) {
      this.showToast('Pick at least one LookML dimension or measure first.', 'error');
      return;
    }
    const targetModel = db.activeModel;
    const compatExps = this._computeCompatibleExplores(targetModel);
    const targetExplore =
      (compatExps.length === 1 ? this._expName(compatExps[0]) : '') ||
      db.selectedExplore ||
      db.activeExplore ||
      (compatExps.length ? this._expName(compatExps[0]) : '') ||
      this._expName(db.modelSchemas[targetModel]?.explores?.[0]) ||
      '';
    if (!targetModel || !targetExplore) {
      this.showToast('Select a field from a LookML model first.', 'error');
      return;
    }
    const targetTab = this.state.activeCanvasTab || '';
    db.busy = true;
    this.render();
    try {
      const payload = {
        slug: this.state.currentSlug,
        mode,
        model: targetModel,
        explore: targetExplore,
        targetTab,
        dimensions: db.selectedDims,
        measures: db.selectedMeasures,
        vizType: db.vizType,
        title: db.title.trim(),
        color: db.color,
      };
      if (mode === 'append' && this.state.selectedTile) {
        payload.selector = this.state.selectedTile;
      }
      const res = await this.sdk.addDataTile(payload);
      this.state.currentApp = res.app;
      // Keep any newly added model in pinnedModels
      for (const pm of res.app?.pageModels || []) {
        if (!db.pinnedModels.includes(pm)) db.pinnedModels.push(pm);
      }
      db.selectedDims = [];
      db.selectedMeasures = [];
      db.selectedExplore = db.activeExplore || '';
      db.title = '';
      if (targetTab) this._pendingRestoreTab = targetTab;
      this.render();
      this.reloadFrame();
      this.showToast(
        mode === 'append'
          ? 'Added LookML metric(s) to selected tile'
          : `Added tile from ${targetModel} · ${targetExplore}`,
        'success'
      );
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      db.busy = false;
      this.render();
    }
  }

  reloadFrame() {
    this.state.runtimeError = '';
    this.state.frameVersion = Date.now();
    // Defer actual iframe reload while in Agent-Only Mode so Highcharts never measures width=0 hidden
    if (this.state.workspaceView !== 'canvas') {
      this._mountedFrameKey = '';
      return;
    }
    const iframe = this.querySelector('#cp-live-frame');
    if (iframe && this.state.currentSlug) {
      this._mountedFrameKey = `${this.state.currentSlug}:${this.state.frameVersion}`;
      if (this.sdk.mode === 'looker-extension') {
        this._mountSrcdocPreview(iframe, this.state.currentSlug, this._mountedFrameKey);
      } else {
        iframe.removeAttribute('srcdoc');
        iframe.src = this.sdk.getPreviewFrameUrl(this.state.currentSlug, {
          editMode: this.state.editMode,
          allowOverlap: this.state.allowOverlap,
          frameVersion: this.state.frameVersion,
        });
      }
    } else {
      this.render();
    }
  }

  setWorkspaceView(view) {
    const next = view === 'agent' ? 'agent' : 'canvas';
    if (this.state.workspaceView === next) return;
    this.state.workspaceView = next;
    this.render();
    if (next === 'agent') {
      this.scrollChatToBottom();
      setTimeout(() => this.querySelector('#cp-agent-input')?.focus(), 40);
    } else {
      // Sync live overlay settings once visible
      const iframe = this.querySelector('#cp-live-frame');
      iframe?.contentWindow?.postMessage({ type: 'copilot:set-overlap-mode', allowOverlap: this.state.allowOverlap }, '*');
      iframe?.contentWindow?.postMessage({ type: 'copilot:rescan' }, '*');
    }
  }

  setOverlapMode(enabled) {
    this.state.allowOverlap = Boolean(enabled);
    const iframe = this.querySelector('#cp-live-frame');
    iframe?.contentWindow?.postMessage(
      { type: 'copilot:set-overlap-mode', allowOverlap: this.state.allowOverlap },
      '*'
    );
    this.render();
    this.showToast(
      this.state.allowOverlap
        ? 'Overlap Mode — drag or paste tiles freely on top of each other'
        : 'Snap to Grid — tiles automatically shift cleanly into place',
      'info'
    );
  }

  _onKeyDown(e) {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
    if (this.state.workspaceView !== 'canvas') return;
    const key = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    const hasTextSel = Boolean(window.getSelection && String(window.getSelection()).trim());

    if (e.key === 'Escape' && this.state.pickElementMode) {
      e.preventDefault();
      this.setPickElementMode(false);
      return;
    }
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.handleRedo();
      else this.handleUndo();
      return;
    }
    if (mod && key === 'c' && this.state.selectedTile && this.state.editMode && !hasTextSel) {
      e.preventDefault();
      this.handleCopyTile(this.state.selectedTile);
      return;
    }
    if (mod && key === 'x' && this.state.selectedTile && this.state.editMode && !hasTextSel) {
      e.preventDefault();
      this.handleCutTile(this.state.selectedTile);
      return;
    }
    if (mod && key === 'v' && this.state.clipboard && this.state.editMode) {
      e.preventDefault();
      const iframe = this.querySelector('#cp-live-frame');
      const clipCell = this.state.clipboard.cutData?.cell || this.state.clipboard.selector?.cell;
      if (iframe?.contentWindow) {
        iframe.contentWindow.postMessage(
          { type: 'copilot:request-paste-target', copiedWidthCols: clipCell?.[2] || null },
          '*'
        );
      } else {
        this.handlePasteTile(null, null);
      }
      return;
    }
    if (mod && key === 'd' && this.state.selectedTile && this.state.editMode) {
      e.preventDefault();
      this.handleCopyTile(this.state.selectedTile, false);
      this.handlePasteTile(null, this.state.selectedTile);
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.state.selectedTile && this.state.editMode) {
      e.preventDefault();
      this.handleDeleteTile(this.state.selectedTile);
    }
  }

  handleCopyTile(selector, notify = true) {
    if (!selector || !this.state.currentSlug) return;
    this.state.clipboard = { slug: this.state.currentSlug, selector, cutData: null };
    if (notify) {
      this.showToast(`Copied "${selector.title || 'tile'}" — move mouse & press Cmd/Ctrl+V to paste`, 'info');
    }
  }

  async handleCutTile(selector) {
    if (!selector || !this.state.currentSlug) return;
    try {
      const res = await this.sdk.canvasAction({
        slug: this.state.currentSlug,
        action: 'cut_tile',
        selector,
      });
      this.state.currentApp = res.app;
      this.state.selectedTile = null;
      if (res.info?.cutData) {
        this.state.clipboard = {
          slug: this.state.currentSlug,
          selector,
          cutData: res.info.cutData,
        };
      }
      this.render();
      if (!res.requiresReload && res.livePatches?.length) {
        this.applyLivePatches(res.livePatches);
      } else {
        this.reloadFrame();
      }
      this.showToast(`Cut "${res.info?.cut || selector.title || 'tile'}" — press Cmd/Ctrl+V to paste`, 'info');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handlePasteTile(gridPos = null, hoverTile = null) {
    const clip = this.state.clipboard;
    if (!clip || !this.state.currentSlug) {
      this.showToast('Select a tile and press Cmd/Ctrl+C or Cmd/Ctrl+X first.', 'info');
      return;
    }
    await this.runCanvasAction({
      action: 'paste_tile',
      sourceSlug: clip.slug,
      selector: clip.selector,
      clipboardData: clip.cutData || null,
      targetX: gridPos ? gridPos.x : null,
      targetY: gridPos ? gridPos.y : null,
      cursorCol: gridPos && gridPos.cursorCol != null ? gridPos.cursorCol : null,
      afterSelector: hoverTile || null,
      allowOverlap: this.state.allowOverlap,
    });
  }

  async handleLayerTile(selector, direction) {
    if (!selector || !this.state.currentSlug) return;
    await this.runCanvasAction({
      action: 'layer_tile',
      selector,
      direction,
    });
  }

  async handleGoogleIapSignIn() {
    try {
      if (this.sdk.iapAuthMode === 'oauth2') {
        const res = await this.sdk.signInGoogleForIap();
        if (res?.completed) {
          this.state.iapAuthRequired = false;
          this.showToast('Connected to Google Cloud (IAP)', 'success');
          await this._bootstrapApp(false);
        }
      } else {
        this.sdk.openIapSignInPopup();
      }
    } catch (err) {
      this.showToast(`Google sign-in failed: ${err.message}`, 'error');
    }
  }

  async handleLookerOAuthClick(sameTab = false) {
    try {
      const res = await this.sdk.startLookerOAuthLogin({
        sameTab,
        onOpened: () => {
          this.showToast('Complete Looker sign-in in the new tab — this page will connect automatically.', 'info');
        },
      });
      if (res?.completed) {
        this.state.lookerAuthRequired = false;
        this.state.lookmlModels = [];
        this.state.publishFolders = [];
        this.state.dataBuilder.modelSchemas = {};
        this.showToast(`Signed in to Looker as ${res.user?.display_name || 'Looker User'}`, 'success');
        await this._bootstrapApp(false);
      }
    } catch (err) {
      this.showToast(`Looker sign-in failed: ${err.message}`, 'error');
    }
  }

  async handleLookerSignOut() {
    try {
      await this.sdk.logoutLookerOAuth();
      this.state.lookerOAuthUser = null;
      this.state.lookerModels = [];
      this.state.lookmlModels = [];
      this.state.publishFolders = [];
      this.state.dataBuilder.modelSchemas = {};
      this.showToast('Signed out of Looker', 'info');
      await this._bootstrapApp(false);
    } catch (err) {
      this.showToast(`Sign-out failed: ${err.message}`, 'error');
    }
  }

  async _onWindowMessage(ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || !String(msg.type || '').startsWith('copilot:')) return;

    if (msg.type === 'copilot:iap-signed-in') {
      this._bootstrapApp(true);
      return;
    }
    if (msg.type === 'copilot:looker-oauth-done') {
      this.state.lookerAuthRequired = false;
      this.state.lookmlModels = [];
      this.state.publishFolders = [];
      this.state.dataBuilder.modelSchemas = {};
      this.showToast(`Signed in to Looker as ${msg.user?.display_name || 'Looker User'}`, 'success');
      this._bootstrapApp(false);
      return;
    }
    if (msg.type === 'copilot:runtime-error') {
      this.state.runtimeError = msg.message || 'Runtime error in Data App';
      this.render();
      return;
    }
    if (msg.type === 'copilot:canvas-state') {
      const prevSelId = this.state.selectedTile?.id || null;
      const prevPartKey = this.state.clickedPart?.key || '';
      const prevComp = JSON.stringify(this.state.selectedTile?.computedColors || {});
      const prevTab = this.state.activeCanvasTab || '';
      this.state.domTiles = msg.tiles || [];
      this.pushQueriesToFrame();
      if (typeof msg.activeTab === 'string') {
        this.state.activeCanvasTab = msg.activeTab;
      }
      if (this._pendingRestoreTab) {
        const restoreTab = this._pendingRestoreTab;
        this._pendingRestoreTab = null;
        if (restoreTab && restoreTab !== this.state.activeCanvasTab) {
          const iframe = this.querySelector('#cp-live-frame');
          iframe?.contentWindow?.postMessage({ type: 'copilot:set-tab', tab: restoreTab }, '*');
        }
      }
      this.state.selectedTile = this._enrichTileWithSource(msg.selectedTile || null);
      this.state.clickedPart = msg.clickedPart || null;
      if (this._pendingSelectId && this.state.domTiles.some((t) => t.id === this._pendingSelectId)) {
        const targetId = this._pendingSelectId;
        this._pendingSelectId = null;
        const iframe = this.querySelector('#cp-live-frame');
        iframe?.contentWindow?.postMessage({ type: 'copilot:select-tile', id: targetId }, '*');
      }
      this.renderSelectionBar();
      this.renderContextChip();
      const nextSelId = this.state.selectedTile?.id || null;
      const nextPartKey = this.state.clickedPart?.key || '';
      const nextComp = JSON.stringify(this.state.selectedTile?.computedColors || {});
      const formatVisible = this._isPanelVisible('format');
      const dataVisible = this._isPanelVisible('data');
      if (this.state.selectedTile && (nextSelId !== prevSelId || nextPartKey !== prevPartKey || nextComp !== prevComp)) {
        if (nextSelId !== prevSelId) this.syncDataTabToTile(this.state.selectedTile);
        if (formatVisible) this.render();
      } else if (
        (!this.state.selectedTile && prevSelId && (dataVisible || formatVisible)) ||
        (this.state.activeCanvasTab !== prevTab && dataVisible)
      ) {
        this.render();
      }
      return;
    }
    if (msg.type === 'copilot:move-cell') {
      await this.runCanvasAction({
        action: 'move_cell',
        selector: msg.selector,
        x: msg.x,
        y: msg.y,
        w: msg.w,
        h: msg.h,
        allowOverlap: Boolean(msg.allowOverlap ?? this.state.allowOverlap),
      });
      return;
    }
    if (msg.type === 'copilot:swap-tiles') {
      await this.runCanvasAction({
        action: 'swap_tiles',
        fromSelector: msg.fromSelector,
        toSelector: msg.toSelector,
      });
      return;
    }
    if (msg.type === 'copilot:delete-tile') {
      await this.handleDeleteTile(msg.selector);
      return;
    }
    if (msg.type === 'copilot:key-copy') {
      this.handleCopyTile(msg.selector);
      return;
    }
    if (msg.type === 'copilot:key-cut') {
      await this.handleCutTile(msg.selector);
      return;
    }
    if (msg.type === 'copilot:key-paste' || msg.type === 'copilot:paste-target-reply') {
      await this.handlePasteTile(msg.gridPos || null, msg.hoverTile || null);
      return;
    }
    if (msg.type === 'copilot:key-duplicate') {
      this.handleCopyTile(msg.selector, false);
      await this.handlePasteTile(null, msg.selector || null);
      return;
    }
    if (msg.type === 'copilot:key-undo') {
      await this.handleUndo();
      return;
    }
    if (msg.type === 'copilot:element-picked') {
      this.state.pickElementMode = false;
      if (msg.tile) {
        this.state.selectedTile = this._enrichTileWithSource(msg.tile);
      }
      const pk = msg.picked || null;
      this.state.pickedElement = pk ? { ...pk, useGroup: false } : null;
      if (pk?.kind === 'standard') {
        this.state.clickedPart = { key: pk.key, label: pk.label };
      } else {
        this.state.clickedPart = null;
      }
      this.state.formatSubTab = 'style';
      this.focusPanel('format', false);
      this.render();
      if (pk?.label) this.showToast(`Picked ${pk.label}`, 'info');
      return;
    }
    if (msg.type === 'copilot:explore-from-here') {
      const url = msg.exploreUrl || '';
      if (url) {
        this.sdk.openExternalUrl(url);
        this.showToast(`Opened "${msg.title || 'chart'}" in Looker Explore`, 'success');
      } else {
        this.showToast('No Looker Explore URL available for this tile.', 'error');
      }
      return;
    }
    if (msg.type === 'copilot:suggest-chart-data') {
      await this.handleSuggestDataForChart(msg.tileId || '', msg.chartType || 'column');
      return;
    }
    if (msg.type === 'copilot:key-redo') {
      await this.handleRedo();
    }
  }

  applyLivePatches(patches) {
    const iframe = this.querySelector('#cp-live-frame');
    if (iframe?.contentWindow && Array.isArray(patches) && patches.length > 0) {
      iframe.contentWindow.postMessage({ type: 'copilot:apply-patches', patches }, '*');
      return true;
    }
    return false;
  }

  async runCanvasAction(payload) {
    if (!this.state.currentSlug) return;
    try {
      const res = await this.sdk.canvasAction({ slug: this.state.currentSlug, ...payload });
      this.state.currentApp = res.app;
      if (payload.action === 'delete_tile') {
        this.state.selectedTile = null;
      } else if (payload.action === 'paste_tile' && res.info?.id) {
        this._pendingSelectId = res.info.id;
      } else if (this.state.selectedTile && payload.title) {
        this.state.selectedTile = { ...this.state.selectedTile, title: payload.title };
      } else if (this.state.selectedTile && payload.color) {
        this.state.selectedTile = { ...this.state.selectedTile, color: payload.color };
      }
      this.render();
      if (!res.requiresReload && res.livePatches?.length) {
        this.applyLivePatches(res.livePatches);
      } else {
        this.reloadFrame();
      }
      if (payload.action === 'paste_tile') {
        this.showToast(`Pasted "${res.info?.pasted || 'tile'}" (Cmd/Ctrl+Z to undo)`, 'success');
      } else {
        this.showToast('Updated (Undo ready)', 'success');
      }
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleDeleteTile(selector) {
    if (!selector) return;
    await this.runCanvasAction({ action: 'delete_tile', selector });
  }

  async handleUndo() {
    if (!this.state.currentSlug || !this.state.currentApp?.undoCount) return;
    try {
      const prevSelId = this.state.selectedTile?.id || null;
      const res = await this.sdk.undo(this.state.currentSlug);
      this.state.currentApp = res.app;
      if (!res.requiresReload && res.livePatches?.length) {
        if (this.state.selectedTile) {
          this.state.selectedTile = this._enrichTileWithSource(this.state.selectedTile);
        }
        this.render();
        this.applyLivePatches(res.livePatches);
      } else {
        if (prevSelId) this._pendingSelectId = prevSelId;
        this.render();
        this.reloadFrame();
      }
      this.showToast('Undid last change');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleRedo() {
    if (!this.state.currentSlug || !this.state.currentApp?.redoCount) return;
    try {
      const prevSelId = this.state.selectedTile?.id || null;
      const res = await this.sdk.redo(this.state.currentSlug);
      this.state.currentApp = res.app;
      if (!res.requiresReload && res.livePatches?.length) {
        if (this.state.selectedTile) {
          this.state.selectedTile = this._enrichTileWithSource(this.state.selectedTile);
        }
        this.render();
        this.applyLivePatches(res.livePatches);
      } else {
        if (prevSelId) this._pendingSelectId = prevSelId;
        this.render();
        this.reloadFrame();
      }
      this.showToast('Redid change');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleConvertToGrid() {
    if (!this.state.currentSlug || this.state.converting) return;
    this.state.converting = true;
    this.render();
    try {
      const res = await this.sdk.convertToGrid(this.state.currentSlug, this.state.domTiles);
      this.state.currentApp = res.app;
      this.state.selectedTile = null;
      if (res.reply) {
        this.state.messages.push({
          role: 'assistant',
          text: res.reply,
          toolEvents: res.toolEvents || [],
        });
      }
      this.showToast(
        res.method === 'gemini-3.1-pro'
          ? 'Converted bespoke app to 96-column Grid via Gemini 3.1 Pro'
          : 'Converted to 96-column draggable Grid',
        'success'
      );
      this.render();
      this.reloadFrame();
    } catch (err) {
      this.showToast(`Convert to Grid failed: ${err.message}`, 'error');
    } finally {
      this.state.converting = false;
      this.render();
    }
  }

  openSkillsModal(editSkill = null) {
    this.state.modal = 'skills';
    this.state.skillEditor = editSkill
      ? { id: editSkill.id, name: editSkill.name, markdown: editSkill.content || '', busy: false }
      : { id: '', name: '', markdown: '', busy: false };
    this.render();
  }

  async handleSaveSkill() {
    const se = this.state.skillEditor;
    const md = this.querySelector('#cp-skill-md')?.value ?? se.markdown;
    const nm = this.querySelector('#cp-skill-name')?.value ?? se.name;
    if (!String(md || '').trim()) {
      this.showToast('Paste skill Markdown first.', 'error');
      return;
    }
    se.busy = true;
    this.render();
    try {
      const res = await this.sdk.saveSkill({
        id: se.id || '',
        name: nm,
        markdown: md,
        enabled: true,
      });
      this.state.userSkills = res.skills || [];
      this.state.skillEditor = { id: '', name: '', markdown: '', busy: false };
      this.showToast(`Saved skill "${res.skill?.name || nm}" — active on Gemini 4`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      se.busy = false;
      this.render();
    }
  }

  async handleToggleSkill(id, enabled) {
    try {
      const res = await this.sdk.toggleSkill(id, enabled);
      this.state.userSkills = res.skills || [];
      this.render();
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleDeleteSkill(id) {
    try {
      const res = await this.sdk.deleteSkill(id);
      this.state.userSkills = res.skills || [];
      this.render();
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async openImportModal() {
    this.state.modal = 'import';
    this.render();
    try {
      const data = await this.sdk.listPublishedDashboards();
      this.state.publishedDashboards = data.localPublished || [];
      this.render();
    } catch (_err) {
      // Manual Dashboard ID entry still works
    }
  }

  async ensureLookerOAuthForAction(actionLabel = 'continue') {
    if (this.sdk.mode !== 'looker-extension') return true;
    if (this.sdk.hasServerLookerSession()) return true;
    const res = await this.sdk.startLookerOAuthLogin({
      sameTab: false,
      onOpened: () => {
        this.showToast(`Approve Looker access in the new tab to ${actionLabel} (one-time setup).`, 'info');
      },
    });
    if (res?.completed) {
      this.state.authMode = 'oauth';
      this.state.lookerOAuthUser = res.user || this.state.lookerOAuthUser;
      if (this.sdk.status) {
        this.sdk.status.authMode = 'oauth';
        this.sdk.status.lookerUser = res.user || this.sdk.status.lookerUser;
      }
      this.render();
      return true;
    }
    return false;
  }

  async handleImportDashboard(dashboardId) {
    const cleanId = String(dashboardId || '').trim();
    if (!cleanId) return;
    try {
      await this.ensureLookerOAuthForAction('import this Data App');
      this.showToast(`Importing Looker Data App #${cleanId}...`);
      let res;
      try {
        res = await this.sdk.importDashboard(cleanId);
      } catch (firstErr) {
        if (firstErr?.isLookerAuthRequired && this.sdk.mode === 'looker-extension') {
          await this.ensureLookerOAuthForAction('import this Data App');
          res = await this.sdk.importDashboard(cleanId);
        } else {
          throw firstErr;
        }
      }
      const appsRes = await this.sdk.listApps();
      this.state.apps = appsRes.apps || [];
      this.state.currentSlug = res.app.slug;
      this.state.currentApp = res.app;
      this.state.selectedTile = null;
      this.state.modal = null;
      this.state.frameVersion = Date.now();
      this.state.messages.push({
        role: 'assistant',
        text: `Imported **${res.app.title}** directly from Looker **Data App #${cleanId}**. Tell me how you'd like to refine it, or click **Open on Canvas** to edit tiles directly.`,
        toolEvents: [{ tool: 'import_dashboard', label: `Imported Data App #${cleanId}`, ok: true }],
        appSnapshot: {
          slug: res.app.slug,
          title: res.app.title || res.app.slug,
          tileCount: (res.app.sourceTiles || []).length,
          layoutMode: res.app.layoutMode || 'fidelity',
          isNewApp: false,
        },
      });
      this.render();
      this.showToast(`Imported Data App #${cleanId}`, 'success');
    } catch (err) {
      this.showToast(`Import failed: ${err.message}`, 'error');
    }
  }

  async handleComponentizeSelected(name) {
    if (!this.state.currentSlug || !this.state.selectedTile) return;
    const tplName = String(name || this.state.selectedTile.title || 'Saved Component').trim();
    this.state.modal = null;
    this.showToast(`Componentizing "${tplName}"...`);
    try {
      const res = await this.sdk.componentizeTile({
        slug: this.state.currentSlug,
        name: tplName,
        selector: this.state.selectedTile,
      });
      this.state.templates = res.templates || [];
      this.focusPanel('templates', false);
      this.render();
      this.showToast(`Saved "${tplName}" to My Templates`, 'success');
    } catch (err) {
      this.showToast(`Componentize failed: ${err.message}`, 'error');
    }
  }

  async handleInsertTemplate(templateId, viaAgent = false) {
    const tpl = this.state.templates.find((t) => t.id === templateId);
    if (!tpl || !this.state.currentSlug) return;
    if (viaAgent) {
      this.focusPanel('agent', false);
      this.render();
      await this.sendChatMessage(
        `Insert my saved personal template "${tpl.name}" (id: ${tpl.id}) into this Data App and adapt its LookML fields to match this app's model and explore.`
      );
      return;
    }
    try {
      const targetTab = this.state.activeCanvasTab || '';
      const res = await this.sdk.insertTemplate(this.state.currentSlug, templateId, targetTab);
      this.state.currentApp = res.app;
      if (targetTab) this._pendingRestoreTab = targetTab;
      this.render();
      this.reloadFrame();
      this.showToast(`Added "${tpl.name}" to canvas`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async handleDeleteTemplate(templateId) {
    try {
      const res = await this.sdk.deleteTemplate(templateId);
      this.state.templates = res.templates || [];
      this.render();
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  // ---- App-Wide Queries Panel + Explore-from-here helpers ----

  locateTileOnCanvas(tileId) {
    if (!tileId) return;
    if (this.state.workspaceView !== 'canvas') {
      this.setWorkspaceView('canvas');
    }
    setTimeout(() => {
      const iframe = this.querySelector('#cp-live-frame');
      iframe?.contentWindow?.postMessage(
        { type: 'copilot:select-tile', id: tileId, scrollIntoView: true },
        '*'
      );
    }, 60);
  }

  openExploreFromQuery(q) {
    if (!q) return;
    const url = q.exploreUrl || '';
    if (url) {
      this.sdk.openExternalUrl(url);
      this.showToast(`Opened "${q.title || q.explore}" in Looker Explore`, 'success');
      return;
    }
    const base = String(this.state.currentApp?.lookerInstance || this.state.status?.instanceUrl || '').replace(/\/+$/, '');
    if (base && q.model && q.explore) {
      const p = new URLSearchParams();
      if (q.fields?.length) p.set('fields', q.fields.join(','));
      if (q.sorts?.length) p.set('sorts', q.sorts.join(','));
      if (q.limit) p.set('limit', String(q.limit));
      p.set('toggle', 'dat,pik,vis');
      this.sdk.openExternalUrl(`${base}/explore/${encodeURIComponent(q.model)}/${encodeURIComponent(q.explore)}?${p.toString()}`);
      this.showToast(`Opened "${q.title || q.explore}" in Looker Explore`, 'success');
    } else {
      this.showToast('Looker instance URL is not configured for Explore deep links.', 'error');
    }
  }

  async toggleQuerySql(q) {
    if (!q) return;
    const qp = this.state.queriesPanel;
    const k = q.queryKey;
    if (qp.sqlByKey[k]) {
      delete qp.sqlByKey[k];
      this.render();
      return;
    }
    qp.sqlLoadingKey = k;
    this.render();
    try {
      const res = await this.sdk.getQuerySql({
        model: q.model,
        explore: q.explore,
        fields: q.fields,
        filters: q.filters || {},
        sorts: q.sorts || [],
        limit: q.limit || '500',
      });
      qp.sqlByKey[k] = res.sql || '-- No SQL returned.';
    } catch (err) {
      qp.sqlByKey[k] = `-- SQL error: ${err.message}`;
    } finally {
      qp.sqlLoadingKey = '';
      this.render();
    }
  }

  async toggleQueryPreview(q) {
    if (!q) return;
    const qp = this.state.queriesPanel;
    const k = q.queryKey;
    if (qp.previewByKey[k]) {
      delete qp.previewByKey[k];
      this.render();
      return;
    }
    qp.previewLoadingKey = k;
    this.render();
    try {
      const rows = await this.sdk.previewData({
        model: q.model,
        explore: q.explore,
        fields: q.fields,
        limit: 5,
      });
      qp.previewByKey[k] = { rows: Array.isArray(rows) ? rows : [], error: '' };
    } catch (err) {
      qp.previewByKey[k] = { rows: [], error: err.message };
    } finally {
      qp.previewLoadingKey = '';
      this.render();
    }
  }

  // ---- Full-App Template Library (PRD P0/P1) ----

  async openSaveAppTemplateModal(captureThumbnail = true) {
    if (!this.state.permissions?.canSaveTemplate) {
      this.showToast('Saving full-app templates requires the save_template permission.', 'error');
      return;
    }
    if (!this.state.currentSlug) return;
    const st = this.state.saveAppTplState;
    st.loading = true;
    st.saving = false;
    this.state.modal = 'save-app-template';
    this.render();
    try {
      const res = await this.sdk.prepareAppTemplate(this.state.currentSlug, captureThumbnail);
      st.name = res.suggestedName || this.state.currentApp?.title || this.state.currentSlug;
      st.description = res.suggestedDescription || '';
      st.prompt = res.suggestedPrompt || '';
      st.thumbnailDataUrl = res.thumbnailDataUrl || '';
      st.tileSummary = res.tileSummary || null;
      st.palette = res.palette || [];
      st.category = 'Team Template';
    } catch (err) {
      this.showToast(`Could not prepare app template: ${err.message}`, 'error');
      st.name = this.state.currentApp?.title || this.state.currentSlug;
    } finally {
      st.loading = false;
      this.render();
    }
  }

  async handleSaveAppTemplate() {
    if (!this.state.permissions?.canSaveTemplate) {
      this.showToast('Permission denied: requires save_template permission.', 'error');
      return;
    }
    const st = this.state.saveAppTplState;
    const cleanName = String(st.name || '').trim();
    if (!cleanName) {
      this.showToast('Enter a template name.', 'error');
      return;
    }
    st.saving = true;
    this.render();
    try {
      const author =
        this.sdk.lookerUser?.display_name || this.sdk.lookerUser?.email || 'Creator';
      const res = await this.sdk.saveAppTemplate({
        slug: this.state.currentSlug,
        name: cleanName,
        description: st.description,
        category: st.category,
        prompt: st.prompt,
        author,
        thumbnailDataUrl: st.thumbnailDataUrl,
      });
      this.state.appTemplates = res.templates || [];
      this.state.templateSubTab = 'apps';
      this.state.modal = null;
      this.focusPanel('templates', false);
      this.showToast(`Saved "${cleanName}" to App Template Library (design & prompt only)`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      st.saving = false;
      this.render();
    }
  }

  async openUseAppTemplateModal(templateId) {
    const tpl = (this.state.appTemplates || []).find((t) => t.id === templateId);
    if (!tpl) return;
    await this.ensureLookmlModelsLoaded();
    const curModel = this.state.currentApp?.lookerModel || this.state.lookmlModels?.[0]?.name || '';
    const mObj = (this.state.lookmlModels || []).find((m) => m.name === curModel) || this.state.lookmlModels?.[0];
    const resolvedModel = mObj?.name || curModel;
    const resolvedExplore =
      (mObj?.explores || []).find((e) => e.name === this.state.currentApp?.explore)?.name ||
      mObj?.explores?.[0]?.name ||
      this.state.currentApp?.explore ||
      '';
    this.state.useAppTplState = {
      template: tpl,
      mode: this.state.currentSlug ? 'new' : 'new',
      title: `${tpl.name}${resolvedExplore ? ` · ${resolvedExplore.replace(/_/g, ' ')}` : ''}`,
      model: resolvedModel,
      explore: resolvedExplore,
      busy: false,
      showPrompt: false,
    };
    this.state.modal = 'use-app-template';
    this.render();
  }

  async handleApplyAppTemplate(customizeWithGemini = false) {
    const us = this.state.useAppTplState;
    const tpl = us.template;
    if (!tpl) return;
    if (!us.model || !us.explore) {
      this.showToast('Pick a target LookML model and explore first.', 'error');
      return;
    }
    us.busy = true;
    this.render();
    try {
      let exploreSchema = null;
      if (this.sdk.mode === 'looker-extension') {
        try {
          exploreSchema = await this.sdk.getExploreFields(us.model, us.explore);
        } catch (_e) {}
      }
      const res = await this.sdk.applyAppTemplate({
        templateId: tpl.id,
        mode: us.mode,
        targetSlug: us.mode === 'replace' ? this.state.currentSlug : '',
        title: us.title.trim() || tpl.name,
        model: us.model,
        explore: us.explore,
        exploreSchema,
      });
      this.state.apps = res.apps || this.state.apps;
      this.state.appTemplates = res.templates || this.state.appTemplates;
      this.state.currentSlug = res.slug;
      this.state.currentApp = res.app;
      this.state.selectedTile = null;
      this.state.domTiles = [];
      this.state.frameVersion = Date.now();
      this.state.modal = null;
      this._initDataSourcesForApp(res.app);
      if (customizeWithGemini) {
        this.setWorkspaceView('canvas');
        this.focusPanel('agent', false);
        this.render();
        this.reloadFrame();
        const promptHint = tpl.prompt ? ` Follow this template design brief: ${tpl.prompt}` : '';
        await this.sendChatMessage(
          `I just applied the "${tpl.name}" template onto LookML model "${us.model}" / explore "${us.explore}". ` +
            `Please inspect the explore with \`explore_looker_model\` and refine the titles, KPI formats, and chart fields so every visual highlights the most meaningful metrics.${promptHint}`
        );
      } else {
        this.setWorkspaceView('canvas');
        this.render();
        this.reloadFrame();
        this.showToast(
          us.mode === 'replace'
            ? `Applied "${tpl.name}" (prior app saved to Undo History)`
            : `Created "${res.app?.title || tpl.name}" on ${us.model} / ${us.explore}`,
          'success'
        );
      }
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      us.busy = false;
      this.render();
    }
  }

  async handleDeleteAppTemplate(templateId) {
    try {
      const res = await this.sdk.deleteAppTemplate(templateId);
      this.state.appTemplates = res.templates || [];
      this.render();
      this.showToast('Deleted app template', 'info');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  async openGithubExportModal() {
    const app = this.state.currentApp;
    if (!app || !this.state.currentSlug) return;
    const gs = this.state.githubState;
    this.state.modal = 'github-export';
    gs.loading = true;
    gs.pushing = false;
    gs.downloading = false;
    gs.audit = null;
    gs.screenshots = [];
    gs.selectedShots = [];
    gs.captureError = '';
    gs.sanitize = true;
    gs.confirmedNoProprietary = false;
    gs.targetDir = `apps/${this.state.currentSlug}`;
    gs.commitMessage = `Add Looker Data App: ${app.title || this.state.currentSlug}`;
    gs.result = null;
    this.render();

    try {
      const pkg = await this.sdk.prepareGithubExport(this.state.currentSlug);
      gs.audit = pkg.audit || null;
      gs.screenshots = [];
      gs.selectedShots = [];
      gs.captureError = '';
      gs.hasServerToken = Boolean(pkg.hasServerToken);
      if (!gs.repo && pkg.defaultRepo) gs.repo = pkg.defaultRepo;
    } catch (err) {
      this.showToast(`GitHub export prep failed: ${err.message}`, 'error');
    } finally {
      gs.loading = false;
      this.render();
    }
  }

  openNewAppModal() {
    this.state.modal = 'new-app';
    this.state.newAppState = {
      title: '',
      description: '',
      theme: 'light',
      model: '',
      explore: '',
      tabs: '',
      busy: false,
    };
    this.render();
    this.ensureLookmlModelsLoaded();
    setTimeout(() => this.querySelector('#cp-new-app-title')?.focus(), 30);
  }

  async handleCreateBlankApp() {
    const ns = this.state.newAppState;
    if (ns.busy) return;
    const title = String(ns.title || '').trim() || 'Untitled Data App';
    ns.busy = true;
    this.render();
    try {
      const res = await this.sdk.createBlankApp({
        title,
        description: ns.description,
        theme: ns.theme,
        model: ns.model,
        explore: ns.explore,
        tabs: ns.tabs,
      });
      if (!res?.ok || !res.app) {
        throw new Error(res?.error || 'Could not create blank canvas app.');
      }
      if (Array.isArray(res.apps)) this.state.apps = res.apps;
      this.state.currentSlug = res.slug;
      this.state.currentApp = res.app;
      this.state.selectedTile = null;
      this.state.domTiles = [];
      this.state.runtimeError = '';
      this.state.editMode = true;
      this.state.modal = null;
      this.state.workspaceView = 'canvas';
      this.focusPanel('data', false);
      this.state.frameVersion = Date.now();
      this._mountedFrameKey = '';
      this._initDataSourcesForApp(res.app);
      this.render();
      if (ns.model) {
        this.loadModelSchema(ns.model, ns.explore || '');
      } else {
        await this.ensureLookmlModelsLoaded();
        this.state.dataBuilder.pickerMode = 'add-model';
        this.render();
      }
      this.showToast(`Created "${res.app.title}" — pick a LookML model & drop your first tile!`, 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      ns.busy = false;
      this.render();
    }
  }

  async handleDownloadGithubZip() {
    const gs = this.state.githubState;
    if (!this.state.currentSlug || gs.downloading) return;
    if (!gs.confirmedNoProprietary) {
      this.showToast('Check the proprietary-data confirmation box first.', 'error');
      return;
    }
    gs.downloading = true;
    this.render();
    try {
      const res = await this.sdk.downloadGithubZip({
        slug: this.state.currentSlug,
        sanitize: gs.sanitize,
        selectedScreenshots: gs.selectedShots,
        humanConfirmedNoProprietary: true,
      });
      if (res.zipBase64) {
        const bin = atob(res.zipBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'application/zip' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename || `${this.state.currentSlug}-github-export.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        this.showToast(`Downloaded ${a.download}`, 'success');
      }
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      gs.downloading = false;
      this.render();
    }
  }

  async handlePushToGithub() {
    const gs = this.state.githubState;
    if (!this.state.currentSlug || gs.pushing) return;
    if (!gs.confirmedNoProprietary) {
      this.showToast('Confirm there is no proprietary data before pushing to GitHub.', 'error');
      return;
    }
    if (!gs.repo.trim()) {
      this.showToast('Enter a target GitHub repository (`owner/repo`).', 'error');
      return;
    }
    gs.pushing = true;
    gs.result = null;
    this.render();
    try {
      const res = await this.sdk.pushToGithub({
        slug: this.state.currentSlug,
        repo: gs.repo.trim(),
        branch: gs.branch.trim() || 'main',
        targetDir: gs.targetDir.trim() || `apps/${this.state.currentSlug}`,
        commitMessage: gs.commitMessage.trim() || `Add Looker Data App: ${this.state.currentSlug}`,
        createPr: gs.createPr,
        token: gs.token.trim(),
        sanitize: gs.sanitize,
        selectedScreenshots: gs.selectedShots,
        humanConfirmedNoProprietary: true,
      });
      gs.result = res;
      this.showToast(
        res.prUrl ? 'Opened Pull Request on GitHub!' : `Pushed ${res.filesCommitted?.length || ''} files to GitHub!`,
        'success'
      );
    } catch (err) {
      this.showToast(err.message, 'error');
    } finally {
      gs.pushing = false;
      this.render();
    }
  }

  async openRepublishModal(proposal = null) {
    const app = this.state.currentApp;
    if (!app) return;
    const linkedId = proposal?.dashboardId || app.sourceDashboardId || '';
    const defaultFolder =
      (this.state.publishFolders || []).find((f) => f.isPersonal)?.id ||
      this.state.lookerOAuthUser?.personal_folder_id ||
      (this.state.publishFolders || [])[0]?.id ||
      '';
    this.state.modal = 'republish';
    this.state.republishState = {
      busy: false,
      verifying: !proposal,
      verifyOk: proposal ? proposal.verified : null,
      verifyOutput: proposal ? proposal.verifyOutput || '' : '',
      publishMode: linkedId ? 'update' : 'new',
      dashboardId: linkedId,
      sourceDashboardId: linkedId,
      folderId: defaultFolder,
      publisherName: this.state.lookerOAuthUser?.display_name || '',
      title: proposal?.title || app.title || app.slug,
      result: null,
      userMismatchMsg: '',
    };
    this.state.publishFoldersLoading = true;
    this.render();

    const tasks = [];
    tasks.push(
      this.sdk
        .listFolders()
        .then((fres) => {
          this.state.publishFolders = fres.folders || [];
          const personal = this.state.publishFolders.find((f) => f.isPersonal);
          if (!this.state.republishState.folderId) {
            this.state.republishState.folderId = personal?.id || this.state.publishFolders[0]?.id || '';
          }
          if (fres.user?.display_name) {
            this.state.republishState.publisherName = fres.user.display_name;
          }
        })
        .catch(() => {})
        .finally(() => {
          this.state.publishFoldersLoading = false;
          this.render();
        })
    );

    if (!proposal) {
      tasks.push(
        this.sdk
          .verifyApp(this.state.currentSlug)
          .then((ver) => {
            this.state.republishState.verifying = false;
            this.state.republishState.verifyOk = ver.ok;
            this.state.republishState.verifyOutput = ver.output || '';
          })
          .catch((err) => {
            this.state.republishState.verifying = false;
            this.state.republishState.verifyOk = false;
            this.state.republishState.verifyOutput = err.message;
          })
          .finally(() => this.render())
      );
    }
    await Promise.all(tasks);
  }

  async confirmRepublish(confirmReplace = false) {
    const rs = this.state.republishState;
    if (!this.state.currentSlug || rs.busy) return;
    if (rs.publishMode === 'update' && !String(rs.dashboardId || '').trim()) {
      this.showToast('Enter a Data App ID to update, or switch to Publish as New Data App.', 'error');
      return;
    }
    rs.busy = true;
    rs.userMismatchMsg = '';
    this.render();
    try {
      await this.ensureLookerOAuthForAction('publish to Looker');
      const publishPayload = {
        slug: this.state.currentSlug,
        title: rs.title,
        publishMode: rs.publishMode,
        dashboardId: rs.publishMode === 'new' ? '' : rs.dashboardId,
        folderId: rs.publishMode === 'new' ? rs.folderId : '',
        humanConfirmed: true,
        confirmReplace,
      };
      let res;
      try {
        res = await this.sdk.republish(publishPayload);
      } catch (firstErr) {
        if (firstErr?.isLookerAuthRequired && this.sdk.mode === 'looker-extension') {
          await this.ensureLookerOAuthForAction('publish to Looker');
          res = await this.sdk.republish(publishPayload);
        } else {
          throw firstErr;
        }
      }
      if (res.app) this.state.currentApp = res.app;
      if (res.errorEnvelope?.error_type === 'user_mismatch') {
        rs.userMismatchMsg =
          res.errorEnvelope.message ||
          'Another user last updated this data app. Click "Confirm Overwrite" to proceed.';
      } else if (res.ok) {
        rs.result = res;
        this.showToast(
          rs.publishMode === 'new'
            ? `Published new Looker Data App #${res.dashboardId || ''}`
            : `Updated Looker Data App #${res.dashboardId || rs.dashboardId}`,
          'success'
        );
      } else {
        rs.verifyOutput = res.output || res.error || 'Publish failed.';
        this.showToast(res.error || 'Publish failed — see details', 'error');
      }
    } catch (err) {
      rs.verifyOutput = err.message;
      this.showToast(err.message, 'error');
    } finally {
      rs.busy = false;
      this.render();
    }
  }

  formatFileSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  async addFilesToComposer(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const MAX_FILE = 15 * 1024 * 1024;
    const MAX_TOTAL = 16 * 1024 * 1024;
    let curTotal = this.state.pendingAttachments.reduce((acc, a) => acc + (a.sizeBytes || 0), 0);

    for (const file of files) {
      if (this.state.pendingAttachments.length >= 4) {
        this.showToast('Up to 4 media attachments per message.', 'info');
        break;
      }
      const mime = (file.type || '').toLowerCase();
      let kind = null;
      if (mime.startsWith('image/')) kind = 'image';
      else if (mime.startsWith('video/')) kind = 'video';
      else if (mime.startsWith('audio/')) kind = 'audio';
      else if (mime === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) kind = 'pdf';
      if (!kind) {
        this.showToast(`Unsupported file type: ${file.name}. Use photos, videos, audio, or PDF.`, 'error');
        continue;
      }
      if (file.size > MAX_FILE || curTotal + file.size > MAX_TOTAL) {
        this.showToast(`${file.name} exceeds the 15 MB inline media limit.`, 'error');
        continue;
      }
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Could not read file'));
          reader.readAsDataURL(file);
        });
        const commaIdx = dataUrl.indexOf(',');
        const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
        this.state.pendingAttachments.push({
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name || `${kind}.${(mime.split('/')[1] || 'bin').split(';')[0]}`,
          mimeType: (mime || 'application/octet-stream').split(';')[0].trim(),
          kind,
          sizeBytes: file.size,
          dataUrl,
          dataBase64,
        });
        curTotal += file.size;
      } catch (err) {
        this.showToast(`Failed to attach ${file.name}: ${err.message}`, 'error');
      }
    }
    this.render();
  }

  removePendingAttachment(id) {
    this.state.pendingAttachments = this.state.pendingAttachments.filter((a) => a.id !== id);
    this.render();
  }

  stopSpeaking() {
    try {
      window.speechSynthesis?.cancel();
    } catch (_e) {}
  }

  speakText(text) {
    if (!window.speechSynthesis || !text) return;
    try {
      window.speechSynthesis.cancel();
      const plain = String(text)
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/[#*_>-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!plain) return;
      const utt = new SpeechSynthesisUtterance(plain.slice(0, 1200));
      utt.rate = 1.04;
      window.speechSynthesis.speak(utt);
    } catch (_e) {}
  }

  async startVoiceRecording() {
    if (this.state.voice.recording || this.state.chatBusy) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.showToast('Microphone recording is unavailable in this browser — click + to upload an audio clip.', 'error');
      return;
    }
    try {
      this.stopSpeaking();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const prefTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const chosenType = prefTypes.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
      const recorder = chosenType ? new MediaRecorder(stream, { mimeType: chosenType }) : new MediaRecorder(stream);

      this._mediaStream = stream;
      this._mediaRecorder = recorder;
      this._audioChunks = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this._audioChunks.push(ev.data);
      };
      recorder.start(250);

      this.state.voice.recording = true;
      this.state.voice.elapsedSec = 0;
      this.state.voice.liveTranscript = '';

      // Optional live caption preview via SpeechRecognition (native audio still goes to Vertex AI!)
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SR) {
        try {
          const rec = new SR();
          rec.continuous = true;
          rec.interimResults = true;
          rec.onresult = (ev) => {
            const txt = Array.from(ev.results || [])
              .map((r) => r[0]?.transcript || '')
              .join(' ')
              .trim();
            this.state.voice.liveTranscript = txt;
            const cap = this.querySelector('#cp-voice-live-cap');
            if (cap) cap.textContent = txt || 'Listening…';
          };
          rec.onerror = () => {};
          rec.start();
          this._speechRec = rec;
        } catch (_e) {}
      }

      clearInterval(this._voiceTimer);
      this._voiceTimer = setInterval(() => {
        this.state.voice.elapsedSec += 1;
        const el = this.querySelector('#cp-voice-timer');
        if (el) el.textContent = this.formatDuration(this.state.voice.elapsedSec);
        if (this.state.voice.elapsedSec >= 120) {
          this.stopVoiceRecording(false);
        }
      }, 1000);

      this.render();
    } catch (err) {
      this.showToast(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission blocked — allow mic access or click + to upload an audio clip.'
          : `Could not start microphone: ${err.message}`,
        'error'
      );
    }
  }

  _cleanupVoiceHandles() {
    clearInterval(this._voiceTimer);
    this._voiceTimer = null;
    try {
      this._speechRec?.stop();
    } catch (_e) {}
    this._speechRec = null;
    try {
      this._mediaStream?.getTracks().forEach((t) => t.stop());
    } catch (_e) {}
    this._mediaStream = null;
    this._mediaRecorder = null;
  }

  cancelVoiceRecording() {
    if (!this.state.voice.recording) return;
    try {
      if (this._mediaRecorder && this._mediaRecorder.state !== 'inactive') {
        this._mediaRecorder.onstop = null;
        this._mediaRecorder.stop();
      }
    } catch (_e) {}
    this._audioChunks = [];
    this._cleanupVoiceHandles();
    this.state.voice.recording = false;
    this.state.voice.elapsedSec = 0;
    this.state.voice.liveTranscript = '';
    this.render();
  }

  async stopVoiceRecording(autoSend = true) {
    if (!this.state.voice.recording || !this._mediaRecorder) return;
    const rec = this._mediaRecorder;
    const dur = Math.max(1, this.state.voice.elapsedSec);
    const liveCap = this.state.voice.liveTranscript.trim();
    const rawMime = (rec.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';

    const blob = await new Promise((resolve) => {
      rec.onstop = () => resolve(new Blob(this._audioChunks, { type: rawMime }));
      if (rec.state !== 'inactive') rec.stop();
      else resolve(new Blob(this._audioChunks, { type: rawMime }));
    });

    this._audioChunks = [];
    this._cleanupVoiceHandles();
    this.state.voice.recording = false;
    this.state.voice.elapsedSec = 0;
    this.state.voice.liveTranscript = '';

    if (!blob || blob.size < 200) {
      this.render();
      this.showToast('Voice recording was empty — try speaking a little longer.', 'info');
      return;
    }

    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to encode audio'));
      reader.readAsDataURL(blob);
    });
    const commaIdx = dataUrl.indexOf(',');
    const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
    const ext = rawMime.includes('mp4') ? 'm4a' : rawMime.includes('ogg') ? 'ogg' : 'webm';

    this.state.pendingAttachments.push({
      id: `voice-${Date.now()}`,
      name: `Voice prompt (${this.formatDuration(dur)}).${ext}`,
      mimeType: rawMime,
      kind: 'audio',
      sizeBytes: blob.size,
      durationSec: dur,
      caption: liveCap,
      dataUrl,
      dataBase64,
    });
    this.render();

    if (autoSend) {
      await this.sendChatMessage();
    }
  }

  async sendChatMessage(overrideText = null) {
    const activeInputId = this.state.workspaceView === 'agent' ? '#cp-agent-input' : '#cp-chat-input';
    const inputEl = this.querySelector(activeInputId) || this.querySelector('#cp-chat-input');
    const text = String(overrideText !== null ? overrideText : inputEl?.value || '').trim();
    const attachments = overrideText !== null ? [] : [...this.state.pendingAttachments];
    if ((!text && !attachments.length) || this.state.chatBusy) return;
    if (inputEl && overrideText === null) {
      inputEl.value = '';
      inputEl.style.height = '';
    }
    if (overrideText === null) {
      this.state.pendingAttachments = [];
    }

    const history = this.state.messages
      .filter((m) => !m.isWelcome)
      .slice(-8)
      .map((m) => ({
        role: m.role,
        text: m.text || (m.attachments?.length ? `[Shared ${m.attachments.map((a) => a.name).join(', ')}]` : ''),
      }));

    this.state.messages.push({
      role: 'user',
      text,
      attachments: attachments.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        kind: a.kind,
        dataUrl: a.dataUrl,
        durationSec: a.durationSec,
        caption: a.caption || '',
      })),
    });
    this.state.chatBusy = true;
    this.state.chatProgress = { statusText: 'Thinking & planning with Gemini…', toolEvents: [] };
    this.render();
    this.scrollChatToBottom();

    try {
      const res = await this.sdk.agentChat(
        {
          slug: this.state.currentSlug,
          message: text,
          model: this.state.selectedModel,
          history,
          attachments: attachments.map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            kind: a.kind,
            dataBase64: a.dataBase64,
          })),
          canvasState: {
            workspaceView: this.state.workspaceView,
            sourceDashboardId: this.state.currentApp?.sourceDashboardId || '',
            layoutMode: this.state.currentApp?.layoutMode || 'fidelity',
            selectedTile: this.state.selectedTile,
            tiles: this.state.domTiles,
          },
        },
        {
          onProgress: (prog) => {
            this.state.chatProgress = prog;
            this.render();
            this.scrollChatToBottom();
          },
        }
      );
      if (Array.isArray(res.apps)) this.state.apps = res.apps;
      if (res.switchedSlug) {
        this.state.currentSlug = res.switchedSlug;
        this.state.selectedTile = null;
      }
      if (res.app) this.state.currentApp = res.app;
      if (Array.isArray(res.templates)) this.state.templates = res.templates;

      const appSnapshot =
        res.appChanged && res.app
          ? {
              slug: res.app.slug,
              title: res.app.title || res.app.slug,
              tileCount: (res.app.sourceTiles || []).length,
              layoutMode: res.app.layoutMode || 'fidelity',
              isNewApp: Boolean(res.switchedSlug),
            }
          : null;

      const replyText = res.reply || 'Done.';
      this.state.messages.push({
        role: 'assistant',
        text: replyText,
        model: res.model,
        toolEvents: res.toolEvents || [],
        republishProposal: res.republishProposal || null,
        githubProposal: res.githubProposal || null,
        appSnapshot,
      });
      this.render();
      this.scrollChatToBottom();
      if (this.state.voice.speakReplies && this.state.workspaceView === 'agent') {
        this.speakText(replyText);
      }
      if (res.appChanged) {
        if (this.state.workspaceView === 'canvas' && !res.requiresReload && res.livePatches?.length) {
          this.applyLivePatches(res.livePatches);
        } else {
          this.state.selectedTile = null;
          this.reloadFrame();
        }
      }
    } catch (err) {
      this.state.messages.push({
        role: 'assistant',
        text: `Error talking to Vertex AI agent: ${err.message}`,
        toolEvents: [],
      });
      this.render();
      this.scrollChatToBottom();
    } finally {
      this.state.chatBusy = false;
      this.state.chatProgress = null;
      this.render();
      this.scrollChatToBottom();
    }
  }

  scrollChatToBottom() {
    requestAnimationFrame(() => {
      const feed = this.querySelector('#cp-chat-feed');
      if (feed) feed.scrollTop = feed.scrollHeight;
      const agentFeed = this.querySelector('#cp-agent-feed');
      if (agentFeed) agentFeed.scrollTop = agentFeed.scrollHeight;
    });
  }

  async handleShapeTile(selector, { shape = null, radiusPx = null } = {}) {
    if (!selector || !this.state.currentSlug) return;
    await this.runCanvasAction({
      action: 'shape_tile',
      selector,
      shape,
      radiusPx,
    });
  }

  renderSelectionBar() {
    // All formatting controls now live inside the dedicated undockable `◐ Format` sidebar tab
    // so the top of the canvas stays completely clean and full-height!
    const subbar = this.querySelector('#cp-canvas-subbar');
    const slot = this.querySelector('#cp-selection-slot');
    if (slot) slot.innerHTML = '';
    if (subbar) subbar.style.display = 'none';
  }

  _panelDockOf(tabId) {
    if (this.state.undockedTabs?.[tabId]) return 'float';
    return this.state.panelDocks?.[tabId] || 'right';
  }

  _tabsOnEdge(edge) {
    const allTabs = [
      'agent',
      'data',
      'format',
      'queries',
      'templates',
      ...(this.state.dataBuilder?.preview?.open ? ['preview'] : []),
    ];
    return allTabs.filter((t) => this._panelDockOf(t) === edge);
  }

  _isPanelVisible(tabId) {
    const loc = this._panelDockOf(tabId);
    if (loc === 'float') return true;
    if (this.state.edgeCollapsed?.[loc]) return false;
    const edgeTabs = this._tabsOnEdge(loc);
    const act = this.state.activeEdgeTab?.[loc];
    const effective = edgeTabs.includes(act) ? act : edgeTabs[0] || '';
    return effective === tabId;
  }

  focusPanel(tabId, doRender = true) {
    if (!tabId) return;
    const loc = this._panelDockOf(tabId);
    if (loc === 'float') {
      this.bringFloatToFront(tabId);
    } else {
      this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [loc]: tabId };
      this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [loc]: false };
      this.state.sidebarTab = tabId;
    }
    if (doRender) this.render();
  }

  toggleEdgeCollapse(edge = 'right') {
    const next = !Boolean(this.state.edgeCollapsed?.[edge]);
    this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [edge]: next };
    this.render();
  }

  toggleAgentPanel() {
    const loc = this._panelDockOf('agent');
    if (loc === 'float') {
      // Dock back to right & collapse, or bring forward
      this.dockTab('agent', 'right');
      return;
    }
    if (this.state.edgeCollapsed?.[loc]) {
      this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [loc]: false };
      this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [loc]: 'agent' };
      this.state.sidebarTab = 'agent';
    } else {
      this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [loc]: true };
    }
    this.render();
  }

  undockTab(tabId, dropPos = null) {
    if (!tabId) return;
    const undocked = { ...(this.state.undockedTabs || {}) };
    if (undocked[tabId] && !dropPos) {
      this.dockTab(tabId, 'right');
      return;
    }
    const prevEdge = this._panelDockOf(tabId);
    const existingCount = Object.keys(undocked).length;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 820;
    const w = 376;
    const h = Math.min(620, Math.max(400, vh - 140));
    const x = dropPos ? Math.max(12, Math.min(vw - w - 12, dropPos.x)) : Math.max(20, vw - w - 410 - existingCount * 36);
    const y = dropPos ? Math.max(60, Math.min(vh - 120, dropPos.y)) : Math.max(66, 72 + existingCount * 28);
    this.state.undockTopZ = (this.state.undockTopZ || 520) + 1;
    undocked[tabId] = { x, y, w, h, z: this.state.undockTopZ };
    this.state.undockedTabs = undocked;
    this.state.panelDocks = { ...(this.state.panelDocks || {}), [tabId]: 'float' };

    if (prevEdge !== 'float') {
      const rem = this._tabsOnEdge(prevEdge);
      this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [prevEdge]: rem[0] || '' };
    }
    if (tabId === 'data') this.openDataTab(true);
    else this.render();
  }

  dockTab(tabId, edge = 'right') {
    if (!tabId) return;
    const targetEdge = ['left', 'right', 'top', 'bottom'].includes(edge) ? edge : 'right';
    const prevEdge = this._panelDockOf(tabId);
    const undocked = { ...(this.state.undockedTabs || {}) };
    delete undocked[tabId];
    this.state.undockedTabs = undocked;
    this.state.panelDocks = { ...(this.state.panelDocks || {}), [tabId]: targetEdge };
    this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [targetEdge]: tabId };
    this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [targetEdge]: false };
    this.state.sidebarTab = tabId;
    if (prevEdge !== 'float' && prevEdge !== targetEdge) {
      const rem = this._tabsOnEdge(prevEdge);
      this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [prevEdge]: rem[0] || '' };
    }
    this.render();
  }

  _panelToggleSvg(edge = 'right', isOpen = true) {
    const e = edge === 'left' || edge === 'top' || edge === 'bottom' ? edge : 'right';
    let inner = '';
    if (e === 'left') {
      inner = `<line x1="6.5" y1="3" x2="6.5" y2="15" />${
        isOpen ? '<rect x="2.5" y="3.5" width="4" height="11" rx="1" fill="currentColor" fill-opacity="0.24" stroke="none" />' : ''
      }`;
    } else if (e === 'top') {
      inner = `<line x1="2" y1="7.2" x2="16" y2="7.2" />${
        isOpen ? '<rect x="2.5" y="3.5" width="13" height="3.7" rx="1" fill="currentColor" fill-opacity="0.24" stroke="none" />' : ''
      }`;
    } else if (e === 'bottom') {
      inner = `<line x1="2" y1="10.8" x2="16" y2="10.8" />${
        isOpen ? '<rect x="2.5" y="10.8" width="13" height="3.7" rx="1" fill="currentColor" fill-opacity="0.24" stroke="none" />' : ''
      }`;
    } else {
      inner = `<line x1="11.5" y1="3" x2="11.5" y2="15" />${
        isOpen ? '<rect x="11.5" y="3.5" width="4" height="11" rx="1" fill="currentColor" fill-opacity="0.24" stroke="none" />' : ''
      }`;
    }
    return `<svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="14" height="12" rx="2.2" />${inner}</svg>`;
  }

  _renderDockControls(tabId, curLoc) {
    if (curLoc === 'float') {
      const edges = [
        ['left', '⇤', 'Dock Left'],
        ['top', '⤒', 'Dock Top'],
        ['bottom', '⤓', 'Dock Bottom'],
        ['right', '⇥', 'Dock Right'],
      ];
      return `
        <div class="cp-dock-btns" title="Dock panel to any side of the canvas">
          ${edges
            .map(
              ([e, sym, ttl]) =>
                `<button class="cp-dock-icon" data-dock-tab-id="${tabId}" data-dock-edge="${e}" title="${ttl}">${sym}</button>`
            )
            .join('')}
        </div>
      `;
    }
    const isHorizontal = curLoc === 'top' || curLoc === 'bottom';
    const toggleBtn = `<button class="cp-dock-icon cp-dock-toggle-btn" data-collapse-edge="${curLoc}" title="Hide ${curLoc} panel" aria-label="Hide ${curLoc} panel">${this._panelToggleSvg(
      curLoc,
      true
    )}</button>`;
    const undockBtn = `<button class="cp-dock-icon" data-undock-tab="${tabId}" title="Undock as floating window" aria-label="Undock panel">⤢</button>`;
    return `
      <div class="cp-dock-btns">
        ${isHorizontal ? `${toggleBtn}${undockBtn}` : `${undockBtn}${toggleBtn}`}
      </div>
    `;
  }

  _startPanelDrag(tabId, startEvt, { fromDocked = false, winEl = null } = {}) {
    if (startEvt.target.closest('button, input, select')) return;
    startEvt.preventDefault();
    const iframe = this.querySelector('#cp-live-frame');
    const zones = this.querySelector('#cp-dock-zones');
    const stage = this.querySelector('#cp-canvas-stage');
    if (iframe) iframe.style.pointerEvents = 'none';

    const startX = startEvt.clientX;
    const startY = startEvt.clientY;
    let moved = false;
    let hoveredEdge = null;
    let floatCfg = !fromDocked ? this.state.undockedTabs?.[tabId] : null;
    const origX = floatCfg ? floatCfg.x : 0;
    const origY = floatCfg ? floatCfg.y : 0;

    // Lightweight ghost pill when dragging out of a docked edge
    let ghost = null;
    const meta = this._tabMeta(tabId);

    const detectEdge = (cx, cy, altKey = false) => {
      if (altKey || !zones) return null;
      const padMargin = 6;
      for (const z of zones.querySelectorAll('.cp-dock-zone')) {
        const zr = z.getBoundingClientRect();
        if (
          zr.width > 0 &&
          zr.height > 0 &&
          cx >= zr.left - padMargin &&
          cx <= zr.right + padMargin &&
          cy >= zr.top - padMargin &&
          cy <= zr.bottom + padMargin
        ) {
          return z.dataset.dropEdge || null;
        }
      }
      return null;
    };

    const setHighlight = (edge) => {
      hoveredEdge = edge;
      if (!zones) return;
      zones.querySelectorAll('.cp-dock-zone').forEach((z) => {
        z.classList.toggle('active', z.dataset.dropEdge === edge);
      });
    };

    const onMove = (mv) => {
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      if (!moved) {
        moved = true;
        if (zones) zones.classList.add('visible');
        if (fromDocked) {
          ghost = document.createElement('div');
          ghost.className = 'cp-drag-ghost-pill';
          ghost.textContent = `${meta.icon} ${meta.label} — drop on a dock pill, or release anywhere to float`;
          document.body.appendChild(ghost);
        }
      }
      if (winEl && floatCfg) {
        floatCfg.x = Math.max(8, Math.min((window.innerWidth || 1280) - 120, origX + dx));
        floatCfg.y = Math.max(54, Math.min((window.innerHeight || 820) - 60, origY + dy));
        winEl.style.left = `${floatCfg.x}px`;
        winEl.style.top = `${floatCfg.y}px`;
      }
      if (ghost) {
        ghost.style.left = `${mv.clientX + 12}px`;
        ghost.style.top = `${mv.clientY + 12}px`;
      }
      setHighlight(detectEdge(mv.clientX, mv.clientY, mv.altKey));
    };

    const onUp = (up) => {
      if (iframe) iframe.style.pointerEvents = '';
      const dropEdge = moved ? detectEdge(up.clientX, up.clientY, up.altKey) : null;
      if (zones) zones.classList.remove('visible');
      setHighlight(null);
      if (ghost) ghost.remove();
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);

      if (!moved) return;
      if (dropEdge) {
        this.dockTab(tabId, dropEdge);
      } else if (fromDocked) {
        this.undockTab(tabId, { x: up.clientX - 180, y: up.clientY - 18 });
      } else if (winEl && floatCfg) {
        floatCfg.w = Math.round(winEl.getBoundingClientRect().width);
        floatCfg.h = Math.round(winEl.getBoundingClientRect().height);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  bringFloatToFront(tabId) {
    const win = this.state.undockedTabs?.[tabId];
    if (!win) return;
    this.state.undockTopZ = (this.state.undockTopZ || 520) + 1;
    win.z = this.state.undockTopZ;
    const el = this.querySelector(`.cp-float-win[data-float-tab="${tabId}"]`);
    if (el) el.style.zIndex = String(win.z);
  }

  _tabMeta(tabId) {
    if (tabId === 'agent') return { id: 'agent', icon: '✦', label: 'Agent' };
    if (tabId === 'data') return { id: 'data', icon: '⊞', label: 'Data' };
    if (tabId === 'format') return { id: 'format', icon: '◐', label: 'Format' };
    if (tabId === 'preview') {
      const cnt = (this.state.dataBuilder?.preview?.rows || []).length;
      return { id: 'preview', icon: '👁', label: cnt ? `Data Preview (${cnt})` : 'Data Preview' };
    }
    if (tabId === 'queries') {
      const qn = (this.state.currentApp?.queries || []).length;
      return { id: 'queries', icon: '⌕', label: qn ? `Queries (${qn})` : 'Queries' };
    }
    const totalTpl = (this.state.appTemplates || []).length + (this.state.templates || []).length;
    return { id: 'templates', icon: '⧉', label: `Templates (${totalTpl})` };
  }

  _renderTabBody(tabId, models, isGrid, dashId) {
    if (tabId === 'agent') return this.renderAgentPane(models, isGrid, dashId);
    if (tabId === 'data') return this.renderDataPane();
    if (tabId === 'format') return this.renderFormatPane();
    if (tabId === 'preview') return this.renderDataPreviewPane();
    if (tabId === 'queries') return this.renderQueriesPane();
    return this.renderTemplatesPane();
  }

  _classifyTileFields(tile) {
    const fields = tile?.fields || [];
    const schema = tile?.model ? this.state.dataBuilder.modelSchemas[tile.model] : null;
    const dimSet = new Set();
    const measSet = new Set();
    const labelMap = {};
    for (const exp of schema?.explores || []) {
      for (const d of exp.dimensions || []) {
        dimSet.add(d.name);
        labelMap[d.name] = d.label || d.name;
      }
      for (const m of exp.measures || []) {
        measSet.add(m.name);
        labelMap[m.name] = m.label || m.name;
      }
    }
    const dims = [];
    const meas = [];
    for (const f of fields) {
      if (dimSet.has(f)) dims.push(f);
      else if (measSet.has(f)) meas.push(f);
      else if (dims.length === 0 && fields.length > 1) dims.push(f);
      else meas.push(f);
    }
    const expObj =
      (schema?.explores || []).find((e) => this._expName(e) === tile?.explore) ||
      (schema?.explores || [])[0] ||
      null;
    return {
      dims,
      meas,
      labelMap,
      availableDims: expObj?.dimensions || [],
      availableMeas: expObj?.measures || [],
    };
  }

  async applyTileDataConfig(tile, updates = {}) {
    if (!tile || !this.state.currentSlug) return;
    const { dims, meas } = this._classifyTileFields(tile);
    const nextDims = updates.dimensions !== undefined ? updates.dimensions : dims;
    const nextMeas = updates.measures !== undefined ? updates.measures : meas;
    const targetTab = this.state.activeCanvasTab || '';
    try {
      const res = await this.sdk.canvasAction({
        slug: this.state.currentSlug,
        action: 'update_data_config',
        selector: tile,
        model: updates.model !== undefined ? updates.model : tile.model,
        explore: updates.explore !== undefined ? updates.explore : tile.explore,
        vizType: updates.vizType !== undefined ? updates.vizType : tile.type,
        dimensions: nextDims,
        measures: nextMeas,
        title: updates.title !== undefined ? updates.title : tile.title,
        limit: updates.limit !== undefined ? updates.limit : tile.limit || '20',
        sortField: updates.sortField,
        sortDir: updates.sortDir || 'desc',
      });
      this.state.currentApp = res.app;
      if (res.info?.id) this._pendingSelectId = res.info.id;
      if (targetTab) this._pendingRestoreTab = targetTab;
      this.state.selectedTile = this._enrichTileWithSource({
        ...tile,
        id: res.info?.id || tile.id,
        title: res.info?.title || tile.title,
        type: res.info?.vizType || tile.type,
        fields: res.info?.fields || [...nextDims, ...nextMeas],
      });
      this.render();
      this.reloadFrame();
      this.showToast('Chart setup updated (Undo ready)', 'success');
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  renderFormatPane() {
    const t = this.state.selectedTile;
    if (!t) {
      return `
        <div class="cp-data-pane">
        <div class="cp-data-card" style="text-align:center;padding:24px 14px;gap:10px;">
          <div style="font-size:20px;">◐</div>
          <div style="font-size:13px;font-weight:700;color:#0f172a;">Select any chart, KPI, table, or element</div>
          <div style="font-size:12px;color:#64748b;line-height:1.5;">
            Click a tile on the canvas — or use <strong>Pick Element</strong> to target any individual bar, sparkline, label, header, or custom agent-built SVG/HTML element.
          </div>
          <button id="cp-pick-el-btn" class="cp-btn ${
            this.state.pickElementMode ? 'cp-btn-primary' : ''
          }" style="justify-content:center;height:32px;margin:2px auto 0;">${
            this.state.pickElementMode ? '🎯 Picking… (Click any element)' : '🎯 Pick Element on Canvas'
          }</button>
        </div>
        </div>
      `;
    }

    // Ensure schema for this tile's model is loaded so X/Y labels & pickers populate smoothly
    if (t.model && !this.state.dataBuilder.modelSchemas[t.model] && !this.state.dataBuilder.loadingFields) {
      this.loadModelSchema(t.model, t.explore || '');
    }

    const subTab = this.state.formatSubTab || 'setup';
    const isGrid = this.state.currentApp?.layoutMode === 'grid';
    const { dims, meas, labelMap, availableDims, availableMeas } = this._classifyTileFields(t);
    const vizOpts = [
      ['column', 'Column'],
      ['bar', 'Bar'],
      ['line', 'Line'],
      ['areaspline', 'Area'],
      ['pie', 'Pie'],
      ['donut', 'Donut'],
      ['scatter', 'Scatter'],
      ['kpi', 'Single Val'],
      ['solidgauge', 'Gauge'],
      ['funnel', 'Funnel'],
      ['treemap', 'Treemap'],
      ['pyramid', 'Pyramid'],
      ['grid', 'Table'],
    ];
    const curType = String(t.type || (t.tag === 'app-kpi' ? 'kpi' : t.tag === 'app-grid' ? 'grid' : 'column')).toLowerCase();
    const curSortRaw = (t.sorts && t.sorts[0]) || '';
    const [curSortField, curSortDirRaw] = curSortRaw.split(/\s+/);
    const curSortDir = (curSortDirRaw || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const allTileFields = [...dims, ...meas];

    return `
      <div class="cp-data-pane" id="cp-format-pane">
        <div class="cp-data-card" style="gap:7px;">
          <div style="display:flex;align-items:center;gap:6px;">
            <input id="cp-fmt-title" class="cp-sel-input" style="flex:1;height:30px;font-weight:600;" value="${esc(t.title)}" placeholder="Chart title" />
            <button id="cp-fmt-rename-btn" class="cp-mini-btn">Save</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;">
            ${
              isGrid && this.state.allowOverlap
                ? `<button id="cp-fmt-front-btn" class="cp-mini-btn">↑ Front</button>
                   <button id="cp-fmt-back-btn" class="cp-mini-btn">↓ Back</button>`
                : ''
            }
            <button id="cp-pick-el-btn" class="cp-mini-btn ${
              this.state.pickElementMode ? 'cp-mini-indigo' : ''
            }" title="Pick any individual element inside any chart or custom agent visual to recolor it">${
              this.state.pickElementMode ? '🎯 Picking… (Esc)' : '🎯 Pick Element'
            }</button>
            ${
              t.exploreUrl || (t.model && t.explore && (t.fields || []).length)
                ? `<button id="cp-fmt-preview-btn" class="cp-mini-btn cp-mini-indigo" title="Inspect this chart's live data rows, stats & SQL in the Data Preview workbench">👁 View Data</button>
                   <button id="cp-fmt-explore-btn" class="cp-mini-btn cp-mini-indigo" title="Open this chart's exact query in Looker Explore">↗ Explore</button>`
                : ''
            }
            <button id="cp-fmt-tpl-btn" class="cp-mini-btn">⧉ Template</button>
            <button id="cp-fmt-ask-btn" class="cp-mini-btn">✦ Ask Agent</button>
            <button id="cp-fmt-float-data" class="cp-mini-btn cp-mini-indigo" title="Float Data tab side-by-side to drag fields directly into X/Y slots">⤢ Float Data</button>
            <button id="cp-fmt-del-btn" class="cp-mini-btn cp-mini-danger" style="margin-left:auto;" title="Delete tile">✕</button>
          </div>
        </div>

        <div class="cp-seg">
          <button class="cp-seg-btn ${subTab === 'setup' ? 'active' : ''}" data-fmt-sub="setup">⊞ Data &amp; Chart</button>
          <button class="cp-seg-btn ${subTab === 'style' ? 'active' : ''}" data-fmt-sub="style">◐ Style &amp; Colors</button>
        </div>

        ${
          subTab === 'setup'
            ? `
              ${
                t.isEmptyChart
                  ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:6px;">
                       <div style="font-size:12px;font-weight:700;color:#1e40af;">Empty ${esc(t.title)}</div>
                       <div style="font-size:11.5px;color:#334155;">Drop LookML dimensions &amp; metrics into X / Y below, or let Gemini pick them.</div>
                       <button id="cp-fmt-suggest-btn" class="cp-btn cp-btn-primary" style="justify-content:center;height:30px;">✦ Suggest Data with Gemini</button>
                     </div>`
                  : ''
              }

              <div>
                <div class="cp-sec-label" style="margin-bottom:5px;">Change Chart Type</div>
                <div class="cp-viz-grid" style="grid-template-columns:repeat(3,1fr);">
                  ${vizOpts
                    .map(
                      ([v, lbl]) =>
                        `<button class="cp-viz-btn cp-fmt-viz-pick ${curType === v ? 'active' : ''}" data-fmt-viz="${v}">${lbl}</button>`
                    )
                    .join('')}
                </div>
              </div>

              <div class="cp-data-card">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                  <span class="cp-sec-label">Data Source</span>
                  <span style="font-size:11px;font-weight:600;color:#1e40af;">${esc(t.model || '—')}${
                    t.explore ? ` · ${esc(t.explore)}` : ''
                  }</span>
                </div>

                <div>
                  <div class="cp-sec-label" style="margin-bottom:4px;">X-Axis / Dimension(s)</div>
                  <div class="cp-slot-zone" data-slot-drop="dim">
                    ${
                      dims.length
                        ? dims
                            .map(
                              (f) => `<span class="cp-slot-pill dim" title="${esc(f)}">${esc(
                                labelMap[f] || f.split('.').pop().replace(/_/g, ' ')
                              )}<button type="button" class="cp-slot-rm" data-rm-kind="dim" data-rm-field="${esc(
                                f
                              )}" title="Remove">×</button></span>`
                            )
                            .join('')
                        : `<span style="font-size:11.5px;color:#94a3b8;">Drop a dimension here or add below</span>`
                    }
                  </div>
                  ${
                    availableDims.length
                      ? `<select id="cp-slot-add-dim" class="cp-sel-input" style="width:100%;height:28px;margin-top:5px;">
                           <option value="">+ Add dimension…</option>
                           ${availableDims
                             .filter((d) => !dims.includes(d.name))
                             .slice(0, 80)
                             .map(
                               (d) =>
                                 `<option value="${esc(d.name)}">${esc(d.label)} (${esc(d.viewLabel || d.name.split('.')[0])})</option>`
                             )
                             .join('')}
                         </select>`
                      : ''
                  }
                </div>

                <div>
                  <div class="cp-sec-label" style="margin-bottom:4px;">Y-Axis / Metric(s)</div>
                  <div class="cp-slot-zone" data-slot-drop="measure">
                    ${
                      meas.length
                        ? meas
                            .map(
                              (f) => `<span class="cp-slot-pill measure" title="${esc(f)}">${esc(
                                labelMap[f] || f.split('.').pop().replace(/_/g, ' ')
                              )}<button type="button" class="cp-slot-rm" data-rm-kind="measure" data-rm-field="${esc(
                                f
                              )}" title="Remove">×</button></span>`
                            )
                            .join('')
                        : `<span style="font-size:11.5px;color:#94a3b8;">Drop a metric here or add below</span>`
                    }
                  </div>
                  ${
                    availableMeas.length
                      ? `<select id="cp-slot-add-meas" class="cp-sel-input" style="width:100%;height:28px;margin-top:5px;">
                           <option value="">+ Add metric…</option>
                           ${availableMeas
                             .filter((m) => !meas.includes(m.name))
                             .slice(0, 80)
                             .map(
                               (m) =>
                                 `<option value="${esc(m.name)}">${esc(m.label)} (${esc(m.viewLabel || m.name.split('.')[0])})</option>`
                             )
                             .join('')}
                         </select>`
                      : ''
                  }
                </div>

                ${
                  allTileFields.length
                    ? `<div style="display:grid;grid-template-columns:1fr 68px 64px;gap:6px;align-items:end;padding-top:4px;">
                         <div>
                           <div class="cp-sec-label" style="margin-bottom:3px;">Sort By</div>
                           <select id="cp-slot-sort-field" class="cp-sel-input" style="width:100%;height:28px;">
                             ${allTileFields
                               .map(
                                 (f) =>
                                   `<option value="${esc(f)}" ${curSortField === f ? 'selected' : ''}>${esc(
                                     labelMap[f] || f.split('.').pop()
                                   )}</option>`
                               )
                               .join('')}
                           </select>
                         </div>
                         <div>
                           <div class="cp-sec-label" style="margin-bottom:3px;">Order</div>
                           <select id="cp-slot-sort-dir" class="cp-sel-input" style="width:100%;height:28px;">
                             <option value="desc" ${curSortDir === 'desc' ? 'selected' : ''}>Desc</option>
                             <option value="asc" ${curSortDir === 'asc' ? 'selected' : ''}>Asc</option>
                           </select>
                         </div>
                         <div>
                           <div class="cp-sec-label" style="margin-bottom:3px;">Limit</div>
                           <input id="cp-slot-limit" type="number" min="1" max="500" class="cp-sel-input" style="width:100%;height:28px;" value="${esc(
                             t.limit || '20'
                           )}" />
                         </div>
                       </div>`
                    : ''
                }
              </div>
            `
            : this._renderFormatStyleSection(t)
        }
      </div>
    `;
  }

  _normHex(val, fallback = '#1a73e8') {
    const s = String(val || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(s)) {
      return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toLowerCase();
    }
    if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
    return fallback;
  }

  _resolveTileHex(t, key, fallback = '#1a73e8') {
    const rawFmt = t?.format?.[key];
    if (rawFmt && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(rawFmt).trim())) {
      return this._normHex(rawFmt, fallback);
    }
    const comp = t?.computedColors?.[key];
    if (comp && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(comp).trim())) {
      return this._normHex(comp, fallback);
    }
    if ((key === 'primaryColor' || key === 'sparklineColor') && t?.color && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(t.color).trim())) {
      return this._normHex(t.color, fallback);
    }
    return fallback;
  }

  _colorRow(key, label, value, fallback, focusedKey = '') {
    const hex = this._normHex(value, fallback);
    const isFocused = focusedKey && focusedKey === key;
    return `
      <div class="cp-color-row ${isFocused ? 'focused' : ''}">
        <span class="cp-color-label">${isFocused ? '● ' : ''}${esc(label)}</span>
        <span class="cp-color-ctrl">
          <input type="color" class="cp-fmt-color-picker" data-fmt-color="${esc(key)}" value="${esc(hex)}" title="Pick ${esc(label)} (with eyedropper)" />
          <input type="text" class="cp-hex-inp cp-fmt-hex-input" data-fmt-hex="${esc(key)}" value="${esc(hex.toUpperCase())}" maxlength="7" spellcheck="false" title="Enter hex code (e.g. #1A73E8)" />
        </span>
      </div>
    `;
  }

  async applyTileFormatPatch(tile, fmtPatch, { applyToAll = false } = {}) {
    if (!this.state.currentSlug) return;
    if (!applyToAll && !tile) return;
    const prevFmt = { ...(tile?.format || {}) };
    // Never let a stale CSS variable like `var(--atelier-terracotta)` overwrite a newly picked hex color
    if (fmtPatch.sparklineColor || fmtPatch.primaryColor) {
      const cleanHex = fmtPatch.sparklineColor || fmtPatch.primaryColor;
      if (tile?.tag === 'app-kpi') {
        fmtPatch = { ...fmtPatch, sparklineColor: cleanHex, primaryColor: cleanHex };
      }
    }
    const baseFmt = { ...prevFmt, ...fmtPatch };
    try {
      const res = await this.sdk.canvasAction({
        slug: this.state.currentSlug,
        action: applyToAll ? 'format_all_tiles' : 'format_tile',
        selector: applyToAll ? null : tile,
        format: baseFmt,
      });
      this.state.currentApp = res.app;
      if (this.state.selectedTile) {
        this.state.selectedTile = this._enrichTileWithSource({
          ...this.state.selectedTile,
          color: baseFmt.sparklineColor || baseFmt.primaryColor || this.state.selectedTile.color,
          shape: baseFmt.shape || this.state.selectedTile.shape,
          format: baseFmt,
        });
      }
      this.render();
      if (!res.requiresReload && res.livePatches?.length) {
        this.applyLivePatches(res.livePatches);
      } else {
        this.reloadFrame();
      }
      if (applyToAll) {
        this.showToast(`Applied formatting to all ${res.info?.updatedCount || ''} charts (Undo ready)`, 'success');
      }
    } catch (err) {
      this.showToast(err.message, 'error');
    }
  }

  setPickElementMode(enabled) {
    this.state.pickElementMode = Boolean(enabled);
    const iframe = this.querySelector('#cp-live-frame');
    iframe?.contentWindow?.postMessage(
      { type: 'copilot:set-pick-element', enabled: this.state.pickElementMode },
      '*'
    );
    this.render();
    if (this.state.pickElementMode) {
      this.showToast('Element Picker active — click any element inside any chart or custom visual (Esc to cancel)', 'info');
    }
  }

  async applyCustomElementColor(tile, picked, propKey, rawHex) {
    if (!tile || !picked || !/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(rawHex || '').trim())) return;
    const hex = this._normHex(rawHex);
    const activeSel = picked.useGroup && picked.groupSelector ? picked.groupSelector : picked.selector;
    if (!activeSel) return;
    const existing = Array.isArray(tile.format?.customOverrides) ? [...tile.format.customOverrides] : [];
    const idx = existing.findIndex((o) => o && o.selector === activeSel && Boolean(o.inShadow) === Boolean(picked.inShadow));
    const nextEntry = {
      ...(idx >= 0 ? existing[idx] : { selector: activeSel, inShadow: Boolean(picked.inShadow), label: picked.label || activeSel }),
      [propKey]: hex,
    };
    if (idx >= 0) existing[idx] = nextEntry;
    else existing.push(nextEntry);
    this.state.pickedElement = {
      ...picked,
      colors: { ...(picked.colors || {}), [propKey]: hex },
    };
    await this.applyTileFormatPatch(tile, { customOverrides: existing });
  }

  async removeCustomElementOverride(tile, selector, inShadow = false) {
    if (!tile) return;
    const existing = Array.isArray(tile.format?.customOverrides) ? tile.format.customOverrides : [];
    const next = existing.filter((o) => !(o && o.selector === selector && Boolean(o.inShadow) === Boolean(inShadow)));
    await this.applyTileFormatPatch(tile, { customOverrides: next });
    this.showToast('Reset element color override', 'info');
  }

  _extractEffectiveFormat(t) {
    const fmt = { ...(t?.format || {}) };
    if (!fmt.primaryColor && t?.color) fmt.primaryColor = t.color;
    if (!fmt.shape && t?.shape) fmt.shape = t.shape;
    return fmt;
  }

  handleCopyFormat(tile) {
    if (!tile) return;
    const fmt = this._extractEffectiveFormat(tile);
    this.state.copiedFormat = {
      sourceTitle: tile.title || 'Chart',
      format: fmt,
    };
    this.render();
    this.showToast(`Copied formatting from "${tile.title}" — select another chart & click Paste Format`, 'info');
  }

  async handlePasteFormat(tile) {
    if (!tile || !this.state.copiedFormat?.format) return;
    await this.applyTileFormatPatch(tile, this.state.copiedFormat.format, { applyToAll: false });
    this.showToast(`Applied copied format from "${this.state.copiedFormat.sourceTitle}"`, 'success');
  }

  async handleApplyFormatToAll(tile) {
    if (!tile) return;
    const fmt = this._extractEffectiveFormat(tile);
    if (!Object.keys(fmt).length) {
      this.showToast('Adjust at least one color, legend, axis, background, or shape first.', 'info');
      return;
    }
    await this.applyTileFormatPatch(tile, fmt, { applyToAll: true });
  }

  _renderFormatStyleSection(t) {
    const fmt = t.format || {};
    const isKpi = t.tag === 'app-kpi' || t.type === 'kpi';
    const isTable = t.tag === 'app-grid' || t.type === 'grid';
    const focused = this.state.clickedPart || null;
    const fKey = focused?.key || '';

    const primary = this._resolveTileHex(t, isKpi ? 'sparklineColor' : 'primaryColor', '#1a73e8');
    const sparkFill = this._resolveTileHex(t, 'sparklineFillColor', primary);
    const valCol = this._resolveTileHex(t, 'valueColor', '#0f172a');
    const lblCol = this._resolveTileHex(t, 'labelColor', '#64748b');
    const subCol = this._resolveTileHex(t, 'subtitleColor', lblCol);
    const deltaCol = this._resolveTileHex(t, 'deltaColor', '#059669');
    const deltaBgCol = this._resolveTileHex(t, 'deltaBgColor', '#ecfdf5');
    const bgCol = this._resolveTileHex(t, 'bgColor', '#ffffff');
    const borderCol = this._resolveTileHex(t, 'borderColor', '#e2e8f0');
    const titleCol = this._resolveTileHex(t, 'titleColor', '#0f172a');
    const hdrBgCol = this._resolveTileHex(t, 'headerBgColor', '#f1f5f9');
    const hdrTxtCol = this._resolveTileHex(t, 'headerTextColor', '#334155');
    const altRowBgCol = this._resolveTileHex(t, 'altRowBgColor', bgCol);
    const rowTxtCol = this._resolveTileHex(t, 'rowTextColor', '#0f172a');
    const rowBdCol = this._resolveTileHex(t, 'rowBorderColor', '#e2e8f0');
    const rowHovCol = this._resolveTileHex(t, 'rowHoverColor', '#f1f5f9');
    const axisLineCol = this._resolveTileHex(t, 'axisLineColor', '#cbd5e1');
    const gridCol = this._resolveTileHex(t, 'gridLineColor', '#e2e8f0');
    const axisLblCol = this._resolveTileHex(t, 'axisLabelColor', '#475569');
    const dlCol = this._resolveTileHex(t, 'dataLabelColor', '#0f172a');
    const legCol = this._resolveTileHex(t, 'legendColor', '#334155');

    const defaultPal = [primary, '#12b5cb', '#e37400', '#d93025', '#9334e6', '#1e8e3e'];
    const palette =
      Array.isArray(fmt.palette) && fmt.palette.length
        ? fmt.palette.map((c, i) => this._normHex(c, defaultPal[i % defaultPal.length]))
        : defaultPal.slice(0, 6);
    const customOverrides = Array.isArray(fmt.customOverrides) ? fmt.customOverrides : [];
    const picked = this.state.pickedElement || null;
    const curShape = fmt.shape || t.shape || 'card';
    const curRadius = Number.isFinite(Number(fmt.radiusPx))
      ? Number(fmt.radiusPx)
      : curShape === 'pill'
        ? 96
        : curShape === 'sharp'
          ? 2
          : curShape === 'soft'
            ? 28
            : 12;
    const shapes = [
      ['card', 'Card'],
      ['sharp', 'Sharp'],
      ['soft', 'Soft'],
      ['pill', 'Pill'],
      ['arch', 'Arch'],
      ['organic', 'Organic'],
      ['bevel', 'Bevel'],
    ];
    const legEnabled = fmt.legendEnabled !== undefined ? Boolean(fmt.legendEnabled) : true;
    const legPos = fmt.legendPosition || 'bottom';
    const dlEnabled = Boolean(fmt.dataLabelsEnabled);

    const focusedHex = fKey ? this._resolveTileHex(t, fKey, primary) : primary;

    return `
      ${
        picked && picked.kind === 'custom'
          ? (() => {
              const activeSel = picked.useGroup && picked.groupSelector ? picked.groupSelector : picked.selector;
              const savedOv =
                customOverrides.find(
                  (o) => o && o.selector === activeSel && Boolean(o.inShadow) === Boolean(picked.inShadow)
                ) || {};
              const elText = this._normHex(savedOv.color || picked.colors?.color, '#0f172a');
              const elBg = this._normHex(savedOv.backgroundColor || picked.colors?.backgroundColor, '#ffffff');
              const elBd = this._normHex(savedOv.borderColor || picked.colors?.borderColor, '#cbd5e1');
              const elFill = this._normHex(savedOv.fill || picked.colors?.fill, primary);
              const elStroke = this._normHex(savedOv.stroke || picked.colors?.stroke, '#334155');
              const customRow = (prop, lbl, hex) => `
                <div class="cp-color-row">
                  <span class="cp-color-label">${esc(lbl)}</span>
                  <span class="cp-color-ctrl">
                    <input type="color" class="cp-custom-el-picker" data-ce-prop="${prop}" value="${esc(hex)}" />
                    <input type="text" class="cp-hex-inp cp-custom-el-hex" data-ce-prop="${prop}" value="${esc(hex.toUpperCase())}" maxlength="7" spellcheck="false" />
                  </span>
                </div>
              `;
              return `
                <div class="cp-data-card" style="background:#f8fafc;border-color:#94a3b8;gap:6px;">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <span class="cp-sec-label" style="color:#0f172a;">🎯 Picked Element</span>
                    <button id="cp-picked-clear" class="cp-mini-btn" style="height:20px;font-size:10px;">Done</button>
                  </div>
                  <div style="font-size:11.5px;font-weight:600;color:#334155;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(
                    activeSel
                  )}">${esc(picked.label || activeSel)}</div>
                  ${
                    picked.groupSelector
                      ? `<div class="cp-seg" style="padding:2px;">
                           <button class="cp-seg-btn cp-picked-scope ${!picked.useGroup ? 'active' : ''}" data-use-group="0" style="height:24px;font-size:11px;">This Element</button>
                           <button class="cp-seg-btn cp-picked-scope ${picked.useGroup ? 'active' : ''}" data-use-group="1" style="height:24px;font-size:11px;">All Similar</button>
                         </div>`
                      : ''
                  }
                  ${
                    picked.isSvg
                      ? `${customRow('fill', 'SVG Fill Color', elFill)}
                         ${customRow('stroke', 'SVG Stroke / Line', elStroke)}`
                      : `${customRow('color', 'Text Color', elText)}
                         ${customRow('backgroundColor', 'Background Color', elBg)}
                         ${customRow('borderColor', 'Border Color', elBd)}`
                  }
                </div>
              `;
            })()
          : picked && picked.kind === 'series'
            ? (() => {
                const sIdx = Number(picked.seriesIndex || 0);
                const sHex = this._normHex(palette[sIdx] || picked.color, primary);
                const roleLbl = COLOR_ROLE_LABELS[sIdx] || `Series ${sIdx + 1}`;
                return `
                  <div class="cp-data-card" style="background:#f8fafc;border-color:#94a3b8;gap:6px;">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                      <span class="cp-sec-label" style="color:#0f172a;">🎯 Picked Chart Series</span>
                      <button id="cp-picked-clear" class="cp-mini-btn" style="height:20px;font-size:10px;">Done</button>
                    </div>
                    <div class="cp-color-row">
                      <span class="cp-color-label">${esc(roleLbl)} (Series ${sIdx + 1})</span>
                      <span class="cp-color-ctrl">
                        <input type="color" class="cp-pal-picker" data-pal-idx="${sIdx}" value="${esc(sHex)}" />
                        <input type="text" class="cp-hex-inp cp-pal-hex" data-pal-idx="${sIdx}" value="${esc(sHex.toUpperCase())}" maxlength="7" />
                      </span>
                    </div>
                  </div>
                `;
              })()
            : focused && fKey
              ? `<div class="cp-data-card" style="background:#f8fafc;border-color:#cbd5e1;gap:5px;">
                   <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                     <span class="cp-sec-label" style="color:#334155;">Clicked Element</span>
                     <span style="font-size:10.5px;color:#64748b;">Or use 🎯 Pick Element</span>
                   </div>
                   ${this._colorRow(fKey, focused.label || fKey, focusedHex, focusedHex, '')}
                 </div>`
              : ''
      }

      <div class="cp-data-card" style="background:#f5f8ff;border-color:#c7d2fe;gap:7px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
          <span class="cp-sec-label" style="color:#1e40af;">Format Painter &amp; Sync</span>
          ${
            this.state.copiedFormat
              ? `<span style="font-size:10.5px;font-weight:600;color:#0f766e;display:inline-flex;align-items:center;gap:4px;">
                   <span style="width:9px;height:9px;border-radius:50%;background:${esc(
                     this._normHex(
                       this.state.copiedFormat.format?.sparklineColor ||
                         this.state.copiedFormat.format?.headerBgColor ||
                         this.state.copiedFormat.format?.primaryColor,
                       '#1a73e8'
                     )
                   )};border:1px solid rgba(15,23,42,0.2);"></span>
                   Copied: ${esc(this.state.copiedFormat.sourceTitle.slice(0, 16))}
                 </span>`
              : ''
          }
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          <button id="cp-fmt-copy-btn" class="cp-mini-btn" style="height:28px;justify-content:center;" title="Copy all colors, legend, axis, background &amp; shape formatting from this tile">🖌 Copy Format</button>
          <button id="cp-fmt-paste-btn" class="cp-mini-btn ${
            this.state.copiedFormat ? 'cp-mini-indigo' : ''
          }" style="height:28px;justify-content:center;" ${
            this.state.copiedFormat ? '' : 'disabled'
          } title="Paste copied formatting onto this tile">📋 Paste Format</button>
        </div>
        <button id="cp-fmt-apply-all-btn" class="cp-btn cp-btn-primary" style="height:30px;justify-content:center;font-size:12px;" title="Apply this tile's formatting to every tile on the canvas (Undo ready)">✦ Apply Formatting to All Charts</button>
      </div>

      ${
        isKpi
          ? `
            <div class="cp-data-card">
              <span class="cp-sec-label">Sparkline Colors</span>
              ${this._colorRow('sparklineColor', 'Sparkline Line', primary, '#1a73e8', fKey)}
              ${this._colorRow('sparklineFillColor', 'Sparkline Area Fill', sparkFill, primary, fKey)}
            </div>

            <div class="cp-data-card">
              <span class="cp-sec-label">KPI Text &amp; Trend Badge</span>
              ${this._colorRow('valueColor', 'KPI Value Number', valCol, '#0f172a', fKey)}
              ${this._colorRow('labelColor', 'KPI Label', lblCol, '#64748b', fKey)}
              ${this._colorRow('subtitleColor', 'KPI Subtitle', subCol, '#64748b', fKey)}
              ${this._colorRow('deltaColor', 'Trend Badge Text', deltaCol, '#059669', fKey)}
              ${this._colorRow('deltaBgColor', 'Trend Badge Fill', deltaBgCol, '#ecfdf5', fKey)}
            </div>

            <div class="cp-data-card">
              <span class="cp-sec-label">Card Surface</span>
              ${this._colorRow('bgColor', 'Card Background', bgCol, '#ffffff', fKey)}
              ${this._colorRow('borderColor', 'Card Border', borderCol, '#e2e8f0', fKey)}
            </div>
          `
          : isTable
            ? `
              <div class="cp-data-card">
                <span class="cp-sec-label">Table Header</span>
                ${this._colorRow('headerBgColor', 'Header Background', hdrBgCol, '#f1f5f9', fKey)}
                ${this._colorRow('headerTextColor', 'Header Text', hdrTxtCol, '#334155', fKey)}
              </div>

              <div class="cp-data-card">
                <span class="cp-sec-label">Table Rows &amp; Dividers</span>
                ${this._colorRow('bgColor', 'Row Background', bgCol, '#ffffff', fKey)}
                ${this._colorRow('altRowBgColor', 'Alternating Row', altRowBgCol, bgCol, fKey)}
                ${this._colorRow('rowHoverColor', 'Row Hover Color', rowHovCol, '#f1f5f9', fKey)}
                ${this._colorRow('rowTextColor', 'Row Text', rowTxtCol, '#0f172a', fKey)}
                ${this._colorRow('rowBorderColor', 'Row Dividers', rowBdCol, '#e2e8f0', fKey)}
              </div>

              <div class="cp-data-card">
                <span class="cp-sec-label">Table Title &amp; Frame</span>
                ${this._colorRow('titleColor', 'Table Title', titleCol, '#0f172a', fKey)}
                ${this._colorRow('borderColor', 'Outer Border', borderCol, '#e2e8f0', fKey)}
              </div>
            `
            : `
            <div class="cp-data-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span class="cp-sec-label">Color Palette Templates</span>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;">
                ${COLOR_PALETTE_TEMPLATES.map(
                  (pt) => `
                    <button type="button" class="cp-pal-tpl-btn" data-pal-tpl="${pt.id}" style="padding:6px 7px;border-radius:8px;border:1px solid #dbe2ee;background:#ffffff;cursor:pointer;display:flex;flex-direction:column;gap:4px;text-align:left;">
                      <span style="font-size:11px;font-weight:600;color:#0f172a;">${esc(pt.name)}</span>
                      <span style="display:flex;gap:3px;">
                        ${pt.colors
                          .map((c) => `<span style="flex:1;height:7px;border-radius:3px;background:${c};"></span>`)
                          .join('')}
                      </span>
                    </button>
                  `
                ).join('')}
              </div>
            </div>

            <div class="cp-data-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span class="cp-sec-label">Chart Color Roles (Dropper + Hex)</span>
                ${
                  palette.length < 10
                    ? `<button id="cp-pal-add-btn" class="cp-mini-btn" style="height:20px;font-size:10px;">+ Add Color</button>`
                    : ''
                }
              </div>
              ${palette
                .map((col, i) => {
                  const roleName = COLOR_ROLE_LABELS[i] || `Color ${i + 1}`;
                  const isFoc = picked?.kind === 'series' && Number(picked.seriesIndex) === i;
                  return `
                    <div class="cp-color-row ${isFoc ? 'focused' : ''}">
                      <span class="cp-color-label">${isFoc ? '● ' : ''}${esc(roleName)}</span>
                      <span class="cp-color-ctrl">
                        <input type="color" class="cp-pal-picker" data-pal-idx="${i}" value="${esc(col)}" title="Pick ${esc(roleName)}" />
                        <input type="text" class="cp-hex-inp cp-pal-hex" data-pal-idx="${i}" value="${esc(col.toUpperCase())}" maxlength="7" spellcheck="false" />
                      </span>
                    </div>
                  `;
                })
                .join('')}
            </div>

            <div class="cp-data-card">
              <span class="cp-sec-label">Surface, Background &amp; Title</span>
              ${this._colorRow('bgColor', 'Background', bgCol, '#ffffff', fKey)}
              ${this._colorRow('borderColor', 'Border', borderCol, '#e2e8f0', fKey)}
              ${this._colorRow('titleColor', 'Title & Text', titleCol, '#0f172a', fKey)}
            </div>

            <div class="cp-data-card">
              <span class="cp-sec-label">Axes, Gridlines &amp; Labels</span>
              ${this._colorRow('axisLineColor', 'Axis Line', axisLineCol, '#cbd5e1', fKey)}
              ${this._colorRow('gridLineColor', 'Gridlines', gridCol, '#e2e8f0', fKey)}
              ${this._colorRow('axisLabelColor', 'Axis Labels', axisLblCol, '#475569', fKey)}
              <div style="display:flex;align-items:center;justify-content:space-between;padding-top:4px;border-top:1px solid #e2e8f0;">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:#334155;cursor:pointer;">
                  <input id="cp-fmt-dl-toggle" type="checkbox" ${dlEnabled ? 'checked' : ''} />
                  Show Data Labels
                </label>
              </div>
              ${this._colorRow('dataLabelColor', 'Data Label Color', dlCol, '#0f172a', fKey)}
            </div>

            <div class="cp-data-card">
              <div style="display:flex;align-items:center;justify-content:space-between;">
                <span class="cp-sec-label">Legend</span>
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;color:#334155;cursor:pointer;">
                  <input id="cp-fmt-leg-toggle" type="checkbox" ${legEnabled ? 'checked' : ''} />
                  Show Legend
                </label>
              </div>
              <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px;">
                ${['bottom', 'top', 'right', 'left']
                  .map(
                    (pos) =>
                      `<button class="cp-mini-btn cp-fmt-leg-pos ${legPos === pos ? 'cp-mini-indigo' : ''}" data-leg-pos="${pos}" style="justify-content:center;text-transform:capitalize;">${pos}</button>`
                  )
                  .join('')}
              </div>
              ${this._colorRow('legendColor', 'Legend Text Color', legCol, '#334155', fKey)}
            </div>
          `
      }

      ${
        customOverrides.length
          ? `<div class="cp-data-card">
               <span class="cp-sec-label">Picked Element Overrides (${customOverrides.length})</span>
               ${customOverrides
                 .map(
                   (ov) => `
                     <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11.5px;padding:3px 0;">
                       <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#334155;" title="${esc(
                         ov.selector
                       )}">${esc(ov.label || ov.selector)}</span>
                       <button class="cp-mini-btn cp-ov-rm" data-ov-sel="${esc(ov.selector)}" data-ov-shadow="${
                         ov.inShadow ? '1' : '0'
                       }" style="height:20px;font-size:10px;">Reset</button>
                     </div>
                   `
                 )
                 .join('')}
             </div>`
          : ''
      }

      <div class="cp-data-card">
        <span class="cp-sec-label">Tile Shape &amp; Corner Radius</span>
        <div style="display:flex;flex-wrap:wrap;gap:5px;">
          ${shapes
            .map(
              ([key, lbl]) =>
                `<button class="cp-mini-btn cp-fmt-shape-pick ${
                  curShape === key ? 'cp-mini-indigo' : ''
                }" data-fmt-shape="${key}">${lbl}</button>`
            )
            .join('')}
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:11.5px;color:#475569;font-weight:600;margin-top:4px;">
          <span>Roundness</span>
          <input id="cp-fmt-radius-slider" type="range" min="0" max="96" value="${curRadius}" style="flex:1;accent-color:#1a73e8;" />
          <span style="font-family:ui-monospace,monospace;font-size:11px;width:34px;text-align:right;">${curRadius}px</span>
        </label>
      </div>
    `;
  }

  renderContextChip() {
    const el = this.querySelector('#cp-context-chip');
    if (!el) return;
    const t = this.state.selectedTile;
    if (!t) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = `
      <div class="cp-ctx-pill">
        <span>Selected: <strong>${esc(t.title)}</strong></span>
        <button id="cp-ctx-clear" title="Clear selection">×</button>
      </div>
    `;
    el.querySelector('#cp-ctx-clear')?.addEventListener('click', () => {
      this.state.selectedTile = null;
      const iframe = this.querySelector('#cp-live-frame');
      iframe?.contentWindow?.postMessage({ type: 'copilot:select-tile', id: null }, '*');
      this.renderSelectionBar();
      this.renderContextChip();
    });
  }

  _mountShellOnce() {
    if (this._mountedShell) return;
    this._mountedShell = true;
    this.innerHTML = `
      <style>
        .cp-shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; background: #f4f6fa; }
        .cp-topbar {
          height: 54px; flex: 0 0 54px; background: #ffffff; border-bottom: 1px solid #e2e8f0;
          display: flex; align-items: center; justify-content: space-between; padding: 0 16px; gap: 12px;
        }
        .cp-brand { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 14px; color: #0f172a; white-space: nowrap; }
        .cp-logo {
          width: 26px; height: 26px; border-radius: 7px; background: linear-gradient(135deg, #4f46e5, #0ea5e9);
          display: grid; place-items: center; color: #fff; font-size: 13px; font-weight: 800;
        }
        .cp-group { display: flex; align-items: center; gap: 8px; min-width: 0; }
        .cp-select {
          height: 32px; border: 1px solid #cbd5e1; border-radius: 8px; padding: 0 10px; font-size: 12.5px;
          background: #fff; color: #0f172a; max-width: 250px; font-weight: 500;
        }
        .cp-btn {
          height: 32px; padding: 0 11px; border-radius: 8px; border: 1px solid #cbd5e1;
          background: #fff; color: #1e293b; font-size: 12.5px; font-weight: 600; cursor: pointer;
          display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
        }
        .cp-btn:hover:not(:disabled) { background: #f8fafc; border-color: #94a3b8; }
        .cp-btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .cp-btn-primary { background: #4f46e5; border-color: #4f46e5; color: #fff; }
        .cp-btn-primary:hover:not(:disabled) { background: #4338ca; border-color: #4338ca; }
        .cp-btn-emerald { background: #059669; border-color: #059669; color: #fff; }
        .cp-btn-emerald:hover:not(:disabled) { background: #047857; border-color: #047857; }
        .cp-btn-active { background: #eef2ff; border-color: #818cf8; color: #3730a3; }
        .cp-pill {
          font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 999px;
          background: #eef2ff; color: #3730a3; border: 1px solid #c7d2fe; white-space: nowrap;
        }
        .cp-pill-green { background: #ecfdf5; color: #065f46; border-color: #a7f3d0; }
        .cp-main { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
        .cp-mid-row { flex: 1; min-height: 0; display: flex; flex-direction: row; min-width: 0; }
        .cp-canvas-col { position: relative; flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: #eef2f7; }
        .cp-quickbar {
          height: 40px; flex: 0 0 40px; padding: 0 12px; background: #ffffff; border-bottom: 1px solid #e2e8f0;
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
          flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none;
        }
        .cp-quickbar::-webkit-scrollbar { display: none; }
        .cp-qb-left, .cp-qb-right { display: flex; align-items: center; gap: 7px; flex-wrap: nowrap; flex: 0 0 auto; }
        .cp-qb-sep { width: 1px; height: 20px; background: #e2e8f0; margin: 0 2px; }
        .cp-qb-btn {
          height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid #e2e8f0;
          background: #f8fafc; color: #334155; font-size: 12px; font-weight: 600; cursor: pointer;
          display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
          transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
        }
        .cp-qb-btn:hover:not(:disabled) { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; }
        .cp-qb-btn.active { background: #eef2ff; border-color: #818cf8; color: #3730a3; }
        .cp-qb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .cp-qb-seg {
          display: inline-flex; align-items: center; background: #f1f5f9; border: 1px solid #e2e8f0;
          border-radius: 8px; padding: 2px; gap: 2px;
        }
        .cp-qb-pill {
          height: 24px; padding: 0 9px; border-radius: 6px; border: none; background: transparent;
          color: #475569; font-size: 11.5px; font-weight: 600; cursor: pointer;
          display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;
        }
        .cp-qb-pill.active { background: #ffffff; color: #0f172a; box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
        .cp-qb-pill.active-overlap { background: #0284c7; color: #ffffff; }
        .cp-dock { position: relative; background: #ffffff; display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; }
        .cp-dock-left { flex: 0 0 360px; max-width: 65vw; border-right: 1px solid #e2e8f0; }
        .cp-dock-right { flex: 0 0 380px; max-width: 65vw; border-left: 1px solid #e2e8f0; }
        .cp-dock-top { flex: 0 0 265px; max-height: 65vh; border-bottom: 1px solid #e2e8f0; }
        .cp-dock-bottom { flex: 0 0 265px; max-height: 65vh; border-top: 1px solid #e2e8f0; }
        .cp-dock-resizer { position: absolute; z-index: 30; background: transparent; transition: background 120ms ease; }
        .cp-dock-resizer:hover, .cp-dock-resizer.dragging { background: rgba(26, 115, 232, 0.35); }
        .cp-dock-resizer-left { top: 0; bottom: 0; right: 0; width: 6px; cursor: col-resize; }
        .cp-dock-resizer-right { top: 0; bottom: 0; left: 0; width: 6px; cursor: col-resize; }
        .cp-dock-resizer-top { left: 0; right: 0; bottom: 0; height: 6px; cursor: row-resize; }
        .cp-dock-resizer-bottom { left: 0; right: 0; top: 0; height: 6px; cursor: row-resize; }
        .cp-dock-left.collapsed, .cp-dock-right.collapsed {
          flex: 0 0 38px !important; width: 38px; align-items: center; justify-content: flex-start; padding: 6px 4px; gap: 4px; background: #f8fafc;
        }
        .cp-dock-top.collapsed, .cp-dock-bottom.collapsed {
          flex: 0 0 34px !important; height: 34px; flex-direction: row; align-items: center; justify-content: flex-start; padding: 0 8px; gap: 4px; background: #f8fafc;
        }
        .cp-rail-btn {
          width: 28px; height: 28px; border-radius: 7px; border: 1px solid transparent; background: transparent;
          color: #475569; font-size: 13px; cursor: pointer; display: grid; place-items: center;
        }
        .cp-rail-btn:hover { background: #e2e8f0; color: #0f172a; }
        .cp-rail-btn.rail-primary { background: #eef2ff; border-color: #c7d2fe; color: #3730a3; font-weight: 700; }
        .cp-dock-btns { display: inline-flex; align-items: center; gap: 2px; }
        .cp-dock-icon {
          width: 26px; height: 26px; border-radius: 6px; border: 1px solid transparent; background: transparent;
          color: #475569; font-size: 12px; font-weight: 700; cursor: pointer; display: grid; place-items: center; padding: 0;
        }
        .cp-dock-icon:hover { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; }
        .cp-dock-icon.active { background: #eef2ff; border-color: #c7d2fe; color: #3730a3; }
        .cp-dock-toggle-btn { background: #eef2ff; border-color: #c7d2fe; color: #3730a3; }
        .cp-dock-toggle-btn:hover { background: #e0e7ff; border-color: #a5b4fc; color: #312e81; }
        .cp-dock-zones {
          position: absolute; inset: 0; z-index: 600; pointer-events: none; display: none;
        }
        .cp-dock-zones.visible { display: block; }
        .cp-dock-zone {
          position: absolute; border: 1.5px solid rgba(26, 115, 232, 0.35);
          background: rgba(255, 255, 255, 0.92); backdrop-filter: blur(8px);
          border-radius: 999px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
          display: flex; align-items: center; justify-content: center;
          transition: background 110ms ease, border-color 110ms ease, transform 110ms ease, box-shadow 110ms ease;
        }
        .cp-dock-zone span {
          color: #1d4ed8; font-size: 11.5px; font-weight: 700; white-space: nowrap;
        }
        .cp-dock-zone.active {
          background: #1a73e8; border-color: #1d4ed8;
          box-shadow: 0 10px 28px rgba(26, 115, 232, 0.38);
        }
        .cp-dock-zone.active span { color: #ffffff; }
        .cp-dz-top { top: 10px; left: 50%; transform: translateX(-50%); width: 152px; height: 34px; }
        .cp-dz-bottom { bottom: 10px; left: 50%; transform: translateX(-50%); width: 164px; height: 34px; }
        .cp-dz-left { left: 10px; top: 50%; transform: translateY(-50%); width: 118px; height: 38px; }
        .cp-dz-right { right: 10px; top: 50%; transform: translateY(-50%); width: 122px; height: 38px; }
        .cp-dz-top.active { transform: translateX(-50%) scale(1.05); }
        .cp-dz-bottom.active { transform: translateX(-50%) scale(1.05); }
        .cp-dz-left.active { transform: translateY(-50%) scale(1.05); }
        .cp-dz-right.active { transform: translateY(-50%) scale(1.05); }
        .cp-preview-wrap { display: flex; flex-direction: column; flex: 1; min-height: 0; background: #ffffff; }
        .cp-preview-bar {
          display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
          padding: 7px 12px; border-bottom: 1px solid #e2e8f0; background: #f8fafc; flex: 0 0 auto;
        }
        .cp-preview-grp { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .cp-preview-badge {
          font-size: 11px; font-weight: 700; color: #1e40af; background: #eff6ff; border: 1px solid #bfdbfe;
          padding: 2px 8px; border-radius: 999px; white-space: nowrap;
        }
        .cp-preview-meta { font-size: 11px; font-weight: 600; color: #64748b; white-space: nowrap; }
        .cp-preview-seg {
          display: inline-flex; align-items: center; background: #e2e8f0; border-radius: 8px; padding: 2px; gap: 2px;
        }
        .cp-preview-seg-btn {
          height: 24px; padding: 0 9px; border: none; border-radius: 6px; background: transparent;
          color: #475569; font-size: 11px; font-weight: 600; cursor: pointer;
        }
        .cp-preview-seg-btn.active { background: #ffffff; color: #0f172a; box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
        .cp-preview-scroll { flex: 1; min-height: 0; overflow: auto; background: #ffffff; }
        .cp-preview-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
        .cp-preview-table thead th {
          position: sticky; top: 0; z-index: 2; background: #f8fafc; border-bottom: 1px solid #cbd5e1;
          padding: 6px 10px; text-align: left; font-weight: 700; color: #334155; white-space: nowrap;
          cursor: pointer; user-select: none;
        }
        .cp-preview-table thead th:hover { background: #eff6ff; color: #1d4ed8; }
        .cp-preview-table thead th.cp-num { text-align: right; }
        .cp-preview-table tbody td {
          padding: 5px 10px; border-bottom: 1px solid #f1f5f9; color: #0f172a; white-space: nowrap;
          max-width: 240px; overflow: hidden; text-overflow: ellipsis;
        }
        .cp-preview-table tbody tr:hover td { background: #f8fafc; }
        .cp-preview-table tbody td.cp-num { text-align: right; font-variant-numeric: tabular-nums; position: relative; }
        .cp-preview-table tbody td.cp-row-idx { color: #94a3b8; font-size: 10.5px; text-align: right; width: 36px; background: #fcfdff; border-right: 1px solid #f1f5f9; }
        .cp-num-bar {
          position: absolute; right: 4px; top: 3px; bottom: 3px; background: rgba(59, 130, 246, 0.11);
          border-radius: 3px; pointer-events: none;
        }
        .cp-null-pill { font-size: 10px; color: #94a3b8; font-style: italic; background: #f1f5f9; padding: 1px 5px; border-radius: 4px; }
        .cp-col-type { font-size: 9.5px; font-weight: 700; color: #64748b; background: #e2e8f0; border-radius: 4px; padding: 1px 4px; margin-right: 5px; }
        .cp-drag-ghost-pill {
          position: fixed; z-index: 10000; pointer-events: none;
          background: #1e293b; color: #ffffff; font-size: 11.5px; font-weight: 600;
          padding: 6px 12px; border-radius: 999px; box-shadow: 0 10px 24px rgba(15,23,42,0.28);
          white-space: nowrap;
        }
        .cp-canvas-subbar {
          min-height: 38px; padding: 6px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
          display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; color: #475569;
        }
        .cp-sel-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .cp-sel-badge { font-size: 10.5px; font-weight: 700; text-transform: uppercase; background: #e0e7ff; color: #3730a3; padding: 2px 7px; border-radius: 5px; }
        .cp-sel-input { height: 26px; border: 1px solid #cbd5e1; border-radius: 6px; padding: 0 8px; font-size: 12px; width: 170px; }
        .cp-mini-btn {
          height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid #cbd5e1;
          background: #fff; color: #1e293b; font-size: 11.5px; font-weight: 600; cursor: pointer;
        }
        .cp-mini-btn:hover { background: #f1f5f9; }
        .cp-mini-indigo { background: #eef2ff; border-color: #a5b4fc; color: #3730a3; }
        .cp-mini-danger { color: #b91c1c; border-color: #fecaca; background: #fef2f2; }
        .cp-color-pill {
          display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 7px;
          border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; font-size: 11.5px; font-weight: 600; cursor: pointer;
        }
        .cp-color-pill input[type="color"] { width: 15px; height: 15px; border: none; padding: 0; background: transparent; cursor: pointer; }
        .cp-frame-wrap { flex: 1; min-height: 0; padding: 12px; display: flex; position: relative; }
        #cp-canvas-drop-shield {
          position: absolute; inset: 12px; z-index: 40; display: none;
          border-radius: 12px; background: rgba(26, 115, 232, 0.04);
          border: 2px dashed rgba(26, 115, 232, 0.45);
        }
        #cp-drop-indicator {
          position: absolute; display: none; pointer-events: none;
          border: 2px solid #1a73e8; background: rgba(26, 115, 232, 0.14);
          border-radius: 12px; box-shadow: 0 8px 24px rgba(26, 115, 232, 0.18);
          align-items: center; justify-content: center;
        }
        #cp-drop-indicator span {
          background: #1a73e8; color: #fff; font-size: 11.5px; font-weight: 700;
          padding: 4px 10px; border-radius: 999px; box-shadow: 0 3px 10px rgba(15,23,42,0.2);
          white-space: nowrap;
        }
        #cp-live-frame {
          width: 100%; height: 100%; border: 1px solid #cbd5e1; border-radius: 12px; background: #fff;
          box-shadow: 0 4px 18px rgba(15, 23, 42, 0.06);
        }
        .cp-side {
          background: #ffffff; border-left: 1px solid #e2e8f0; display: flex; flex-direction: column; min-height: 0;
        }
        .cp-tabs {
          display: flex; align-items: stretch; justify-content: flex-start;
          overflow-x: auto; scrollbar-width: none;
          border-bottom: 1px solid #e2e8f0; background: #f8fafc;
        }
        .cp-tabs::-webkit-scrollbar { display: none; }
        .cp-tab {
          flex: 0 0 auto; height: 38px; border: none; background: transparent; font-size: 11.5px; font-weight: 600;
          color: #64748b; cursor: pointer; border-bottom: 2px solid transparent; padding: 0 11px;
          display: inline-flex; align-items: center; justify-content: flex-start; text-align: left; gap: 5px; white-space: nowrap;
        }
        .cp-tab.active { color: #1a73e8; border-bottom-color: #1a73e8; background: #fff; }
        .cp-tab.floating { color: #0f766e; background: #f0fdfa; }
        .cp-pane-bar {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 5px 10px; border-bottom: 1px solid #f1f5f9; background: #ffffff; flex: 0 0 auto;
          cursor: grab; user-select: none;
        }
        .cp-pane-bar.cp-pane-bar-horiz { justify-content: flex-start; }
        .cp-pane-bar:active { cursor: grabbing; }
        .cp-pane-bar-title { font-size: 11.5px; font-weight: 700; color: #334155; display: inline-flex; align-items: center; gap: 5px; }
        .cp-undock-btn {
          height: 22px; padding: 0 8px; border-radius: 6px; border: 1px solid #e2e8f0;
          background: #f8fafc; color: #475569; font-size: 10.5px; font-weight: 600; cursor: pointer;
          display: inline-flex; align-items: center; gap: 4px;
        }
        .cp-undock-btn:hover { background: #eff6ff; border-color: #bfdbfe; color: #1a73e8; }
        .cp-main.all-undocked { grid-template-columns: 1fr !important; }
        .cp-float-win {
          position: fixed; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 14px;
          box-shadow: 0 18px 48px rgba(15, 23, 42, 0.22); display: flex; flex-direction: column;
          min-width: 300px; min-height: 280px; max-width: 90vw; max-height: 88vh;
          resize: both; overflow: hidden;
        }
        .cp-float-head {
          height: 38px; padding: 0 10px 0 12px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          cursor: grab; user-select: none; flex: 0 0 38px;
        }
        .cp-float-head:active { cursor: grabbing; }
        .cp-float-title { font-size: 12.5px; font-weight: 700; color: #0f172a; display: inline-flex; align-items: center; gap: 6px; }
        .cp-float-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
        .cp-slot-zone {
          min-height: 40px; border: 1.5px dashed #cbd5e1; border-radius: 10px; padding: 6px 8px;
          background: #f8fafc; display: flex; flex-wrap: wrap; gap: 5px; align-items: center;
          transition: border-color 140ms ease, background 140ms ease;
        }
        .cp-slot-zone.drag-over { border-color: #1a73e8; background: #eff6ff; }
        .cp-slot-pill {
          display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px;
          font-size: 11px; font-weight: 600;
        }
        .cp-slot-pill.dim { background: #eef2ff; border: 1px solid #c7d2fe; color: #3730a3; }
        .cp-slot-pill.measure { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; }
        .cp-slot-pill button {
          border: none; background: transparent; color: inherit; cursor: pointer; font-weight: 700;
          font-size: 12px; padding: 0 1px; line-height: 1; opacity: 0.75;
        }
        .cp-slot-pill button:hover { opacity: 1; }
        .cp-color-row {
          display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px;
          padding: 4px 6px; border-radius: 8px; transition: background 140ms ease;
        }
        .cp-color-row.focused {
          background: #f1f5f9; box-shadow: inset 0 0 0 1px #cbd5e1;
        }
        .cp-color-label { font-size: 12px; font-weight: 500; color: #334155; }
        .cp-color-ctrl {
          display: inline-flex; align-items: center; gap: 5px; background: #ffffff;
          border: 1px solid #cbd5e1; border-radius: 8px; padding: 2px 6px 2px 4px; height: 30px;
        }
        .cp-color-ctrl input[type="color"] {
          width: 22px; height: 22px; border: none; padding: 0; background: transparent; cursor: pointer; border-radius: 5px;
        }
        .cp-hex-inp {
          width: 72px; border: none; outline: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 11.5px; font-weight: 600; color: #0f172a; background: transparent; text-transform: uppercase;
        }
        .cp-data-pane { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
        .cp-sec-label { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
        .cp-src-pills { display: flex; flex-wrap: wrap; gap: 5px; }
        .cp-src-pill {
          font-size: 11px; font-weight: 600; padding: 4px 8px; border-radius: 7px;
          border: 1px solid #c7d2fe; background: #eef2ff; color: #3730a3; cursor: pointer;
          max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .cp-src-pill.active { background: #4f46e5; border-color: #4f46e5; color: #fff; }
        .cp-src-pill.sub { background: #f8fafc; border-color: #cbd5e1; color: #334155; font-weight: 500; }
        .cp-src-pill.sub.active { background: #0f172a; border-color: #0f172a; color: #fff; font-weight: 600; }
        .cp-data-card {
          border: 1px solid #dbe2ee; border-radius: 10px; padding: 9px 10px; background: #f8fafc;
          display: flex; flex-direction: column; gap: 6px;
        }
        .cp-data-card.selected-graph { background: #eff6ff; border-color: #bfdbfe; }
        .cp-picker-box {
          border: 1px solid #cbd5e1; border-radius: 10px; padding: 8px; background: #ffffff;
          box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08); display: flex; flex-direction: column; gap: 6px;
        }
        .cp-picker-list { max-height: 170px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
        .cp-picker-row {
          text-align: left; padding: 6px 8px; border-radius: 7px; border: 1px solid transparent;
          background: transparent; cursor: pointer; font-size: 12px; color: #0f172a;
          display: flex; align-items: center; justify-content: space-between; gap: 6px;
        }
        .cp-picker-row:hover { background: #eff6ff; border-color: #dbeafe; }
        .cp-exp-tag {
          font-size: 9.5px; font-weight: 600; padding: 1px 5px; border-radius: 4px;
          background: rgba(15, 23, 42, 0.08); color: inherit; margin-left: 4px; opacity: 0.85;
        }
        .cp-fchip.dimmed { opacity: 0.38; }
        .cp-fchip.on-tile { box-shadow: inset 0 0 0 1px rgba(26, 115, 232, 0.55); }
        .cp-field-list {
          max-height: 210px; overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 9px;
          padding: 7px; display: flex; flex-wrap: wrap; gap: 5px; background: #f8fafc; align-content: flex-start;
        }
        .cp-fchip {
          font-size: 11px; padding: 3px 8px; border-radius: 999px; border: 1px solid #cbd5e1;
          background: #fff; color: #334155; cursor: pointer; font-weight: 500;
        }
        .cp-fchip.measure { border-color: #a7f3d0; color: #065f46; background: #ecfdf5; }
        .cp-fchip.measure.selected { background: #059669; border-color: #059669; color: #fff; font-weight: 600; }
        .cp-fchip.dim { border-color: #c7d2fe; color: #3730a3; background: #eef2ff; }
        .cp-fchip.dim.selected { background: #4f46e5; border-color: #4f46e5; color: #fff; font-weight: 600; }
        .cp-seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 4px; background: #f1f5f9; border-radius: 10px; }
        .cp-seg-btn {
          height: 34px; border: 1px solid transparent; border-radius: 7px; background: transparent;
          font-size: 12.5px; font-weight: 600; color: #475569; cursor: pointer;
        }
        .cp-seg-btn.active { background: #fff; color: #0f172a; border-color: #cbd5e1; box-shadow: 0 1px 3px rgba(15,23,42,0.08); }
        .cp-viz-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }
        .cp-viz-btn {
          height: 28px; border: 1px solid #cbd5e1; border-radius: 7px; background: #fff;
          font-size: 11.5px; font-weight: 600; color: #334155; cursor: pointer;
        }
        .cp-viz-btn.active { background: #eef2ff; border-color: #4f46e5; color: #3730a3; }
        .cp-agent-bar {
          padding: 9px 12px; border-bottom: 1px solid #f1f5f9; display: flex; align-items: center; justify-content: space-between; gap: 8px;
        }
        .cp-model-sel {
          flex: 1; height: 28px; border: 1px solid #cbd5e1; border-radius: 7px; font-size: 11.5px; padding: 0 8px; background: #fff; font-weight: 600;
        }
        .cp-chat-feed {
          flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
        }
        .cp-msg { max-width: 95%; padding: 9px 12px; border-radius: 12px; font-size: 12.5px; line-height: 1.48; }
        .cp-msg-user { align-self: flex-end; background: #4f46e5; color: #fff; border-bottom-right-radius: 4px; }
        .cp-msg-assistant { align-self: flex-start; background: #f8fafc; color: #0f172a; border: 1px solid #e2e8f0; border-bottom-left-radius: 4px; }
        .cp-tools { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
        .cp-tool-pill {
          font-size: 10.5px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          padding: 2px 6px; border-radius: 5px; background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0;
        }
        .cp-tool-pill.err { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
        .cp-repub-card {
          margin-top: 8px; padding: 10px; border-radius: 9px; background: #eef2ff; border: 1px solid #c7d2fe;
          display: flex; flex-direction: column; gap: 7px;
        }
        .cp-composer { padding: 10px 12px; border-top: 1px solid #e2e8f0; display: flex; flex-direction: column; gap: 7px; background: #fff; }
        .cp-ctx-pill {
          display: flex; align-items: center; justify-content: space-between; font-size: 11.5px;
          background: #eef2ff; color: #3730a3; padding: 4px 8px; border-radius: 7px;
        }
        .cp-ctx-pill button { border: none; background: transparent; color: #3730a3; font-weight: 700; cursor: pointer; }
        .cp-chips { display: flex; flex-wrap: wrap; gap: 5px; }
        .cp-chip {
          font-size: 11px; padding: 3px 8px; border-radius: 999px; border: 1px solid #cbd5e1;
          background: #f8fafc; color: #334155; cursor: pointer;
        }
        .cp-chip:hover { background: #eef2ff; border-color: #818cf8; color: #3730a3; }
        .cp-input-row { display: flex; gap: 6px; align-items: flex-end; }
        #cp-chat-input {
          flex: 1; resize: none; border: 1px solid #cbd5e1; border-radius: 9px; padding: 8px 10px;
          font-family: inherit; font-size: 12.5px; min-height: 40px; max-height: 110px;
        }
        #cp-chat-input:focus { outline: none; border-color: #4f46e5; box-shadow: 0 0 0 2px rgba(79,70,229,0.14); }
        .cp-tpl-list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
        .cp-tpl-card {
          border: 1px solid #e2e8f0; border-radius: 10px; padding: 11px; background: #fff;
          display: flex; flex-direction: column; gap: 6px; flex: 0 0 auto;
        }
        .cp-tpl-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
        .cp-tpl-title { font-weight: 700; font-size: 13px; color: #0f172a; }
        .cp-tpl-meta { font-size: 11.5px; color: #64748b; }
        .cp-tpl-fields { font-size: 10.5px; font-family: ui-monospace, monospace; color: #475569; background: #f8fafc; padding: 4px 6px; border-radius: 5px; }
        .cp-app-tpl-card {
          border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #fff;
          display: flex; flex-direction: column; flex: 0 0 auto;
          transition: border-color 140ms ease, box-shadow 140ms ease;
        }
        .cp-app-tpl-card:hover { border-color: #cbd5e1; box-shadow: 0 6px 18px rgba(15, 23, 42, 0.06); }
        .cp-app-tpl-thumb {
          width: 100%; height: 132px; object-fit: cover; object-position: top; display: block;
          border-bottom: 1px solid #e2e8f0; background: #f8fafc;
        }
        .cp-app-tpl-body { padding: 10px 11px; display: flex; flex-direction: column; gap: 6px; }
        .cp-tpl-badge-looker {
          font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px;
          background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; white-space: nowrap;
        }
        .cp-tpl-badge-team {
          font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px;
          background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; white-space: nowrap;
        }
        .cp-qry-card {
          border: 1px solid #e2e8f0; border-radius: 11px; padding: 10px 11px; background: #fff;
          display: flex; flex-direction: column; gap: 7px; flex: 0 0 auto;
        }
        .cp-qry-card:hover { border-color: #cbd5e1; }
        .cp-qry-title-btn {
          border: none; background: transparent; padding: 0; text-align: left; cursor: pointer;
          font-weight: 700; font-size: 13px; color: #0f172a; line-height: 1.3;
        }
        .cp-qry-title-btn:hover { color: #1a73e8; text-decoration: underline; }
        .cp-qry-field-pill {
          font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
          background: #f1f5f9; border: 1px solid #e2e8f0; color: #334155;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .cp-hero-tpl-strip {
          margin-top: 18px; width: 100%; max-width: 780px; display: flex; flex-direction: column; gap: 9px;
        }
        .cp-hero-tpl-grid {
          display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;
        }
        .cp-hero-tpl-tile {
          border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #fff;
          cursor: pointer; text-align: left; padding: 0; display: flex; flex-direction: column;
          transition: border-color 150ms ease, transform 150ms ease, box-shadow 150ms ease;
        }
        .cp-hero-tpl-tile:hover { border-color: #1a73e8; transform: translateY(-2px); box-shadow: 0 8px 20px rgba(26,115,232,0.12); }
        .cp-hero-tpl-tile img { width: 100%; height: 92px; object-fit: cover; object-position: top; border-bottom: 1px solid #f1f5f9; display: block; }
        .cp-hero-tpl-info { padding: 8px 10px; display: flex; flex-direction: column; gap: 3px; }
        .cp-modal-bg {
          position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45); display: grid; place-items: center; z-index: 9999;
        }
        .cp-modal {
          width: min(480px, 92vw); max-width: 94vw; box-sizing: border-box;
          background: #fff; border-radius: 14px; padding: 18px 20px;
          box-shadow: 0 20px 50px rgba(15, 23, 42, 0.28); display: flex; flex-direction: column; gap: 12px;
        }
        .cp-modal h3 { margin: 0; font-size: 16px; }
        .cp-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; color: #334155; min-width: 0; }
        .cp-field input, .cp-field select, .cp-field textarea {
          width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box;
        }
        .cp-field select { overflow: hidden; text-overflow: ellipsis; }
        .cp-field input { height: 36px; border: 1px solid #cbd5e1; border-radius: 8px; padding: 0 10px; font-size: 13px; }
        .cp-pre {
          max-height: 150px; overflow: auto; font-size: 11px; font-family: ui-monospace, monospace;
          background: #0f172a; color: #e2e8f0; padding: 8px 10px; border-radius: 8px; white-space: pre-wrap; margin: 0;
        }
        .cp-code { background: #0f172a; color: #e2e8f0; padding: 8px; border-radius: 7px; overflow-x: auto; font-size: 11px; }
        .cp-inline-code { background: #e2e8f0; padding: 1px 4px; border-radius: 4px; font-size: 11.5px; }
        .cp-toast {
          position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
          background: #0f172a; color: #fff; padding: 8px 14px; border-radius: 999px;
          font-size: 12.5px; font-weight: 600; z-index: 10000; box-shadow: 0 8px 24px rgba(15,23,42,0.25);
        }
        .cp-toast.success { background: #065f46; }
        .cp-toast.error { background: #991b1b; }

        /* Mode Switcher & Grid Snap/Overlap Segmented Pills */
        .cp-mode-switch {
          display: inline-flex; align-items: center; padding: 3px; border-radius: 999px;
          background: #f1f5f9; border: 1px solid #e2e8f0; gap: 2px;
        }
        .cp-mode-pill {
          height: 26px; padding: 0 12px; border-radius: 999px; border: none; background: transparent;
          font-size: 12px; font-weight: 600; color: #475569; cursor: pointer;
          display: inline-flex; align-items: center; gap: 5px; transition: all 140ms ease;
        }
        .cp-mode-pill:hover { color: #0f172a; }
        .cp-mode-pill.active {
          background: #ffffff; color: #0f172a;
          box-shadow: 0 1px 4px rgba(15, 23, 42, 0.10), 0 0 0 1px rgba(15, 23, 42, 0.04);
        }
        .cp-mode-pill.active.agent-active { color: #1a73e8; }
        .cp-mode-pill.active.overlap-active { color: #0369a1; background: #f0f9ff; }
        .cp-logo-svg { width: 16px; height: 16px; display: block; }

        /* Agent-Only Mode: Luminous Gemini Daylight Interface */
        .cp-agent-stage {
          flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative;
          background:
            radial-gradient(65% 44% at 50% 0%, rgba(26, 115, 232, 0.065), rgba(14, 165, 233, 0.02) 55%, transparent 100%),
            #fafbfe;
        }
        .cp-agent-scroll {
          flex: 1; min-height: 0; overflow-y: auto; padding: 28px 24px 20px;
          display: flex; flex-direction: column; align-items: center;
        }
        .cp-agent-col {
          width: 100%; max-width: 780px; display: flex; flex-direction: column; gap: 24px;
        }
        .cp-agent-hero {
          margin: auto 0; padding: 36px 0 24px; width: 100%; max-width: 780px;
          display: flex; flex-direction: column; gap: 28px;
        }
        .cp-hero-head { display: flex; flex-direction: column; gap: 12px; }
        .cp-hero-mark {
          width: 44px; height: 44px; border-radius: 14px; background: #ffffff;
          border: 1px solid #e2e8f0; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
          display: grid; place-items: center;
        }
        .cp-hero-mark svg { width: 24px; height: 24px; }
        .cp-hero-title {
          margin: 0; font-family: "Plus Jakarta Sans", "Inter", sans-serif;
          font-size: 31px; line-height: 1.18; font-weight: 600; letter-spacing: -0.028em; color: #0f172a;
        }
        .cp-hero-sub {
          margin: 0; font-size: 14px; line-height: 1.55; color: #64748b; max-width: 640px;
        }
        .cp-hero-sub strong { color: #334155; font-weight: 600; }
        .cp-hero-link {
          background: none; border: none; padding: 0; color: #1a73e8; font-weight: 600;
          font-size: 14px; cursor: pointer; text-decoration: none;
        }
        .cp-hero-link:hover { text-decoration: underline; }
        .cp-starter-grid {
          display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px;
        }
        .cp-starter-card {
          text-align: left; padding: 16px 18px; border-radius: 16px;
          background: #ffffff; border: 1px solid #e6ebf2;
          box-shadow: 0 2px 8px rgba(15, 23, 42, 0.03);
          cursor: pointer; display: flex; flex-direction: column; gap: 6px;
          transition: transform 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
        }
        .cp-starter-card:hover {
          transform: translateY(-2px); border-color: #cbd5e1;
          box-shadow: 0 10px 24px rgba(15, 23, 42, 0.07);
        }
        .cp-starter-title {
          font-family: "Plus Jakarta Sans", "Inter", sans-serif;
          font-size: 14px; font-weight: 600; color: #0f172a;
        }
        .cp-starter-desc { font-size: 12.5px; line-height: 1.45; color: #64748b; }

        /* Gemini Thread Messages */
        .cp-gem-user-row { display: flex; justify-content: flex-end; }
        .cp-gem-user-bubble {
          max-width: 78%; padding: 12px 18px; border-radius: 20px 20px 6px 20px;
          background: #eef4ff; color: #0f172a; font-size: 14.5px; line-height: 1.55;
          border: 1px solid #dce8ff;
        }
        .cp-gem-asst-row { display: flex; align-items: flex-start; gap: 14px; }
        .cp-gem-avatar {
          width: 28px; height: 28px; flex: 0 0 28px; margin-top: 2px;
          border-radius: 9px; background: #ffffff; border: 1px solid #e2e8f0;
          display: grid; place-items: center; box-shadow: 0 2px 6px rgba(15, 23, 42, 0.05);
        }
        .cp-gem-avatar svg { width: 17px; height: 17px; }
        .cp-gem-avatar.spinning svg { animation: cp-spin-soft 2.2s ease-in-out infinite; }
        @keyframes cp-spin-soft {
          0%, 100% { transform: rotate(0deg) scale(1); }
          50% { transform: rotate(90deg) scale(1.08); }
        }
        .cp-gem-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
        .cp-gem-prose { font-size: 14.5px; line-height: 1.65; color: #1e293b; }
        .cp-gem-activity { display: flex; flex-wrap: wrap; gap: 6px; }
        .cp-gem-step {
          font-size: 11.5px; font-weight: 500; padding: 3px 9px; border-radius: 999px;
          background: #ffffff; color: #334155; border: 1px solid #e2e8f0;
          display: inline-flex; align-items: center; gap: 5px;
        }
        .cp-gem-step.ok { color: #0f5132; background: #f2fbf7; border-color: #cbead9; }
        .cp-gem-step.err { color: #991b1b; background: #fef2f2; border-color: #fecaca; }

        /* Inline Canvas Ready Artifact Card */
        .cp-canvas-card {
          margin-top: 4px; padding: 14px 16px; border-radius: 16px;
          background: #ffffff; border: 1px solid #dce4ef;
          box-shadow: 0 4px 18px rgba(15, 23, 42, 0.05);
          display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
        }
        .cp-canvas-card-info { display: flex; align-items: center; gap: 12px; min-width: 0; }
        .cp-canvas-card-icon {
          width: 38px; height: 38px; border-radius: 10px; background: #eff6ff; color: #1a73e8;
          border: 1px solid #dbeafe; display: grid; place-items: center; font-size: 17px; flex: 0 0 38px;
        }
        .cp-canvas-card-title {
          font-family: "Plus Jakarta Sans", "Inter", sans-serif;
          font-size: 14px; font-weight: 600; color: #0f172a;
        }
        .cp-canvas-card-meta { font-size: 12px; color: #64748b; margin-top: 2px; }
        .cp-canvas-card-actions { display: flex; align-items: center; gap: 8px; }
        .cp-btn-gemini {
          height: 34px; padding: 0 14px; border-radius: 999px; border: none;
          background: #1a73e8; color: #ffffff; font-size: 12.5px; font-weight: 600;
          cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          transition: background 140ms ease, transform 120ms ease;
        }
        .cp-btn-gemini:hover { background: #1557b0; }

        /* Floating Gemini Pill Composer */
        .cp-agent-dock {
          padding: 8px 24px 22px; display: flex; flex-direction: column; align-items: center;
          background: linear-gradient(180deg, rgba(250, 251, 254, 0) 0%, #fafbfe 28%);
        }
        .cp-composer-pill {
          width: 100%; max-width: 780px; background: #ffffff;
          border: 1px solid #dbe2ee; border-radius: 24px;
          box-shadow: 0 8px 30px rgba(15, 23, 42, 0.06);
          padding: 12px 14px 10px 18px; display: flex; flex-direction: column; gap: 8px;
          transition: border-color 140ms ease, box-shadow 140ms ease;
        }
        .cp-composer-pill:focus-within {
          border-color: #93c5fd; box-shadow: 0 10px 34px rgba(26, 115, 232, 0.11);
        }
        #cp-agent-input {
          width: 100%; border: none; outline: none; resize: none; background: transparent;
          font-family: inherit; font-size: 15px; line-height: 1.5; color: #0f172a;
          min-height: 28px; max-height: 160px; padding: 2px 0;
        }
        #cp-agent-input::placeholder { color: #94a3b8; }
        .cp-composer-foot {
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
        }
        .cp-composer-tools { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .cp-pill-select {
          height: 30px; padding: 0 10px; border-radius: 999px; border: 1px solid #e2e8f0;
          background: #f8fafc; color: #334155; font-size: 12px; font-weight: 600; cursor: pointer;
        }
        .cp-pill-btn {
          height: 30px; padding: 0 11px; border-radius: 999px; border: 1px solid #e2e8f0;
          background: #ffffff; color: #334155; font-size: 12px; font-weight: 600; cursor: pointer;
          display: inline-flex; align-items: center; gap: 5px;
        }
        .cp-pill-btn:hover { background: #f8fafc; border-color: #cbd5e1; color: #0f172a; }
        .cp-send-circle {
          width: 36px; height: 36px; border-radius: 50%; border: none;
          background: #1a73e8; color: #ffffff; font-size: 16px; font-weight: 700;
          display: grid; place-items: center; cursor: pointer; flex: 0 0 36px;
          transition: background 140ms ease, transform 120ms ease;
        }
        .cp-send-circle:hover:not(:disabled) { background: #1557b0; transform: translateY(-1px); }
        .cp-send-circle:disabled { background: #e2e8f0; color: #94a3b8; cursor: not-allowed; }
        .cp-agent-footnote {
          margin-top: 8px; font-size: 11.5px; color: #94a3b8; text-align: center;
        }
        /* Multimodal Composer Attachments, Voice Recorder & Drop Zone */
        .cp-composer-pill.drag-over {
          border-color: #1a73e8; background: #f5f9ff;
          box-shadow: 0 0 0 3px rgba(26, 115, 232, 0.16);
        }
        .cp-att-strip {
          display: flex; flex-wrap: wrap; gap: 8px; padding-bottom: 4px;
        }
        .cp-att-thumb {
          position: relative; width: 56px; height: 56px; border-radius: 12px; overflow: hidden;
          border: 1px solid #dbe2ee; background: #f1f5f9; flex: 0 0 56px;
        }
        .cp-att-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .cp-att-chip {
          position: relative; display: inline-flex; align-items: center; gap: 7px;
          padding: 6px 28px 6px 10px; border-radius: 12px; background: #f1f5f9;
          border: 1px solid #dbe2ee; font-size: 12px; font-weight: 500; color: #0f172a;
          max-width: 240px;
        }
        .cp-att-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cp-att-rm {
          position: absolute; top: 3px; right: 3px; width: 18px; height: 18px; border-radius: 50%;
          border: none; background: rgba(15, 23, 42, 0.72); color: #fff; font-size: 11px;
          display: grid; place-items: center; cursor: pointer; line-height: 1;
        }
        .cp-att-rm:hover { background: #dc2626; }
        .cp-icon-circle {
          width: 34px; height: 34px; border-radius: 50%; border: 1px solid #e2e8f0;
          background: #ffffff; color: #334155; font-size: 15px; font-weight: 600;
          display: grid; place-items: center; cursor: pointer; flex: 0 0 34px;
          transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
        }
        .cp-icon-circle:hover:not(:disabled) { background: #f1f5f9; border-color: #cbd5e1; color: #0f172a; }
        .cp-icon-circle.active-voice { background: #eff6ff; border-color: #93c5fd; color: #1a73e8; }
        .cp-voice-bar {
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
          padding: 6px 8px; border-radius: 16px; background: #fef2f2; border: 1px solid #fecaca;
        }
        .cp-voice-left { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
        .cp-rec-dot {
          width: 10px; height: 10px; border-radius: 50%; background: #dc2626; flex: 0 0 10px;
          animation: cp-pulse-rec 1.1s ease-in-out infinite;
        }
        @keyframes cp-pulse-rec {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(0.82); }
        }
        .cp-voice-timer { font-size: 12.5px; font-weight: 700; color: #991b1b; font-variant-numeric: tabular-nums; }
        .cp-voice-cap {
          font-size: 12.5px; color: #7f1d1d; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .cp-msg-media { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
        .cp-msg-media img {
          max-width: 260px; max-height: 200px; border-radius: 12px; border: 1px solid rgba(15,23,42,0.08); display: block;
        }
        .cp-msg-media video {
          max-width: 300px; max-height: 200px; border-radius: 12px; background: #0f172a; display: block;
        }
        .cp-msg-media audio { height: 34px; max-width: 260px; }
        .cp-listen-btn {
          align-self: flex-start; border: none; background: transparent; color: #64748b;
          font-size: 11.5px; font-weight: 500; padding: 2px 6px; border-radius: 6px;
          cursor: pointer; display: inline-flex; align-items: center; gap: 4px;
        }
        .cp-listen-btn:hover { background: #f1f5f9; color: #0f172a; }
      </style>
      <div class="cp-shell">
        <header id="cp-topbar-slot" class="cp-topbar"></header>
        <section id="cp-agent-stage" class="cp-agent-stage" style="display:none;"></section>
        <div id="cp-canvas-stage" class="cp-main" style="display:none;">
          <aside id="cp-dock-top" class="cp-dock cp-dock-top" style="display:none;"></aside>
          <div class="cp-mid-row">
            <aside id="cp-dock-left" class="cp-dock cp-dock-left" style="display:none;"></aside>
            <section class="cp-canvas-col">
              <div id="cp-quickbar-slot" class="cp-quickbar"></div>
              <div id="cp-runtime-err-slot"></div>
              <div id="cp-canvas-subbar" class="cp-canvas-subbar" style="display:none;">
                <div id="cp-selection-slot"></div>
              </div>
              <div class="cp-frame-wrap">
                <div id="cp-empty-workspace-slot" style="display:none;height:100%;align-items:center;justify-content:center;padding:32px;background:#f8fafc;"></div>
                <iframe id="cp-live-frame" title="Live Data App"></iframe>
                <div id="cp-canvas-drop-shield"><div id="cp-drop-indicator"><span>Drop here</span></div></div>
              </div>
            </section>
            <aside id="cp-dock-right" class="cp-dock cp-dock-right" style="display:none;"></aside>
          </div>
          <aside id="cp-dock-bottom" class="cp-dock cp-dock-bottom" style="display:none;"></aside>
          <div id="cp-dock-zones" class="cp-dock-zones">
            <div class="cp-dock-zone cp-dz-left" data-drop-edge="left"><span>⇤ Dock Left</span></div>
            <div class="cp-dock-zone cp-dz-right" data-drop-edge="right"><span>Dock Right ⇥</span></div>
            <div class="cp-dock-zone cp-dz-top" data-drop-edge="top"><span>⤒ Dock Top</span></div>
            <div class="cp-dock-zone cp-dz-bottom" data-drop-edge="bottom"><span>⤓ Dock Bottom</span></div>
          </div>
        </div>
        <div id="cp-float-layer"></div>
        <div id="cp-modal-slot"></div>
        <div id="cp-toast-slot"></div>
      </div>
    `;
  }

  render() {
    this._mountShellOnce();
    const app = this.state.currentApp;
    const isGrid = app?.layoutMode === 'grid';
    const isAgentView = this.state.workspaceView === 'agent';
    const dashId = app?.sourceDashboardId || '';
    const models = this.state.status?.models || [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Fast Coding)' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deep Reasoning)' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Fast Agent)' },
      { id: 'gemini-helium', label: 'Gemini Helium (Ultra-Fast)' },
    ];

    const draftCanvasInput = this.querySelector('#cp-chat-input')?.value || '';
    const draftAgentInput = this.querySelector('#cp-agent-input')?.value || '';
    const activeSkillCount =
      (this.state.builtInSkills?.length || 2) +
      (this.state.userSkills || []).filter((s) => s.enabled).length;

    const topbar = this.querySelector('#cp-topbar-slot');
    if (topbar) {
      const oauthBadge =
        this.state.authMode === 'oauth' && this.state.lookerOAuthUser
          ? `<button id="cp-looker-signout-btn" class="cp-btn" title="Signed in to Looker via OAuth 2.0 PKCE (${esc(
              this.state.lookerOAuthUser.email || this.state.lookerOAuthUser.display_name || ''
            )}) — click to sign out" style="gap:6px;">
               <span style="width:7px;height:7px;border-radius:999px;background:#10b981;display:inline-block;"></span>
               <span>${esc(this.state.lookerOAuthUser.display_name || 'Looker User')}</span>
               <span style="color:#64748b;font-weight:500;">· Sign out</span>
             </button>`
          : this.state.authMode === 'api3_local'
            ? `<button id="cp-looker-signin-top" class="cp-btn" title="Sign in to run queries & publish as yourself">Sign in</button>`
            : '';

      const agentEdgeTop = this._panelDockOf('agent');
      const agentOpenTop = agentEdgeTop === 'float' || !Boolean(this.state.edgeCollapsed?.[agentEdgeTop]);
      const panelToggleSvg = this._panelToggleSvg(agentEdgeTop === 'float' ? 'right' : agentEdgeTop, agentOpenTop);
      const hideWorkspaceChrome = this.state.booting || this.state.iapAuthRequired || this.state.lookerAuthRequired;

      topbar.innerHTML = `
        <div class="cp-group">
          <div class="cp-brand">
            <div class="cp-logo" style="background:#ffffff;border:1px solid #e2e8f0;box-shadow:0 1px 3px rgba(15,23,42,0.06);">
              <span class="cp-logo-svg">${GEMINI_SPARKLE_SVG}</span>
            </div>
            <span>Data App Copilot</span>
          </div>
          ${
            hideWorkspaceChrome
              ? ''
              : `
                <div class="cp-mode-switch" role="tablist" aria-label="Workspace mode">
                  <button id="cp-view-agent" class="cp-mode-pill ${isAgentView ? 'active agent-active' : ''}" title="Full-screen Gemini conversational mode">✦ Agent</button>
                  <button id="cp-view-canvas" class="cp-mode-pill ${!isAgentView ? 'active' : ''}" title="Interactive WYSIWYG canvas + side copilot">⊞ Canvas</button>
                </div>
                <select id="cp-app-picker" class="cp-select" title="Active Looker Data App">
                  ${
                    this.state.apps.length
                      ? this.state.apps
                          .map(
                            (a) =>
                              `<option value="${esc(a.slug)}" ${a.slug === this.state.currentSlug ? 'selected' : ''}>${esc(
                                a.title
                              )}${a.dashboardId ? ` (#${a.dashboardId})` : ''}</option>`
                          )
                          .join('')
                      : `<option value="">New Workspace (no apps yet)</option>`
                  }
                </select>
                <button id="cp-new-app-btn" class="cp-btn cp-btn-primary" title="Start a brand-new blank Grid Canvas Data App">+ New</button>
                <button id="cp-import-btn" class="cp-btn">Import</button>
              `
          }
        </div>

        <div class="cp-group">
          ${
            hideWorkspaceChrome
              ? ''
              : isAgentView
                ? `
                  ${oauthBadge}
                  <button id="cp-top-skills-btn" class="cp-btn" title="View or paste Markdown skills">⚙ Skills (${activeSkillCount})</button>
                  <button id="cp-github-btn" class="cp-btn" title="Audit & export to GitHub" ${!app ? 'disabled' : ''}>⇪ GitHub</button>
                  <button id="cp-open-canvas-top" class="cp-btn cp-btn-gemini" style="height:32px;border-radius:8px;" ${!app ? 'disabled' : ''}>Open Canvas →</button>
                `
                : `
                  <button id="cp-undo-btn" class="cp-btn" ${app?.undoCount ? '' : 'disabled'} title="Undo (Cmd/Ctrl+Z)">↶</button>
                  <button id="cp-redo-btn" class="cp-btn" ${app?.redoCount ? '' : 'disabled'} title="Redo (Cmd/Ctrl+Shift+Z)">↷</button>
                  <button id="cp-github-btn" class="cp-btn" title="Audit & export to GitHub" ${!app ? 'disabled' : ''}>⇪ GitHub</button>
                  ${oauthBadge}
                  <button id="cp-repub-btn" class="cp-btn cp-btn-emerald" ${!app ? 'disabled' : ''}>
                    ${dashId ? `↑ Publish #${esc(dashId)}` : '↑ Publish'}
                  </button>
                  <button id="cp-toggle-agent-panel" class="cp-btn ${agentOpenTop ? 'cp-btn-active' : ''}" style="width:32px;padding:0;justify-content:center;" title="${
                    agentOpenTop ? 'Hide side panel' : 'Open side panel'
                  }" aria-label="Toggle side panel">${panelToggleSvg}</button>
                `
          }
        </div>
      `;
    }

    const agentStage = this.querySelector('#cp-agent-stage');
    const canvasStage = this.querySelector('#cp-canvas-stage');
    if (this.state.booting) {
      if (agentStage) {
        agentStage.style.display = 'flex';
        agentStage.innerHTML = `
          <div style="margin:auto;display:flex;flex-direction:column;align-items:center;gap:12px;color:#64748b;font-size:13px;">
            <div class="cp-hero-mark">${GEMINI_SPARKLE_SVG}</div>
            <span>Loading…</span>
          </div>
        `;
      }
      if (canvasStage) canvasStage.style.display = 'none';
      return;
    }

    if (this.state.iapAuthRequired) {
      const isOAuth2Mode = this.sdk.iapAuthMode === 'oauth2';
      if (agentStage) {
        agentStage.style.display = 'flex';
        agentStage.innerHTML = `
          <div style="margin:auto;max-width:360px;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;padding:34px 30px;text-align:center;box-shadow:0 12px 36px rgba(15,23,42,0.08);display:flex;flex-direction:column;gap:14px;align-items:center;">
            <div class="cp-hero-mark">${GEMINI_SPARKLE_SVG}</div>
            <h2 style="margin:0;font-size:20px;color:#0f172a;">Sign in</h2>
            <p style="margin:0;font-size:13.5px;line-height:1.5;color:#64748b;">
              Sign in to connect Data App Copilot.
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:4px;">
              <button id="cp-iap-signin-btn" class="cp-btn cp-btn-primary" style="height:40px;padding:0 28px;font-size:13.5px;">Sign in</button>
              ${!isOAuth2Mode ? `<button id="cp-iap-retry-btn" class="cp-btn" style="height:40px;padding:0 14px;">↻ Retry</button>` : ''}
            </div>
            <button id="cp-iap-standalone-btn" class="cp-hero-link" style="font-size:12px;margin-top:2px;">Open standalone ↗</button>
          </div>
        `;
      }
      if (canvasStage) canvasStage.style.display = 'none';
      this.bindEvents();
      return;
    }

    if (this.state.lookerAuthRequired) {
      const isExt = this.sdk.mode === 'looker-extension';
      if (agentStage) {
        agentStage.style.display = 'flex';
        agentStage.innerHTML = `
          <div style="margin:auto;max-width:360px;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;padding:34px 30px;text-align:center;box-shadow:0 12px 36px rgba(15,23,42,0.08);display:flex;flex-direction:column;gap:14px;align-items:center;">
            <div class="cp-hero-mark">${GEMINI_SPARKLE_SVG}</div>
            <h2 style="margin:0;font-size:20px;color:#0f172a;">Sign in</h2>
            <p style="margin:0;font-size:13.5px;line-height:1.5;color:#64748b;">
              Sign in to start building Data Apps.
            </p>
            <div style="display:flex;gap:10px;justify-content:center;margin-top:4px;">
              <button id="cp-looker-oauth-btn" class="cp-btn cp-btn-primary" style="height:40px;padding:0 28px;font-size:13.5px;">Sign in</button>
            </div>
            ${!isExt ? `<button id="cp-looker-oauth-sametab" class="cp-hero-link" style="font-size:12px;">Sign in in this tab →</button>` : ''}
          </div>
        `;
      }
      if (canvasStage) canvasStage.style.display = 'none';
      this.bindEvents();
      return;
    }

    if (agentStage) agentStage.style.display = isAgentView ? 'flex' : 'none';
    if (canvasStage) canvasStage.style.display = isAgentView ? 'none' : 'flex';

    if (isAgentView && agentStage) {
      agentStage.innerHTML = this.renderAgentOnlyStage(models, activeSkillCount);
      if (draftAgentInput) {
        const aInp = agentStage.querySelector('#cp-agent-input');
        if (aInp) aInp.value = draftAgentInput;
      }
    }

    if (!isAgentView) {
      const errSlot = this.querySelector('#cp-runtime-err-slot');
      if (errSlot) {
        errSlot.innerHTML = this.state.runtimeError
          ? `<div style="background:#fef2f2;border-bottom:1px solid #fecaca;color:#991b1b;padding:8px 14px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;">
              <span><strong>Runtime error in app:</strong> ${esc(this.state.runtimeError)}</span>
              <div style="display:flex;gap:6px;">
                <button id="cp-err-undo" class="cp-mini-btn">↶ Undo</button>
                <button id="cp-err-fix" class="cp-mini-btn cp-mini-indigo">✦ Ask Gemini to Fix</button>
                <button id="cp-err-dismiss" class="cp-mini-btn">×</button>
              </div>
            </div>`
          : '';
      }

      // Only reload the persistent iframe when visible AND slug or frameVersion actually changed!
      const iframe = this.querySelector('#cp-live-frame');
      const emptySlot = this.querySelector('#cp-empty-workspace-slot');
      const desiredKey = this.state.currentSlug ? `${this.state.currentSlug}:${this.state.frameVersion}` : '';
      if (!desiredKey) {
        if (iframe) iframe.style.display = 'none';
        if (emptySlot) {
          emptySlot.style.display = 'flex';
          emptySlot.innerHTML = `
            <div style="max-width:460px;text-align:center;background:#ffffff;border:1px solid #e2e8f0;border-radius:20px;padding:32px 28px;box-shadow:0 8px 30px rgba(15,23,42,0.05);">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1a73e8;margin-bottom:8px;">Looker Data App Canvas</div>
              <h2 style="margin:0 0 8px;font-size:20px;color:#0f172a;">Start a brand-new Data App</h2>
              <p style="margin:0 0 20px;font-size:13px;line-height:1.55;color:#64748b;">
                Open a blank draggable 96-column grid canvas, choose any LookML model, and build charts, KPIs, and custom visuals tile by tile.
              </p>
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
                <button id="cp-empty-new-btn" class="cp-btn cp-btn-primary" style="height:36px;padding:0 16px;">+ New Blank Canvas</button>
                <button id="cp-empty-import-btn" class="cp-btn" style="height:36px;padding:0 16px;">+ Import Data App</button>
              </div>
            </div>
          `;
        }
      } else {
        if (emptySlot) emptySlot.style.display = 'none';
        if (iframe) iframe.style.display = 'block';
        if (iframe && desiredKey !== this._mountedFrameKey) {
          this._mountedFrameKey = desiredKey;
          if (this.sdk.mode === 'looker-extension') {
            this._mountSrcdocPreview(iframe, this.state.currentSlug, desiredKey);
          } else {
            iframe.removeAttribute('srcdoc');
            iframe.src = this.sdk.getPreviewFrameUrl(this.state.currentSlug, {
              editMode: this.state.editMode,
              allowOverlap: this.state.allowOverlap,
              frameVersion: this.state.frameVersion,
            });
          }
        }
      }

      // Render clean Canvas Quick-Tools Ribbon (Edit/Interact, Grid Snap/Overlap)
      const quickbar = this.querySelector('#cp-quickbar-slot');
      if (quickbar) {
        quickbar.innerHTML = `
          <div class="cp-qb-left">
            <div class="cp-qb-seg" title="Switch between visual canvas editing and live chart interaction">
              <button id="cp-qb-edit" class="cp-qb-pill ${this.state.editMode ? 'active' : ''}">✎ Edit</button>
              <button id="cp-qb-interact" class="cp-qb-pill ${!this.state.editMode ? 'active' : ''}">▶ Interact</button>
            </div>
            <span class="cp-qb-sep"></span>
            ${
              isGrid
                ? `<div class="cp-qb-seg" title="Snap shifts tiles cleanly; Overlap lets tiles stack freely">
                     <button id="cp-snap-mode-btn" class="cp-qb-pill ${!this.state.allowOverlap ? 'active' : ''}">⊞ Snap</button>
                     <button id="cp-overlap-mode-btn" class="cp-qb-pill ${this.state.allowOverlap ? 'active-overlap' : ''}">❏ Overlap</button>
                   </div>`
                : `<span class="cp-pill">✦ High-Fidelity</span>
                   <button id="cp-convert-grid-btn" class="cp-qb-btn active" ${
                     this.state.converting || !app ? 'disabled' : ''
                   }>${this.state.converting ? 'Converting…' : '⊞ Convert to Grid'}</button>`
            }
          </div>
          <div class="cp-qb-right">
            ${dashId ? `<span class="cp-pill">Looker #${esc(dashId)}</span>` : ''}
          </div>
        `;
      }

      const floatLayer = this.querySelector('#cp-float-layer');
      const undockedMap = this.state.undockedTabs || {};
      const allEdges = ['left', 'right', 'top', 'bottom'];

      // Snapshot scroll positions across ALL 4 docks + floating windows BEFORE re-render so clicking never jumps to top!
      const scrollSels = ['.cp-data-pane', '.cp-chat-feed', '.cp-tpl-list', '.cp-queries-list', '.cp-preview-scroll', '#cp-measures-list', '#cp-dims-list', '.cp-picker-list'];
      const captureScrolls = (container) => {
        const map = {};
        if (!container) return map;
        for (const sel of scrollSels) {
          const el = container.querySelector(sel);
          if (el) map[sel] = { top: el.scrollTop, left: el.scrollLeft };
        }
        return map;
      };
      const restoreScrolls = (container, map) => {
        if (!container || !map) return;
        for (const [sel, pos] of Object.entries(map)) {
          const el = container.querySelector(sel);
          if (el) {
            el.scrollTop = pos.top;
            el.scrollLeft = pos.left;
          }
        }
      };
      const dockScrolls = {};
      const prevDockTab = {};
      for (const edge of allEdges) {
        const el = this.querySelector(`#cp-dock-${edge}`);
        if (el) {
          dockScrolls[edge] = captureScrolls(el);
          prevDockTab[edge] = el.dataset.activeTab || '';
        }
      }
      const floatScrolls = {};
      if (floatLayer) {
        floatLayer.querySelectorAll('.cp-float-win[data-float-tab]').forEach((winEl) => {
          floatScrolls[winEl.dataset.floatTab] = captureScrolls(winEl);
        });
      }

      for (const edge of allEdges) {
        const dockEl = this.querySelector(`#cp-dock-${edge}`);
        if (!dockEl) continue;
        const edgeTabs = this._tabsOnEdge(edge);
        if (edgeTabs.length === 0) {
          dockEl.style.display = 'none';
          dockEl.classList.remove('collapsed');
          dockEl.innerHTML = '';
          dockEl.dataset.activeTab = '';
          continue;
        }
        dockEl.style.display = 'flex';
        const isCollapsed = Boolean(this.state.edgeCollapsed?.[edge]);
        dockEl.classList.toggle('collapsed', isCollapsed);

        let actTab = this.state.activeEdgeTab?.[edge];
        if (!edgeTabs.includes(actTab)) {
          actTab = edgeTabs[0];
          this.state.activeEdgeTab[edge] = actTab;
        }

        if (isCollapsed) {
          dockEl.style.flexBasis = '';
          dockEl.dataset.activeTab = '';
          dockEl.innerHTML = `
            <button class="cp-rail-btn rail-primary" data-expand-edge="${edge}" title="Show ${edge} panel" aria-label="Show ${edge} panel">${this._panelToggleSvg(
              edge,
              false
            )}</button>
            ${edgeTabs
              .map((tid) => {
                const m = this._tabMeta(tid);
                return `<button class="cp-rail-btn" data-expand-edge="${edge}" data-expand-tab="${tid}" title="Open ${esc(m.label)}">${m.icon}</button>`;
              })
              .join('')}
          `;
          continue;
        }

        const sz = this.state.dockSizes?.[edge];
        if (sz) dockEl.style.flexBasis = `${sz}px`;

        const activeMeta = this._tabMeta(actTab);
        const isHorizEdge = edge === 'top' || edge === 'bottom';
        dockEl.dataset.activeTab = actTab;
        dockEl.innerHTML = `
          <div class="cp-dock-resizer cp-dock-resizer-${edge}" data-resize-edge="${edge}" title="Drag to resize panel"></div>
          ${
            edgeTabs.length > 1
              ? `<div class="cp-tabs">
                  ${edgeTabs
                    .map((tid) => {
                      const m = this._tabMeta(tid);
                      const isAct = actTab === tid;
                      const selDot = tid === 'format' && this.state.selectedTile ? ' •' : '';
                      const shortLbl =
                        m.id === 'templates'
                          ? `Tpl (${(this.state.appTemplates || []).length + this.state.templates.length})`
                          : m.id === 'queries'
                            ? `Queries${(this.state.currentApp?.queries || []).length ? ` (${this.state.currentApp.queries.length})` : ''}`
                            : m.label;
                      return `<button class="cp-tab ${isAct ? 'active' : ''}" data-tab="${tid}" data-tab-edge="${edge}" title="Open ${esc(m.label)}">${
                        m.icon
                      } ${shortLbl}${selDot}</button>`;
                    })
                    .join('')}
                </div>`
              : ''
          }
          <div class="cp-pane-bar ${isHorizEdge ? 'cp-pane-bar-horiz' : ''}" data-dock-drag="${actTab}" title="Drag to redock on any side of the canvas or float">
            ${
              isHorizEdge
                ? `${this._renderDockControls(actTab, edge)}<span class="cp-pane-bar-title">⋮⋮ ${activeMeta.icon} ${esc(activeMeta.label)}</span>`
                : `<span class="cp-pane-bar-title">⋮⋮ ${activeMeta.icon} ${esc(activeMeta.label)}</span>${this._renderDockControls(actTab, edge)}`
            }
          </div>
          ${this._renderTabBody(actTab, models, isGrid, dashId)}
        `;
        if (prevDockTab[edge] === actTab) {
          restoreScrolls(dockEl, dockScrolls[edge]);
        }
      }

      if (floatLayer) {
        const floatIds = Object.keys(undockedMap);
        floatLayer.innerHTML = floatIds
          .map((tid) => {
            const w = undockedMap[tid];
            const m = this._tabMeta(tid);
            return `
              <div class="cp-float-win" data-float-tab="${tid}" style="left:${w.x}px;top:${w.y}px;width:${w.w}px;height:${w.h}px;z-index:${w.z};">
                <div class="cp-float-head" data-float-drag="${tid}" title="Drag onto Left, Right, Top, or Bottom edge of the canvas to dock">
                  <span class="cp-float-title">⋮⋮ ${m.icon} ${esc(m.label)}</span>
                  ${this._renderDockControls(tid, 'float')}
                </div>
                <div class="cp-float-body">
                  ${this._renderTabBody(tid, models, isGrid, dashId)}
                </div>
              </div>
            `;
          })
          .join('');
        floatLayer.querySelectorAll('.cp-float-win[data-float-tab]').forEach((winEl) => {
          const tid = winEl.dataset.floatTab;
          if (floatScrolls[tid]) restoreScrolls(winEl, floatScrolls[tid]);
          else {
            for (const edge of allEdges) {
              if (prevDockTab[edge] === tid && dockScrolls[edge]) {
                restoreScrolls(winEl, dockScrolls[edge]);
                break;
              }
            }
          }
        });
      }

      if (draftCanvasInput) {
        const inp = this.querySelector('#cp-chat-input');
        if (inp) inp.value = draftCanvasInput;
      }
    } else {
      const floatLayer = this.querySelector('#cp-float-layer');
      if (floatLayer) floatLayer.innerHTML = '';
    }

    const modalSlot = this.querySelector('#cp-modal-slot');
    if (modalSlot) modalSlot.innerHTML = this.renderModal();

    const toastSlot = this.querySelector('#cp-toast-slot');
    if (toastSlot) {
      toastSlot.innerHTML = this.state.toast
        ? `<div class="cp-toast ${esc(this.state.toast.tone)}">${esc(this.state.toast.text)}</div>`
        : '';
    }

    this.bindEvents();
    if (!isAgentView) {
      this.renderSelectionBar();
      this.renderContextChip();
    }
  }

  renderAgentOnlyStage(models, activeSkillCount) {
    const app = this.state.currentApp;
    const appTitle = app?.title || 'your active Data App';
    const hostLabel = (this.state.status?.instanceUrl || '').replace(/^https?:\/\//, '') || 'Looker';
    const tkVer = this.state.status?.toolkitVersion || '1.3.0';
    const convo = this.state.messages.filter((m) => !m.isWelcome);
    const hasConvo = convo.length > 0;
    const firstTpl = this.state.templates?.[0];

    const starters = [
      {
        title: 'Build a new Data App from Looker',
        desc: 'Explore your LookML models behind the scenes and craft a verified, canvas-ready Data App.',
        prompt:
          'Explore my available Looker models and explores, pick a high-signal business explore, and build a crisp new executive Data App using a draggable grid layout.',
      },
      {
        title: `Upgrade "${appTitle}"`,
        desc: 'Inspect the current layout and metrics, then refine visual hierarchy, KPIs, and clarity.',
        prompt: `Inspect "${appTitle}" and upgrade its executive visual polish, KPIs, and layout clarity while keeping all LookML queries verified.`,
      },
      {
        title: 'Discover & add LookML metrics',
        desc: 'Query your LookML schema and add a fresh trend or breakdown tile directly to this app.',
        prompt:
          'Explore the LookML fields available for this Data App and add a high-signal breakdown or trend chart that complements the existing metrics.',
      },
      firstTpl
        ? {
            title: `Wire "${firstTpl.name}" template`,
            desc: 'Insert your saved custom visual and automatically rebind it to this app’s Looker fields.',
            prompt: `Insert my saved personal template "${firstTpl.name}" (id: ${firstTpl.id}) into this Data App and adapt its LookML fields to match this app's model and explore.`,
          }
        : {
            title: 'Convert to a flexible Canvas Grid',
            desc: 'Turn the current app into a freeform grid so you can drag, overlap, and customize every tile.',
            prompt: 'Convert this Data App into a draggable 96-column grid while preserving all tabs and visuals.',
          },
    ];

    return `
      <div id="cp-agent-feed" class="cp-agent-scroll">
        ${
          !hasConvo
            ? `
              <div class="cp-agent-hero">
                <div class="cp-hero-head">
                  <div class="cp-hero-mark">${GEMINI_SPARKLE_SVG}</div>
                  <h1 class="cp-hero-title">What would you like to build with your Looker data?</h1>
                  <p class="cp-hero-sub">
                    Connected to <strong>${esc(hostLabel)}</strong> with Looker Data Apps <strong>v${esc(tkVer)}</strong> rules &amp; ${activeSkillCount} active skills.
                    Working on <strong>${esc(appTitle)}</strong> —
                    <button id="cp-hero-open-canvas" class="cp-hero-link">open directly on Canvas →</button>
                  </p>
                </div>
                <div class="cp-starter-grid">
                  ${starters
                    .map(
                      (s) => `
                        <button class="cp-starter-card" data-prompt="${esc(s.prompt)}">
                          <span class="cp-starter-title">${esc(s.title)}</span>
                          <span class="cp-starter-desc">${esc(s.desc)}</span>
                        </button>
                      `
                    )
                    .join('')}
                </div>
                ${
                  (this.state.appTemplates || []).length
                    ? `<div class="cp-hero-tpl-strip">
                         <div style="display:flex;align-items:center;justify-content:space-between;">
                           <span class="cp-sec-label">Or start from a Template Library design (apply to any LookML model)</span>
                           <button id="cp-hero-browse-tpls" class="cp-hero-link" style="font-size:11.5px;">Browse all (${this.state.appTemplates.length}) →</button>
                         </div>
                         <div class="cp-hero-tpl-grid">
                           ${this.state.appTemplates
                             .slice(0, 3)
                             .map(
                               (t) => `
                                 <button class="cp-hero-tpl-tile cp-use-app-tpl" data-app-tpl-id="${esc(t.id)}" title="Use ${esc(t.name)} with your LookML data">
                                   <img src="${esc(t.thumbnailDataUrl || '')}" alt="${esc(t.name)}" />
                                   <div class="cp-hero-tpl-info">
                                     <span style="font-size:11.5px;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(t.name)}</span>
                                     <span style="font-size:10.5px;color:#64748b;">${t.source === 'looker' ? 'Looker Starter' : 'Team Template'} · Use Template →</span>
                                   </div>
                                 </button>
                               `
                             )
                             .join('')}
                         </div>
                       </div>`
                    : ''
                }
              </div>
            `
            : `
              <div class="cp-agent-col">
                ${convo
                  .map((m) => {
                    const globalIdx = this.state.messages.indexOf(m);
                    if (m.role === 'user') {
                      const atts = m.attachments || [];
                      return `
                        <div class="cp-gem-user-row">
                          <div class="cp-gem-user-bubble">
                            ${
                              atts.length
                                ? `<div class="cp-msg-media">
                                     ${atts
                                       .map((a) => {
                                         if (a.kind === 'image' && a.dataUrl) {
                                           return `<img src="${esc(a.dataUrl)}" alt="${esc(a.name)}" />`;
                                         }
                                         if (a.kind === 'video' && a.dataUrl) {
                                           return `<video src="${esc(a.dataUrl)}" controls playsinline></video>`;
                                         }
                                         if (a.kind === 'audio' && a.dataUrl) {
                                           return `<div style="display:flex;flex-direction:column;gap:4px;">
                                             <audio src="${esc(a.dataUrl)}" controls></audio>
                                             ${
                                               a.caption
                                                 ? `<span style="font-size:11.5px;color:#475569;font-style:italic;">"${esc(
                                                     a.caption
                                                   )}"</span>`
                                                 : ''
                                             }
                                           </div>`;
                                         }
                                         return `<span class="cp-gem-step">📄 ${esc(a.name)}</span>`;
                                       })
                                       .join('')}
                                   </div>`
                                : ''
                            }
                            ${m.text ? `<div>${renderMarkdownLite(m.text)}</div>` : ''}
                          </div>
                        </div>
                      `;
                    }
                    const snap = m.appSnapshot;
                    return `
                      <div class="cp-gem-asst-row">
                        <div class="cp-gem-avatar">${GEMINI_SPARKLE_SVG}</div>
                        <div class="cp-gem-body">
                          ${
                            m.toolEvents?.length
                              ? `<div class="cp-gem-activity">
                                   ${m.toolEvents
                                     .map(
                                       (ev) =>
                                         `<span class="cp-gem-step ${ev.ok ? 'ok' : 'err'}">${ev.ok ? '✓' : '✕'} ${esc(
                                           ev.label || ev.tool
                                         )}</span>`
                                     )
                                     .join('')}
                                 </div>`
                              : ''
                          }
                          <div class="cp-gem-prose">${renderMarkdownLite(m.text)}</div>
                          <button class="cp-listen-btn cp-speak-msg" data-msg-idx="${globalIdx}" title="Read reply aloud">${SPEAKER_ICON_SVG} Listen</button>
                          ${
                            snap
                              ? `<div class="cp-canvas-card">
                                   <div class="cp-canvas-card-info">
                                     <div class="cp-canvas-card-icon">⊞</div>
                                     <div>
                                       <div class="cp-canvas-card-title">${esc(snap.title)}</div>
                                       <div class="cp-canvas-card-meta">
                                         ${snap.isNewApp ? 'New Data App created' : 'Updated live'} ·
                                         ${snap.layoutMode === 'grid' ? 'Grid Canvas' : 'High-Fidelity'} ·
                                         ${snap.tileCount} tile${snap.tileCount === 1 ? '' : 's'}
                                       </div>
                                     </div>
                                   </div>
                                   <div class="cp-canvas-card-actions">
                                     <button class="cp-btn-gemini cp-agent-open-canvas" data-slug="${esc(snap.slug)}">Open on Canvas →</button>
                                     <button class="cp-btn cp-btn-emerald cp-agent-publish-btn">↑ Publish</button>
                                   </div>
                                 </div>`
                              : ''
                          }
                          ${
                            m.githubProposal
                              ? `<div class="cp-canvas-card" style="background:#f8fafc;border-color:#cbd5e1;">
                                   <div>
                                     <div class="cp-canvas-card-title">⇪ Ready to Export "${esc(m.githubProposal.title)}" to GitHub</div>
                                     <div class="cp-canvas-card-meta">${esc(m.githubProposal.summary)} · ${
                                       m.githubProposal.safeToExport ? '✓ No secrets found' : '⚠ Blockers found'
                                     }</div>
                                   </div>
                                   <button class="cp-btn cp-btn-primary cp-open-gh-modal">Review PNGs &amp; Export</button>
                                 </div>`
                              : ''
                          }
                          ${
                            m.republishProposal
                              ? `<div class="cp-canvas-card" style="background:#f5f8ff;border-color:#c7d2fe;">
                                   <div>
                                     <div class="cp-canvas-card-title">Ready to Publish ${
                                       m.republishProposal.dashboardId
                                         ? `→ Looker Data App #${esc(m.republishProposal.dashboardId)}`
                                         : 'as New Data App'
                                     }</div>
                                     <div class="cp-canvas-card-meta">${esc(m.republishProposal.summary)}</div>
                                   </div>
                                   <button class="cp-btn cp-btn-emerald cp-open-proposal" data-msg-idx="${globalIdx}">Review &amp; Confirm</button>
                                 </div>`
                              : ''
                          }
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
                ${
                  this.state.chatBusy
                    ? (() => {
                        const prog = this.state.chatProgress || {};
                        const liveEvents = Array.isArray(prog.toolEvents) ? prog.toolEvents : [];
                        const statusTxt = prog.statusText || 'Exploring your Looker data & applying Data Apps rules…';
                        return `<div class="cp-gem-asst-row">
                         <div class="cp-gem-avatar spinning">${GEMINI_SPARKLE_SVG}</div>
                         <div class="cp-gem-body">
                           ${
                             liveEvents.length
                               ? `<div class="cp-gem-activity">
                                    ${liveEvents
                                      .map(
                                        (ev) =>
                                          `<span class="cp-gem-step ${ev.ok ? 'ok' : 'err'}">${ev.ok ? '✓' : '✕'} ${esc(
                                            ev.label || ev.tool
                                          )}</span>`
                                      )
                                      .join('')}
                                  </div>`
                               : ''
                           }
                           <div class="cp-gem-prose" style="color:#64748b;">${esc(statusTxt)}</div>
                         </div>
                       </div>`;
                      })()
                    : ''
                }
              </div>
            `
        }
      </div>

      <div class="cp-agent-dock">
        <div id="cp-agent-composer-pill" class="cp-composer-pill ${this.state.isDragOverAgent ? 'drag-over' : ''}">
          <input id="cp-agent-file-input" type="file" multiple accept="image/*,video/*,audio/*,.pdf" style="display:none;" />
          ${
            this.state.pendingAttachments.length
              ? `<div class="cp-att-strip">
                   ${this.state.pendingAttachments
                     .map((a) => {
                       if (a.kind === 'image') {
                         return `<div class="cp-att-thumb" title="${esc(a.name)}">
                           <img src="${esc(a.dataUrl)}" alt="${esc(a.name)}" />
                           <button class="cp-att-rm" data-rm-att="${esc(a.id)}" title="Remove">×</button>
                         </div>`;
                       }
                       const icon = a.kind === 'video' ? '🎬' : a.kind === 'audio' ? '🎙' : '📄';
                       const sz = a.durationSec
                         ? this.formatDuration(a.durationSec)
                         : this.formatFileSize(a.sizeBytes);
                       return `<div class="cp-att-chip" title="${esc(a.name)}">
                         <span>${icon} ${esc(a.name)}${sz ? ` · ${sz}` : ''}</span>
                         <button class="cp-att-rm" data-rm-att="${esc(a.id)}" title="Remove">×</button>
                       </div>`;
                     })
                     .join('')}
                 </div>`
              : ''
          }
          ${
            this.state.voice.recording
              ? `<div class="cp-voice-bar">
                   <div class="cp-voice-left">
                     <span class="cp-rec-dot"></span>
                     <span id="cp-voice-timer" class="cp-voice-timer">${this.formatDuration(
                       this.state.voice.elapsedSec
                     )}</span>
                     <span id="cp-voice-live-cap" class="cp-voice-cap">${esc(
                       this.state.voice.liveTranscript || 'Listening… speak your Data App request'
                     )}</span>
                   </div>
                   <div style="display:flex;align-items:center;gap:6px;">
                     <button id="cp-voice-cancel" class="cp-pill-btn">Cancel</button>
                     <button id="cp-voice-attach" class="cp-pill-btn">Attach</button>
                     <button id="cp-voice-send" class="cp-btn-gemini" style="height:30px;padding:0 12px;">Stop &amp; Send ↑</button>
                   </div>
                 </div>`
              : `<textarea
                   id="cp-agent-input"
                   rows="1"
                   placeholder="${
                     this.state.isDragOverAgent
                       ? 'Drop photos, videos, or audio here for Gemini…'
                       : `Ask Gemini, drop a screenshot or video, or click the mic to speak about ${esc(appTitle)}…`
                   }"
                 ></textarea>`
          }
          <div class="cp-composer-foot">
            <div class="cp-composer-tools">
              <button id="cp-agent-attach-btn" class="cp-icon-circle" title="Upload photo, video, audio, or PDF (or drag &amp; drop / paste screenshot)" ${
                this.state.chatBusy ? 'disabled' : ''
              }>+</button>
              <select id="cp-agent-model-picker" class="cp-pill-select" title="Vertex AI Gemini model">
                ${models
                  .map(
                    (m) =>
                      `<option value="${esc(m.id)}" ${m.id === this.state.selectedModel ? 'selected' : ''}>${esc(
                        m.label
                      )}</option>`
                  )
                  .join('')}
              </select>
              <button id="cp-agent-skills-btn" class="cp-pill-btn">⚙ Skills (${activeSkillCount})</button>
              <button id="cp-agent-canvas-btn" class="cp-pill-btn" ${!app ? 'disabled' : ''}>⊞ Work on Canvas</button>
              ${
                hasConvo
                  ? `<button id="cp-agent-new-chat" class="cp-pill-btn" title="Clear conversation">↺ New chat</button>`
                  : ''
              }
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <button id="cp-voice-speak-toggle" class="cp-icon-circle ${
                this.state.voice.speakReplies ? 'active-voice' : ''
              }" title="${
                this.state.voice.speakReplies ? 'Voice replies ON (click to mute)' : 'Read Gemini replies aloud'
              }">${SPEAKER_ICON_SVG}</button>
              <button id="cp-voice-rec-btn" class="cp-icon-circle ${
                this.state.voice.recording ? 'active-voice' : ''
              }" title="Speak to Gemini (native Vertex AI voice input)" ${
                this.state.chatBusy || this.state.voice.recording ? 'disabled' : ''
              }>${MIC_ICON_SVG}</button>
              <button id="cp-agent-send-btn" class="cp-send-circle" title="Send message" ${
                this.state.chatBusy || this.state.voice.recording ? 'disabled' : ''
              }>↑</button>
            </div>
          </div>
        </div>
        <div class="cp-agent-footnote">
          Upload or paste photos, videos &amp; voice — Gemini queries your live LookML schema with Looker Data Apps rules.
        </div>
      </div>
    `;
  }

  renderAgentPane(models, isGrid, dashId) {
    const chips = [
      isGrid ? 'Move first chart to full width' : 'Convert this app to a draggable grid',
      this.state.selectedTile
        ? `Componentize "${this.state.selectedTile.title}" as a template`
        : 'Componentize the top KPI as a reusable template',
      dashId ? `Verify and prepare republish to Data App #${dashId}` : 'Add a breakdown chart from this explore',
    ];
    const activeSkillCount =
      (this.state.builtInSkills?.length || 2) +
      (this.state.userSkills || []).filter((s) => s.enabled).length;
    return `
      <div class="cp-agent-bar">
        <select id="cp-model-picker" class="cp-model-sel" title="Vertex AI Gemini model">
          ${models
            .map(
              (m) =>
                `<option value="${esc(m.id)}" ${m.id === this.state.selectedModel ? 'selected' : ''}>${esc(
                  m.label
                )}</option>`
            )
            .join('')}
        </select>
        <button id="cp-skills-btn" class="cp-mini-btn cp-mini-indigo" title="View or paste Markdown skills for this agent">⚙ Skills (${activeSkillCount})</button>
      </div>
      <div id="cp-chat-feed" class="cp-chat-feed">
        ${this.state.messages
          .map(
            (m, i) => `
          <div class="cp-msg ${m.role === 'user' ? 'cp-msg-user' : 'cp-msg-assistant'}">
            ${
              m.toolEvents?.length
                ? `<div class="cp-tools">${m.toolEvents
                    .map(
                      (ev) =>
                        `<span class="cp-tool-pill ${ev.ok ? '' : 'err'}">${ev.ok ? '✓' : '✕'} ${esc(
                          ev.label || ev.tool
                        )}</span>`
                    )
                    .join('')}</div>`
                : ''
            }
            <div>${renderMarkdownLite(m.text)}</div>
            ${
              m.republishProposal
                ? `<div class="cp-repub-card">
                    <div style="font-weight:700;font-size:12px;">Ready to Republish ${
                      m.republishProposal.dashboardId
                        ? `→ Looker Data App #${esc(m.republishProposal.dashboardId)}`
                        : 'as New Data App'
                    }</div>
                    <div style="font-size:11.5px;color:#334155;">${esc(m.republishProposal.summary)}</div>
                    <button class="cp-btn cp-btn-emerald cp-open-proposal" data-msg-idx="${i}">Review & Confirm Republish</button>
                  </div>`
                : ''
            }
          </div>`
          )
          .join('')}
        ${
          this.state.chatBusy
            ? (() => {
                const prog = this.state.chatProgress || {};
                const liveEvents = Array.isArray(prog.toolEvents) ? prog.toolEvents : [];
                const statusTxt = prog.statusText || 'Thinking & running tools on Vertex AI…';
                return `<div class="cp-msg cp-msg-assistant">
                  ${
                    liveEvents.length
                      ? `<div class="cp-tools">${liveEvents
                          .map(
                            (ev) =>
                              `<span class="cp-tool-pill ${ev.ok ? '' : 'err'}">${ev.ok ? '✓' : '✕'} ${esc(
                                ev.label || ev.tool
                              )}</span>`
                          )
                          .join('')}</div>`
                      : ''
                  }
                  <div style="color:#64748b;">${esc(statusTxt)}</div>
                </div>`;
              })()
            : ''
        }
      </div>
      <div class="cp-composer">
        <div id="cp-context-chip"></div>
        <div class="cp-chips">
          ${chips.map((c) => `<button class="cp-chip" data-prompt="${esc(c)}">${esc(c)}</button>`).join('')}
        </div>
        <div class="cp-input-row">
          <textarea id="cp-chat-input" rows="2" placeholder="Ask Gemini to move tiles, change charts, componentize, or republish…"></textarea>
          <button id="cp-send-btn" class="cp-btn cp-btn-primary" style="height:40px;" ${
            this.state.chatBusy ? 'disabled' : ''
          }>Send</button>
        </div>
      </div>
    `;
  }

  renderDataPane() {
    const db = this.state.dataBuilder;
    const app = this.state.currentApp;
    const selTile = this.state.selectedTile;
    const pageModels = app?.pageModels || [];
    const allModels = [...new Set([...pageModels, ...(db.pinnedModels || [])])];
    const activeModel = db.activeModel || allModels[0] || '';
    const modelSchema = activeModel ? db.modelSchemas[activeModel] : null;
    const modelExplores = modelSchema?.explores || [];
    const activeExplore = db.activeExplore || ''; // '' = entire model!
    const totalPicked = db.selectedDims.length + db.selectedMeasures.length;
    const q = db.search.trim().toLowerCase();

    // SMART AUTO-FILTER: once ANY field is clicked in whole-model mode, automatically
    // filter down to ONLY the explore(s) that contain ALL picked fields (prevents cross-explore joins!)
    const compatibleExplores = this._computeCompatibleExplores(activeModel);
    const scopedExplores = activeExplore
      ? modelExplores.filter((e) => this._expName(e) === activeExplore)
      : totalPicked > 0 && compatibleExplores.length > 0
        ? compatibleExplores
        : modelExplores;

    const autoFiltered = !activeExplore && totalPicked > 0 && scopedExplores.length < modelExplores.length;
    const targetExploreName =
      activeExplore ||
      (scopedExplores.length === 1 ? this._expName(scopedExplores[0]) : db.selectedExplore || '');

    // Flatten & deduplicate shared `view.field` across compatible explores so shared fields appear cleanly once
    const seenMeasures = new Map();
    const seenDims = new Map();
    for (const exp of scopedExplores) {
      const expName = this._expName(exp);
      for (const m of exp.measures || []) {
        const key = scopedExplores.length > 1 ? `${m.name}` : `${expName}::${m.name}`;
        if (!seenMeasures.has(key)) {
          seenMeasures.set(key, { ...m, explore: expName, explores: [expName], exploreLabel: exp.label || expName });
        } else {
          seenMeasures.get(key).explores.push(expName);
        }
      }
      for (const d of exp.dimensions || []) {
        const key = scopedExplores.length > 1 ? `${d.name}` : `${expName}::${d.name}`;
        if (!seenDims.has(key)) {
          seenDims.set(key, { ...d, explore: expName, explores: [expName], exploreLabel: exp.label || expName });
        } else {
          seenDims.get(key).explores.push(expName);
        }
      }
    }
    const allMeasures = Array.from(seenMeasures.values());
    const allDims = Array.from(seenDims.values());

    // Detect duplicate short labels across different views so we show the view prefix when helpful
    const labelCount = {};
    for (const f of [...allMeasures, ...allDims]) {
      const lk = f.label.toLowerCase();
      labelCount[lk] = (labelCount[lk] || 0) + 1;
    }

    const filtMeasures = allMeasures.filter(
      (f) =>
        !q ||
        f.label.toLowerCase().includes(q) ||
        f.name.toLowerCase().includes(q) ||
        (f.viewLabel || '').toLowerCase().includes(q) ||
        f.explores.some((en) => en.toLowerCase().includes(q))
    );
    const filtDims = allDims.filter(
      (f) =>
        !q ||
        f.label.toLowerCase().includes(q) ||
        f.name.toLowerCase().includes(q) ||
        (f.viewLabel || '').toLowerCase().includes(q) ||
        f.explores.some((en) => en.toLowerCase().includes(q))
    );

    const selTileFields = new Set(selTile?.fields || []);
    const canAppendToSelected =
      Boolean(selTile) &&
      !db.customVizId &&
      (!selTile.model || selTile.model === activeModel) &&
      (!selTile.explore || !targetExploreName || selTile.explore === targetExploreName);

    // Full Looker standard visualization suite (matches Looker Explore bar + Data Apps v1.3.0)
    const vizOpts = [
      ['grid', 'Table'],
      ['column', 'Column'],
      ['bar', 'Bar'],
      ['line', 'Line'],
      ['areaspline', 'Area'],
      ['pie', 'Pie'],
      ['donut', 'Donut'],
      ['scatter', 'Scatter'],
      ['kpi', 'Single Val'],
      ['solidgauge', 'Gauge'],
      ['funnel', 'Funnel'],
      ['treemap', 'Treemap'],
      ['pyramid', 'Pyramid'],
    ];

    const customVizList = this.state.customVisualizations || [];
    const activeCustomViz = db.customVizId
      ? customVizList.find((v) => v.id === db.customVizId) || null
      : null;

    // Picker candidates for `+ Model` or `+ Explore`
    const pq = db.pickerSearch.trim().toLowerCase();
    const pickerModels = (this.state.lookmlModels || []).filter(
      (m) => !pq || m.name.toLowerCase().includes(pq) || m.label.toLowerCase().includes(pq)
    );
    const pickerExplores = [];
    if (db.pickerMode === 'add-explore') {
      for (const m of this.state.lookmlModels || []) {
        for (const e of m.explores || []) {
          const hay = `${m.name} ${m.label} ${e.name} ${e.label}`.toLowerCase();
          if (!pq || hay.includes(pq)) {
            pickerExplores.push({ model: m.name, modelLabel: m.label, explore: e.name, exploreLabel: e.label });
          }
        }
      }
    }

    const showExpBadge = !activeExplore && scopedExplores.length > 1;

    return `
      <div class="cp-data-pane">
        ${
          selTile && selTile.model
            ? `<div class="cp-data-card selected-graph">
                 <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                   <span class="cp-sec-label" style="color:#1e40af;">Selected Graph</span>
                   <button id="cp-data-open-format" class="cp-mini-btn cp-mini-indigo" style="height:22px;font-size:10.5px;">◐ Format →</button>
                 </div>
                 <div style="font-size:12px;font-weight:700;color:#0f172a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(
                   selTile.title
                 )}</div>
                 <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;">
                   <button class="cp-src-pill ${activeModel === selTile.model && !activeExplore ? 'active' : ''}" data-pick-model="${esc(
                     selTile.model
                   )}" title="Browse all explores in ${esc(selTile.model)}">◆ ${esc(selTile.model)}</button>
                   ${
                     selTile.explore
                       ? `<button class="cp-src-pill sub ${
                           activeModel === selTile.model && activeExplore === selTile.explore ? 'active' : ''
                         }" data-pick-model="${esc(selTile.model)}" data-pick-explore="${esc(
                           selTile.explore
                         )}" title="Focus explore ${esc(selTile.explore)}">${esc(selTile.explore)}</button>`
                       : ''
                   }
                 </div>
                 ${
                   selTile.fields?.length
                     ? `<div style="font-size:10.5px;color:#475569;line-height:1.4;">Uses: ${selTile.fields
                         .slice(0, 5)
                         .map((f) => `<code class="cp-inline-code" style="font-size:10px;">${esc(f.split('.').pop())}</code>`)
                         .join(' ')}${selTile.fields.length > 5 ? ` +${selTile.fields.length - 5}` : ''}</div>`
                     : ''
                 }
               </div>`
            : ''
        }

        <div class="cp-data-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span class="cp-sec-label">Select Models</span>
            <div style="display:flex;gap:4px;">
              <button id="cp-add-model-btn" class="cp-mini-btn ${
                db.pickerMode === 'add-model' ? 'cp-mini-indigo' : ''
              }" title="Add another LookML model">+ Model</button>
              <button id="cp-add-explore-btn" class="cp-mini-btn ${
                db.pickerMode === 'add-explore' ? 'cp-mini-indigo' : ''
              }" title="Pin a specific explore from any model">+ Explore</button>
            </div>
          </div>

          <div class="cp-src-pills">
            ${
              allModels.length
                ? allModels
                    .map((mName) => {
                      const active = mName === activeModel;
                      const isExtra = !pageModels.includes(mName);
                      const expCount =
                        db.modelSchemas[mName]?.totalExplores ||
                        (this.state.lookmlModels.find((x) => x.name === mName)?.explores || []).length;
                      return `<span style="display:inline-flex;align-items:center;gap:2px;">
                        <button class="cp-src-pill ${active ? 'active' : ''}" data-pick-model="${esc(
                        mName
                      )}" title="Browse entire model (${expCount || '?'} explores)">◆ ${esc(mName)}${
                        expCount ? ` <span style="opacity:.75;font-weight:500;">(${expCount})</span>` : ''
                      }</button>${
                        isExtra
                          ? `<button class="cp-mini-btn cp-unpin-model" data-unpin-model="${esc(
                              mName
                            )}" style="height:22px;padding:0 5px;border-radius:6px;" title="Remove model from panel">×</button>`
                          : ''
                      }</span>`;
                    })
                    .join('')
                : `<span style="font-size:11.5px;color:#64748b;">Click <strong>+ Model</strong> or <strong>+ Explore</strong> to add LookML data.</span>`
            }
          </div>

          ${
            db.pinnedExplores.length
              ? `<div style="display:flex;flex-wrap:wrap;gap:4px;padding-top:2px;">
                   ${db.pinnedExplores
                     .map((pe) => {
                       const act = pe.model === activeModel && pe.explore === activeExplore;
                       return `<button class="cp-src-pill sub ${act ? 'active' : ''}" data-pick-model="${esc(
                         pe.model
                       )}" data-pick-explore="${esc(pe.explore)}">${esc(pe.explore)} <span style="opacity:.7;">(${esc(
                         pe.model
                       )})</span></button>`;
                     })
                     .join('')}
                 </div>`
              : ''
          }

          ${
            db.pickerMode === 'add-model' || db.pickerMode === 'add-explore'
              ? `<div class="cp-picker-box">
                   <div style="display:flex;gap:6px;align-items:center;">
                     <input id="cp-picker-search" class="cp-sel-input" style="flex:1;height:28px;" placeholder="${
                       db.pickerMode === 'add-model'
                         ? 'Search LookML models (e.g. adk, thelook)…'
                         : 'Search explores across all models…'
                     }" value="${esc(db.pickerSearch)}" />
                     <button id="cp-picker-close" class="cp-mini-btn">✕</button>
                   </div>
                   <div class="cp-picker-list">
                     ${
                       this.state.modelsLoading
                         ? `<div style="font-size:11.5px;color:#64748b;padding:6px;">Loading Looker models…</div>`
                         : db.pickerMode === 'add-model'
                           ? pickerModels
                               .slice(0, 40)
                               .map(
                                 (m) => `<button class="cp-picker-row cp-pick-add-model" data-m="${esc(m.name)}">
                                   <span><strong>${esc(m.label)}</strong> <span style="color:#64748b;font-size:11px;">${esc(
                                     m.name
                                   )}</span></span>
                                   <span style="font-size:10.5px;color:#64748b;">${m.explores?.length || 0} exp</span>
                                 </button>`
                               )
                               .join('') || `<div style="font-size:11.5px;color:#94a3b8;padding:6px;">No matching models</div>`
                           : pickerExplores
                               .slice(0, 50)
                               .map(
                                 (pe) => `<button class="cp-picker-row cp-pick-add-explore" data-m="${esc(
                                   pe.model
                                 )}" data-e="${esc(pe.explore)}">
                                   <span><strong>${esc(pe.exploreLabel)}</strong></span>
                                   <span style="font-size:10.5px;color:#64748b;">${esc(pe.model)}</span>
                                 </button>`
                               )
                               .join('') || `<div style="font-size:11.5px;color:#94a3b8;padding:6px;">No matching explores</div>`
                     }
                   </div>
                 </div>`
              : ''
          }
        </div>

        ${
          modelExplores.length > 0
            ? `<div>
                 <div class="cp-sec-label" style="margin-bottom:5px;">Select Explores</div>
                 <div class="cp-src-pills">
                   ${
                     modelExplores.length > 1
                       ? `<button class="cp-src-pill sub ${!activeExplore ? 'active' : ''}" data-scope-explore="">All in ${esc(
                           activeModel
                         )} (${modelExplores.length})</button>`
                       : ''
                   }
                   ${modelExplores
                     .map((e) => {
                       const en = this._expName(e);
                       const isCompat = !totalPicked || scopedExplores.some((se) => this._expName(se) === en);
                       return `<button class="cp-src-pill sub ${
                         activeExplore === en ||
                         modelExplores.length === 1 ||
                         (autoFiltered && scopedExplores.length === 1 && this._expName(scopedExplores[0]) === en)
                           ? 'active'
                           : ''
                       }" style="${isCompat ? '' : 'opacity:0.35;'}" data-scope-explore="${esc(en)}" title="${esc(
                         e.label || en
                       )}">${esc(en)}</button>`;
                     })
                     .join('')}
                 </div>
               </div>`
            : ''
        }

        ${
          this.state.currentSlug
            ? (() => {
                const pageFilters = this.state.currentApp?.filters || [];
                const activeFilterFields = new Set(pageFilters.map((pf) => pf.field));
                const dimChoices = allDims.filter((d) => !activeFilterFields.has(d.name)).slice(0, 150);
                return `<div class="cp-data-card">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <span class="cp-sec-label">Page Filters (${pageFilters.length})</span>
                    <span style="font-size:10.5px;color:#64748b;">Slices all matching charts</span>
                  </div>
                  ${
                    pageFilters.length
                      ? `<div class="cp-src-pills">
                           ${pageFilters
                             .map(
                               (pf) =>
                                 `<span class="cp-src-pill sub active" style="display:inline-flex;align-items:center;gap:5px;cursor:default;">
                                    <span>${esc(pf.label || pf.field)}</span>
                                    <button type="button" class="cp-rm-filter-btn" data-rm-filter="${esc(
                                      pf.field
                                    )}" title="Remove ${esc(pf.label || pf.field)} filter" style="border:none;background:transparent;color:inherit;cursor:pointer;padding:0 1px;font-weight:700;line-height:1;">×</button>
                                  </span>`
                             )
                             .join('')}
                         </div>`
                      : ''
                  }
                  <div style="display:flex;gap:5px;align-items:center;">
                    <select id="cp-quick-filter-sel" class="cp-sel-input" style="flex:1;height:28px;font-size:11.5px;" ${
                      !dimChoices.length || db.busy ? 'disabled' : ''
                    }>
                      <option value="">${
                        dimChoices.length ? 'Choose a dimension to filter…' : 'Load a model to add filters…'
                      }</option>
                      ${dimChoices
                        .map(
                          (d) =>
                            `<option value="${esc(d.name)}" data-label="${esc(d.label)}" data-explore="${esc(
                              d.explore || ''
                            )}" data-type="${esc(d.type || 'string')}">${esc(d.label)} (${esc(d.name)})</option>`
                        )
                        .join('')}
                    </select>
                    <button id="cp-quick-filter-add" class="cp-mini-btn cp-mini-indigo" style="height:28px;padding:0 10px;white-space:nowrap;" ${
                      !dimChoices.length || db.busy ? 'disabled' : ''
                    }>+ Filter</button>
                  </div>
                </div>`;
              })()
            : ''
        }

        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">
            <span class="cp-sec-label">Charts (Drag onto Canvas)</span>
            <div style="display:flex;gap:4px;">
              <button id="cp-drop-empty-btn" class="cp-mini-btn" style="height:22px;font-size:10.5px;" title="Place an empty chart tile onto the canvas">+ Empty</button>
              <button id="cp-suggest-chart-btn" class="cp-mini-btn cp-mini-indigo" style="height:22px;font-size:10.5px;" title="Let Gemini suggest fields for this chart type">✦ AI Suggest</button>
            </div>
          </div>
          <div class="cp-viz-grid" style="grid-template-columns:repeat(3,1fr);">
            ${vizOpts
              .map(
                ([v, lbl]) =>
                  `<button class="cp-viz-btn ${!db.customVizId && db.vizType === v ? 'active' : ''}" draggable="true" data-viz="${v}" data-viz-label="${esc(
                    lbl
                  )}" title="Drag onto canvas to start empty, or click to select">${lbl}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="cp-data-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span class="cp-sec-label">Custom Visualizations (${customVizList.length})</span>
            <button id="cp-paste-viz-btn" class="cp-mini-btn ${
              db.pickerMode === 'paste-viz-lookml' ? 'cp-mini-indigo' : ''
            }" title="Paste a LookML visualization: { ... } block">+ Paste LookML</button>
          </div>
          ${
            db.pickerMode === 'paste-viz-lookml'
              ? `<div class="cp-picker-box">
                   <input id="cp-cviz-label" class="cp-sel-input" style="width:100%;height:28px;" placeholder="Optional label (auto-detected from LookML)" />
                   <textarea id="cp-cviz-lookml" rows="4" style="width:100%;border:1px solid #cbd5e1;border-radius:7px;padding:6px;font-family:ui-monospace,monospace;font-size:11px;" placeholder='visualization: {\n  id: "my-custom-viz"\n  label: "My Custom Viz"\n  url: "https://..."\n}'></textarea>
                   <div style="display:flex;justify-content:flex-end;gap:5px;">
                     <button id="cp-picker-close" class="cp-mini-btn">Cancel</button>
                     <button id="cp-cviz-save-go" class="cp-mini-btn cp-mini-indigo">Save LookML Viz</button>
                   </div>
                 </div>`
              : ''
          }
          <div class="cp-src-pills">
            ${
              customVizList.length
                ? customVizList
                    .map(
                      (v) =>
                        `<button class="cp-src-pill sub ${
                          db.customVizId === v.id ? 'active' : ''
                        }" data-custom-viz="${esc(v.id)}" title="${esc(v.description || v.id)}">✦ ${esc(
                          v.label
                        )}</button>`
                    )
                    .join('')
                : `<span style="font-size:11px;color:#64748b;">Checking installed Looker custom visualizations…</span>`
            }
          </div>
          ${
            activeCustomViz
              ? `<div style="font-size:11px;color:#334155;background:#ffffff;border:1px solid #dbe2ee;border-radius:8px;padding:7px 8px;display:flex;flex-direction:column;gap:5px;">
                   <div><strong>${esc(activeCustomViz.label)}</strong> · <span style="color:#64748b;">${esc(
                     activeCustomViz.recommendedFields || 'LookML Custom Viz'
                   )}</span></div>
                   <div style="color:#475569;">${esc(activeCustomViz.description || '')}</div>
                   <div style="display:flex;gap:6px;align-items:center;">
                     <button id="cp-toggle-viz-lookml" class="cp-mini-btn" style="height:22px;font-size:10.5px;">${
                       db.showVizLookml ? 'Hide LookML' : 'Inspect LookML'
                     }</button>
                     ${
                       activeCustomViz.source === 'user-lookml'
                         ? `<button id="cp-del-custom-viz" data-del-cviz="${esc(
                             activeCustomViz.id
                           )}" class="cp-mini-btn cp-mini-danger" style="height:22px;font-size:10.5px;margin-left:auto;">Delete</button>`
                         : ''
                     }
                   </div>
                   ${
                     db.showVizLookml && activeCustomViz.manifestLookml
                       ? `<pre class="cp-pre" style="max-height:110px;font-size:10px;">${esc(
                           activeCustomViz.manifestLookml
                         )}</pre>`
                       : ''
                   }
                 </div>`
              : ''
          }
        </div>

        ${
          totalPicked > 0
            ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:6px 8px;font-size:11px;color:#166534;">
                 <span>${
                   scopedExplores.length === 1
                     ? `Filtered to <strong>${esc(this._expName(scopedExplores[0]))}</strong> (compatible joins)`
                     : `Compatible explores (${scopedExplores.length}): <strong>${esc(
                         scopedExplores.map((e) => this._expName(e)).join(', ')
                       )}</strong>`
                 }</span>
                 <button id="cp-clear-picks" class="cp-mini-btn" style="height:20px;padding:0 6px;font-size:10.5px;">Clear</button>
               </div>`
            : ''
        }

        <div style="display:flex;align-items:center;gap:6px;">
          <input id="cp-data-search" class="cp-sel-input" style="flex:1;height:38px;padding:0 12px;font-size:13px;border-radius:10px;" placeholder="Search data" value="${esc(db.search)}" />
          <button id="cp-data-preview-btn" class="cp-mini-btn cp-mini-indigo" style="height:38px;padding:0 12px;border-radius:10px;white-space:nowrap;font-weight:700;" title="Open live Data Preview workbench (table, column stats, SQL & CSV)">${
            db.preview?.open ? '👁 Preview Open' : '👁 Preview Data'
          }</button>
        </div>

        ${
          db.loadingFields
            ? `<div style="font-size:12px;color:#64748b;padding:12px 0;">Loading all explores for <strong>${esc(
                activeModel
              )}</strong>…</div>`
            : `
              <div>
                <div class="cp-sec-label" style="margin-bottom:4px;">Metrics (${filtMeasures.length})</div>
                <div class="cp-field-list" id="cp-measures-list">
                  ${
                    filtMeasures.length
                      ? filtMeasures
                          .slice(0, 75)
                          .map((f) => {
                            const sel = db.selectedMeasures.includes(f.name);
                            const onTile = selTileFields.has(f.name);
                            const dupLabel = (labelCount[f.label.toLowerCase()] || 0) > 1;
                            const viewShort = (f.viewLabel || f.name.split('.')[0] || '').slice(0, 14);
                            const tagTxt = showExpBadge
                              ? f.explores.length > 1
                                ? `${f.explores.length} exp`
                                : f.explore
                              : dupLabel
                                ? viewShort
                                : '';
                            return `<button class="cp-fchip measure ${sel ? 'selected' : ''} ${
                              onTile ? 'on-tile' : ''
                            }" draggable="true" data-kind="measure" data-field="${esc(f.name)}" data-label="${esc(
                              f.label
                            )}" data-model="${esc(activeModel)}" data-explore="${esc(
                              f.explore
                            )}" title="Click to select or drag onto any chart · ${esc(activeModel)}.${esc(
                              f.explores.join('/')
                            )} → ${esc(f.name)}">${sel ? '✓ ' : '+ '}${esc(f.label)}${
                              tagTxt ? `<span class="cp-exp-tag">${esc(tagTxt)}</span>` : ''
                            }</button>`;
                          })
                          .join('')
                      : `<span style="font-size:11.5px;color:#94a3b8;">No matching metrics</span>`
                  }
                </div>
              </div>
              <div>
                <div class="cp-sec-label" style="margin-bottom:4px;">Dimensions (${filtDims.length})</div>
                <div class="cp-field-list" id="cp-dims-list">
                  ${
                    filtDims.length
                      ? filtDims
                          .slice(0, 75)
                          .map((f) => {
                            const sel = db.selectedDims.includes(f.name);
                            const onTile = selTileFields.has(f.name);
                            const dupLabel = (labelCount[f.label.toLowerCase()] || 0) > 1;
                            const viewShort = (f.viewLabel || f.name.split('.')[0] || '').slice(0, 14);
                            const tagTxt = showExpBadge
                              ? f.explores.length > 1
                                ? `${f.explores.length} exp`
                                : f.explore
                              : dupLabel
                                ? viewShort
                                : '';
                            return `<button class="cp-fchip dim ${sel ? 'selected' : ''} ${
                              onTile ? 'on-tile' : ''
                            }" draggable="true" data-kind="dim" data-field="${esc(f.name)}" data-label="${esc(
                              f.label
                            )}" data-model="${esc(activeModel)}" data-explore="${esc(
                              f.explore
                            )}" title="Click to select or drag onto any chart · ${esc(activeModel)}.${esc(
                              f.explores.join('/')
                            )} → ${esc(f.name)}">${sel ? '✓ ' : '+ '}${esc(f.label)}${
                              tagTxt ? `<span class="cp-exp-tag">${esc(tagTxt)}</span>` : ''
                            }</button>`;
                          })
                          .join('')
                      : `<span style="font-size:11.5px;color:#94a3b8;">No matching dimensions</span>`
                  }
                </div>
              </div>
            `
        }

        <div style="display:flex;gap:6px;align-items:center;">
          <input id="cp-data-title" class="cp-sel-input" style="flex:1;height:30px;" placeholder="Optional tile title…" value="${esc(
            db.title
          )}" />
          <label class="cp-color-pill" style="height:30px;" title="Accent color">
            <input id="cp-data-color" type="color" value="${esc(db.color)}" />
          </label>
        </div>

        <div style="display:flex;flex-direction:column;gap:6px;margin-top:2px;">
          ${
            this.state.activeCanvasTab
              ? `<div style="font-size:11px;color:#475569;display:flex;align-items:center;gap:5px;">
                   <span>Target tab:</span>
                   <strong style="color:#0f172a;background:#f1f5f9;border:1px solid #e2e8f0;padding:1px 7px;border-radius:999px;">${esc(
                     this.state.activeCanvasTab
                   )}</strong>
                 </div>`
              : ''
          }
          ${
            activeCustomViz
              ? `<button id="cp-build-custom-viz-go" class="cp-btn cp-btn-primary" style="justify-content:center;height:34px;" ${
                  this.state.chatBusy ? 'disabled' : ''
                }>✦ Build ${esc(activeCustomViz.label)} with Gemini${
                  totalPicked ? ` (${totalPicked} fields)` : ''
                }</button>`
              : `<button id="cp-add-tile-go" class="cp-btn cp-btn-primary" style="justify-content:center;height:34px;" ${
                  !totalPicked || db.busy ? 'disabled' : ''
                }>${db.busy ? 'Adding…' : `+ Add Data Tile (${totalPicked} field${totalPicked === 1 ? '' : 's'})`}</button>`
          }
          ${
            canAppendToSelected
              ? `<button id="cp-append-tile-go" class="cp-btn" style="justify-content:center;height:32px;" ${
                  !totalPicked || db.busy ? 'disabled' : ''
                }>+ Add Metric(s) to "${esc(selTile.title.slice(0, 22))}"</button>`
              : ''
          }
        </div>
      </div>
    `;
  }

  renderDataPreviewPane() {
    const pv = this.state.dataBuilder?.preview || {};
    const fields = pv.fields || [];
    const allRows = Array.isArray(pv.rows) ? pv.rows : [];
    const rows = this._getFilteredSortedPreviewRows();
    const profiles = this._computePreviewColumnProfiles(rows, fields);
    const profMap = Object.fromEntries(profiles.map((p) => [p.field, p]));
    const mode = pv.viewMode || 'table';
    const filterCount = Object.keys(pv.filters || {}).length;

    let bodyHtml = '';
    if (pv.loading) {
      bodyHtml = `<div style="padding:28px 18px;font-size:12.5px;color:#64748b;display:flex;align-items:center;gap:8px;">
        <span>Querying live rows from <strong>${esc(pv.model)}.${esc(pv.explore)}</strong>…</span>
      </div>`;
    } else if (pv.error) {
      bodyHtml = `<div style="margin:14px;padding:10px 12px;border-radius:9px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;font-size:12px;">${esc(
        pv.error
      )}</div>`;
    } else if (mode === 'sql') {
      bodyHtml = `
        <div style="padding:12px 14px;display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span class="cp-sec-label">Looker-Generated SQL (${esc(pv.model)}.${esc(pv.explore)})</span>
            ${
              pv.sql
                ? `<button id="cp-pv-copy-sql" class="cp-mini-btn cp-mini-indigo">Copy SQL</button>`
                : ''
            }
          </div>
          ${
            pv.sqlLoading
              ? `<div style="font-size:12px;color:#64748b;">Generating SQL from LookML…</div>`
              : pv.sqlError
                ? `<div style="font-size:12px;color:#991b1b;">${esc(pv.sqlError)}</div>`
                : `<pre class="cp-pre" style="margin:0;max-height:none;font-size:11.5px;line-height:1.5;">${esc(
                    pv.sql || 'Click SQL to load generated SQL.'
                  )}</pre>`
          }
        </div>
      `;
    } else if (mode === 'stats') {
      bodyHtml = `
        <table class="cp-preview-table">
          <thead>
            <tr>
              <th>Column</th>
              <th>Type</th>
              <th>Completeness</th>
              <th class="cp-num">Distinct</th>
              <th class="cp-num">Min</th>
              <th class="cp-num">Avg</th>
              <th class="cp-num">Max</th>
              <th>Summary / Top Values</th>
            </tr>
          </thead>
          <tbody>
            ${profiles
              .map((p) => {
                const fmtN = (n) => (n === null || n === undefined ? '—' : Number(n.toFixed(2)).toLocaleString());
                return `<tr>
                  <td title="${esc(p.field)}"><strong>${esc(p.shortName)}</strong> <span style="color:#94a3b8;font-size:10.5px;">${esc(
                  p.field
                )}</span></td>
                  <td><span class="cp-col-type">${p.isNum ? '# Num' : 'Aa Text'}</span></td>
                  <td>
                    <div style="display:inline-flex;align-items:center;gap:6px;">
                      <div style="width:54px;height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
                        <div style="width:${p.completeness}%;height:100%;background:${p.completeness >= 95 ? '#10b981' : '#f59e0b'};"></div>
                      </div>
                      <span style="font-size:11px;color:#475569;">${p.completeness}%</span>
                    </div>
                  </td>
                  <td class="cp-num">${p.distinct.toLocaleString()}</td>
                  <td class="cp-num">${fmtN(p.min)}</td>
                  <td class="cp-num">${fmtN(p.avg)}</td>
                  <td class="cp-num">${fmtN(p.max)}</td>
                  <td style="color:#475569;">${
                    p.isNum ? `Sum: ${fmtN(p.sum)}` : esc(p.topVals.join(' · ') || '—')
                  }</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      `;
    } else if (!rows.length) {
      bodyHtml = `<div style="padding:26px 18px;font-size:12.5px;color:#64748b;">
        ${allRows.length ? 'No preview rows match your filter.' : 'No rows returned for this LookML query.'}
      </div>`;
    } else {
      bodyHtml = `
        <table class="cp-preview-table">
          <thead>
            <tr>
              <th style="width:36px;text-align:right;cursor:default;">#</th>
              ${fields
                .map((f) => {
                  const p = profMap[f] || { shortName: f, isNum: false, distinct: 0 };
                  const isSorted = pv.sortCol === f;
                  const arrow = isSorted ? (pv.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
                  return `<th class="${p.isNum ? 'cp-num' : ''}" data-pv-sort="${esc(f)}" title="Sort by ${esc(
                    f
                  )} · ${p.distinct} distinct"><span class="cp-col-type">${p.isNum ? '#' : 'Aa'}</span>${esc(
                    p.shortName
                  )}${arrow}</th>`;
                })
                .join('')}
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (row, idx) => `<tr>
                  <td class="cp-row-idx">${idx + 1}</td>
                  ${fields
                    .map((f) => {
                      const p = profMap[f] || {};
                      const v = row[f];
                      if (v === null || v === undefined || v === '') {
                        return `<td class="${p.isNum ? 'cp-num' : ''}"><span class="cp-null-pill">null</span></td>`;
                      }
                      if (p.isNum) {
                        const n = typeof v === 'number' ? v : Number(v);
                        const txt = Number.isNaN(n) ? String(v) : Number(n.toFixed(2)).toLocaleString();
                        const span = p.max !== null && p.max > 0 && !Number.isNaN(n) && n >= 0 ? Math.min(100, Math.round((n / p.max) * 100)) : 0;
                        return `<td class="cp-num" title="${esc(String(v))}">${
                          span > 0 ? `<span class="cp-num-bar" style="width:${Math.max(4, Math.round(span * 0.85))}%;"></span>` : ''
                        }<span style="position:relative;">${esc(txt)}</span></td>`;
                      }
                      const s = String(v);
                      return `<td title="${esc(s)}">${esc(s)}</td>`;
                    })
                    .join('')}
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      `;
    }

    return `
      <div class="cp-preview-wrap">
        <div class="cp-preview-bar">
          <div class="cp-preview-grp">
            <span class="cp-preview-badge">${esc(pv.model || 'model')}.${esc(pv.explore || 'explore')}</span>
            ${pv.title ? `<span style="font-size:11.5px;font-weight:700;color:#0f172a;">${esc(pv.title)}</span>` : ''}
            <span class="cp-preview-meta">${
              pv.search ? `${rows.length} of ${allRows.length}` : `${allRows.length}`
            } rows${pv.durationMs ? ` · ${pv.durationMs}ms` : ''}${filterCount ? ` · ${filterCount} filter${filterCount === 1 ? '' : 's'}` : ''}</span>
            <select id="cp-pv-limit" class="cp-sel-input" style="width:auto;height:26px;font-size:11px;padding:0 6px;" title="Max rows to fetch from Looker">
              ${[25, 50, 100, 250, 500]
                .map((n) => `<option value="${n}" ${Number(pv.limit || 50) === n ? 'selected' : ''}>${n} rows</option>`)
                .join('')}
            </select>
          </div>
          <div class="cp-preview-grp">
            <div class="cp-preview-seg">
              <button class="cp-preview-seg-btn ${mode === 'table' ? 'active' : ''}" data-pv-mode="table">Table</button>
              <button class="cp-preview-seg-btn ${mode === 'stats' ? 'active' : ''}" data-pv-mode="stats">Column Stats</button>
              <button class="cp-preview-seg-btn ${mode === 'sql' ? 'active' : ''}" data-pv-mode="sql">SQL</button>
            </div>
            ${
              mode !== 'sql'
                ? `<input id="cp-pv-search" class="cp-sel-input" style="width:160px;height:26px;font-size:11.5px;" placeholder="Filter rows…" value="${esc(
                    pv.search || ''
                  )}" />`
                : ''
            }
            <button id="cp-data-preview-refresh" class="cp-mini-btn" title="Re-run query from Looker">↻</button>
            <button id="cp-pv-export-csv" class="cp-mini-btn" title="Download visible rows as CSV">⬇ CSV</button>
            <button id="cp-pv-add-chart" class="cp-mini-btn cp-mini-indigo" title="Add a chart tile to the canvas from these previewed fields">+ Chart</button>
            <button id="cp-pv-ask-gemini" class="cp-mini-btn" title="Ask Gemini to analyze or visualize this previewed data">✦ Ask Gemini</button>
            <button id="cp-data-preview-close" class="cp-mini-btn" title="Close Data Preview panel">✕</button>
          </div>
        </div>
        <div class="cp-preview-scroll">${bodyHtml}</div>
      </div>
    `;
  }

  renderQueriesPane() {
    const app = this.state.currentApp;
    const allQueries = app?.queries || [];
    const qp = this.state.queriesPanel;
    const qSearch = String(qp.search || '').trim().toLowerCase();
    const filtered = qSearch
      ? allQueries.filter(
          (q) =>
            String(q.title || '').toLowerCase().includes(qSearch) ||
            String(q.model || '').toLowerCase().includes(qSearch) ||
            String(q.explore || '').toLowerCase().includes(qSearch) ||
            (q.fields || []).some((f) => f.toLowerCase().includes(qSearch))
        )
      : allQueries;
    const distinctModels = [...new Set(allQueries.map((q) => q.model).filter(Boolean))];
    const distinctExplores = [...new Set(allQueries.map((q) => `${q.model}.${q.explore}`).filter((x) => x !== '.'))];

    return `
      <div class="cp-tpl-list cp-queries-list">
        <div class="cp-data-card" style="background:#f0fdf4;border-color:#bbf7d0;gap:5px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span style="font-size:11.5px;font-weight:700;color:#166534;">✓ Governed LookML Queries (${allQueries.length})</span>
            <span style="font-size:10.5px;font-weight:600;color:#047857;">Only LookML data</span>
          </div>
          <div style="font-size:11px;color:#15803d;">
            ${
              distinctModels.length
                ? `${distinctModels.length} model${distinctModels.length === 1 ? '' : 's'} · ${distinctExplores.length} explore${distinctExplores.length === 1 ? '' : 's'} · Hover any chart or click below to open in Looker Explore.`
                : 'Add a LookML chart or KPI to inspect its live governed queries.'
            }
          </div>
        </div>

        <input id="cp-queries-search" class="cp-sel-input" style="width:100%;height:34px;border-radius:9px;" placeholder="Filter queries, charts, or LookML fields…" value="${esc(
          qp.search
        )}" />

        ${
          !filtered.length
            ? `<div style="text-align:center;color:#64748b;font-size:12.5px;padding:24px 10px;line-height:1.5;">
                 ${
                   allQueries.length
                     ? 'No queries match your filter.'
                     : 'No LookML queries detected on this page yet. Drag a chart from the Data tab or ask Gemini to build one.'
                 }
               </div>`
            : filtered
                .map((q) => {
                  const k = q.queryKey;
                  const sqlTxt = qp.sqlByKey[k];
                  const sqlLoading = qp.sqlLoadingKey === k;
                  const prevObj = qp.previewByKey[k];
                  const prevLoading = qp.previewLoadingKey === k;
                  const filterEntries = Object.entries(q.filters || {});
                  return `
                    <div class="cp-qry-card" data-qry-key="${esc(k)}">
                      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:6px;">
                        <button type="button" class="cp-qry-title-btn cp-qry-locate" data-tile-id="${esc(
                          q.tileId || ''
                        )}" title="${q.tileId ? 'Select & scroll to this visual on Canvas' : ''}">${esc(
                    q.title
                  )}</button>
                        <span class="cp-sel-badge" style="flex:0 0 auto;">${esc(q.kind || 'Query')}</span>
                      </div>

                      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:5px;font-size:11px;color:#475569;">
                        <span style="background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;border-radius:6px;padding:2px 7px;font-weight:600;">${esc(
                          q.model
                        )} / ${esc(q.explore)}</span>
                        ${
                          q.limit
                            ? `<span style="color:#64748b;">Limit ${esc(q.limit)}</span>`
                            : ''
                        }
                        ${
                          q.sorts?.length
                            ? `<span style="color:#64748b;" title="Sort: ${esc(q.sorts.join(', '))}">· Sorted</span>`
                            : ''
                        }
                      </div>

                      <div style="display:flex;flex-wrap:wrap;gap:4px;">
                        ${(q.fields || [])
                          .map(
                            (f) =>
                              `<span class="cp-qry-field-pill" title="${esc(f)}">${esc(f)}</span>`
                          )
                          .join('')}
                      </div>

                      ${
                        filterEntries.length
                          ? `<div style="display:flex;flex-wrap:wrap;gap:4px;font-size:10.5px;color:#92400e;">
                               ${filterEntries
                                 .map(
                                   ([fk, fv]) =>
                                     `<span style="background:#fef3c7;border:1px solid #fde68a;border-radius:6px;padding:1px 6px;">Filter: ${esc(
                                       fk
                                     )} = ${esc(fv)}</span>`
                                 )
                                 .join('')}
                             </div>`
                          : ''
                      }

                      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;">
                        <button type="button" class="cp-mini-btn cp-mini-indigo cp-qry-explore" data-qry-key="${esc(
                          k
                        )}" title="Open this exact query in Looker Explore">↗ Explore from here</button>
                        <button type="button" class="cp-mini-btn cp-qry-preview" data-qry-key="${esc(k)}">${
                    prevLoading ? 'Loading…' : prevObj ? 'Hide Preview' : '👁 Preview'
                  }</button>
                        <button type="button" class="cp-mini-btn cp-qry-sql" data-qry-key="${esc(k)}">${
                    sqlLoading ? 'SQL…' : sqlTxt ? 'Hide SQL' : 'SQL'
                  }</button>
                        ${
                          q.tileId
                            ? `<button type="button" class="cp-mini-btn cp-qry-locate" data-tile-id="${esc(
                                q.tileId
                              )}" style="margin-left:auto;" title="Highlight on canvas">◎ Locate</button>`
                            : ''
                        }
                      </div>

                      ${
                        prevObj
                          ? prevObj.error
                            ? `<div style="font-size:11px;color:#991b1b;background:#fef2f2;padding:6px 8px;border-radius:7px;">${esc(
                                prevObj.error
                              )}</div>`
                            : `<div style="overflow:auto;max-height:135px;border:1px solid #e2e8f0;border-radius:7px;">
                                 <table style="width:100%;border-collapse:collapse;font-size:10.5px;">
                                   <thead>
                                     <tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">
                                       ${(q.fields || [])
                                         .map(
                                           (f) =>
                                             `<th style="text-align:left;padding:4px 6px;color:#334155;white-space:nowrap;">${esc(
                                               f.split('.').pop().replace(/_/g, ' ')
                                             )}</th>`
                                         )
                                         .join('')}
                                     </tr>
                                   </thead>
                                   <tbody>
                                     ${(prevObj.rows || [])
                                       .map(
                                         (row) => `<tr style="border-bottom:1px solid #f1f5f9;">
                                           ${(q.fields || [])
                                             .map((f) => {
                                               const v = row[f];
                                               const s =
                                                 v === null || v === undefined
                                                   ? '—'
                                                   : typeof v === 'number'
                                                     ? Number(v.toFixed(2)).toLocaleString()
                                                     : String(v);
                                               return `<td style="padding:3px 6px;color:#0f172a;white-space:nowrap;">${esc(
                                                 s
                                               )}</td>`;
                                             })
                                             .join('')}
                                         </tr>`
                                       )
                                       .join('')}
                                   </tbody>
                                 </table>
                               </div>`
                          : ''
                      }

                      ${
                        sqlTxt
                          ? `<pre class="cp-pre" style="max-height:145px;font-size:10px;">${esc(sqlTxt)}</pre>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    `;
  }

  renderTemplatesPane() {
    const sub = this.state.templateSubTab || 'apps';
    const appTpls = this.state.appTemplates || [];
    const tileTpls = this.state.templates || [];
    const canSave = Boolean(this.state.permissions?.canSaveTemplate);
    const filter = this.state.templateFilter || 'all';
    const lookerCount = appTpls.filter((t) => t.source === 'looker').length;
    const teamCount = appTpls.filter((t) => t.source !== 'looker').length;
    const visibleAppTpls =
      filter === 'looker'
        ? appTpls.filter((t) => t.source === 'looker')
        : filter === 'customer'
          ? appTpls.filter((t) => t.source !== 'looker')
          : appTpls;

    return `
      <div class="cp-tpl-list">
        <div class="cp-seg">
          <button type="button" class="cp-seg-btn ${sub === 'apps' ? 'active' : ''}" data-tpl-sub="apps">App Templates (${appTpls.length})</button>
          <button type="button" class="cp-seg-btn ${sub === 'tiles' ? 'active' : ''}" data-tpl-sub="tiles">Component Tiles (${tileTpls.length})</button>
        </div>

        ${
          sub === 'apps'
            ? `
              <div style="display:flex;flex-direction:column;gap:6px;">
                <button
                  type="button"
                  id="cp-save-app-tpl-btn"
                  class="cp-btn ${canSave ? 'cp-btn-primary' : ''}"
                  style="justify-content:center;height:34px;"
                  ${!canSave || !this.state.currentSlug ? 'disabled' : ''}
                  title="${
                    canSave
                      ? 'Save this app design & editable prompt (no query data) to the shared Template Library'
                      : 'Requires the save_template permission'
                  }"
                >${canSave ? '+ Save Current App as Template' : '🔒 Save App as Template (save_template required)'}</button>
                <div style="display:flex;gap:5px;flex-wrap:wrap;">
                  <button type="button" class="cp-mini-btn cp-app-tpl-filter ${
                    filter === 'all' ? 'cp-mini-indigo' : ''
                  }" data-tpl-filter="all">All (${appTpls.length})</button>
                  <button type="button" class="cp-mini-btn cp-app-tpl-filter ${
                    filter === 'looker' ? 'cp-mini-indigo' : ''
                  }" data-tpl-filter="looker">Looker Starters (${lookerCount})</button>
                  <button type="button" class="cp-mini-btn cp-app-tpl-filter ${
                    filter === 'customer' ? 'cp-mini-indigo' : ''
                  }" data-tpl-filter="customer">Team (${teamCount})</button>
                </div>
              </div>

              ${
                !visibleAppTpls.length
                  ? `<div style="text-align:center;color:#64748b;font-size:12px;padding:24px 10px;line-height:1.5;">
                       No team app templates saved yet.<br/>Click <strong>+ Save Current App as Template</strong> above to share a reusable design &amp; prompt.
                     </div>`
                  : visibleAppTpls
                      .map((t) => {
                        const isLooker = t.source === 'looker';
                        const ts = t.tileSummary || {};
                        const bits = [];
                        if (ts.kpis) bits.push(`${ts.kpis} KPI${ts.kpis === 1 ? '' : 's'}`);
                        if (ts.charts) bits.push(`${ts.charts} Chart${ts.charts === 1 ? '' : 's'}`);
                        if (ts.tables) bits.push(`${ts.tables} Table${ts.tables === 1 ? '' : 's'}`);
                        const promptOpen = this.state.expandedPromptId === t.id;
                        return `
                          <div class="cp-app-tpl-card">
                            <img class="cp-app-tpl-thumb" src="${esc(t.thumbnailDataUrl || '')}" alt="${esc(t.name)}" />
                            <div class="cp-app-tpl-body">
                              <div class="cp-tpl-head">
                                <span class="cp-tpl-title">${esc(t.name)}</span>
                                <span class="${isLooker ? 'cp-tpl-badge-looker' : 'cp-tpl-badge-team'}">${
                          isLooker ? 'Looker Starter' : 'Team'
                        }</span>
                              </div>
                              <div class="cp-tpl-meta">${esc(t.description || '')}</div>
                              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10.5px;color:#64748b;">
                                <span>${esc(bits.join(' · ') || 'Full Data App')}</span>
                                <div style="display:flex;align-items:center;gap:4px;">
                                  ${(t.palette || [])
                                    .slice(0, 4)
                                    .map(
                                      (hx) =>
                                        `<span style="width:9px;height:9px;border-radius:999px;background:${esc(
                                          hx
                                        )};border:1px solid rgba(15,23,42,0.14);"></span>`
                                    )
                                    .join('')}
                                  ${
                                    t.usageCount > 0
                                      ? `<span style="margin-left:3px;">· ${t.usageCount} use${
                                          t.usageCount === 1 ? '' : 's'
                                        }</span>`
                                      : ''
                                  }
                                </div>
                              </div>
                              ${
                                t.prompt
                                  ? `<div>
                                       <button type="button" class="cp-mini-btn cp-toggle-tpl-prompt" data-app-tpl-id="${esc(
                                         t.id
                                       )}" style="height:21px;font-size:10.5px;">${
                                      promptOpen ? 'Hide Prompt' : 'View Prompt'
                                    }</button>
                                       ${
                                         promptOpen
                                           ? `<div style="margin-top:5px;font-size:11px;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:7px;padding:7px 8px;line-height:1.45;">${esc(
                                               t.prompt
                                             )}</div>`
                                           : ''
                                       }
                                     </div>`
                                  : `<div style="font-size:10.5px;color:#94a3b8;font-style:italic;">Design-only template (no prompt attached)</div>`
                              }
                              <div style="display:flex;gap:6px;margin-top:2px;">
                                <button type="button" class="cp-mini-btn cp-mini-indigo cp-use-app-tpl" data-app-tpl-id="${esc(
                                  t.id
                                )}" style="flex:1;">Use Template →</button>
                                ${
                                  !isLooker && canSave
                                    ? `<button type="button" class="cp-mini-btn cp-mini-danger cp-del-app-tpl" data-app-tpl-id="${esc(
                                        t.id
                                      )}" title="Delete template">✕</button>`
                                    : ''
                                }
                              </div>
                            </div>
                          </div>
                        `;
                      })
                      .join('')
              }
            `
            : !tileTpls.length
              ? `<div style="text-align:center;color:#64748b;font-size:12.5px;padding:28px 12px;line-height:1.5;">
                   No saved component tiles yet.<br /><br />
                   Click any tile on the canvas and press <strong>⧉ Template</strong> in Format to save a reusable chart or custom component!
                 </div>`
              : tileTpls
                  .map(
                    (t) => `
                  <div class="cp-tpl-card">
                    <div class="cp-tpl-head">
                      <span class="cp-tpl-title">${esc(t.name)}</span>
                      <span class="cp-sel-badge">${esc(t.tag || 'component')}</span>
                    </div>
                    <div class="cp-tpl-meta">${esc(t.description || '')}</div>
                    ${
                      t.fields?.length
                        ? `<div class="cp-tpl-fields">${esc(t.fields.slice(0, 4).join(', '))}</div>`
                        : ''
                    }
                    <div style="display:flex;gap:6px;margin-top:4px;">
                      <button class="cp-mini-btn cp-mini-indigo cp-tpl-add" data-tid="${esc(t.id)}">+ Add to Canvas</button>
                      <button class="cp-mini-btn cp-tpl-rebind" data-tid="${esc(t.id)}">✦ Add & Rebind</button>
                      <button class="cp-mini-btn cp-mini-danger cp-tpl-del" style="margin-left:auto;" data-tid="${esc(t.id)}">✕</button>
                    </div>
                  </div>`
                  )
                  .join('')
        }
      </div>
    `;
  }

  renderModal() {
    if (!this.state.modal) return '';

    if (this.state.modal === 'skills') {
      const se = this.state.skillEditor;
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal" style="width:min(620px, 94vw); max-height:88vh; overflow-y:auto;">
            <h3>Agent Skills (Loaded into Gemini 4)</h3>
            <div style="font-size:12px;color:#475569;">
              Built-in Looker Data Apps skills are always active. Add any custom Markdown skill below (e.g. design guidelines, LookML rules, or custom visualization patterns) and Gemini follows it immediately.
            </div>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${(this.state.builtInSkills || [])
                .map(
                  (s) => `
                <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 10px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;font-size:12px;">
                  <span><strong>${esc(s.name)}</strong> <span class="cp-pill cp-pill-green" style="margin-left:6px;">v${esc(
                    s.version || '1.3.0'
                  )} · Built-in</span></span>
                  <span style="color:#059669;font-weight:600;">Active</span>
                </div>`
                )
                .join('')}
              ${(this.state.userSkills || [])
                .map(
                  (s) => `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;font-size:12px;">
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;min-width:0;flex:1;">
                    <input type="checkbox" class="cp-skill-toggle" data-sid="${esc(s.id)}" ${s.enabled ? 'checked' : ''} />
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>${esc(
                      s.name
                    )}</strong> <span style="color:#64748b;">— ${esc((s.description || '').slice(0, 60))}</span></span>
                  </label>
                  <div style="display:flex;gap:4px;">
                    <button class="cp-mini-btn cp-skill-edit" data-sid="${esc(s.id)}">Edit</button>
                    <button class="cp-mini-btn cp-mini-danger cp-skill-del" data-sid="${esc(s.id)}">✕</button>
                  </div>
                </div>`
                )
                .join('')}
            </div>

            <div style="border-top:1px solid #e2e8f0;padding-top:10px;display:flex;flex-direction:column;gap:8px;">
              <div style="font-size:12.5px;font-weight:700;color:#0f172a;">
                ${se.id ? `Edit Skill: ${esc(se.name)}` : '+ Add Skill (Paste Markdown)'}
              </div>
              <div class="cp-field">
                <label>Skill Name (optional — auto-detected from YAML or # Heading)</label>
                <input id="cp-skill-name" placeholder="e.g. Executive Brand Style Guide" value="${esc(se.name)}" />
              </div>
              <div class="cp-field">
                <label>Skill Markdown (SKILL.md)</label>
                <textarea id="cp-skill-md" rows="8" style="border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;resize:vertical;" placeholder="---\nname: my-custom-skill\ndescription: Rules for the Gemini agent...\n---\n\n# Instructions\n- Always use...">${esc(
                  se.markdown
                )}</textarea>
              </div>
              <div style="display:flex;justify-content:flex-end;gap:8px;">
                ${se.id ? `<button id="cp-skill-new-clear" class="cp-btn">New Blank</button>` : ''}
                <button id="cp-modal-close" class="cp-btn">Close</button>
                <button id="cp-skill-save-go" class="cp-btn cp-btn-primary" ${se.busy ? 'disabled' : ''}>${
                  se.busy ? 'Saving…' : 'Save Skill'
                }</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'import') {
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal">
            <h3>Import Published Data App from Looker</h3>
            <div style="font-size:12.5px;color:#475569;">
              Enter a Looker Data App ID. Copilot pulls the live ES module bundle directly from Looker and links Republish back to that data app.
            </div>
            <div class="cp-field">
              <label>Looker Data App ID</label>
              <input id="cp-import-id" placeholder="e.g. 578 (Cymbal Globe) or 576 (Adirondack)" />
            </div>
            ${
              this.state.publishedDashboards.length
                ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">
                    ${this.state.publishedDashboards
                      .slice(0, 8)
                      .map(
                        (d) =>
                          `<button class="cp-chip cp-quick-import" data-dash="${esc(d.dashboardId)}">#${esc(
                            d.dashboardId
                          )} · ${esc(d.title.slice(0, 26))}</button>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
              <button id="cp-modal-close" class="cp-btn">Cancel</button>
              <button id="cp-import-go" class="cp-btn cp-btn-primary">Import from Looker</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'template-name') {
      const defName = this.state.selectedTile?.title || 'Reusable Component';
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal">
            <h3>Save Element as Personal Template</h3>
            <div style="font-size:12.5px;color:#475569;">
              Componentizes this element into your personal reusable library so you can drop it into future Data Apps (or ask Gemini to rebind it to another LookML explore).
            </div>
            <div class="cp-field">
              <label>Template Name</label>
              <input id="cp-tpl-name-input" value="${esc(defName)}" />
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;">
              <button id="cp-modal-close" class="cp-btn">Cancel</button>
              <button id="cp-tpl-save-go" class="cp-btn cp-btn-primary">Save Template</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'github-export') {
      const gs = this.state.githubState;
      const audit = gs.audit;
      const blockers = audit?.blockers || [];
      const warnings = audit?.warnings || [];
      const models = audit?.models || [];
      const canExport = !gs.loading && audit && audit.safeToExport && gs.confirmedNoProprietary;

      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal" style="width:min(760px,95vw);max-height:90vh;overflow-y:auto;">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <div>
                <h3 style="margin:0;">⇪ Export Data App to GitHub</h3>
                <div style="font-size:12px;color:#64748b;margin-top:2px;">
                  Packages <code>app.js</code> and a generated <code>README.md</code> after a proprietary-data safety audit.
                </div>
              </div>
              <button id="cp-modal-close" class="cp-mini-btn">✕</button>
            </div>

            ${
              gs.loading
                ? `<div style="padding:26px 12px;text-align:center;color:#475569;font-size:13px;">
                     Auditing <code>app.js</code> for secrets &amp; preparing GitHub export package…
                   </div>`
                : `
                  <div style="border:1px solid ${
                    blockers.length ? '#fecaca' : warnings.length ? '#fde68a' : '#a7f3d0'
                  };background:${
                    blockers.length ? '#fef2f2' : warnings.length ? '#fffbeb' : '#ecfdf5'
                  };border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;font-size:12px;">
                    <div style="font-weight:700;color:${
                      blockers.length ? '#991b1b' : warnings.length ? '#92400e' : '#065f46'
                    };">
                      ${
                        blockers.length
                          ? `✕ ${blockers.length} Security Blocker(s) — Remove secrets before exporting`
                          : `✓ Zero Secrets Detected${warnings.length ? ` · ${warnings.length} item(s) to review` : ' · Clean'}`
                      }
                    </div>
                    ${blockers.map((b) => `<div style="color:#991b1b;">• ${esc(b.message)}</div>`).join('')}
                    ${warnings.map((w) => `<div style="color:#78350f;">• ${esc(w.message)}</div>`).join('')}
                    ${
                      models.length
                        ? `<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;">
                             ${models
                               .map(
                                 (m) =>
                                   `<span class="cp-pill ${
                                     m.classification === 'public-demo' ? 'cp-pill-green' : ''
                                   }" style="${
                                     m.classification === 'public-demo'
                                       ? ''
                                       : 'background:#fef3c7;color:#92400e;border-color:#fcd34d;'
                                   }">◆ ${esc(m.model)} (${
                                     m.classification === 'public-demo' ? 'Public / Demo' : 'Verify Non-Proprietary'
                                   })</span>`
                               )
                               .join('')}
                           </div>`
                        : ''
                    }
                    <label style="display:flex;align-items:center;gap:7px;margin-top:4px;font-weight:600;color:#0f172a;cursor:pointer;">
                      <input id="cp-gh-sanitize" type="checkbox" ${gs.sanitize ? 'checked' : ''} />
                      <span>Sanitize exported <code>app.js</code> (strip internal Looker URL, Data App ID &amp; publisher metadata)</span>
                    </label>
                  </div>

                  <div style="display:grid;grid-template-columns:minmax(0,1fr) 120px minmax(0,1fr);gap:8px;">
                    <div class="cp-field">
                      <label>GitHub Repository (owner/repo)</label>
                      <input id="cp-gh-repo" value="${esc(gs.repo)}" placeholder="e.g. my-org/looker-data-apps" />
                    </div>
                    <div class="cp-field">
                      <label>Base Branch</label>
                      <input id="cp-gh-branch" value="${esc(gs.branch)}" placeholder="main" />
                    </div>
                    <div class="cp-field">
                      <label>Target Folder</label>
                      <input id="cp-gh-dir" value="${esc(gs.targetDir)}" placeholder="apps/my-app" />
                    </div>
                  </div>

                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                    <div class="cp-field">
                      <label>Commit Message</label>
                      <input id="cp-gh-msg" value="${esc(gs.commitMessage)}" />
                    </div>
                    <div class="cp-field">
                      <label>GitHub Token ${gs.hasServerToken ? '(optional — server token configured)' : '(Fine-Grained PAT: Contents RW)'}</label>
                      <input id="cp-gh-token" type="password" value="${esc(gs.token)}" placeholder="${
                        gs.hasServerToken ? 'Using server GITHUB_TOKEN' : 'github_pat_... (or download .zip below)'
                      }" />
                    </div>
                  </div>

                  <label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:600;color:#334155;cursor:pointer;">
                    <input id="cp-gh-pr" type="checkbox" ${gs.createPr ? 'checked' : ''} />
                    <span>Open as a Pull Request on a new branch (recommended instead of pushing directly to ${esc(
                      gs.branch || 'main'
                    )})</span>
                  </label>

                  <label style="display:flex;align-items:center;gap:8px;padding:9px 11px;border-radius:9px;background:#f8fafc;border:1.5px solid ${
                    gs.confirmedNoProprietary ? '#10b981' : '#cbd5e1'
                  };font-size:12.5px;font-weight:600;color:#0f172a;cursor:pointer;">
                    <input id="cp-gh-confirm-clean" type="checkbox" ${gs.confirmedNoProprietary ? 'checked' : ''} />
                    <span>I confirm <code>app.js</code> contains no proprietary or confidential data.</span>
                  </label>

                  ${
                    gs.result?.ok
                      ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:10px 12px;border-radius:9px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
                           <span>✓ Exported ${gs.result.filesCommitted?.length || 0} files to <strong>${esc(
                          gs.result.repo
                        )}</strong>!</span>
                           ${
                             gs.result.prUrl
                               ? `<a href="${esc(gs.result.prUrl)}" target="_blank" rel="noopener" style="color:#047857;font-weight:700;">Open Pull Request ↗</a>`
                               : ''
                           }
                           ${
                             gs.result.folderUrl
                               ? `<a href="${esc(gs.result.folderUrl)}" target="_blank" rel="noopener" style="color:#047857;font-weight:700;">View Folder on GitHub ↗</a>`
                               : ''
                           }
                         </div>`
                      : ''
                  }

                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;">
                    <button id="cp-gh-zip-go" class="cp-btn" ${!canExport || gs.downloading ? 'disabled' : ''}>${
                      gs.downloading ? 'Packaging .zip…' : '↓ Download Bundle (.zip)'
                    }</button>
                    <div style="display:flex;gap:8px;">
                      <button id="cp-modal-close" class="cp-btn">Close</button>
                      <button id="cp-gh-push-go" class="cp-btn cp-btn-primary" ${
                        !canExport || gs.pushing ? 'disabled' : ''
                      }>${gs.pushing ? 'Pushing to GitHub…' : gs.createPr ? '⇪ Create GitHub PR' : '⇪ Push to GitHub'}</button>
                    </div>
                  </div>
                `
            }
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'save-app-template') {
      const st = this.state.saveAppTplState;
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal" style="width:min(580px, 94vw); max-height:90vh; overflow-y:auto;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div>
                <h3 style="margin:0;">Save App as Reusable Template</h3>
                <div style="font-size:12px;color:#475569;margin-top:2px;">
                  Visible to everyone in Studio · <strong>Saves design &amp; prompt only — zero query data stored.</strong>
                </div>
              </div>
              <button id="cp-modal-close" class="cp-mini-btn">✕</button>
            </div>

            ${
              st.loading
                ? `<div style="padding:28px 12px;text-align:center;color:#475569;font-size:12.5px;">
                     Capturing live preview thumbnail &amp; extracting design brief…
                   </div>`
                : `
                  <div style="border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;background:#f8fafc;">
                    ${
                      st.thumbnailDataUrl
                        ? `<img src="${esc(st.thumbnailDataUrl)}" alt="Template Preview" style="width:100%;height:170px;object-fit:cover;object-position:top;display:block;border-bottom:1px solid #e2e8f0;" />`
                        : ''
                    }
                    <div style="padding:7px 10px;display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#475569;">
                      <span>✓ Permission verified: <strong>save_template</strong></span>
                      <button type="button" id="cp-sat-recapture" class="cp-mini-btn" style="height:22px;font-size:10.5px;">↻ Re-capture Thumbnail</button>
                    </div>
                  </div>

                  <div style="display:grid;grid-template-columns:1fr 160px;gap:8px;">
                    <div class="cp-field">
                      <label>Template Name</label>
                      <input id="cp-sat-name" value="${esc(st.name)}" placeholder="e.g. Executive Revenue Briefing" />
                    </div>
                    <div class="cp-field">
                      <label>Category</label>
                      <input id="cp-sat-cat" value="${esc(st.category)}" placeholder="Executive" />
                    </div>
                  </div>

                  <div class="cp-field">
                    <label>Short Description</label>
                    <input id="cp-sat-desc" value="${esc(st.description)}" placeholder="What makes this layout and style useful?" />
                  </div>

                  <div class="cp-field">
                    <div style="display:flex;align-items:center;justify-content:space-between;">
                      <label>Design Prompt (optional — edit or remove before saving)</label>
                      ${
                        st.prompt
                          ? `<button type="button" id="cp-sat-clear-prompt" class="cp-mini-btn" style="height:21px;font-size:10.5px;">Remove Prompt</button>`
                          : ''
                      }
                    </div>
                    <textarea id="cp-sat-prompt" rows="4" style="border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-family:inherit;font-size:12px;resize:vertical;" placeholder="Optional prompt describing the visual style & layout (leave blank to save design only)">${esc(
                      st.prompt
                    )}</textarea>
                  </div>

                  <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
                    <button id="cp-modal-close" class="cp-btn">Cancel</button>
                    <button id="cp-sat-save-go" class="cp-btn cp-btn-primary" ${st.saving ? 'disabled' : ''}>${
                      st.saving ? 'Saving Template…' : 'Save to Template Library'
                    }</button>
                  </div>
                `
            }
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'use-app-template') {
      const us = this.state.useAppTplState;
      const tpl = us.template;
      if (!tpl) return '';
      const selModelObj = (this.state.lookmlModels || []).find((m) => m.name === us.model);
      const exps = selModelObj?.explores || [];
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal" style="width:min(560px, 94vw); max-height:90vh; overflow-y:auto;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div>
                <h3 style="margin:0;">Use Template: ${esc(tpl.name)}</h3>
                <div style="font-size:12px;color:#475569;margin-top:2px;">
                  Applies this template's visual design to live LookML fields from your chosen model &amp; explore.
                </div>
              </div>
              <button id="cp-modal-close" class="cp-mini-btn">✕</button>
            </div>

            <div style="display:flex;gap:12px;align-items:flex-start;border:1px solid #e2e8f0;border-radius:10px;padding:9px;background:#f8fafc;">
              <img src="${esc(tpl.thumbnailDataUrl || '')}" alt="${esc(tpl.name)}" style="width:140px;height:86px;object-fit:cover;object-position:top;border-radius:7px;border:1px solid #cbd5e1;flex:0 0 140px;" />
              <div style="display:flex;flex-direction:column;gap:4px;min-width:0;">
                <div style="display:flex;align-items:center;gap:6px;">
                  <span class="${tpl.source === 'looker' ? 'cp-tpl-badge-looker' : 'cp-tpl-badge-team'}">${
                    tpl.source === 'looker' ? 'Looker Managed' : 'Team Template'
                  }</span>
                  ${tpl.author ? `<span style="font-size:11px;color:#64748b;">by ${esc(tpl.author)}</span>` : ''}
                </div>
                <div style="font-size:12px;color:#334155;line-height:1.4;">${esc(tpl.description || '')}</div>
                ${
                  tpl.prompt
                    ? `<button type="button" id="cp-uat-toggle-prompt" class="cp-mini-btn" style="align-self:flex-start;height:21px;font-size:10.5px;">${
                        us.showPrompt ? 'Hide Template Prompt' : 'Inspect Template Prompt'
                      }</button>`
                    : ''
                }
              </div>
            </div>

            ${
              us.showPrompt && tpl.prompt
                ? `<div style="font-size:11.5px;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;line-height:1.45;">${esc(
                    tpl.prompt
                  )}</div>`
                : ''
            }

            ${
              this.state.currentSlug
                ? `<div class="cp-seg">
                     <button type="button" class="cp-seg-btn ${us.mode === 'new' ? 'active' : ''}" data-uat-mode="new">+ Create New Data App</button>
                     <button type="button" class="cp-seg-btn ${us.mode === 'replace' ? 'active' : ''}" data-uat-mode="replace">Apply to Current App</button>
                   </div>`
                : ''
            }

            ${
              us.mode === 'replace'
                ? `<div style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e;border-radius:9px;padding:9px 11px;font-size:12px;line-height:1.45;">
                     <strong>⚠ Look-and-feel override warning:</strong> Applying this template replaces the current app's layout and styling. A snapshot of <strong>${esc(
                       this.state.currentApp?.title || this.state.currentSlug
                     )}</strong> is automatically saved in Undo History so you can revert anytime.
                   </div>`
                : ''
            }

            <div class="cp-field">
              <label>${us.mode === 'replace' ? 'App Title' : 'New App Title'}</label>
              <input id="cp-uat-title" value="${esc(us.title)}" placeholder="e.g. Q4 Revenue Briefing" />
            </div>

            <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;">
              <div class="cp-field">
                <label>Target LookML Model</label>
                <select id="cp-uat-model" style="height:36px;border:1px solid #cbd5e1;border-radius:8px;padding:0 8px;background:#fff;font-size:12.5px;">
                  ${(this.state.lookmlModels || [])
                    .map(
                      (m) =>
                        `<option value="${esc(m.name)}" ${us.model === m.name ? 'selected' : ''}>${esc(
                          m.label || m.name
                        )}</option>`
                    )
                    .join('')}
                </select>
              </div>
              <div class="cp-field">
                <label>Target Explore</label>
                <select id="cp-uat-explore" style="height:36px;border:1px solid #cbd5e1;border-radius:8px;padding:0 8px;background:#fff;font-size:12.5px;">
                  ${exps
                    .map(
                      (e) =>
                        `<option value="${esc(e.name)}" ${us.explore === e.name ? 'selected' : ''}>${esc(
                          e.label || e.name
                        )}</option>`
                    )
                    .join('')}
                </select>
              </div>
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap;">
              <button type="button" id="cp-uat-gemini-go" class="cp-btn" ${us.busy ? 'disabled' : ''}>✦ Apply &amp; Refine with Gemini</button>
              <div style="display:flex;gap:8px;">
                <button id="cp-modal-close" class="cp-btn">Cancel</button>
                <button type="button" id="cp-uat-apply-go" class="cp-btn cp-btn-primary" ${us.busy ? 'disabled' : ''}>${
                  us.busy ? 'Binding LookML…' : us.mode === 'replace' ? 'Override & Apply Template' : 'Use Template →'
                }</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'new-app') {
      const ns = this.state.newAppState;
      const slugPreview =
        String(ns.title || 'untitled-data-app')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || 'canvas-app';
      const selectedModelObj = (this.state.lookmlModels || []).find((m) => m.name === ns.model);
      const exploresForModel = selectedModelObj?.explores || [];
      const themeCards = [
        ['light', 'Daylight Light', '#f8fafc', '#ffffff', '#1a73e8'],
        ['editorial', 'Warm Editorial', '#faf8f4', '#fffdf9', '#0f766e'],
        ['dark', 'Observatory Dark', '#0b1120', '#111827', '#38bdf8'],
      ];
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal" style="width:520px;max-width:94vw;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div>
                <h3 style="margin:0;">Start a New Data App on Canvas</h3>
                <div style="font-size:12px;color:#64748b;margin-top:2px;">
                  Creates a blank 96-column draggable grid ready for LookML charts, KPIs, templates &amp; Gemini edits.
                </div>
              </div>
              <button id="cp-modal-close" class="cp-mini-btn">✕</button>
            </div>

            <div class="cp-field">
              <label>App Title</label>
              <input id="cp-new-app-title" value="${esc(ns.title)}" placeholder="e.g. Executive Revenue Pulse or Adirondack Water Lab" />
              <div style="font-size:11px;color:#64748b;margin-top:3px;">Folder: <code>apps/${esc(slugPreview)}/app.js</code></div>
            </div>

            <div class="cp-field">
              <label>Canvas Theme</label>
              <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
                ${themeCards
                  .map(
                    ([k, lbl, bg, surf, acc]) => `
                      <button type="button" class="cp-new-theme-btn" data-theme="${k}" style="padding:10px;border-radius:10px;border:${
                        ns.theme === k ? '2px solid #1a73e8' : '1px solid #cbd5e1'
                      };background:${bg};text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:6px;">
                        <div style="display:flex;gap:4px;align-items:center;">
                          <span style="width:14px;height:14px;border-radius:4px;background:${surf};border:1px solid rgba(148,163,184,0.4);"></span>
                          <span style="width:22px;height:6px;border-radius:999px;background:${acc};"></span>
                        </div>
                        <span style="font-size:11.5px;font-weight:700;color:${k === 'dark' ? '#f8fafc' : '#0f172a'};">${lbl}</span>
                      </button>
                    `
                  )
                  .join('')}
              </div>
            </div>

            <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;">
              <div class="cp-field">
                <label>Starting LookML Model (optional)</label>
                <select id="cp-new-app-model" style="height:34px;border:1px solid #cbd5e1;border-radius:8px;padding:0 8px;background:#fff;font-size:12.5px;">
                  <option value="">Pick on Canvas later</option>
                  ${(this.state.lookmlModels || [])
                    .map(
                      (m) =>
                        `<option value="${esc(m.name)}" ${ns.model === m.name ? 'selected' : ''}>${esc(
                          m.label || m.name
                        )} (${(m.explores || []).length})</option>`
                    )
                    .join('')}
                </select>
              </div>
              <div class="cp-field">
                <label>Starting Explore (optional)</label>
                <select id="cp-new-app-explore" style="height:34px;border:1px solid #cbd5e1;border-radius:8px;padding:0 8px;background:#fff;font-size:12.5px;" ${
                  !ns.model ? 'disabled' : ''
                }>
                  <option value="">All explores in model</option>
                  ${exploresForModel
                    .map(
                      (e) =>
                        `<option value="${esc(e.name)}" ${ns.explore === e.name ? 'selected' : ''}>${esc(
                          e.label || e.name
                        )}</option>`
                    )
                    .join('')}
                </select>
              </div>
            </div>

            <div class="cp-field">
              <label>Tabs (optional — comma-separated, leave blank for single page)</label>
              <input id="cp-new-app-tabs" value="${esc(ns.tabs)}" placeholder="e.g. Overview, Breakdown, Details" />
            </div>

            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
              <button id="cp-modal-close" class="cp-btn">Cancel</button>
              <button id="cp-new-app-go" class="cp-btn cp-btn-primary" ${ns.busy ? 'disabled' : ''}>
                ${ns.busy ? 'Creating Canvas…' : 'Start Building on Canvas →'}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.state.modal === 'republish') {
      const rs = this.state.republishState;
      const isNew = rs.publishMode === 'new';
      const pubName = rs.publisherName || this.state.lookerOAuthUser?.display_name || '';
      const folders = this.state.publishFolders || [];
      return `
        <div class="cp-modal-bg" id="cp-modal-bg">
          <div class="cp-modal">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <h3 style="margin:0;">Publish to Looker</h3>
              ${
                pubName
                  ? `<span class="cp-pill cp-pill-green" title="Published directly under this Looker user's permissions">● Publishing as ${esc(
                      pubName
                    )}</span>`
                  : ''
              }
            </div>
            <div class="cp-seg">
              <button class="cp-seg-btn ${!isNew ? 'active' : ''}" data-pub-mode="update">
                Update Current ${rs.sourceDashboardId ? `(#${esc(rs.sourceDashboardId)})` : 'Data App'}
              </button>
              <button class="cp-seg-btn ${isNew ? 'active' : ''}" data-pub-mode="new">
                + Publish as New Data App
              </button>
            </div>
            <div class="cp-field">
              <label>Data App Title</label>
              <input id="cp-pub-title" value="${esc(rs.title)}" />
            </div>
            ${
              !isNew
                ? `<div class="cp-field">
                    <label>Target Looker Data App ID</label>
                    <input id="cp-pub-dash-id" value="${esc(rs.dashboardId)}" placeholder="e.g. 578" />
                  </div>`
                : `<div class="cp-field">
                    <label>Target Looker Folder</label>
                    <select id="cp-pub-folder" style="height:36px;border:1px solid #cbd5e1;border-radius:8px;padding:0 8px;background:#fff;font-size:12.5px;" ${
                      this.state.publishFoldersLoading ? 'disabled' : ''
                    }>
                      ${
                        this.state.publishFoldersLoading
                          ? `<option value="">Loading editable Looker folders…</option>`
                          : folders.length
                            ? folders
                                .map(
                                  (f) =>
                                    `<option value="${esc(f.id)}" ${String(rs.folderId) === String(f.id) ? 'selected' : ''}>${esc(
                                      f.name
                                    )}</option>`
                                )
                                .join('')
                            : `<option value="">My Folder (Personal)</option>`
                      }
                    </select>
                  </div>
                  <div style="font-size:12px;color:#475569;background:#f8fafc;border:1px solid #e2e8f0;padding:8px 10px;border-radius:8px;">
                    Creates a brand-new Looker Data App in the selected folder under your Looker permissions without modifying ${
                      rs.sourceDashboardId ? `Data App #${esc(rs.sourceDashboardId)}` : 'any existing Data App'
                    }.
                  </div>`
            }
            <div style="font-size:12px;font-weight:600;color:${
              rs.verifying ? '#475569' : rs.verifyOk ? '#065f46' : '#991b1b'
            };">
              ${
                rs.verifying
                  ? 'Running pre-flight checks…'
                  : rs.verifyOk
                    ? '✓ Verified cleanly (Syntax, Tile Safety & Looker Queries)'
                    : '✕ Pre-flight check needs attention'
              }
            </div>
            ${rs.verifyOutput && !rs.result ? `<pre class="cp-pre">${esc(rs.verifyOutput)}</pre>` : ''}
            ${
              rs.userMismatchMsg
                ? `<div style="background:#fef3c7;border:1px solid #fcd34d;color:#92400e;padding:9px;border-radius:8px;font-size:12px;">
                    ${esc(rs.userMismatchMsg)}
                  </div>`
                : ''
            }
            ${
              rs.result?.ok
                ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:10px;border-radius:8px;font-size:12.5px;">
                    ✓ ${isNew ? 'Published new data app!' : 'Updated data app!'} ${
                      rs.result.dashboardUrl
                        ? `<a href="${esc(rs.result.dashboardUrl)}" target="_blank" rel="noopener" style="color:#047857;font-weight:700;">Open Looker Data App #${esc(
                            rs.result.dashboardId || ''
                          )} ↗</a>`
                        : ''
                    }
                  </div>`
                : ''
            }
            <div style="display:flex;justify-content:flex-end;gap:8px;">
              <button id="cp-modal-close" class="cp-btn">Close</button>
              ${
                rs.userMismatchMsg
                  ? `<button id="cp-pub-confirm-overwrite" class="cp-btn cp-btn-emerald" ${rs.busy ? 'disabled' : ''}>Confirm Overwrite</button>`
                  : `<button id="cp-pub-confirm" class="cp-btn cp-btn-emerald" ${
                      rs.busy || rs.verifying || rs.verifyOk === false ? 'disabled' : ''
                    }>${
                      rs.busy
                        ? 'Publishing…'
                        : isNew
                          ? 'Publish New Data App'
                          : `Update Data App ${rs.dashboardId ? `#${esc(rs.dashboardId)}` : ''}`
                    }</button>`
              }
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  bindEvents() {
    // Workspace Mode Switcher (Agent-Only Mode <-> Canvas Mode)
    this.querySelector('#cp-view-agent')?.addEventListener('click', () => this.setWorkspaceView('agent'));
    this.querySelector('#cp-view-canvas')?.addEventListener('click', () => this.setWorkspaceView('canvas'));
    this.querySelector('#cp-open-canvas-top')?.addEventListener('click', () => this.setWorkspaceView('canvas'));
    this.querySelector('#cp-hero-open-canvas')?.addEventListener('click', () => this.setWorkspaceView('canvas'));
    this.querySelector('#cp-agent-canvas-btn')?.addEventListener('click', () => this.setWorkspaceView('canvas'));
    this.querySelector('#cp-top-skills-btn')?.addEventListener('click', () => this.openSkillsModal());
    this.querySelector('#cp-agent-skills-btn')?.addEventListener('click', () => this.openSkillsModal());

    // Grid Snap vs Free Overlap Mode toggle
    this.querySelector('#cp-snap-mode-btn')?.addEventListener('click', () => this.setOverlapMode(false));
    this.querySelector('#cp-overlap-mode-btn')?.addEventListener('click', () => this.setOverlapMode(true));

    // Agent-Only Mode Composer, Multimodal Uploads, Voice & Starter Cards
    this.querySelector('#cp-agent-attach-btn')?.addEventListener('click', () => {
      this.querySelector('#cp-agent-file-input')?.click();
    });
    this.querySelector('#cp-agent-file-input')?.addEventListener('change', async (e) => {
      const files = e.target.files;
      if (files && files.length) await this.addFilesToComposer(files);
      e.target.value = '';
    });
    this.querySelectorAll('.cp-att-rm[data-rm-att]').forEach((btn) =>
      btn.addEventListener('click', () => this.removePendingAttachment(btn.dataset.rmAtt))
    );
    this.querySelector('#cp-voice-rec-btn')?.addEventListener('click', () => this.startVoiceRecording());
    this.querySelector('#cp-voice-cancel')?.addEventListener('click', () => this.cancelVoiceRecording());
    this.querySelector('#cp-voice-attach')?.addEventListener('click', () => this.stopVoiceRecording(false));
    this.querySelector('#cp-voice-send')?.addEventListener('click', () => this.stopVoiceRecording(true));
    this.querySelector('#cp-voice-speak-toggle')?.addEventListener('click', () => {
      this.state.voice.speakReplies = !this.state.voice.speakReplies;
      if (!this.state.voice.speakReplies) this.stopSpeaking();
      this.render();
      this.showToast(
        this.state.voice.speakReplies ? 'Voice replies enabled' : 'Voice replies muted',
        'info'
      );
    });
    this.querySelectorAll('.cp-speak-msg').forEach((btn) =>
      btn.addEventListener('click', () => {
        const msg = this.state.messages[Number(btn.dataset.msgIdx)];
        if (msg?.text) this.speakText(msg.text);
      })
    );

    const agentStage = this.querySelector('#cp-agent-stage');
    if (agentStage && !agentStage._cpDropBound) {
      agentStage._cpDropBound = true;
      agentStage.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          if (!this.state.isDragOverAgent) {
            this.state.isDragOverAgent = true;
            this.querySelector('#cp-agent-composer-pill')?.classList.add('drag-over');
          }
        }
      });
      agentStage.addEventListener('dragleave', (e) => {
        if (!agentStage.contains(e.relatedTarget)) {
          this.state.isDragOverAgent = false;
          this.querySelector('#cp-agent-composer-pill')?.classList.remove('drag-over');
        }
      });
      agentStage.addEventListener('drop', async (e) => {
        e.preventDefault();
        this.state.isDragOverAgent = false;
        this.querySelector('#cp-agent-composer-pill')?.classList.remove('drag-over');
        if (e.dataTransfer?.files?.length) {
          await this.addFilesToComposer(e.dataTransfer.files);
        }
      });
    }

    this.querySelector('#cp-agent-model-picker')?.addEventListener('change', (e) => {
      this.state.selectedModel = e.target.value;
    });
    this.querySelector('#cp-agent-send-btn')?.addEventListener('click', () => this.sendChatMessage());
    const agentInp = this.querySelector('#cp-agent-input');
    if (agentInp) {
      agentInp.addEventListener('input', () => {
        agentInp.style.height = 'auto';
        agentInp.style.height = `${Math.min(160, agentInp.scrollHeight)}px`;
      });
      agentInp.addEventListener('paste', async (e) => {
        const items = Array.from(e.clipboardData?.items || []);
        const mediaFiles = items
          .filter((it) => it.kind === 'file' && /^(image|video|audio)\//.test(it.type))
          .map((it) => it.getAsFile())
          .filter(Boolean);
        if (mediaFiles.length) {
          e.preventDefault();
          await this.addFilesToComposer(mediaFiles);
        }
      });
      agentInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this.sendChatMessage();
        }
      });
    }
    this.querySelector('#cp-agent-new-chat')?.addEventListener('click', () => {
      this.state.messages = this.state.messages.filter((m) => m.isWelcome);
      this.render();
      setTimeout(() => this.querySelector('#cp-agent-input')?.focus(), 30);
    });
    this.querySelectorAll('.cp-starter-card[data-prompt]').forEach((btn) =>
      btn.addEventListener('click', () => this.sendChatMessage(btn.dataset.prompt))
    );
    this.querySelectorAll('.cp-agent-open-canvas').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const targetSlug = btn.dataset.slug;
        if (targetSlug && targetSlug !== this.state.currentSlug) {
          await this.loadApp(targetSlug, false);
        }
        this.setWorkspaceView('canvas');
      })
    );
    this.querySelectorAll('.cp-agent-publish-btn').forEach((btn) =>
      btn.addEventListener('click', () => this.openRepublishModal())
    );

    this.querySelector('#cp-iap-signin-btn')?.addEventListener('click', () => {
      this.handleGoogleIapSignIn();
    });
    this.querySelector('#cp-iap-retry-btn')?.addEventListener('click', () => {
      this._bootstrapApp(true);
    });
    this.querySelector('#cp-iap-standalone-btn')?.addEventListener('click', () => {
      this.sdk.openStandaloneApp();
    });
    this.querySelector('#cp-looker-oauth-btn')?.addEventListener('click', () => {
      this.handleLookerOAuthClick(false);
    });
    this.querySelector('#cp-looker-oauth-sametab')?.addEventListener('click', () => {
      this.handleLookerOAuthClick(true);
    });
    this.querySelector('#cp-looker-signin-top')?.addEventListener('click', () => {
      this.handleLookerOAuthClick(false);
    });
    this.querySelector('#cp-looker-signout-btn')?.addEventListener('click', () => {
      this.handleLookerSignOut();
    });

    this.querySelector('#cp-app-picker')?.addEventListener('change', (e) => this.loadApp(e.target.value));
    this.querySelector('#cp-new-app-btn')?.addEventListener('click', () => this.openNewAppModal());
    this.querySelector('#cp-empty-new-btn')?.addEventListener('click', () => this.openNewAppModal());
    this.querySelector('#cp-empty-import-btn')?.addEventListener('click', () => this.openImportModal());
    this.querySelector('#cp-import-btn')?.addEventListener('click', () => this.openImportModal());
    this.querySelector('#cp-data-btn')?.addEventListener('click', () => this.openDataTab());
    this.querySelector('#cp-convert-grid-btn')?.addEventListener('click', () => this.handleConvertToGrid());
    this.querySelector('#cp-undo-btn')?.addEventListener('click', () => this.handleUndo());
    this.querySelector('#cp-redo-btn')?.addEventListener('click', () => this.handleRedo());
    this.querySelector('#cp-repub-btn')?.addEventListener('click', () => this.openRepublishModal());

    this.querySelector('#cp-qb-edit')?.addEventListener('click', () => {
      if (!this.state.editMode) {
        this.state.editMode = true;
        const iframe = this.querySelector('#cp-live-frame');
        iframe?.contentWindow?.postMessage({ type: 'copilot:set-edit-mode', editMode: true }, '*');
        this.render();
      }
    });
    this.querySelector('#cp-qb-interact')?.addEventListener('click', () => {
      if (this.state.editMode) {
        this.state.editMode = false;
        this.state.selectedTile = null;
        const iframe = this.querySelector('#cp-live-frame');
        iframe?.contentWindow?.postMessage({ type: 'copilot:set-edit-mode', editMode: false }, '*');
        this.render();
      }
    });
    this.querySelector('#cp-qb-pick-btn')?.addEventListener('click', () => {
      this.setPickElementMode(!this.state.pickElementMode);
    });
    this.querySelector('#cp-qb-format-btn')?.addEventListener('click', () => {
      this.focusPanel('format');
    });
    this.querySelector('#cp-qb-queries-btn')?.addEventListener('click', () => {
      this.focusPanel('queries');
    });
    this.querySelector('#cp-toggle-agent-panel')?.addEventListener('click', () => {
      this.toggleAgentPanel();
    });

    this.querySelectorAll('.cp-tab').forEach((btn) =>
      btn.addEventListener('click', () => {
        const tid = btn.dataset.tab;
        const edge = btn.dataset.tabEdge || this._panelDockOf(tid);
        if (edge === 'float') {
          this.bringFloatToFront(tid);
          return;
        }
        if (tid === 'data') {
          this.openDataTab();
        } else {
          this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [edge]: tid };
          this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [edge]: false };
          this.state.sidebarTab = tid;
          this.render();
        }
      })
    );
    this.querySelectorAll('[data-undock-tab]').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.undockTab(btn.dataset.undockTab);
      })
    );
    this.querySelectorAll('[data-dock-edge]').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.dockTab(btn.dataset.dockTabId, btn.dataset.dockEdge);
      })
    );
    this.querySelectorAll('[data-collapse-edge]').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleEdgeCollapse(btn.dataset.collapseEdge);
      })
    );
    this.querySelectorAll('[data-expand-edge]').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const edge = btn.dataset.expandEdge;
        const tab = btn.dataset.expandTab;
        this.state.edgeCollapsed = { ...(this.state.edgeCollapsed || {}), [edge]: false };
        if (tab) {
          this.state.activeEdgeTab = { ...(this.state.activeEdgeTab || {}), [edge]: tab };
          this.state.sidebarTab = tab;
          if (tab === 'data') {
            this.openDataTab();
            return;
          }
        }
        this.render();
      })
    );
    this.querySelectorAll('[data-dock-drag]').forEach((bar) => {
      const tid = bar.dataset.dockDrag;
      bar.addEventListener('mousedown', (e) => this._startPanelDrag(tid, e, { fromDocked: true }));
    });
    this.querySelectorAll('[data-resize-edge]').forEach((handle) => {
      const edge = handle.dataset.resizeEdge;
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const dockEl = this.querySelector(`#cp-dock-${edge}`);
        if (!dockEl) return;
        const iframe = this.querySelector('#cp-live-frame');
        if (iframe) iframe.style.pointerEvents = 'none';
        handle.classList.add('dragging');
        const isVert = edge === 'left' || edge === 'right';
        const startPos = isVert ? e.clientX : e.clientY;
        const startSize = Math.round(isVert ? dockEl.getBoundingClientRect().width : dockEl.getBoundingClientRect().height);
        const minSize = isVert ? 240 : 140;
        const maxSize = isVert ? Math.round((window.innerWidth || 1440) * 0.65) : Math.round((window.innerHeight || 900) * 0.65);
        const onMove = (mv) => {
          const delta = (isVert ? mv.clientX : mv.clientY) - startPos;
          const signed = edge === 'left' || edge === 'top' ? delta : -delta;
          const next = Math.max(minSize, Math.min(maxSize, startSize + signed));
          this.state.dockSizes[edge] = next;
          dockEl.style.flexBasis = `${next}px`;
        };
        const onUp = () => {
          if (iframe) iframe.style.pointerEvents = '';
          handle.classList.remove('dragging');
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    });
    this.querySelectorAll('.cp-float-win').forEach((winEl) => {
      const tid = winEl.dataset.floatTab;
      winEl.addEventListener('mousedown', () => this.bringFloatToFront(tid));
      const head = winEl.querySelector('[data-float-drag]');
      head?.addEventListener('mousedown', (e) => {
        this.bringFloatToFront(tid);
        this._startPanelDrag(tid, e, { fromDocked: false, winEl });
      });
    });

    // Format & Setup Pane bindings (Chart Type, X/Y Dropzones, Sort/Limit, Style, Format Painter, Element Picker)
    this.querySelector('#cp-pick-el-btn')?.addEventListener('click', () => {
      this.setPickElementMode(!this.state.pickElementMode);
    });
    this.querySelectorAll('[data-fmt-sub]').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.formatSubTab = btn.dataset.fmtSub;
        this.render();
      })
    );
    const selT = this.state.selectedTile;
    if (selT) {
      this.querySelector('#cp-fmt-rename-btn')?.addEventListener('click', () => {
        const val = this.querySelector('#cp-fmt-title')?.value?.trim();
        if (val) this.runCanvasAction({ action: 'update_props', selector: selT, title: val });
      });
      this.querySelector('#cp-fmt-title')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const val = e.target.value.trim();
          if (val) this.runCanvasAction({ action: 'update_props', selector: selT, title: val });
        }
      });
      this.querySelector('#cp-fmt-front-btn')?.addEventListener('click', () => this.handleLayerTile(selT, 'front'));
      this.querySelector('#cp-fmt-back-btn')?.addEventListener('click', () => this.handleLayerTile(selT, 'back'));
      this.querySelector('#cp-fmt-preview-btn')?.addEventListener('click', () => {
        const q = (this.state.currentApp?.queries || []).find((x) => x.tileId === selT.id) || {
          title: selT.title,
          model: selT.model,
          explore: selT.explore,
          fields: selT.fields,
          filters: selT.filters || {},
          sorts: selT.sorts || [],
        };
        this.runDataPreview(false, q);
      });
      this.querySelector('#cp-fmt-explore-btn')?.addEventListener('click', () => {
        const q = (this.state.currentApp?.queries || []).find((x) => x.tileId === selT.id) || {
          title: selT.title,
          model: selT.model,
          explore: selT.explore,
          fields: selT.fields,
          sorts: selT.sorts,
          limit: selT.limit,
          exploreUrl: selT.exploreUrl,
        };
        this.openExploreFromQuery(q);
      });
      this.querySelector('#cp-fmt-tpl-btn')?.addEventListener('click', () => {
        this.state.modal = 'template-name';
        this.render();
      });
      this.querySelector('#cp-fmt-ask-btn')?.addEventListener('click', () => {
        this.focusPanel('agent');
        const inp = this.querySelector('#cp-chat-input');
        if (inp) {
          inp.focus();
          if (!inp.value) inp.placeholder = `Ask Gemini to edit "${selT.title}"...`;
        }
      });
      this.querySelector('#cp-fmt-float-data')?.addEventListener('click', () => {
        if (!this.state.undockedTabs?.data) this.undockTab('data');
        else this.bringFloatToFront('data');
      });
      this.querySelector('#cp-fmt-del-btn')?.addEventListener('click', () => this.handleDeleteTile(selT));
      this.querySelector('#cp-fmt-suggest-btn')?.addEventListener('click', () =>
        this.handleSuggestDataForChart(selT.id, selT.type || 'column')
      );
      this.querySelectorAll('.cp-fmt-viz-pick').forEach((btn) =>
        btn.addEventListener('click', () => {
          this.applyTileDataConfig(selT, { vizType: btn.dataset.fmtViz });
        })
      );
      this.querySelectorAll('.cp-slot-rm').forEach((btn) =>
        btn.addEventListener('click', () => {
          const { dims, meas } = this._classifyTileFields(selT);
          const f = btn.dataset.rmField;
          const nextDims = btn.dataset.rmKind === 'dim' ? dims.filter((x) => x !== f) : dims;
          const nextMeas = btn.dataset.rmKind === 'measure' ? meas.filter((x) => x !== f) : meas;
          if (!nextDims.length && !nextMeas.length) {
            this.showToast('Keep at least one field on a live chart, or add another field first.', 'info');
            return;
          }
          this.applyTileDataConfig(selT, { dimensions: nextDims, measures: nextMeas });
        })
      );
      this.querySelector('#cp-slot-add-dim')?.addEventListener('change', (e) => {
        const f = e.target.value;
        if (!f) return;
        const { dims, meas } = this._classifyTileFields(selT);
        this.applyTileDataConfig(selT, { dimensions: [...dims, f], measures: meas.filter((x) => x !== f) });
      });
      this.querySelector('#cp-slot-add-meas')?.addEventListener('change', (e) => {
        const f = e.target.value;
        if (!f) return;
        const { dims, meas } = this._classifyTileFields(selT);
        this.applyTileDataConfig(selT, { dimensions: dims.filter((x) => x !== f), measures: [...meas, f] });
      });
      const applySortLimit = () => {
        const sf = this.querySelector('#cp-slot-sort-field')?.value || '';
        const sd = this.querySelector('#cp-slot-sort-dir')?.value || 'desc';
        const lim = this.querySelector('#cp-slot-limit')?.value || '20';
        this.applyTileDataConfig(selT, { sortField: sf, sortDir: sd, limit: lim });
      };
      this.querySelector('#cp-slot-sort-field')?.addEventListener('change', applySortLimit);
      this.querySelector('#cp-slot-sort-dir')?.addEventListener('change', applySortLimit);
      this.querySelector('#cp-slot-limit')?.addEventListener('change', applySortLimit);

      // Drag-and-drop LookML fields directly into the X-Axis or Y-Axis dropzones!
      this.querySelectorAll('[data-slot-drop]').forEach((zone) => {
        zone.addEventListener('dragover', (e) => {
          if (!this._dragPayload || this._dragPayload.kind !== 'field') return;
          e.preventDefault();
          zone.classList.add('drag-over');
        });
        zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
        zone.addEventListener('drop', (e) => {
          e.preventDefault();
          zone.classList.remove('drag-over');
          const p = this._dragPayload;
          this._dragPayload = null;
          this._setCanvasDropShield(false);
          if (!p || p.kind !== 'field') return;
          const slotKind = zone.dataset.slotDrop; // 'dim' | 'measure'
          const { dims, meas } = this._classifyTileFields(selT);
          const sameSource = !selT.isEmptyChart && (!p.model || !selT.model || p.model === selT.model) && (!p.explore || !selT.explore || p.explore === selT.explore);
          const baseDims = sameSource ? dims : [];
          const baseMeas = sameSource ? meas : [];
          const nextDims = slotKind === 'dim' ? [...new Set([...baseDims, p.field])] : baseDims.filter((x) => x !== p.field);
          const nextMeas = slotKind === 'measure' ? [...new Set([...baseMeas, p.field])] : baseMeas.filter((x) => x !== p.field);
          this.applyTileDataConfig(selT, {
            model: p.model || selT.model,
            explore: p.explore || selT.explore,
            dimensions: nextDims,
            measures: nextMeas,
          });
        });
      });

      this.querySelector('#cp-fmt-copy-btn')?.addEventListener('click', () => this.handleCopyFormat(selT));
      this.querySelector('#cp-fmt-paste-btn')?.addEventListener('click', () => this.handlePasteFormat(selT));
      this.querySelector('#cp-fmt-apply-all-btn')?.addEventListener('click', () => this.handleApplyFormatToAll(selT));
      this.querySelector('#cp-picked-clear')?.addEventListener('click', () => {
        this.state.pickedElement = null;
        this.render();
      });
      this.querySelectorAll('.cp-picked-scope').forEach((btn) =>
        btn.addEventListener('click', () => {
          if (this.state.pickedElement) {
            this.state.pickedElement = {
              ...this.state.pickedElement,
              useGroup: btn.dataset.useGroup === '1',
            };
            this.render();
          }
        })
      );
      this.querySelectorAll('.cp-custom-el-picker').forEach((inp) =>
        inp.addEventListener('change', (e) => {
          const prop = inp.dataset.ceProp;
          const hex = this._normHex(e.target.value);
          const hbox = this.querySelector(`.cp-custom-el-hex[data-ce-prop="${prop}"]`);
          if (hbox) hbox.value = hex.toUpperCase();
          this.applyCustomElementColor(selT, this.state.pickedElement, prop, hex);
        })
      );
      this.querySelectorAll('.cp-custom-el-hex').forEach((inp) => {
        const go = () => this.applyCustomElementColor(selT, this.state.pickedElement, inp.dataset.ceProp, inp.value);
        inp.addEventListener('change', go);
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            go();
          }
        });
      });
      this.querySelectorAll('.cp-ov-rm').forEach((btn) =>
        btn.addEventListener('click', () => {
          this.removeCustomElementOverride(selT, btn.dataset.ovSel, btn.dataset.ovShadow === '1');
        })
      );
      this.querySelectorAll('.cp-pal-tpl-btn').forEach((btn) =>
        btn.addEventListener('click', () => {
          const tpl = COLOR_PALETTE_TEMPLATES.find((p) => p.id === btn.dataset.palTpl);
          if (!tpl) return;
          this.applyTileFormatPatch(selT, {
            primaryColor: tpl.colors[0],
            palette: [...tpl.colors],
          });
          this.showToast(`Applied "${tpl.name}" color palette`, 'success');
        })
      );

      // Style & Colors controls (paired color dropper + hex inputs, palette, KPI sparkline/text/delta, legend, axes, shapes)
      const commitColorKey = (key, rawHex) => {
        if (!/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(rawHex || '').trim())) return;
        const hex = this._normHex(rawHex);
        // Sync ALL matching swatches & hex inputs (including Clicked Element banner + section row!)
        this.querySelectorAll(`.cp-fmt-color-picker[data-fmt-color="${key}"]`).forEach((el) => { el.value = hex; });
        this.querySelectorAll(`.cp-fmt-hex-input[data-fmt-hex="${key}"]`).forEach((el) => { el.value = hex.toUpperCase(); });
        const patch = { [key]: hex };
        if (key === 'sparklineColor') {
          patch.primaryColor = hex;
          if (!selT.format?.sparklineFillColor) patch.sparklineFillColor = hex;
        }
        if (key === 'primaryColor') {
          const curPal = Array.isArray(selT.format?.palette) ? [...selT.format.palette] : ['#1a73e8', '#0f766e', '#f59e0b', '#ef4444', '#8b5cf6'];
          curPal[0] = hex;
          patch.palette = curPal;
          if (selT.tag === 'app-kpi') patch.sparklineColor = hex;
        }
        this.applyTileFormatPatch(selT, patch);
      };
      this.querySelectorAll('.cp-fmt-color-picker').forEach((inp) =>
        inp.addEventListener('change', (e) => commitColorKey(inp.dataset.fmtColor, e.target.value))
      );
      this.querySelectorAll('.cp-fmt-hex-input').forEach((inp) => {
        inp.addEventListener('change', () => commitColorKey(inp.dataset.fmtHex, inp.value));
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitColorKey(inp.dataset.fmtHex, inp.value);
          }
        });
      });

      const updatePaletteIdx = (idx, rawHex) => {
        if (!/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(rawHex || '').trim())) return;
        const hex = this._normHex(rawHex);
        const curPal =
          Array.isArray(selT.format?.palette) && selT.format.palette.length
            ? [...selT.format.palette]
            : [this._normHex(selT.format?.primaryColor || selT.color, '#1a73e8'), '#0f766e', '#f59e0b', '#ef4444', '#8b5cf6'];
        curPal[idx] = hex;
        const patch = { palette: curPal };
        if (idx === 0) patch.primaryColor = hex;
        this.applyTileFormatPatch(selT, patch);
      };
      this.querySelectorAll('.cp-pal-picker').forEach((inp) =>
        inp.addEventListener('change', (e) => updatePaletteIdx(Number(inp.dataset.palIdx), e.target.value))
      );
      this.querySelectorAll('.cp-pal-hex').forEach((inp) => {
        inp.addEventListener('change', () => updatePaletteIdx(Number(inp.dataset.palIdx), inp.value));
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            updatePaletteIdx(Number(inp.dataset.palIdx), inp.value);
          }
        });
      });
      this.querySelector('#cp-pal-add-btn')?.addEventListener('click', () => {
        const curPal =
          Array.isArray(selT.format?.palette) && selT.format.palette.length
            ? [...selT.format.palette]
            : [this._normHex(selT.format?.primaryColor || selT.color, '#1a73e8'), '#12b5cb', '#e37400', '#d93025', '#9334e6', '#1e8e3e'];
        const extras = ['#06b6d4', '#ec4899', '#84cc16', '#f97316', '#6366f1', '#14b8a6'];
        if (curPal.length < 10) {
          curPal.push(extras[curPal.length % extras.length]);
          this.applyTileFormatPatch(selT, { palette: curPal });
        }
      });

      this.querySelector('#cp-fmt-leg-toggle')?.addEventListener('change', (e) => {
        this.applyTileFormatPatch(selT, { legendEnabled: e.target.checked });
      });
      this.querySelectorAll('.cp-fmt-leg-pos').forEach((btn) =>
        btn.addEventListener('click', () => {
          this.applyTileFormatPatch(selT, { legendEnabled: true, legendPosition: btn.dataset.legPos });
        })
      );
      this.querySelector('#cp-fmt-dl-toggle')?.addEventListener('change', (e) => {
        this.applyTileFormatPatch(selT, { dataLabelsEnabled: e.target.checked });
      });
      this.querySelectorAll('.cp-fmt-shape-pick').forEach((btn) =>
        btn.addEventListener('click', () => {
          this.applyTileFormatPatch(selT, { shape: btn.dataset.fmtShape, radiusPx: null });
        })
      );
      this.querySelector('#cp-fmt-radius-slider')?.addEventListener('input', (e) => {
        const rPx = Number(e.target.value);
        const iframe = this.querySelector('#cp-live-frame');
        iframe?.contentWindow?.postMessage(
          { type: 'copilot:preview-shape', id: selT.id, index: selT.index, radiusPx: rPx },
          '*'
        );
      });
      this.querySelector('#cp-fmt-radius-slider')?.addEventListener('change', (e) => {
        const rPx = Number(e.target.value);
        this.applyTileFormatPatch(selT, {
          shape: rPx >= 90 ? 'pill' : rPx <= 3 ? 'sharp' : 'custom',
          radiusPx: rPx,
        });
      });
    }
    this.querySelector('#cp-data-open-format')?.addEventListener('click', () => {
      this.focusPanel('format');
    });

    // Data Tile pane handlers (Multi-model, whole-model browsing, + Model / + Explore, click-to-sync)
    this.querySelector('#cp-add-model-btn')?.addEventListener('click', async () => {
      const db = this.state.dataBuilder;
      db.pickerMode = db.pickerMode === 'add-model' ? null : 'add-model';
      db.pickerSearch = '';
      this.render();
      if (db.pickerMode) {
        await this.ensureLookmlModelsLoaded();
        setTimeout(() => this.querySelector('#cp-picker-search')?.focus(), 20);
      }
    });
    this.querySelector('#cp-add-explore-btn')?.addEventListener('click', async () => {
      const db = this.state.dataBuilder;
      db.pickerMode = db.pickerMode === 'add-explore' ? null : 'add-explore';
      db.pickerSearch = '';
      this.render();
      if (db.pickerMode) {
        await this.ensureLookmlModelsLoaded();
        setTimeout(() => this.querySelector('#cp-picker-search')?.focus(), 20);
      }
    });
    this.querySelector('#cp-picker-close')?.addEventListener('click', () => {
      this.state.dataBuilder.pickerMode = null;
      this.state.dataBuilder.pickerSearch = '';
      this.render();
    });
    this.querySelector('#cp-picker-search')?.addEventListener('input', (e) => {
      this.state.dataBuilder.pickerSearch = e.target.value;
      const pos = e.target.selectionStart;
      this.render();
      const inp = this.querySelector('#cp-picker-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(pos, pos);
      }
    });
    this.querySelectorAll('.cp-pick-add-model').forEach((btn) =>
      btn.addEventListener('click', () => {
        const db = this.state.dataBuilder;
        db.pickerMode = null;
        db.pickerSearch = '';
        this.loadModelSchema(btn.dataset.m, '');
      })
    );
    this.querySelectorAll('.cp-pick-add-explore').forEach((btn) =>
      btn.addEventListener('click', () => {
        const db = this.state.dataBuilder;
        const m = btn.dataset.m;
        const exp = btn.dataset.e;
        if (!db.pinnedExplores.some((pe) => pe.model === m && pe.explore === exp)) {
          db.pinnedExplores.push({ model: m, explore: exp });
        }
        db.pickerMode = null;
        db.pickerSearch = '';
        this.loadModelSchema(m, exp);
      })
    );
    this.querySelectorAll('.cp-unpin-model').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const db = this.state.dataBuilder;
        const rm = btn.dataset.unpinModel;
        db.pinnedModels = db.pinnedModels.filter((m) => m !== rm);
        db.pinnedExplores = db.pinnedExplores.filter((pe) => pe.model !== rm);
        if (db.activeModel === rm) {
          db.activeModel = db.pinnedModels[0] || this.state.currentApp?.pageModels?.[0] || '';
          db.activeExplore = '';
        }
        this.render();
      })
    );
    this.querySelectorAll('[data-pick-model]').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.loadModelSchema(btn.dataset.pickModel, btn.dataset.pickExplore || '');
      })
    );
    this.querySelectorAll('[data-scope-explore]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const db = this.state.dataBuilder;
        const exp = btn.dataset.scopeExplore || '';
        db.activeExplore = exp;
        if (exp && db.selectedExplore && db.selectedExplore !== exp) {
          db.selectedDims = [];
          db.selectedMeasures = [];
          db.selectedExplore = exp;
        }
        this.render();
      })
    );
    this.querySelector('#cp-clear-picks')?.addEventListener('click', () => {
      const db = this.state.dataBuilder;
      db.selectedDims = [];
      db.selectedMeasures = [];
      db.selectedExplore = db.activeExplore || '';
      this.render();
    });
    this.querySelector('#cp-data-search')?.addEventListener('input', (e) => {
      this.state.dataBuilder.search = e.target.value;
      const pos = e.target.selectionStart;
      this.render();
      const inp = this.querySelector('#cp-data-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(pos, pos);
      }
    });
    this.querySelectorAll('.cp-fchip').forEach((btn) => {
      btn.addEventListener('dragstart', (e) => {
        const payload = {
          kind: 'field',
          field: btn.dataset.field,
          fieldKind: btn.dataset.kind || 'measure',
          label: btn.dataset.label || btn.dataset.field,
          model: btn.dataset.model || this.state.dataBuilder.activeModel || '',
          explore: btn.dataset.explore || '',
        };
        this._dragPayload = payload;
        try {
          e.dataTransfer.setData('application/x-copilot-dnd', JSON.stringify(payload));
          e.dataTransfer.effectAllowed = 'copy';
        } catch (_e) {}
        this._setCanvasDropShield(true);
      });
      btn.addEventListener('dragend', () => {
        this._dragPayload = null;
        this._setCanvasDropShield(false);
      });
      btn.addEventListener('click', () => {
        const db = this.state.dataBuilder;
        const field = btn.dataset.field;
        const arr = btn.dataset.kind === 'measure' ? db.selectedMeasures : db.selectedDims;
        const idx = arr.indexOf(field);
        if (idx >= 0) arr.splice(idx, 1);
        else arr.push(field);

        // Auto-sync `selectedExplore` to the exact compatible explore intersection!
        const compat = this._computeCompatibleExplores(db.activeModel);
        if (!db.selectedDims.length && !db.selectedMeasures.length) {
          db.selectedExplore = db.activeExplore || '';
        } else if (compat.length >= 1) {
          db.selectedExplore = this._expName(compat[0]);
        }
        this.render();
      });
    });
    this.querySelectorAll('.cp-viz-btn').forEach((btn) => {
      btn.addEventListener('dragstart', (e) => {
        const payload = {
          kind: 'chart',
          vizType: btn.dataset.viz || 'column',
          label: btn.dataset.vizLabel || btn.dataset.viz || 'Chart',
        };
        this._dragPayload = payload;
        try {
          e.dataTransfer.setData('application/x-copilot-dnd', JSON.stringify(payload));
          e.dataTransfer.effectAllowed = 'copy';
        } catch (_e) {}
        this._setCanvasDropShield(true);
      });
      btn.addEventListener('dragend', () => {
        this._dragPayload = null;
        this._setCanvasDropShield(false);
      });
      btn.addEventListener('click', () => {
        this.state.dataBuilder.vizType = btn.dataset.viz;
        this.state.dataBuilder.customVizId = '';
        this.render();
      });
    });
    this.querySelector('#cp-drop-empty-btn')?.addEventListener('click', () => {
      this.handleAddEmptyChart(this.state.dataBuilder.vizType || 'column');
    });
    this.querySelector('#cp-suggest-chart-btn')?.addEventListener('click', () => {
      this.handleSuggestDataForChart('', this.state.dataBuilder.vizType || 'column');
    });

    // Cross-iframe canvas drop shield for dragged Chart Objects & LookML Fields
    const dropShield = this.querySelector('#cp-canvas-drop-shield');
    if (dropShield && !dropShield._cpBound) {
      dropShield._cpBound = true;
      dropShield.addEventListener('dragover', (e) => {
        const p = this._dragPayload;
        if (!p) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        const r = dropShield.getBoundingClientRect();
        const rx = e.clientX - r.left;
        const ry = e.clientY - r.top;
        const ind = dropShield.querySelector('#cp-drop-indicator');
        if (!ind) return;
        if (p.kind === 'chart') {
          const bw = Math.min(340, Math.max(200, r.width * 0.42));
          const bh = 180;
          const bx = Math.max(8, Math.min(r.width - bw - 8, rx - bw / 2));
          const by = Math.max(8, Math.min(r.height - bh - 8, ry - bh / 2));
          ind.style.display = 'flex';
          ind.style.left = `${bx}px`;
          ind.style.top = `${by}px`;
          ind.style.width = `${bw}px`;
          ind.style.height = `${bh}px`;
          ind.querySelector('span').textContent = `Drop Empty ${p.label} here`;
        } else if (p.kind === 'field') {
          const hit = (this.state.domTiles || []).find(
            (t) =>
              t.rect &&
              rx >= t.rect.x &&
              rx <= t.rect.x + t.rect.width &&
              ry >= t.rect.y &&
              ry <= t.rect.y + t.rect.height
          );
          if (hit) {
            ind.style.display = 'flex';
            ind.style.left = `${hit.rect.x}px`;
            ind.style.top = `${hit.rect.y}px`;
            ind.style.width = `${hit.rect.width}px`;
            ind.style.height = `${hit.rect.height}px`;
            ind.querySelector('span').textContent = `Drop "${p.label}" into ${hit.title}`;
          } else {
            ind.style.display = 'flex';
            ind.style.left = `${Math.max(8, rx - 110)}px`;
            ind.style.top = `${Math.max(8, ry - 20)}px`;
            ind.style.width = `220px`;
            ind.style.height = `40px`;
            ind.querySelector('span').textContent = `Drop onto a chart tile`;
          }
        }
      });
      dropShield.addEventListener('drop', async (e) => {
        e.preventDefault();
        const p = this._dragPayload;
        this._dragPayload = null;
        this._setCanvasDropShield(false);
        if (!p) return;
        const r = dropShield.getBoundingClientRect();
        const rx = e.clientX - r.left;
        const ry = e.clientY - r.top;
        if (p.kind === 'chart') {
          const targetX = Math.max(0, Math.min(48, Math.round((rx / Math.max(1, r.width)) * 96) - 24));
          const targetY = Math.max(0, Math.round(ry / 10));
          await this.handleAddEmptyChart(p.vizType, { targetX, targetY });
        } else if (p.kind === 'field') {
          const hit = (this.state.domTiles || []).find(
            (t) =>
              t.rect &&
              rx >= t.rect.x &&
              rx <= t.rect.x + t.rect.width &&
              ry >= t.rect.y &&
              ry <= t.rect.y + t.rect.height
          );
          if (hit) {
            await this.handleDropFieldOnTile(hit, p);
          } else {
            this.showToast('Drop a field directly onto any empty or existing chart tile on the canvas.', 'info');
          }
        }
      });
    }
    this.querySelectorAll('[data-custom-viz]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const db = this.state.dataBuilder;
        const vid = btn.dataset.customViz;
        db.customVizId = db.customVizId === vid ? '' : vid;
        db.showVizLookml = false;
        this.render();
      })
    );
    this.querySelector('#cp-quick-filter-add')?.addEventListener('click', () => {
      const sel = this.querySelector('#cp-quick-filter-sel');
      const opt = sel?.selectedOptions?.[0];
      const field = sel?.value || '';
      if (!field) {
        this.showToast('Pick a dimension from the dropdown first.', 'info');
        return;
      }
      this.handleAddPageFilter({
        field,
        label: opt?.dataset?.label || '',
        model: this.state.dataBuilder.activeModel || '',
        explore: opt?.dataset?.explore || this.state.dataBuilder.activeExplore || '',
        fieldType: opt?.dataset?.type || 'string',
      });
    });
    this.querySelectorAll('.cp-rm-filter-btn[data-rm-filter]').forEach((btn) =>
      btn.addEventListener('click', () => this.handleRemovePageFilter(btn.dataset.rmFilter))
    );
    this.querySelector('#cp-paste-viz-btn')?.addEventListener('click', () => {
      const db = this.state.dataBuilder;
      db.pickerMode = db.pickerMode === 'paste-viz-lookml' ? null : 'paste-viz-lookml';
      this.render();
    });
    this.querySelector('#cp-cviz-save-go')?.addEventListener('click', () => this.handleSaveCustomVizLookml());
    this.querySelector('#cp-toggle-viz-lookml')?.addEventListener('click', () => {
      this.state.dataBuilder.showVizLookml = !this.state.dataBuilder.showVizLookml;
      this.render();
    });
    this.querySelector('#cp-del-custom-viz')?.addEventListener('click', async (e) => {
      const vid = e.currentTarget.dataset.delCviz;
      if (!vid) return;
      const res = await this.sdk.deleteCustomViz(vid);
      this.state.customVisualizations = res.customViz || [];
      this.state.dataBuilder.customVizId = '';
      this.render();
    });
    this.querySelector('#cp-build-custom-viz-go')?.addEventListener('click', () =>
      this.handleBuildCustomVizWithAgent()
    );
    this.querySelector('#cp-data-title')?.addEventListener('input', (e) => {
      this.state.dataBuilder.title = e.target.value;
    });
    this.querySelector('#cp-data-color')?.addEventListener('change', (e) => {
      this.state.dataBuilder.color = e.target.value;
    });
    this.querySelector('#cp-data-preview-btn')?.addEventListener('click', () => this.runDataPreview(false));
    this.querySelector('#cp-data-preview-refresh')?.addEventListener('click', () => this.runDataPreview(false));
    this.querySelector('#cp-data-preview-close')?.addEventListener('click', () => this.closeDataPreview());
    this.querySelector('#cp-pv-limit')?.addEventListener('change', (e) => {
      const lim = Number(e.target.value) || 50;
      this.state.dataBuilder.preview.limit = lim;
      const pv = this.state.dataBuilder.preview;
      this.runDataPreview(false, pv.model && pv.explore ? { ...pv, limit: lim } : null);
    });
    this.querySelector('#cp-pv-search')?.addEventListener('input', (e) => {
      const pos = e.target.selectionStart;
      this.state.dataBuilder.preview.search = e.target.value;
      this.render();
      const inp = this.querySelector('#cp-pv-search');
      if (inp) {
        inp.focus();
        try { inp.setSelectionRange(pos, pos); } catch (_e) {}
      }
    });
    this.querySelectorAll('.cp-preview-seg-btn[data-pv-mode]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const m = btn.dataset.pvMode;
        this.state.dataBuilder.preview.viewMode = m;
        this.render();
        if (m === 'sql') this.loadDataPreviewSql();
      })
    );
    this.querySelectorAll('th[data-pv-sort]').forEach((th) =>
      th.addEventListener('click', () => {
        const col = th.dataset.pvSort;
        const pv = this.state.dataBuilder.preview;
        if (pv.sortCol === col) {
          pv.sortDir = pv.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          pv.sortCol = col;
          pv.sortDir = 'desc';
        }
        this.render();
      })
    );
    this.querySelector('#cp-pv-export-csv')?.addEventListener('click', () => this.exportDataPreviewCsv());
    this.querySelector('#cp-pv-add-chart')?.addEventListener('click', () => this.handleCreateChartFromPreview());
    this.querySelector('#cp-pv-ask-gemini')?.addEventListener('click', () => this.handleAskGeminiAboutPreview());
    this.querySelector('#cp-pv-copy-sql')?.addEventListener('click', async () => {
      const sql = this.state.dataBuilder?.preview?.sql || '';
      if (!sql) return;
      try {
        await this.sdk.copyText(sql);
        this.showToast('SQL copied to clipboard', 'success');
      } catch (_e) {
        this.showToast('Could not copy SQL', 'error');
      }
    });
    this.querySelector('#cp-add-tile-go')?.addEventListener('click', () => this.handleAddDataTile('new'));
    this.querySelector('#cp-append-tile-go')?.addEventListener('click', () => this.handleAddDataTile('append'));

    // Publish mode segmented toggle
    this.querySelectorAll('.cp-seg-btn[data-pub-mode]').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.republishState.publishMode = btn.dataset.pubMode;
        this.render();
      })
    );

    this.querySelector('#cp-skills-btn')?.addEventListener('click', () => this.openSkillsModal());
    this.querySelector('#cp-skill-save-go')?.addEventListener('click', () => this.handleSaveSkill());
    this.querySelector('#cp-skill-new-clear')?.addEventListener('click', () => this.openSkillsModal(null));
    this.querySelectorAll('.cp-skill-toggle').forEach((cb) =>
      cb.addEventListener('change', (e) => this.handleToggleSkill(cb.dataset.sid, e.target.checked))
    );
    this.querySelectorAll('.cp-skill-edit').forEach((btn) =>
      btn.addEventListener('click', () => {
        const sk = (this.state.userSkills || []).find((x) => x.id === btn.dataset.sid);
        if (sk) this.openSkillsModal(sk);
      })
    );
    this.querySelectorAll('.cp-skill-del').forEach((btn) =>
      btn.addEventListener('click', () => this.handleDeleteSkill(btn.dataset.sid))
    );
    this.querySelector('#cp-err-undo')?.addEventListener('click', () => this.handleUndo());
    this.querySelector('#cp-err-dismiss')?.addEventListener('click', () => {
      this.state.runtimeError = '';
      this.render();
    });
    this.querySelector('#cp-err-fix')?.addEventListener('click', () => {
      const errMsg = this.state.runtimeError;
      this.focusPanel('agent', false);
      this.state.runtimeError = '';
      this.render();
      this.sendChatMessage(
        `The Data App threw this runtime error in the browser: "${errMsg}". Please inspect app.js, fix the root cause, and verify cleanly.`
      );
    });

    this.querySelector('#cp-model-picker')?.addEventListener('change', (e) => {
      this.state.selectedModel = e.target.value;
    });

    this.querySelector('#cp-send-btn')?.addEventListener('click', () => this.sendChatMessage());
    this.querySelector('#cp-chat-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendChatMessage();
      }
    });

    this.querySelectorAll('.cp-chip[data-prompt]').forEach((btn) =>
      btn.addEventListener('click', () => this.sendChatMessage(btn.dataset.prompt))
    );

    this.querySelectorAll('.cp-open-proposal').forEach((btn) =>
      btn.addEventListener('click', () => {
        const msg = this.state.messages[Number(btn.dataset.msgIdx)];
        if (msg?.republishProposal) this.openRepublishModal(msg.republishProposal);
      })
    );

    this.querySelectorAll('.cp-tpl-add').forEach((btn) =>
      btn.addEventListener('click', () => this.handleInsertTemplate(btn.dataset.tid, false))
    );
    this.querySelectorAll('.cp-tpl-rebind').forEach((btn) =>
      btn.addEventListener('click', () => this.handleInsertTemplate(btn.dataset.tid, true))
    );
    this.querySelectorAll('.cp-tpl-del').forEach((btn) =>
      btn.addEventListener('click', () => this.handleDeleteTemplate(btn.dataset.tid))
    );

    // Queries Panel bindings
    this.querySelector('#cp-queries-search')?.addEventListener('input', (e) => {
      this.state.queriesPanel.search = e.target.value;
      const pos = e.target.selectionStart;
      this.render();
      const inp = this.querySelector('#cp-queries-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(pos, pos);
      }
    });
    this.querySelectorAll('.cp-qry-locate').forEach((btn) =>
      btn.addEventListener('click', () => {
        if (btn.dataset.tileId) this.locateTileOnCanvas(btn.dataset.tileId);
      })
    );
    this.querySelectorAll('.cp-qry-explore').forEach((btn) =>
      btn.addEventListener('click', () => {
        const q = (this.state.currentApp?.queries || []).find((x) => x.queryKey === btn.dataset.qryKey);
        if (q) this.openExploreFromQuery(q);
      })
    );
    this.querySelectorAll('.cp-qry-sql').forEach((btn) =>
      btn.addEventListener('click', () => {
        const q = (this.state.currentApp?.queries || []).find((x) => x.queryKey === btn.dataset.qryKey);
        if (q) this.toggleQuerySql(q);
      })
    );
    this.querySelectorAll('.cp-qry-preview').forEach((btn) =>
      btn.addEventListener('click', () => {
        const q = (this.state.currentApp?.queries || []).find((x) => x.queryKey === btn.dataset.qryKey);
        if (q) this.runDataPreview(false, q);
      })
    );

    // Full-App Templates bindings
    this.querySelectorAll('[data-tpl-sub]').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.templateSubTab = btn.dataset.tplSub;
        this.render();
      })
    );
    this.querySelectorAll('.cp-app-tpl-filter').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.templateFilter = btn.dataset.tplFilter;
        this.render();
      })
    );
    this.querySelector('#cp-save-app-tpl-btn')?.addEventListener('click', () =>
      this.openSaveAppTemplateModal(true)
    );
    this.querySelector('#cp-hero-browse-tpls')?.addEventListener('click', () => {
      this.state.templateSubTab = 'apps';
      this.focusPanel('templates', false);
      this.setWorkspaceView('canvas');
    });
    this.querySelectorAll('.cp-toggle-tpl-prompt').forEach((btn) =>
      btn.addEventListener('click', () => {
        const id = btn.dataset.appTplId;
        this.state.expandedPromptId = this.state.expandedPromptId === id ? '' : id;
        this.render();
      })
    );
    this.querySelectorAll('.cp-use-app-tpl').forEach((btn) =>
      btn.addEventListener('click', () => this.openUseAppTemplateModal(btn.dataset.appTplId))
    );
    this.querySelectorAll('.cp-del-app-tpl').forEach((btn) =>
      btn.addEventListener('click', () => this.handleDeleteAppTemplate(btn.dataset.appTplId))
    );

    // Save App Template modal bindings
    this.querySelector('#cp-sat-recapture')?.addEventListener('click', () =>
      this.openSaveAppTemplateModal(true)
    );
    this.querySelector('#cp-sat-name')?.addEventListener('input', (e) => {
      this.state.saveAppTplState.name = e.target.value;
    });
    this.querySelector('#cp-sat-cat')?.addEventListener('input', (e) => {
      this.state.saveAppTplState.category = e.target.value;
    });
    this.querySelector('#cp-sat-desc')?.addEventListener('input', (e) => {
      this.state.saveAppTplState.description = e.target.value;
    });
    this.querySelector('#cp-sat-prompt')?.addEventListener('input', (e) => {
      this.state.saveAppTplState.prompt = e.target.value;
    });
    this.querySelector('#cp-sat-clear-prompt')?.addEventListener('click', () => {
      this.state.saveAppTplState.prompt = '';
      this.render();
    });
    this.querySelector('#cp-sat-save-go')?.addEventListener('click', () => this.handleSaveAppTemplate());

    // Use App Template modal bindings
    this.querySelector('#cp-uat-toggle-prompt')?.addEventListener('click', () => {
      this.state.useAppTplState.showPrompt = !this.state.useAppTplState.showPrompt;
      this.render();
    });
    this.querySelectorAll('[data-uat-mode]').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.useAppTplState.mode = btn.dataset.uatMode;
        this.render();
      })
    );
    this.querySelector('#cp-uat-title')?.addEventListener('input', (e) => {
      this.state.useAppTplState.title = e.target.value;
    });
    this.querySelector('#cp-uat-model')?.addEventListener('change', (e) => {
      const mName = e.target.value;
      const mObj = (this.state.lookmlModels || []).find((m) => m.name === mName);
      this.state.useAppTplState.model = mName;
      this.state.useAppTplState.explore = mObj?.explores?.[0]?.name || '';
      this.render();
    });
    this.querySelector('#cp-uat-explore')?.addEventListener('change', (e) => {
      this.state.useAppTplState.explore = e.target.value;
    });
    this.querySelector('#cp-uat-apply-go')?.addEventListener('click', () =>
      this.handleApplyAppTemplate(false)
    );
    this.querySelector('#cp-uat-gemini-go')?.addEventListener('click', () =>
      this.handleApplyAppTemplate(true)
    );

    // Modal handlers
    this.querySelectorAll('#cp-modal-close').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.modal = null;
        this.render();
      })
    );
    this.querySelector('#cp-new-app-title')?.addEventListener('input', (e) => {
      this.state.newAppState.title = e.target.value;
      const preview =
        String(e.target.value || 'untitled-data-app')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || 'canvas-app';
      const codeEl = this.querySelector('#cp-modal-bg code');
      if (codeEl) codeEl.textContent = `apps/${preview}/app.js`;
    });
    this.querySelector('#cp-new-app-title')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.handleCreateBlankApp();
      }
    });
    this.querySelectorAll('.cp-new-theme-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.state.newAppState.theme = btn.dataset.theme;
        this.render();
      })
    );
    this.querySelector('#cp-new-app-model')?.addEventListener('change', (e) => {
      this.state.newAppState.model = e.target.value;
      this.state.newAppState.explore = '';
      this.render();
    });
    this.querySelector('#cp-new-app-explore')?.addEventListener('change', (e) => {
      this.state.newAppState.explore = e.target.value;
    });
    this.querySelector('#cp-new-app-tabs')?.addEventListener('input', (e) => {
      this.state.newAppState.tabs = e.target.value;
    });
    this.querySelector('#cp-new-app-go')?.addEventListener('click', () => this.handleCreateBlankApp());
    this.querySelector('#cp-modal-bg')?.addEventListener('click', (e) => {
      if (e.target.id === 'cp-modal-bg') {
        this.state.modal = null;
        this.render();
      }
    });
    this.querySelector('#cp-import-go')?.addEventListener('click', () => {
      const id = this.querySelector('#cp-import-id')?.value;
      this.handleImportDashboard(id);
    });
    this.querySelectorAll('.cp-quick-import').forEach((btn) =>
      btn.addEventListener('click', () => this.handleImportDashboard(btn.dataset.dash))
    );
    this.querySelector('#cp-tpl-save-go')?.addEventListener('click', () => {
      const name = this.querySelector('#cp-tpl-name-input')?.value;
      this.handleComponentizeSelected(name);
    });
    this.querySelector('#cp-pub-title')?.addEventListener('input', (e) => {
      this.state.republishState.title = e.target.value;
    });
    this.querySelector('#cp-pub-dash-id')?.addEventListener('input', (e) => {
      this.state.republishState.dashboardId = e.target.value;
    });
    this.querySelector('#cp-pub-folder')?.addEventListener('change', (e) => {
      this.state.republishState.folderId = e.target.value;
    });
    this.querySelector('#cp-github-btn')?.addEventListener('click', () => this.openGithubExportModal());
    this.querySelectorAll('.cp-open-gh-modal').forEach((btn) =>
      btn.addEventListener('click', () => this.openGithubExportModal())
    );
    this.querySelector('#cp-gh-recapture')?.addEventListener('click', () => this.openGithubExportModal());
    this.querySelector('#cp-gh-sanitize')?.addEventListener('change', (e) => {
      this.state.githubState.sanitize = e.target.checked;
    });
    this.querySelector('#cp-gh-pr')?.addEventListener('change', (e) => {
      this.state.githubState.createPr = e.target.checked;
      this.render();
    });
    this.querySelector('#cp-gh-confirm-clean')?.addEventListener('change', (e) => {
      this.state.githubState.confirmedNoProprietary = e.target.checked;
      this.render();
    });
    this.querySelectorAll('.cp-gh-shot-cb').forEach((cb) =>
      cb.addEventListener('change', (e) => {
        const fn = cb.dataset.fname;
        const arr = this.state.githubState.selectedShots;
        if (e.target.checked && !arr.includes(fn)) arr.push(fn);
        else if (!e.target.checked) this.state.githubState.selectedShots = arr.filter((x) => x !== fn);
        this.render();
      })
    );
    this.querySelector('#cp-gh-repo')?.addEventListener('input', (e) => {
      this.state.githubState.repo = e.target.value;
    });
    this.querySelector('#cp-gh-branch')?.addEventListener('input', (e) => {
      this.state.githubState.branch = e.target.value;
    });
    this.querySelector('#cp-gh-dir')?.addEventListener('input', (e) => {
      this.state.githubState.targetDir = e.target.value;
    });
    this.querySelector('#cp-gh-msg')?.addEventListener('input', (e) => {
      this.state.githubState.commitMessage = e.target.value;
    });
    this.querySelector('#cp-gh-token')?.addEventListener('input', (e) => {
      this.state.githubState.token = e.target.value;
    });
    this.querySelector('#cp-gh-zip-go')?.addEventListener('click', () => this.handleDownloadGithubZip());
    this.querySelector('#cp-gh-push-go')?.addEventListener('click', () => this.handlePushToGithub());

    this.querySelector('#cp-pub-confirm')?.addEventListener('click', () => this.confirmRepublish(false));
    this.querySelector('#cp-pub-confirm-overwrite')?.addEventListener('click', () => this.confirmRepublish(true));
  }
}

if (!customElements.get('data-app-copilot')) {
  customElements.define('data-app-copilot', DataAppCopilot);
}
