/**
 * Single-OAuth Looker Extension SDK <-> Cloud Run / Local Backend Bridge
 *
 * How Single-OAuth works (zero second login popup for Looker users):
 *   1. Inside Looker (`Browse -> Applications -> Data App Copilot`):
 *      - Looker authenticates the user once via their normal Looker session.
 *      - `core40SDK` runs live LookML queries & schema reads under that user's
 *        exact Looker permissions.
 *      - `extensionSDK.serverProxy(BACKEND_URL + path, ...)` calls the Cloud Run
 *        Vertex AI + Data Apps Python service, injecting a Looker User Attribute
 *        secret (`X-Copilot-Secret`) server-side — never exposed to browser JS,
 *        and never prompting the user for a second GCP OAuth login.
 *   2. Local Dev Mode (`http://localhost:8775/`):
 *      - Calls the exact same Python backend directly over `fetch()`.
 */

export class CopilotSdkBridge {
  constructor() {
    this.mode = 'local';
    this.core40SDK = null;
    this.extensionSDK = null;
    this.backendBaseUrl = '';
    this.lookerUser = null;
    this.status = null;
    this.previewToken = '';
    this.saveTemplateHeader = '';
    this.transport = 'fetch'; // 'fetch' (local / standalone) | 'fetchProxy' (Looker Extension zero-cookie path) | 'serverProxy'
    this.iapAuthRequired = false;
    this.iapAuthMode = 'cookie'; // 'oauth2' (Looker Extension zero-cookie IAP ID token) | 'cookie'
    this.googleOAuthClientId = '';
    this.googleIdToken = '';
    this.googleIdTokenExp = 0;
    this.lookerSessionId = '';
    this.lookerAuthRequired = false;
    this.oauthUser = null;
    this._oauthPollTimer = null;
  }

  _decodeJwtExp(jwt) {
    try {
      const part = String(jwt || '').split('.')[1];
      if (!part) return 0;
      const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const payload = JSON.parse(atob(pad));
      return Number(payload.exp || 0);
    } catch (_e) {
      return 0;
    }
  }

  _hasValidGoogleIdToken() {
    if (!this.googleIdToken) return false;
    const now = Math.floor(Date.now() / 1000);
    return !this.googleIdTokenExp || this.googleIdTokenExp > now + 120;
  }

  async _saveExtStorage(key, val) {
    if (!this.extensionSDK) return;
    try {
      if (val) await this.extensionSDK.localStorageSetItem(key, String(val));
      else await this.extensionSDK.localStorageRemoveItem(key);
    } catch (_e) {}
  }

  async _readExtStorage(key) {
    if (!this.extensionSDK) return '';
    try {
      return String((await this.extensionSDK.localStorageGetItem(key)) || '').trim();
    } catch (_e) {
      return '';
    }
  }

  getPreviewFrameUrl(slug, { editMode = true, allowOverlap = false, frameVersion = Date.now() } = {}) {
    const params = new URLSearchParams({
      slug: String(slug || ''),
      edit: editMode ? '1' : '0',
      overlap: allowOverlap ? '1' : '0',
      v: String(frameVersion),
    });
    if (this.mode === 'looker-extension') {
      params.set('sdk', '1');
    }
    if (this.previewToken) {
      params.set('pt', this.previewToken);
    }
    return `${this.backendBaseUrl}/preview-frame?${params.toString()}`;
  }

  async init() {
    // Detect native Looker Extension Framework host
    const extHost = typeof window !== 'undefined' ? window.__LOOKER_EXTENSION_SDK__ : null;
    if (extHost && extHost.core40SDK && extHost.extensionSDK) {
      this.mode = 'looker-extension';
      this.core40SDK = extHost.core40SDK;
      this.extensionSDK = extHost.extensionSDK;
      this.backendBaseUrl = String(
        extHost.backendUrl || window.__COPILOT_BACKEND_URL__ || ''
      ).replace(/\/$/, '');
      this.googleOAuthClientId = String(extHost.googleOAuthClientId || '').trim();

      // Restore cached zero-cookie tokens safely from Looker Extension scoped storage
      const [cachedGtok, cachedLsid] = await Promise.all([
        this._readExtStorage('cp_google_id_token'),
        this._readExtStorage('cp_looker_sid'),
      ]);
      if (cachedGtok) {
        const exp = this._decodeJwtExp(cachedGtok);
        if (!exp || exp > Math.floor(Date.now() / 1000) + 120) {
          this.googleIdToken = cachedGtok;
          this.googleIdTokenExp = exp;
        } else {
          await this._saveExtStorage('cp_google_id_token', '');
        }
      }
      if (cachedLsid) {
        this.lookerSessionId = cachedLsid;
      }

      // Expose Looker SDK query bridge for the live Data App preview iframe
      window.__COPILOT_USE_LOOKER_SDK__ = true;
      window.addEventListener('message', async (ev) => {
        if (!ev.data || ev.data.type !== 'copilot:run-query') return;
        const { reqId, query } = ev.data;
        try {
          const rows = await this.core40SDK.ok(
            this.core40SDK.run_inline_query({
              result_format: 'json',
              body: {
                model: query.model,
                view: query.view || query.explore,
                fields: query.fields || [],
                filters: query.filters || {},
                sorts: query.sorts || [],
                limit: String(query.limit || '500'),
              },
            })
          );
          ev.source?.postMessage({ type: 'copilot:query-result', reqId, rows: rows || [] }, '*');
        } catch (err) {
          ev.source?.postMessage({ type: 'copilot:query-result', reqId, error: err.message }, '*');
        }
      });

      try {
        this.lookerUser = await this.core40SDK.ok(this.core40SDK.me('id,display_name,email,role_ids'));
      } catch (_e) {
        this.lookerUser = null;
      }
      // Check scoped Looker User Attribute `copilot_save_template` (PRD: save_template permission)
      try {
        if (typeof this.extensionSDK.userAttributeGetItem === 'function') {
          const attr = await this.extensionSDK.userAttributeGetItem('copilot_save_template');
          if (attr !== undefined && attr !== null && String(attr).trim() !== '') {
            this.saveTemplateHeader = String(attr).trim();
          }
        }
      } catch (_e) {}
    } else {
      this.mode = 'local';
      window.__COPILOT_USE_LOOKER_SDK__ = false;
    }

    if (this.mode === 'looker-extension' && this.backendBaseUrl) {
      // Zero-cookie Looker Extension path: when Google OAuth Client ID is configured in IAP
      // `programmatic_clients`, authenticate via Looker's native `oauth2Authenticate` and route
      // ALL calls through `extensionSDK.fetchProxy` with `Authorization: Bearer <id_token>`!
      // Using `fetchProxy` avoids Looker's `/api/internal/extension/external_api_proxy/` 404s
      // completely (works identically in Dev Mode and Production, with zero third-party cookies).
      if (this.googleOAuthClientId) {
        this.transport = 'fetchProxy';
        this.iapAuthMode = 'oauth2';
        if (!this._hasValidGoogleIdToken()) {
          this.iapAuthRequired = true;
          const e = new Error('Sign in with Google to connect Data App Copilot.');
          e.isIapAuthRequired = true;
          throw e;
        }
        try {
          this.status = await this.request('/api/copilot/status');
          this.iapAuthRequired = false;
        } catch (err) {
          this.googleIdToken = '';
          this.googleIdTokenExp = 0;
          await this._saveExtStorage('cp_google_id_token', '');
          this.iapAuthRequired = true;
          const e = new Error(err?.message || 'Google sign-in expired. Please sign in again.');
          e.isIapAuthRequired = true;
          throw e;
        }
      } else {
        // Fallback when `copilot_google_oauth_client_id` is not set yet: avoid calling Looker's
        // `serverProxy` against Cloud Run (which 404s in Dev Mode) and try `fetchProxy` / `fetch`.
        this.iapAuthMode = 'cookie';
        const isCloudRun = /\.run\.app($|\/)/i.test(this.backendBaseUrl);
        try {
          this.transport = isCloudRun ? 'fetchProxy' : 'serverProxy';
          this.status = await this.request('/api/copilot/status');
          this.iapAuthRequired = false;
        } catch (_proxyErr) {
          try {
            this.transport = 'fetch';
            this.status = await this.request('/api/copilot/status');
            this.iapAuthRequired = false;
          } catch (fetchErr) {
            this.transport = 'fetch';
            this.iapAuthRequired = true;
            const e = new Error('Sign in with Google to connect Data App Copilot.');
            e.isIapAuthRequired = true;
            e.cause = fetchErr;
            throw e;
          }
        }
      }
    } else {
      this.transport = 'fetch';
      this.status = await this.request('/api/copilot/status');
    }
    this.previewToken = this.status?.previewToken || '';
    this.oauthUser = this.status?.lookerUser || null;
    this.lookerAuthRequired = Boolean(this.status?.lookerAuthRequired);
    return {
      mode: this.mode,
      user: this.oauthUser || this.lookerUser,
      status: this.status,
    };
  }

  async signInGoogleForIap() {
    if (!(this.mode === 'looker-extension' && this.extensionSDK && this.googleOAuthClientId)) {
      this.openIapSignInPopup();
      return { popup: true };
    }
    const nonce =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const resp = await this.extensionSDK.oauth2Authenticate(
      'https://accounts.google.com/o/oauth2/v2/auth',
      {
        client_id: this.googleOAuthClientId,
        scope: 'openid email profile',
        response_type: 'id_token',
        nonce,
        prompt: 'select_account',
      },
      'GET'
    );
    const idToken = String(resp?.id_token || '').trim();
    if (!idToken) {
      throw new Error('Google sign-in did not return an ID token. Check Authorized Redirect URI (/extensions/oauth2_redirect) on the Google OAuth client.');
    }
    this.googleIdToken = idToken;
    this.googleIdTokenExp = this._decodeJwtExp(idToken);
    this.transport = 'fetchProxy';
    this.iapAuthRequired = false;
    await this._saveExtStorage('cp_google_id_token', idToken);
    return { completed: true, idToken };
  }

  cancelLookerOAuthPoll() {
    if (this._oauthPollTimer) {
      clearTimeout(this._oauthPollTimer);
      this._oauthPollTimer = null;
    }
  }

  async startLookerOAuthLogin({ sameTab = false, onOpened = null } = {}) {
    // Inside Looker Extension Framework: use cookie-free one-time handoff polling so we never call
    // Looker's `oauth2Authenticate` on Looker's own origin (which Looker's host explicitly forbids).
    if (this.mode === 'looker-extension' && this.extensionSDK) {
      this.cancelLookerOAuthPoll();
      const started = await this.request('/auth/looker/ext-login-start', { method: 'POST', body: {} });
      const handoffId = String(started?.handoffId || '').trim();
      const authorizeUrl = String(started?.authorizeUrl || '').trim();
      if (!handoffId || !authorizeUrl) {
        throw new Error('Backend did not return a Looker OAuth handoff URL. Redeploy Cloud Run with the latest backend.');
      }
      this.openExternalUrl(authorizeUrl);
      if (typeof onOpened === 'function') onOpened();

      const deadline = Date.now() + 180000;
      return await new Promise((resolve, reject) => {
        const pollOnce = async () => {
          if (Date.now() > deadline) {
            this._oauthPollTimer = null;
            reject(new Error('Looker sign-in timed out. Please try again.'));
            return;
          }
          try {
            const res = await this.request(`/auth/looker/ext-login-poll?handoff=${encodeURIComponent(handoffId)}`);
            if (res?.ready && res?.sessionId) {
              this._oauthPollTimer = null;
              this.lookerSessionId = String(res.sessionId).trim();
              this.oauthUser = res.user || null;
              this.lookerAuthRequired = false;
              await this._saveExtStorage('cp_looker_sid', this.lookerSessionId);
              resolve({ completed: true, user: this.oauthUser });
              return;
            }
            if (res?.expired) {
              this._oauthPollTimer = null;
              reject(new Error('Looker sign-in session expired. Please try again.'));
              return;
            }
          } catch (_err) {
            // Keep polling across transient hiccups until deadline
          }
          this._oauthPollTimer = setTimeout(pollOnce, 1200);
        };
        this._oauthPollTimer = setTimeout(pollOnce, 1200);
      });
    }

    const url = `${this.backendBaseUrl}/auth/looker/login`;
    if (sameTab) {
      window.location.href = url;
      return { redirected: true };
    }
    const pop = window.open(url, 'copilot_looker_oauth', 'width=560,height=700,noopener=no');
    if (!pop) {
      window.location.href = url;
      return { redirected: true };
    }
    return { popup: true };
  }

  async logoutLookerOAuth() {
    await this.request('/auth/looker/logout', { method: 'POST', body: {} }).catch(() => {});
    this.oauthUser = null;
    this.lookerSessionId = '';
    await this._saveExtStorage('cp_looker_sid', '');
  }

  listFolders() {
    return this.request('/api/copilot/folders');
  }

  openIapSignInPopup() {
    if (!this.backendBaseUrl) return;
    const url = `${this.backendBaseUrl}/iap-ready`;
    const pop = window.open(url, 'copilot_iap_signin', 'width=520,height=640,noopener=no');
    if (!pop) {
      this.openExternalUrl(url);
    }
  }

  openStandaloneApp() {
    if (!this.backendBaseUrl) return;
    this.openExternalUrl(`${this.backendBaseUrl}/`);
  }

  getPreviewBundle(slug, { editMode = true, allowOverlap = false } = {}) {
    const params = new URLSearchParams({
      slug: String(slug || ''),
      edit: editMode ? '1' : '0',
      overlap: allowOverlap ? '1' : '0',
      sdk: this.mode === 'looker-extension' ? '1' : '0',
    });
    return this.request(`/api/copilot/preview-bundle?${params.toString()}`);
  }

  async request(path, options = {}) {
    const method = options.method || 'GET';
    const bodyObj = options.body !== undefined ? options.body : undefined;
    const headers = {
      'Content-Type': 'application/json',
      'X-Copilot-Client': '1',
      ...(this.lookerUser?.id ? { 'X-Looker-User-Id': String(this.lookerUser.id) } : {}),
      ...(this.saveTemplateHeader ? { 'X-Looker-Save-Template': this.saveTemplateHeader } : {}),
      ...(options.headers || {}),
    };

    // Looker Extension zero-cookie proxy path (`fetchProxy` primary, avoiding serverProxy 404s!)
    if (
      this.mode === 'looker-extension' &&
      (this.transport === 'fetchProxy' || this.transport === 'serverProxy') &&
      this.extensionSDK &&
      this.backendBaseUrl
    ) {
      const proxyHeaders = { ...headers };
      if (this.googleIdToken) {
        // Cloud Run Direct IAP validates this Bearer ID token and sets X-Goog-Authenticated-User-Email.
        proxyHeaders.Authorization = `Bearer ${this.googleIdToken}`;
      } else if (this.transport === 'serverProxy') {
        proxyHeaders['X-Copilot-Secret'] = this.extensionSDK.createSecretKeyTag('copilot_shared_secret');
      }
      if (this.lookerSessionId) {
        proxyHeaders['X-Copilot-Looker-Session'] = this.lookerSessionId;
      }
      const initPayload = {
        method,
        headers: proxyHeaders,
      };
      if (bodyObj !== undefined) {
        initPayload.body = JSON.stringify(bodyObj);
      }

      let resp;
      if (this.transport === 'fetchProxy' && typeof this.extensionSDK.fetchProxy === 'function') {
        resp = await this.extensionSDK.fetchProxy(`${this.backendBaseUrl}${path}`, initPayload);
      } else {
        resp = await this.extensionSDK.serverProxy(`${this.backendBaseUrl}${path}`, initPayload);
      }

      const respHeaders = {};
      if (resp?.headers && typeof resp.headers === 'object') {
        for (const [k, v] of Object.entries(resp.headers)) {
          respHeaders[String(k).toLowerCase()] = String(v);
        }
      }
      const rawBody = resp?.body;
      let data = {};
      let isNonJson = false;
      if (typeof rawBody === 'string') {
        const trimmed = rawBody.trim();
        if (trimmed.startsWith('<') || trimmed.startsWith('Invalid IAP')) {
          isNonJson = true;
        } else {
          try {
            data = JSON.parse(trimmed || '{}');
          } catch (_e) {
            isNonJson = true;
          }
        }
      } else if (rawBody && typeof rawBody === 'object') {
        data = rawBody;
      }

      const handleIapExpired = async (msg) => {
        const e = new Error(msg);
        e.isIapAuthRequired = true;
        if (this.googleIdToken) {
          this.googleIdToken = '';
          this.googleIdTokenExp = 0;
          await this._saveExtStorage('cp_google_id_token', '');
        }
        this.iapAuthRequired = true;
        if (typeof this.onIapAuthRequired === 'function') this.onIapAuthRequired();
        throw e;
      };

      const handleLookerExpired = async (msg) => {
        const e = new Error(msg);
        e.isLookerAuthRequired = true;
        this.lookerSessionId = '';
        await this._saveExtStorage('cp_looker_sid', '');
        this.lookerAuthRequired = true;
        if (typeof this.onLookerAuthRequired === 'function') this.onLookerAuthRequired();
        throw e;
      };

      if (isNonJson) {
        await handleIapExpired(
          typeof rawBody === 'string' && rawBody.trim().startsWith('Invalid IAP')
            ? rawBody.trim().slice(0, 180)
            : `Google sign-in required (HTTP ${resp?.status || 401}).`
        );
      }

      if (!resp?.ok) {
        if (data.lookerAuthRequired || respHeaders['x-copilot-auth-error'] === 'looker') {
          await handleLookerExpired(data.error || data.message || 'Sign in with Looker to continue.');
        }
        // Looker's `fetchProxy` drops response bodies on non-2xx responses (`resp.body === undefined`).
        // Distinguish Cloud Run IAP 401 from Looker OAuth 401 cleanly!
        if (resp?.status === 401) {
          if (path === '/api/copilot/status' || respHeaders['x-goog-iap-generated-response'] === 'true') {
            await handleIapExpired('Google sign-in expired. Please sign in again.');
          }
          // Probe /api/copilot/status once to distinguish IAP expiry vs Looker OAuth expiry
          if (!options._isAuthProbe) {
            try {
              const probe = await this.request('/api/copilot/status', { _isAuthProbe: true });
              if (probe?.lookerAuthRequired) {
                await handleLookerExpired('Sign in with Looker to continue.');
              }
            } catch (probeErr) {
              if (probeErr?.isIapAuthRequired) throw probeErr;
            }
          }
          await handleIapExpired('Authentication required. Please sign in again.');
        }
        const e = new Error(data.error || data.message || `Backend HTTP ${resp?.status || 'error'}`);
        throw e;
      }
      return data;
    }

    const res = await fetch(`${this.backendBaseUrl}${path}`, {
      method,
      headers,
      credentials: 'include',
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) {
      const e = new Error(`Backend returned non-JSON response (HTTP ${res.status}) — Google IAP sign-in may be required.`);
      if (res.status === 401 || res.status === 403 || res.type === 'opaqueredirect' || res.redirected) {
        e.isIapAuthRequired = true;
      }
      throw e;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data.error || data.message || `HTTP ${res.status}`);
      if (data.lookerAuthRequired || res.status === 401) {
        e.isLookerAuthRequired = Boolean(data.lookerAuthRequired);
        if (e.isLookerAuthRequired && typeof this.onLookerAuthRequired === 'function') {
          this.onLookerAuthRequired();
        }
      }
      throw e;
    }
    return data;
  }

  listApps() {
    return this.request('/api/copilot/apps');
  }

  listPublishedDashboards() {
    return this.request('/api/copilot/dashboards');
  }

  importDashboard(dashboardId) {
    return this.request('/api/copilot/import-dashboard', {
      method: 'POST',
      body: { dashboardId },
    });
  }

  getApp(slug) {
    return this.request(`/api/copilot/app?slug=${encodeURIComponent(slug)}`);
  }

  canvasAction(payload) {
    return this.request('/api/copilot/canvas-action', {
      method: 'POST',
      body: payload,
    });
  }

  convertToGrid(slug, domTiles) {
    return this.request('/api/copilot/convert-to-grid', {
      method: 'POST',
      body: { slug, domTiles },
    });
  }

  undo(slug) {
    return this.request('/api/copilot/undo', { method: 'POST', body: { slug } });
  }

  redo(slug) {
    return this.request('/api/copilot/redo', { method: 'POST', body: { slug } });
  }

  listTemplates() {
    return this.request('/api/copilot/templates');
  }

  getQueries(slug) {
    return this.request(`/api/copilot/queries?slug=${encodeURIComponent(slug)}`);
  }

  async getQuerySql({ model, explore, fields, filters = {}, sorts = [], limit = '500' }) {
    const body = {
      model,
      view: explore,
      fields,
      filters,
      sorts,
      limit: String(limit || '500'),
    };
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const sql = await this.core40SDK.ok(
        this.core40SDK.run_inline_query({ result_format: 'sql', body })
      );
      return { ok: true, sql: String(sql || '') };
    }
    return this.request('/api/copilot/query-sql', { method: 'POST', body });
  }

  openExternalUrl(url) {
    if (!url) return;
    if (this.mode === 'looker-extension' && this.extensionSDK && typeof this.extensionSDK.openBrowserWindow === 'function') {
      this.extensionSDK.openBrowserWindow(url, '_blank');
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  listAppTemplates() {
    return this.request('/api/copilot/app-templates');
  }

  prepareAppTemplate(slug, captureThumbnail = true) {
    return this.request('/api/copilot/app-templates/prepare', {
      method: 'POST',
      body: { slug, captureThumbnail },
    });
  }

  saveAppTemplate(payload) {
    return this.request('/api/copilot/app-templates', {
      method: 'POST',
      body: payload,
    });
  }

  applyAppTemplate(payload) {
    return this.request('/api/copilot/app-templates/apply', {
      method: 'POST',
      body: payload,
    });
  }

  deleteAppTemplate(templateId) {
    return this.request(`/api/copilot/app-templates/${encodeURIComponent(templateId)}`, {
      method: 'DELETE',
    });
  }

  async listModels(force = false) {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const raw = await this.core40SDK.ok(
        this.core40SDK.all_lookml_models({ fields: 'name,label,explores' })
      );
      const models = (raw || [])
        .filter((m) => m && m.name && Array.isArray(m.explores))
        .map((m) => ({
          name: m.name,
          label: m.label || m.name,
          explores: m.explores
            .filter((e) => e && e.name && !e.hidden)
            .map((e) => ({ name: e.name, label: e.label || e.name })),
        }))
        .filter((m) => m.explores.length > 0)
        .sort((a, b) => a.label.localeCompare(b.label));
      return { models };
    }
    return this.request(`/api/copilot/models?refresh=${force ? '1' : '0'}`);
  }

  async getModelFields(model, force = false) {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const { models } = await this.listModels(force);
      const mObj = (models || []).find((m) => m.name === model);
      if (!mObj) throw new Error(`LookML model '${model}' not found.`);
      const targetExps = (mObj.explores || []).slice(0, 16);
      const explores = (
        await Promise.all(targetExps.map((e) => this.getExploreFields(model, e.name, force).catch(() => null)))
      ).filter(Boolean);
      return { model, label: mObj.label || model, totalExplores: (mObj.explores || []).length, explores };
    }
    return this.request(
      `/api/copilot/model-fields?model=${encodeURIComponent(model)}&refresh=${force ? '1' : '0'}`
    );
  }

  async getExploreFields(model, explore, force = false) {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const raw = await this.core40SDK.ok(
        this.core40SDK.lookml_model_explore(model, explore, 'name,label,fields')
      );
      const fobj = raw?.fields || {};
      const dimensions = (fobj.dimensions || [])
        .filter((d) => d && !d.hidden && d.name)
        .map((d) => ({
          name: d.name,
          label: d.label_short || d.label || d.name,
          viewLabel: d.view_label || d.view || '',
          type: String(d.type || 'string'),
          isTime: String(d.type || '').startsWith('date') || Boolean(d.dimension_group),
        }));
      const measures = (fobj.measures || [])
        .filter((m) => m && !m.hidden && m.name)
        .map((m) => ({
          name: m.name,
          label: m.label_short || m.label || m.name,
          viewLabel: m.view_label || m.view || '',
          type: String(m.type || 'number'),
        }));
      return { model, name: explore, explore, label: raw?.label || explore, dimensions, measures };
    }
    return this.request(
      `/api/copilot/explore?model=${encodeURIComponent(model)}&explore=${encodeURIComponent(explore)}&refresh=${force ? '1' : '0'}`
    );
  }

  addDataTile(payload) {
    return this.request('/api/copilot/add-tile', { method: 'POST', body: payload });
  }

  async previewData({ model, explore, fields, filters = {}, sorts = [], limit = 50 }) {
    const body = {
      model,
      view: explore,
      fields,
      limit: String(limit),
    };
    if (filters && Object.keys(filters).length) body.filters = filters;
    if (Array.isArray(sorts) && sorts.length) body.sorts = sorts;
    if (this.mode === 'looker-extension' && this.core40SDK) {
      return await this.core40SDK.ok(
        this.core40SDK.run_inline_query({ result_format: 'json', body })
      );
    }
    return this.request('/api/query', { method: 'POST', body });
  }

  createBlankApp(payload) {
    return this.request('/api/copilot/apps/new', { method: 'POST', body: payload });
  }

  componentizeTile(payload) {
    return this.request('/api/copilot/componentize', { method: 'POST', body: payload });
  }

  insertTemplate(slug, templateId, targetTab = '') {
    return this.request('/api/copilot/insert-template', {
      method: 'POST',
      body: { slug, templateId, targetTab },
    });
  }

  deleteTemplate(templateId) {
    return this.request(`/api/copilot/templates/${encodeURIComponent(templateId)}`, {
      method: 'DELETE',
    });
  }

  listSkills() {
    return this.request('/api/copilot/skills');
  }

  saveSkill(payload) {
    return this.request('/api/copilot/skills', { method: 'POST', body: payload });
  }

  toggleSkill(id, enabled) {
    return this.request('/api/copilot/skills/toggle', { method: 'POST', body: { id, enabled } });
  }

  deleteSkill(id) {
    return this.request(`/api/copilot/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  listCustomViz(force = false) {
    return this.request(`/api/copilot/custom-viz?refresh=${force ? '1' : '0'}`);
  }

  saveCustomViz(payload) {
    return this.request('/api/copilot/custom-viz', { method: 'POST', body: payload });
  }

  deleteCustomViz(id) {
    return this.request(`/api/copilot/custom-viz/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  prepareGithubExport(slug) {
    return this.request('/api/copilot/github/prepare', { method: 'POST', body: { slug } });
  }

  downloadGithubZip(payload) {
    return this.request('/api/copilot/github/download-zip', { method: 'POST', body: payload });
  }

  pushToGithub(payload) {
    return this.request('/api/copilot/github/push', { method: 'POST', body: payload });
  }

  verifyApp(slug) {
    return this.request('/api/copilot/verify', { method: 'POST', body: { slug } });
  }

  agentChat(payload) {
    return this.request('/api/copilot/agent/chat', { method: 'POST', body: payload });
  }

  republish(payload) {
    return this.request('/api/copilot/republish', { method: 'POST', body: payload });
  }
}
