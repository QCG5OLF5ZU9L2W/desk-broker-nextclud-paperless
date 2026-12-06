'use strict';
// Thin wrapper around browser.i18n. Messages live in _locales/<lang>/messages.json;
// Firefox picks the UI language and falls back to default_locale (en).
(function (root) {
  const api = root.browser && root.browser.i18n;
  function tr(key, ...subs) {
    let text = '';
    try {
      text = api
        ? api.getMessage(
            key,
            subs.map((s) => String(s))
          )
        : '';
    } catch (_) {
      text = '';
    }
    return text || key;
  }
  function lang() {
    try {
      return (api && api.getUILanguage()) || 'en';
    } catch (_) {
      return 'en';
    }
  }
  // Rich messages may contain <strong>…</strong> and <code>…</code> only.
  function richNodes(doc, text) {
    const out = [];
    const re = /<(strong|code)>([\s\S]*?)<\/\1>/g;
    let pos = 0,
      m;
    while ((m = re.exec(text))) {
      if (m.index > pos) out.push(doc.createTextNode(text.slice(pos, m.index)));
      const el = doc.createElement(m[1]);
      el.textContent = m[2];
      out.push(el);
      pos = re.lastIndex;
    }
    if (pos < text.length) out.push(doc.createTextNode(text.slice(pos)));
    return out;
  }
  function setText(el, text) {
    // Elements with child elements (icons, inputs, counters) keep them; only the
    // single direct text node is replaced, preserving surrounding whitespace.
    if (!el.children || !el.children.length) {
      el.textContent = text;
      return;
    }
    const nodes = [...el.childNodes].filter(
      (n) => n.nodeType === 3 && n.data.trim()
    );
    if (nodes.length !== 1) return;
    const node = nodes[0],
      lead = node.data.match(/^\s*/)[0],
      trail = node.data.match(/\s*$/)[0];
    node.data = lead + text + trail;
  }
  function localize(doc) {
    if (!doc || !doc.querySelectorAll) return;
    for (const el of doc.querySelectorAll('[data-i18n]'))
      setText(el, tr(el.getAttribute('data-i18n')));
    for (const el of doc.querySelectorAll('[data-i18n-rich]'))
      el.replaceChildren(
        ...richNodes(doc, tr(el.getAttribute('data-i18n-rich')))
      );
    for (const attr of ['title', 'aria-label', 'placeholder'])
      for (const el of doc.querySelectorAll(`[data-i18n-${attr}]`))
        el.setAttribute(attr, tr(el.getAttribute(`data-i18n-${attr}`)));
    if (doc.documentElement) doc.documentElement.lang = lang().split('-')[0];
  }
  root.tr = tr;
  root.I18n = { tr, lang, localize };
  try {
    if (root.document) localize(root.document);
  } catch (_) {
    /* non-DOM contexts */
  }
})(this);
