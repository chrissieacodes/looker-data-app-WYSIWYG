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

const SLIM_EXPLORE_FIELDS =
  'name,label,fields(dimensions(name,label,label_short,view,view_label,type,hidden,dimension_group),measures(name,label,label_short,view,view_label,type,hidden))';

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
    this._modelsCache = null;
    this._exploreCache = new Map();
  }

  hasServerLookerSession() {
    return Boolean(
      this.lookerSessionId ||
        this.status?.authMode === 'oauth' ||
        this.status?.authMode === 'api3_local'
    );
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
        this.lookerUser = await this.core40SDK.ok(
          this.core40SDK.me('id,display_name,email,role_ids,personal_folder_id,home_folder_id')
        );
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
          // Only clear cached Google ID token on genuine IAP auth errors, never on transient 5xx/timeouts.
          if (err?.isIapAuthRequired || err?.status === 401 || err?.status === 403) {
            this.googleIdToken = '';
            this.googleIdTokenExp = 0;
            await this._saveExtStorage('cp_google_id_token', '');
            this.iapAuthRequired = true;
            const e = new Error(err?.message || 'Google sign-in expired. Please sign in again.');
            e.isIapAuthRequired = true;
            throw e;
          }
          throw err;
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
    // Inside Looker Extension, `core40SDK` already authenticates the signed-in Looker user
    // for browsing models, previewing data, running queries, AND Vertex AI agent LookML tools.
    // Never block Extension startup behind a second Looker OAuth login wall — only connect
    // Looker OAuth on demand when publishing or importing Data Apps.
    this.lookerAuthRequired =
      this.mode === 'looker-extension' ? false : Boolean(this.status?.lookerAuthRequired);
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
    const oauthParams = {
      client_id: this.googleOAuthClientId,
      scope: 'openid email profile',
      response_type: 'id_token',
      nonce,
    };
    if (this.lookerUser?.email) {
      // Auto-select the signed-in Looker user's Google account without forcing an account picker
      oauthParams.login_hint = String(this.lookerUser.email).trim();
    }
    let resp;
    try {
      resp = await this.extensionSDK.oauth2Authenticate(
        'https://accounts.google.com/o/oauth2/v2/auth',
        oauthParams,
        'GET'
      );
    } catch (firstErr) {
      if (oauthParams.login_hint) {
        resp = await this.extensionSDK.oauth2Authenticate(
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
      } else {
        throw firstErr;
      }
    }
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
      // Prefer `loginUrl` (`/auth/looker/login?handoff=...`) so Cloud Run IAP establishes a browser
      // cookie BEFORE redirecting to Looker OAuth, preventing mid-callback IAP redirects.
      const openUrl = String(started?.loginUrl || started?.authorizeUrl || '').trim();
      if (!handoffId || !openUrl) {
        throw new Error('Backend did not return a Looker OAuth handoff URL. Redeploy Cloud Run with the latest backend.');
      }
      this.openExternalUrl(openUrl);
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

  async listFolders() {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      try {
        const raw = await this.core40SDK.ok(
          this.core40SDK.all_folders('id,name,parent_id,is_personal,is_personal_descendant,can')
        );
        const personalId = String(
          this.lookerUser?.personal_folder_id || this.lookerUser?.home_folder_id || ''
        );
        const folders = (raw || [])
          .filter((f) => f && f.id)
          .map((f) => {
            const fid = String(f.id);
            const can = f.can || {};
            const isMine = Boolean(personalId && fid === personalId);
            if (!(isMine || can.edit_content || can.create)) return null;
            if (f.is_personal && !isMine) return null;
            return {
              id: fid,
              name: isMine ? 'My Folder (Personal)' : String(f.name || `Folder ${fid}`),
              isPersonal: isMine,
              parentId: String(f.parent_id || ''),
            };
          })
          .filter(Boolean)
          .sort((a, b) => (a.isPersonal !== b.isPersonal ? (a.isPersonal ? -1 : 1) : a.name.localeCompare(b.name)));
        return {
          ok: true,
          folders,
          user: {
            id: String(this.lookerUser?.id || ''),
            display_name: String(this.lookerUser?.display_name || this.lookerUser?.email || ''),
            personal_folder_id: personalId,
          },
        };
      } catch (_sdkErr) {
        // Fallback to backend route if `all_folders` entitlement isn't deployed yet
      }
    }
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
        if (this.mode !== 'looker-extension') {
          this.lookerAuthRequired = true;
        }
        if (typeof this.onLookerAuthRequired === 'function') this.onLookerAuthRequired();
        throw e;
      };

      const isIapHtmlChallenge =
        isNonJson &&
        (resp?.status === 401 ||
          resp?.status === 403 ||
          resp?.status === 302 ||
          respHeaders['x-goog-iap-generated-response'] === 'true' ||
          (typeof rawBody === 'string' && rawBody.trim().startsWith('Invalid IAP')));

      if (isIapHtmlChallenge) {
        await handleIapExpired(
          typeof rawBody === 'string' && rawBody.trim().startsWith('Invalid IAP')
            ? rawBody.trim().slice(0, 180)
            : `Google sign-in required (HTTP ${resp?.status || 401}).`
        );
      }

      if (!resp?.ok) {
        if (data.lookerAuthRequired || respHeaders['x-copilot-auth-error'] === 'looker') {
          await handleLookerExpired(data.error || data.message || 'Connect Looker to continue.');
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
                await handleLookerExpired('Connect Looker to continue.');
              }
            } catch (probeErr) {
              if (probeErr?.isIapAuthRequired) throw probeErr;
            }
          }
          await handleIapExpired('Authentication required. Please sign in again.');
        }
        const e = new Error(data.error || data.message || `Backend HTTP ${resp?.status || 'error'}`);
        e.status = resp?.status || 0;
        throw e;
      }
      if (isNonJson) {
        const e = new Error(`Unexpected non-JSON backend response (HTTP ${resp?.status || 200}).`);
        e.status = resp?.status || 0;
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
      e.status = res.status;
      if (res.status === 401 || res.status === 403 || res.type === 'opaqueredirect' || res.redirected) {
        e.isIapAuthRequired = true;
      }
      throw e;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data.error || data.message || `HTTP ${res.status}`);
      e.status = res.status;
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
      if (!force && this._modelsCache) {
        return { models: this._modelsCache };
      }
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
      this._modelsCache = models;
      return { models };
    }
    return this.request(`/api/copilot/models?refresh=${force ? '1' : '0'}`);
  }

  async getModelFields(model, force = false, exploreFilter = '') {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const { models } = await this.listModels(force);
      const mObj = (models || []).find((m) => m.name === model);
      if (!mObj) throw new Error(`LookML model '${model}' not found.`);
      let orderedExps = [...(mObj.explores || [])];
      if (exploreFilter) {
        const prio = orderedExps.filter((e) => e.name === exploreFilter);
        const rest = orderedExps.filter((e) => e.name !== exploreFilter);
        orderedExps = [...prio, ...rest];
      }
      const targetExps = orderedExps.slice(0, 16);
      const explores = new Array(targetExps.length).fill(null);
      let firstErr = null;
      let cursor = 0;
      const concurrency = Math.min(4, Math.max(1, targetExps.length));
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor < targetExps.length) {
            const idx = cursor++;
            const exp = targetExps[idx];
            try {
              explores[idx] = await this.getExploreFields(model, exp.name, force);
            } catch (err) {
              if (!firstErr) firstErr = err;
            }
          }
        })
      );
      const loaded = explores.filter(Boolean);
      if (targetExps.length > 0 && loaded.length === 0 && firstErr) {
        throw new Error(`Failed to load fields for '${model}': ${firstErr.message || firstErr}`);
      }
      return { model, label: mObj.label || model, totalExplores: orderedExps.length, explores: loaded };
    }
    const qs = new URLSearchParams({
      model: String(model || ''),
      refresh: force ? '1' : '0',
    });
    if (exploreFilter) qs.set('explore', String(exploreFilter));
    return this.request(`/api/copilot/model-fields?${qs.toString()}`);
  }

  async getExploreFields(model, explore, force = false) {
    if (this.mode === 'looker-extension' && this.core40SDK) {
      const ck = `${model}::${explore}`;
      if (!force && this._exploreCache.has(ck)) {
        return this._exploreCache.get(ck);
      }
      let raw;
      try {
        // Looker SDK 4.0 takes a single request object `{ lookml_model_name, explore_name, fields }`!
        raw = await this.core40SDK.ok(
          this.core40SDK.lookml_model_explore({
            lookml_model_name: model,
            explore_name: explore,
            fields: SLIM_EXPLORE_FIELDS,
          })
        );
      } catch (_slimErr) {
        raw = await this.core40SDK.ok(
          this.core40SDK.lookml_model_explore({
            lookml_model_name: model,
            explore_name: explore,
            fields: 'name,label,fields',
          })
        );
      }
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
      const out = { model, name: explore, explore, label: raw?.label || explore, dimensions, measures };
      this._exploreCache.set(ck, out);
      return out;
    }
    return this.request(
      `/api/copilot/explore?model=${encodeURIComponent(model)}&explore=${encodeURIComponent(explore)}&refresh=${force ? '1' : '0'}`
    );
  }

  addDataTile(payload) {
    return this.request('/api/copilot/add-tile', { method: 'POST', body: payload });
  }

  addFilter(payload) {
    return this.request('/api/copilot/add-filter', { method: 'POST', body: payload });
  }

  removeFilter(slug, field) {
    return this.request('/api/copilot/remove-filter', { method: 'POST', body: { slug, field } });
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

  async verifyApp(slug) {
    if (this.mode === 'looker-extension' && this.core40SDK && !this.hasServerLookerSession()) {
      const ver = await this.request('/api/copilot/verify', {
        method: 'POST',
        body: { slug, skipLooker: true },
      });
      const queries = Array.isArray(ver?.queries) ? ver.queries : [];
      if (!queries.length) return ver;
      const errors = [];
      const cache = new Map();
      let checked = 0;
      for (const q of queries) {
        const mod = q.model || '';
        const exp = q.explore || '';
        const flds = q.fields || [];
        if (!(mod && exp && flds.length)) continue;
        const key = `${mod}::${exp}`;
        if (!cache.has(key)) {
          try {
            const raw = await this.core40SDK.ok(
              this.core40SDK.lookml_model_explore({
                lookml_model_name: mod,
                explore_name: exp,
                fields: 'fields(dimensions(name),measures(name),filters(name),parameters(name))',
              })
            );
            const fobj = raw?.fields || {};
            const valid = new Set();
            for (const grp of ['dimensions', 'measures', 'filters', 'parameters']) {
              for (const it of fobj[grp] || []) {
                if (it?.name) valid.add(it.name);
              }
            }
            cache.set(key, valid);
          } catch (err) {
            errors.push(`LookML access check failed for ${mod}.${exp}: ${err?.message || err}`);
            cache.set(key, new Set());
            continue;
          }
        }
        const valid = cache.get(key);
        const missing = flds.filter((f) => valid.size > 0 && !valid.has(f));
        if (missing.length) {
          errors.push(`Unknown or inaccessible LookML field(s) in '${q.title}' (${mod}.${exp}): ${missing.join(', ')}`);
        }
        checked++;
      }
      const extraLines = [];
      if (checked && !errors.length) {
        extraLines.push(`✓ Verified ${checked} LookML quer${checked === 1 ? 'y' : 'ies'} under signed-in Looker user`);
      }
      for (const e of errors) extraLines.push(`✕ ${e}`);
      const ok = Boolean(ver.ok) && errors.length === 0;
      return {
        ...ver,
        ok,
        returncode: ok ? 0 : 1,
        output: [ver.output || '', ...extraLines].filter(Boolean).join('\n'),
      };
    }
    return this.request('/api/copilot/verify', { method: 'POST', body: { slug } });
  }

  async _executeClientLookerTool(toolReq) {
    if (!this.core40SDK) {
      throw new Error('Looker Extension SDK is not available.');
    }
    const op = String(toolReq?.op || '');
    if (op === 'all_lookml_models') {
      return await this.core40SDK.ok(
        this.core40SDK.all_lookml_models({ fields: toolReq.fields || 'name,label,explores' })
      );
    }
    if (op === 'lookml_model_explore') {
      try {
        return await this.core40SDK.ok(
          this.core40SDK.lookml_model_explore({
            lookml_model_name: toolReq.model,
            explore_name: toolReq.explore,
            fields: toolReq.fields || SLIM_EXPLORE_FIELDS,
          })
        );
      } catch (_slimErr) {
        return await this.core40SDK.ok(
          this.core40SDK.lookml_model_explore({
            lookml_model_name: toolReq.model,
            explore_name: toolReq.explore,
            fields: 'name,label,fields',
          })
        );
      }
    }
    if (op === 'run_inline_query') {
      return await this.core40SDK.ok(
        this.core40SDK.run_inline_query({
          result_format: toolReq.result_format || 'json',
          body: toolReq.body || {},
        })
      );
    }
    throw new Error(`Unsupported client Looker tool: ${op}`);
  }

  async agentChat(payload, { onProgress = null } = {}) {
    const clientToolsEnabled = Boolean(this.mode === 'looker-extension' && this.core40SDK);
    let started;
    try {
      started = await this.request('/api/copilot/agent/chat-start', {
        method: 'POST',
        body: { ...payload, clientToolsEnabled },
      });
    } catch (startErr) {
      // Graceful fallback ONLY if talking to an older backend before async long-poll was deployed
      if (startErr?.status === 404) {
        return this.request('/api/copilot/agent/chat', { method: 'POST', body: payload });
      }
      throw startErr;
    }

    const jobId = String(started?.jobId || '').trim();
    if (!jobId) {
      throw new Error('Backend did not return an agent job ID.');
    }

    const deadline = Date.now() + 360000; // 6-minute overall ceiling across multi-turn agent builds
    let sinceVer = 0;
    let ackTool = '';
    const handledTools = new Set();
    let consecutiveErrors = 0;

    while (Date.now() < deadline) {
      let poll;
      try {
        const qs = new URLSearchParams({
          job: jobId,
          wait: '12',
          since: String(sinceVer),
        });
        if (ackTool) qs.set('ackTool', ackTool);
        poll = await this.request(`/api/copilot/agent/chat-poll?${qs.toString()}`);
        consecutiveErrors = 0;
      } catch (pollErr) {
        if (pollErr?.isIapAuthRequired || pollErr?.isLookerAuthRequired || pollErr?.status === 404 || pollErr?.status === 403) {
          throw pollErr;
        }
        consecutiveErrors++;
        if (consecutiveErrors >= 3) {
          throw pollErr;
        }
        await new Promise((r) => setTimeout(r, 1200 * consecutiveErrors));
        continue;
      }

      if (typeof poll?.progressVersion === 'number' && poll.progressVersion > sinceVer) {
        sinceVer = poll.progressVersion;
      }
      if (typeof onProgress === 'function') {
        try {
          onProgress({
            statusText: poll?.statusText || '',
            phase: poll?.phase || '',
            activeTool: poll?.activeTool || '',
            toolEvents: Array.isArray(poll?.toolEvents) ? poll.toolEvents : [],
          });
        } catch (_e) {}
      }

      // Reverse client-tool execution: run Looker `core40SDK` calls directly under the signed-in user!
      const pt = poll?.pendingTool;
      if (pt && pt.callId && !handledTools.has(pt.callId)) {
        handledTools.add(pt.callId);
        ackTool = pt.callId;
        let toolRes;
        try {
          const data = await this._executeClientLookerTool(pt);
          toolRes = { jobId, callId: pt.callId, ok: true, data };
        } catch (toolErr) {
          toolRes = { jobId, callId: pt.callId, ok: false, error: toolErr?.message || String(toolErr) };
        }
        await this.request('/api/copilot/agent/chat-tool-result', {
          method: 'POST',
          body: toolRes,
        });
        continue;
      }

      if (poll?.done) {
        if (poll.status === 'error') {
          const e = new Error(poll.error || 'Vertex AI agent failed.');
          if (poll.lookerAuthRequired) e.isLookerAuthRequired = true;
          throw e;
        }
        return poll.result || { ok: true, reply: 'Done.', toolEvents: poll.toolEvents || [] };
      }
    }

    throw new Error('Agent request exceeded 6 minutes. Try breaking the request into smaller steps.');
  }

  republish(payload) {
    return this.request('/api/copilot/republish', { method: 'POST', body: payload });
  }
}
