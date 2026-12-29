/**
 * Looker Extension Framework Entrypoint -> compiles to `extension/bundle.js`
 *
 * Works identically in:
 *   1. Production Looker Extension (`file: "bundle.js"` in `manifest.lkml`)
 *   2. Local Looker Extension Dev (`url: "http://localhost:8775/extension/bundle.js"`)
 *   3. Standalone browser tab fallback (if opened outside Looker)
 */

import { connectExtensionHost, LookerExtensionSDK } from '@looker/extension-sdk';
import '../extension/copilot-app.js';

// Capture Looker's page CSP nonce early so child `srcdoc` preview iframes can stamp
// the exact nonce onto their `<script>` tags under Looker's `'strict-dynamic'` CSP.
try {
  const n =
    document.currentScript?.nonce ||
    Array.from(document.querySelectorAll('script')).find((s) => s.nonce)?.nonce ||
    '';
  if (n) window.__LOOKER_CSP_NONCE__ = n;
} catch (_e) {}

function injectBaseStyles() {
  if (document.getElementById('cp-ext-base-style')) return;
  const fontLink = document.createElement('link');
  fontLink.rel = 'stylesheet';
  fontLink.href =
    'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap';
  document.head.appendChild(fontLink);

  const style = document.createElement('style');
  style.id = 'cp-ext-base-style';
  style.textContent = `
    *, *::before, *::after { box-sizing: border-box; }
    html, body, #app, #container {
      margin: 0;
      padding: 0;
      height: 100%;
      width: 100%;
      overflow: hidden;
      font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      -webkit-font-smoothing: antialiased;
    }
  `;
  document.head.appendChild(style);
}

function mountCopilot() {
  const root = document.getElementById('app') || document.getElementById('container') || document.body;
  root.innerHTML = '';
  const el = document.createElement('data-app-copilot');
  root.appendChild(el);
}

async function boot() {
  injectBaseStyles();

  // Detect whether we are hosted inside Looker's Extension Framework iframe
  const inIframe = window.self !== window.top;
  if (inIframe) {
    try {
      // Raise Looker's Chatty RPC timeout from its 30s default to 180s so slow LookML
      // explores, queries, and fallback proxy requests never time out prematurely.
      const extensionSDK = await connectExtensionHost({ chattyTimeout: 180000 });
      const core40SDK = LookerExtensionSDK.createClient(extensionSDK);

      let backendUrl = '';
      let googleOAuthClientId = '';
      try {
        backendUrl = (await extensionSDK.userAttributeGetItem('copilot_backend_url')) || '';
      } catch (uaErr) {
        console.warn('[copilot] copilot_backend_url read failed:', uaErr?.message || uaErr);
        backendUrl = '';
      }
      try {
        googleOAuthClientId = (await extensionSDK.userAttributeGetItem('copilot_google_oauth_client_id')) || '';
      } catch (uaErr) {
        console.warn('[copilot] copilot_google_oauth_client_id read failed:', uaErr?.message || uaErr);
        googleOAuthClientId = '';
      }
      if (!backendUrl) {
        backendUrl =
          window.__COPILOT_BACKEND_URL__ ||
          (typeof process !== 'undefined' && process.env?.COPILOT_BACKEND_URL) ||
          'http://localhost:8775';
      }

      window.__LOOKER_EXTENSION_SDK__ = {
        extensionSDK,
        core40SDK,
        backendUrl: String(backendUrl).replace(/\/$/, ''),
        googleOAuthClientId: String(googleOAuthClientId || '').trim(),
      };
      try {
        extensionSDK.rendered?.();
      } catch (_e) {}
    } catch (err) {
      // Fallback gracefully if embedded in Localhost Preview rather than Looker
      console.warn('[copilot] Looker extension host handshake skipped:', err?.message || err);
    }
  }

  mountCopilot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
