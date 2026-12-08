// Renders the composer, settings and popup in every locale and checks that no raw
// message keys and no leftover German UI text are visible. Paperless is a fixture.
// Usage: node tests/i18n-browser.cjs   (PLAYWRIGHT_ENGINE=chromium|firefox, default firefox)
// Optional: PAPERLESS_I18N_SCREENSHOTS=<dir> stores one screenshot per locale.
const { i18nInit } = require('./i18n-mock.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const pw = require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES
  ? path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, 'playwright')
  : 'playwright');
const engine = pw[process.env.PLAYWRIGHT_ENGINE || 'firefox'];
const locales = fs.readdirSync(path.join(__dirname, '../extension/_locales'));
const keys = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '../extension/_locales/de/messages.json'), 'utf8')));
// Words that only appear in the German UI; none of them may survive in another locale.
const german = /\b(Sitzung|Einstellungen|Dokumente|Zuordnung|Auftr[äa]ge|entsperren|Benutzerdefinierte|Übertragungen|Speicherpfad|Korrespondent suchen|ablegen|auswählen)\b/;
const types = ['string', 'url', 'date', 'boolean', 'integer', 'float', 'monetary', 'documentlink', 'select', 'longtext'];

(async () => {
  const browser = await engine.launch({ headless: true });
  const failures = [];
  try {
    for (const lang of locales) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
      await context.addInitScript(i18nInit(lang));
      await context.addInitScript(({ version, types }) => {
        const base = 'https://archive.test/';
        const P = {
          state: async () => ({ config: { base, profiles: [], theme: 'light', shortcuts: {}, fastTabs: true }, unlocked: true, helperAllowed: false, previewRevision: 1, series: { enabled: false, inherit: true } }),
          saveSeriesOptions: async () => {}, jobs: () => [], titleHistory: async () => [], rememberTitle: async () => {}, assignmentSuggestions: async () => [],
          intent: async () => null, removeSource: async () => {}, precheckSource: async () => ({ state: 'clear', matches: [] }),
          chooseFile: async (f) => ({ id: 'f1', name: f.name, size: 1234, kind: 'picker', canDelete: false }),
          metadata: async () => ({ tags: [{ id: 1, name: 'Invoice' }], correspondents: [{ id: 3, name: 'ACME' }], document_types: [{ id: 4, name: 'Bill' }], storage_paths: [],
            custom_fields: types.map((t, i) => ({ id: 100 + i, name: 'F-' + t, data_type: t, extra_data: t === 'select' ? { select_options: [{ id: 'a', label: 'A' }] } : {} })), warnings: [] })
        };
        window.browser = { i18n: window.__i18n, runtime: { getManifest: () => ({ version }), getBackgroundPage: async () => ({ Paperless: P }) },
          storage: { session: { get: async () => ({}), set: async () => {} } } };
      }, { version: require('../extension/manifest.json').version, types });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(pathToFileURL(path.resolve(__dirname, '../extension/app.html')).href + '#upload');
      await page.locator('#send').waitFor();
      await page.locator('#file-input').setInputFiles({ name: 'a.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF') });
      for (const t of types) { const s = page.locator('#custom-fields input[type="search"]'); await s.fill('F-' + t); await s.press('Enter'); }
      await page.waitForTimeout(300);
      const collect = () => page.evaluate(() => {
        const out = [];
        const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3 && c.data.trim()) out.push(c.data.trim()); else if (c.nodeType === 1 && !['SCRIPT', 'STYLE'].includes(c.tagName)) walk(c); } };
        walk(document.body);
        for (const el of document.querySelectorAll('[title],[placeholder],[aria-label]'))
          for (const a of ['title', 'placeholder', 'aria-label']) if (el.getAttribute(a)) out.push(el.getAttribute(a));
        return { texts: out, lang: document.documentElement.lang };
      });
      const messages = JSON.parse(fs.readFileSync(path.join(__dirname, `../extension/_locales/${lang}/messages.json`), 'utf8'));
      const check = (where, { texts, lang: htmlLang }) => {
        if (htmlLang !== lang) failures.push(`${lang} ${where}: html lang=${htmlLang}`);
        for (const t of texts) {
          if (keys.includes(t) && messages[t].message !== t) failures.push(`${lang} ${where}: raw key "${t}"`);
          if (lang !== 'de' && german.test(t)) failures.push(`${lang} ${where}: German text "${t.slice(0, 80)}"`);
        }
      };
      check('upload', await collect());
      if (process.env.PAPERLESS_I18N_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.PAPERLESS_I18N_SCREENSHOTS, `upload-${lang}.png`), fullPage: true });
      await page.locator('button[data-view="settings"]').click();
      check('settings', await collect());
      if (process.env.PAPERLESS_I18N_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.PAPERLESS_I18N_SCREENSHOTS, `settings-${lang}.png`), fullPage: true });
      const popup = await context.newPage();
      popup.on('pageerror', (e) => errors.push('popup: ' + e.message));
      await popup.goto(pathToFileURL(path.resolve(__dirname, '../extension/popup.html')).href);
      await popup.waitForTimeout(300);
      check('popup', await popup.evaluate(() => ({ texts: [...document.querySelectorAll('body *')].flatMap((e) => [...e.childNodes].filter((c) => c.nodeType === 3 && c.data.trim()).map((c) => c.data.trim())), lang: document.documentElement.lang })));
      for (const e of errors) failures.push(`${lang}: page error ${e}`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
  assert.equal(failures.length, 0);
  console.log(`i18n browser check passed for ${locales.join(', ')}`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
