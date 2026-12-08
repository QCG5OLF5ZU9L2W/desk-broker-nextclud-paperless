'use strict';
// Minimal stand-in for Firefox's browser.i18n, reading the real _locales files.
const {readFileSync} = require('node:fs');
function i18n(lang = 'de') {
  const messages = JSON.parse(readFileSync(`${__dirname}/../extension/_locales/${lang}/messages.json`, 'utf8'));
  return {
    getUILanguage: () => lang,
    getMessage(key, subs = []) {
      const entry = messages[key];
      if (!entry) return '';
      subs = [].concat(subs);
      return entry.message
        .replace(/\$\$|\$([A-Za-z0-9_@]+)\$/g, (all, name) => {
          if (!name) return '$';
          const ph = entry.placeholders && entry.placeholders[name.toLowerCase()];
          return ph ? ph.content.replace(/\$(\d)/g, (_, n) => subs[n - 1] ?? '') : all;
        });
    }
  };
}
module.exports = {i18n};

// Source for page.addInitScript: defines window.__i18n before extension scripts run.
function i18nInit(lang = 'de') {
  const messages = readFileSync(`${__dirname}/../extension/_locales/${lang}/messages.json`, 'utf8');
  return `window.__i18n=(()=>{const m=${messages};return {getUILanguage:()=>${JSON.stringify(lang)},getMessage(k,s=[]){const e=m[k];if(!e)return '';s=[].concat(s);return e.message.replace(/\\$\\$|\\$([A-Za-z0-9_@]+)\\$/g,(a,n)=>{if(!n)return '$';const p=e.placeholders&&e.placeholders[n.toLowerCase()];return p?p.content.replace(/\\$(\\d)/g,(_,i)=>s[i-1]??''):a;});}};})();`;
}
module.exports.i18nInit = i18nInit;
