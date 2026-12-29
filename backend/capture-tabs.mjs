#!/usr/bin/env node
/**
 * Zero-dependency Headless Chrome CDP Multi-Tab PNG Screenshotter
 * for Looker Data Apps GitHub Export.
 *
 * Usage:
 *   node capture-tabs.mjs <previewUrl> <outputDir>
 *
 * Outputs JSON to stdout:
 *   { "ok": true, "screenshots": [ { "filename", "label", "path", "bytes" }, ... ] }
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [, , previewUrl, outDir, ...flags] = process.argv;
const singleMode = flags.includes('--single');
if (!previewUrl || !outDir) {
  console.error(JSON.stringify({ ok: false, error: 'Usage: capture-tabs.mjs <url> <outDir> [--single]' }));
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const chromeBin = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromeBin) {
  console.error(JSON.stringify({ ok: false, error: 'Headless Chrome/Chromium binary not found on host.' }));
  process.exit(1);
}

const slugify = (s, fb = 'tab') =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || fb;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const port = 19222 + Math.floor(Math.random() * 15000);
  const userDataDir = fs.mkdtempSync('/tmp/cp-chrome-cdp-');
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let ws = null;
  try {
    // Wait for Chrome DevTools JSON endpoint
    let targetWsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const list = await res.json();
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) {
            targetWsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch (_e) {}
      await sleep(150);
    }
    if (!targetWsUrl) {
      throw new Error('Timed out waiting for headless Chrome DevTools endpoint.');
    }

    ws = new WebSocket(targetWsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      try {
        const data = JSON.parse(String(ev.data));
        if (data.id && pending.has(data.id)) {
          const { resolve, reject } = pending.get(data.id);
          pending.delete(data.id);
          if (data.error) reject(new Error(data.error.message || 'CDP error'));
          else resolve(data.result || {});
        }
      } catch (_e) {}
    });

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
          }
        }, 25000);
      });

    const evalJS = async (expression) => {
      const r = await cdp('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.text || 'JS eval error');
      }
      return r.result?.value;
    };

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });

    await cdp('Page.navigate', { url: previewUrl });

    // Wait for Data App to mount & Looker queries/charts to settle
    const waitSettled = async (maxMs = 8000, minMs = 1800) => {
      const start = Date.now();
      await sleep(minMs);
      while (Date.now() - start < maxMs) {
        const ready = await evalJS(`(() => {
          const root = document.getElementById('app-root');
          if (!root || root.children.length === 0) return false;
          const spinners = document.querySelectorAll('.loading, .spinner, .da-loading, [data-loading="true"]');
          if (spinners.length > 0) return false;
          const hasContent =
            document.querySelectorAll('.highcharts-root, canvas, svg, .ag-root, app-kpi').length > 0 ||
            (root.innerText || '').trim().length > 80;
          return hasContent;
        })()`);
        if (ready) {
          await sleep(600);
          return;
        }
        await sleep(300);
      }
    };

    const capturePng = async (filename, label) => {
      // Reset viewport height to 900 before measuring so shorter tabs don't inherit a taller tab's height
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await sleep(120);
      // Measure full document height cleanly (capped at 2600px)
      const dims = await evalJS(`(() => {
        const h = Math.max(
          document.body.scrollHeight || 0,
          document.documentElement.scrollHeight || 0,
          900
        );
        return { width: 1440, height: Math.min(2600, Math.max(900, Math.ceil(h))) };
      })()`);
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: dims.height,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await sleep(250);
      // Reflow any Highcharts after height change
      await evalJS(`(() => {
        try {
          (window.Highcharts?.charts || []).forEach(c => c && c.reflow && c.reflow());
        } catch (_e) {}
      })()`);
      await sleep(250);

      const shot = await cdp('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
      });
      const buf = Buffer.from(shot.data, 'base64');
      const fullPath = path.join(outDir, filename);
      fs.writeFileSync(fullPath, buf);
      return {
        filename,
        label,
        path: fullPath,
        bytes: buf.length,
        width: dims.width,
        height: dims.height,
      };
    };

    await waitSettled(9500, 2200);

    // Discover primary top-level tab buttons (handles .da-tab-btn, [role="tab"],
    // custom *-tab / *-tab-btn / depth-tab strips, and multi-line tab cards!)
    const tabs = await evalJS(`(() => {
      const root = document.getElementById('app-root') || document.body;
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 24 && r.height > 16 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const isActiveEl = (el) =>
        el.classList.contains('active') ||
        el.classList.contains('is-active') ||
        el.classList.contains('selected') ||
        el.classList.contains('on') ||
        el.getAttribute('aria-selected') === 'true' ||
        el.dataset.active === 'true';

      const getTabLabel = (el) => {
        // Prefer explicit title/heading inside rich multi-line tab cards
        const titleEl = el.querySelector(
          'strong, h1, h2, h3, h4, [class*="title"], [class*="label"], [class*="name"]'
        );
        if (titleEl && (titleEl.innerText || '').trim()) {
          return titleEl.innerText.trim().replace(/\\s+/g, ' ').slice(0, 48);
        }
        const lines = (el.innerText || '')
          .split(/\\n+/)
          .map((s) => s.trim())
          .filter(Boolean);
        // If first line is just a short badge like "0-2m" and second line is the title, join or pick title
        if (lines.length >= 2 && lines[0].length <= 8) {
          return lines[1].replace(/\\s+/g, ' ').slice(0, 48);
        }
        return (lines[0] || el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 48);
      };

      const IGNORE_RE = /^(reset|clear|light|dark|theme|pause|play|export|refresh|close|×|sunlight|deep tarn|all)$/i;
      const TAB_CLASS_RE = /(^|[\\s_-])(tab|tabs|tab-btn|tablist)([\\s_-]|$)/i;

      // Group candidate tab buttons by parent element so separate tab bars never mix
      const groups = new Map();
      const allBtns = Array.from(root.querySelectorAll('button, [role="tab"]'));
      for (const el of allBtns) {
        if (!isVisible(el)) continue;
        const txt = (el.innerText || '').trim();
        if (!txt || txt.length > 140) continue;
        const label = getTabLabel(el);
        if (!label || IGNORE_RE.test(label)) continue;

        const cls = typeof el.className === 'string' ? el.className : '';
        const parent = el.parentElement;
        const pCls = parent && typeof parent.className === 'string' ? parent.className : '';
        const isTabLike =
          el.getAttribute('role') === 'tab' ||
          parent?.getAttribute('role') === 'tablist' ||
          TAB_CLASS_RE.test(cls) ||
          TAB_CLASS_RE.test(pCls) ||
          el.closest('nav') !== null;

        if (!isTabLike || !parent) continue;
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent).push(el);
      }

      // Score candidate tab groups: prefer top-of-page primary navigation strips with 2-10 buttons & an active tab
      let bestGroup = [];
      let bestScore = -1e9;
      for (const [parent, btns] of groups.entries()) {
        if (btns.length < 2 || btns.length > 10) continue;
        const rect = parent.getBoundingClientRect();
        // Skip tiny utility toggles buried deep in charts/cards if a main top tab bar exists
        const hasActive = btns.some(isActiveEl);
        const isExplicitTab = btns.some(
          (b) =>
            b.getAttribute('role') === 'tab' ||
            TAB_CLASS_RE.test(typeof b.className === 'string' ? b.className : '')
        );
        const spanWidth = rect.width;
        let score = 0;
        if (hasActive) score += 40;
        if (isExplicitTab) score += 30;
        if (rect.top < 520) score += 50;
        if (spanWidth > 420) score += 25;
        score += Math.min(btns.length, 6) * 5;
        score -= rect.top * 0.08;
        if (score > bestScore) {
          bestScore = score;
          bestGroup = btns;
        }
      }

      // Tag each discovered tab with a stable index so we can click reliably across re-renders
      bestGroup.forEach((el, idx) => el.setAttribute('data-cp-cap-tab', String(idx)));
      return bestGroup.map((el, idx) => ({
        index: idx,
        label: getTabLabel(el),
        fullText: (el.innerText || '').trim().replace(/\\s+/g, ' '),
        active: isActiveEl(el),
      }));
    })()`);

    const screenshots = [];
    if (singleMode || !tabs || tabs.length < 2) {
      screenshots.push(await capturePng('overview.png', 'Overview'));
    } else {
      // Capture every tab cleanly in visual order!
      for (let i = 0; i < tabs.length; i++) {
        const t = tabs[i];
        if (i > 0 || !t.active) {
          await evalJS(`(() => {
            const root = document.getElementById('app-root') || document.body;
            let btn = root.querySelector('[data-cp-cap-tab="${t.index}"]');
            if (!btn) {
              // Fallback match by text if Lit recreated the button node
              const all = Array.from(root.querySelectorAll('button, [role="tab"]'));
              btn = all.find(b => {
                const full = (b.innerText || '').trim().replace(/\\s+/g, ' ');
                return full === ${JSON.stringify(t.fullText)} || full.includes(${JSON.stringify(t.label)});
              });
            }
            if (btn) btn.click();
          })()`);
          await waitSettled(5500, 1800);
        }
        const prefix = i === 0 ? 'overview' : `tab-${String(i + 1).padStart(2, '0')}`;
        const fname = `${prefix}-${slugify(t.label, `tab-${i + 1}`)}.png`;
        screenshots.push(await capturePng(fname, t.label));
      }
    }

    console.log(JSON.stringify({ ok: true, tabCount: tabs?.length || 0, screenshots }));
  } finally {
    try {
      ws?.close();
    } catch (_e) {}
    try {
      chrome.kill('SIGKILL');
    } catch (_e) {}
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_e) {}
  }
}

run().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
