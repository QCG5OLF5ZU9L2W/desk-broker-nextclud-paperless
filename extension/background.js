'use strict';
/* The UI calls this background page directly. No content scripts, external messages,
   token getters, token logging, or persistent document storage are exposed. */
(() => {
  const C = Core,
    sources = new Map(),
    jobs = new Map(),
    batches = new Map();
  let config,
    catalog = null,
    helper = null,
    nextRequest = 0,
    authRevision = 0,
    checkQueue = Promise.resolve(),
    cloudRevision = 0,
    deckQueue = Promise.resolve();
  // Only the last accepted assignment, in memory for the current login.
  // Never retain titles, file paths, sharing, deletion or Deck actions here.
  let series = { enabled: false, inherit: true, assignment: null };
  function clearSeries() {
    series = { enabled: false, inherit: true, assignment: null };
  }
  const defaults = {
    base: '',
    allowHttp: false,
    eraseHistory: false,
    theme: 'auto',
    profiles: [],
    nextcloud: null
  };
  const jobShareRequests = new Map();
  let assignmentQueue = Promise.resolve();
  let previewQueue = Promise.resolve();
  let titleQueue = Promise.resolve();
  function queueTitles(action) {
    const task = titleQueue.then(action);
    titleQueue = task.catch(() => {});
    return task;
  }
  function shareOptions(raw) {
    if (raw == null) return null;
    if (
      typeof raw !== 'object' ||
      ![0, 1, 7, 30].includes(raw.days) ||
      typeof raw.archive !== 'boolean'
    )
      throw new Error(tr('ungueltige_freigabeoptionen'));
    return { days: raw.days, archive: raw.archive };
  }
  function cleanNextcloud(raw) {
    if (!raw || typeof raw !== 'object') return null;
    try {
      const base = C.baseURL(raw.base),
        username = String(raw.username || '').trim();
      const boardId = Number(raw.boardId),
        stackId = Number(raw.stackId);
      if (
        !username ||
        /[:\r\n]/.test(username) ||
        !Number.isSafeInteger(boardId) ||
        boardId <= 0 ||
        !Number.isSafeInteger(stackId) ||
        stackId <= 0
      )
        return null;
      return {
        base,
        username,
        boardId,
        boardName: String(raw.boardName || '').slice(0, 100),
        stackId,
        stackName: String(raw.stackName || '').slice(0, 100)
      };
    } catch (_) {
      return null;
    }
  }
  const ready = browser.storage.local.get('settings').then((x) => {
    const stored =
      x.settings && typeof x.settings === 'object' ? x.settings : {};
    config = {
      ...defaults,
      base: String(stored.base || ''),
      allowHttp: !!stored.allowHttp,
      eraseHistory: !!stored.eraseHistory,
      theme: ['auto', 'light', 'dark'].includes(stored.theme)
        ? stored.theme
        : 'auto',
      profiles: Array.isArray(stored.profiles) ? stored.profiles : [],
      nextcloud: cleanNextcloud(stored.nextcloud),
      shortcuts: stored.shortcuts || { ...Shortcuts.defaults },
      fastTabs: stored.fastTabs !== false
    };
  });
  async function token() {
    const x = (await browser.storage.session.get('auth')).auth;
    return x?.base === config.base ? x.token : null;
  }
  function api(base = config.base) {
    return new C.API(base, async () => {
      if (config.base !== base)
        throw new Error(tr('die_paperless_adresse_hat_sich_geaendert'));
      return token();
    });
  }
  function active() {
    return [...jobs.values()].some((j) => j.busy || j.manualShareBusy);
  }
  async function badge() {
    const list = [...jobs.values()],
      count = list.filter((j) => j.busy).length;
    const completed = list.some((j) => j.state === 'success' && j.unread);
    const warning = list.some(
      (j) =>
        [
          'failed',
          'pending',
          'uncertain',
          'duplicate',
          'duplicate_rejected',
          'check_failed'
        ].includes(j.state) ||
        j.cleanupWarning ||
        j.deckWarning ||
        j.shareWarning ||
        j.inboxWarning
    );
    try {
      await browser.browserAction.setBadgeText({
        text: count ? String(count) : warning ? '!' : completed ? '✓' : ''
      });
      await browser.browserAction.setBadgeBackgroundColor({
        color: warning && !count ? '#b02a37' : '#17541f'
      });
      await browser.browserAction.setTitle({
        title: count
          ? tr('paperless_send_x_laufende_auftraege', count)
          : warning
            ? tr('paperless_send_auftrag_benoetigt_aufmerksamkeit')
            : completed
              ? tr('paperless_send_archivierung_abgeschlossen')
              : tr('paperless_send_auftraege')
      });
    } catch (_) {}
  }
  async function notify(message) {
    try {
      await browser.notifications.create({
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/paperless-send-48.png'),
        title: 'Paperless Send',
        message
      });
    } catch (_) {}
  }
  async function writeClipboard(raw) {
    const text = String(raw || '');
    if (!text || text.length > 100000)
      throw new Error(tr('der_paperless_link_kann_nicht_kopiert'));
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      if (!document.execCommand('copy'))
        throw new Error(tr('zwischenablage_nicht_verfuegbar'));
    } finally {
      area.remove();
    }
  }
  function resultLink(job) {
    return job.share ? job.shareURL : job.documentURL;
  }
  async function syncBatchClipboard(id) {
    const batch = batches.get(id);
    if (!batch?.sealed) return;
    const list = [...batch.ids].map((jobId) => jobs.get(jobId)).filter(Boolean);
    if (!list.length || list.some((job) => job.busy)) return;
    const links = [...new Set(list.map(resultLink).filter(Boolean))],
      text = links.join('\n');
    if (!text || text === batch.lastText) return;
    try {
      await writeClipboard(text);
      batch.lastText = text;
      for (const job of list.filter(
        (item) => resultLink(item) && links.includes(resultLink(item))
      )) {
        job.linkCopied = true;
        delete job.linkCopyError;
      }
    } catch (_) {
      for (const job of list.filter((item) => resultLink(item))) {
        job.linkCopied = false;
        job.linkCopyError =
          tr('automatisches_kopieren_nicht_moeglich_link_kopie');
      }
    }
  }
  function queueBatchClipboard(id) {
    const batch = batches.get(id);
    if (!batch) return Promise.resolve();
    const next = batch.copyQueue.then(() => syncBatchClipboard(id));
    batch.copyQueue = next.catch(() => {});
    return next;
  }
  function finished(job) {
    job.busy = false;
    job.finishedAt = Date.now();
    job.unread = true;
    void badge();
    void queueBatchClipboard(job.batchId);
    const titles = {
      success: job.inboxWarning
        ? tr('archiviert_zuordnung_offen')
        : job.shareWarning
          ? tr('archiviert_freigabe_offen')
          : job.deckWarning
            ? tr('archiviert_deck_offen')
            : job.cleanupWarning
              ? tr('archiviert_original_erhalten')
              : tr('archivierung_abgeschlossen'),
      duplicate: tr('dublettenentscheidung_erforderlich'),
      duplicate_rejected: tr('dublettenimport_vom_server_abgelehnt'),
      cancelled: tr('auftrag_abgebrochen'),
      pending: tr('archivierung_noch_nicht_bestaetigt'),
      check_failed: tr('dublettenpruefung_fehlgeschlagen'),
      failed: tr('verarbeitung_fehlgeschlagen'),
      uncertain: tr('upload_ergebnis_unklar')
    };
    const signature = `${job.state}:${job.message}`;
    if (job.lastNotification === signature) return;
    job.lastNotification = signature;
    void browser.notifications
      .create('paperless-job:' + job.id, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/paperless-send-48.png'),
        title: titles[job.state] || 'Paperless Send',
        message: `${job.name}: ${job.message}`
      })
      .catch(() => {});
  }
  function connectHelper() {
    if (helper) return helper;
    const port = browser.runtime.connectNative('paperless_send_api');
    const waiting = new Map();
    const connection = {
      call(action, fields = {}) {
        return new Promise((resolve, reject) => {
          const id = ++nextRequest;
          const timer = setTimeout(
            () => {
              waiting.delete(id);
              reject(new Error(tr('dateihelfer_antwortet_nicht')));
            },
            action === 'choose' ? 300000 : 60000
          );
          waiting.set(id, { resolve, reject, timer });
          port.postMessage({ id, action, ...fields });
        });
      }
    };
    port.onMessage.addListener((m) => {
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      clearTimeout(w.timer);
      m.ok
        ? w.resolve(m)
        : w.reject(new Error(m.error || tr('dateihelfer_meldet_einen_fehler')));
    });
    port.onDisconnect.addListener(() => {
      if (helper === connection) helper = null;
      const detail = port.error?.message || tr('verbindung_beendet');
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.reject(
          new Error(
            tr('dateihelfer_x_den_optionalen_helfer_aus', detail)
          )
        );
      }
      waiting.clear();
    });
    helper = connection;
    return connection;
  }
  async function fileFetch(url) {
    // Firefox can reject file:// access. The UI then offers explicit selection or the helper.
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'blob';
      xhr.timeout = 30000;
      xhr.onload = () =>
        xhr.response?.size
          ? resolve(xhr.response)
          : reject(
              new Error(
                tr('lokale_pdf_nicht_lesbar_datei_auswaehlen')
              )
            );
      xhr.onerror = xhr.ontimeout = () =>
        reject(
          new Error(
            tr('firefox_erlaubt_hier_keinen_dateizugriff_datei')
          )
        );
      xhr.send();
    });
  }
  async function fromHelper(path = null) {
    if (
      !(await browser.permissions.contains({
        permissions: ['nativeMessaging']
      }))
    )
      throw new Error(
        tr('bitte_den_dateihelfer_zuerst_in_den')
      );
    const conn = connectHelper(),
      opened = await conn.call(path ? 'open' : 'choose', path ? { path } : {});
    if (opened.cancelled) return null;
    try {
      const parts = [];
      for (let offset = 0; offset < opened.size; ) {
        const r = await conn.call('read', { ref: opened.ref, offset });
        const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
        if (!bytes.length || offset + bytes.length > C.MAX_BYTES)
          throw new Error(tr('unvollstaendige_antwort_vom_dateihelfer'));
        parts.push(bytes);
        offset += bytes.length;
      }
      const blob = new Blob(parts, { type: 'application/pdf' });
      await C.checkPDF(blob);
      if (blob.size !== opened.size || (await C.sha256(blob)) !== opened.sha256)
        throw new Error(tr('die_lokale_datei_wurde_waehrend_des'));
      return addSource(blob, opened.filename, {
        path: opened.path,
        ref: opened.ref,
        conn,
        hash: opened.sha256,
        kind: 'helper'
      });
    } catch (e) {
      await conn.call('release', { ref: opened.ref }).catch(() => {});
      throw e;
    }
  }
  function sourceFingerprints(source) {
    if (!source.fingerprints)
      source.fingerprints = C.fingerprints(source.blob).catch((e) => {
        delete source.fingerprints;
        throw e;
      });
    return source.fingerprints;
  }
  function publicSource(s) {
    return {
      id: s.id,
      name: s.name,
      size: s.blob.size,
      kind: s.kind,
      canDelete: !!s.ref || Number.isInteger(s.downloadId),
      path: s.path || '',
      url: s.url || ''
    };
  }
  function addSource(blob, name, extra = {}) {
    const source = {
      id: crypto.randomUUID(),
      blob,
      name: C.safeName(name),
      kind: 'picker',
      ...extra
    };
    sources.set(source.id, source);
    return publicSource(source);
  }
  async function release(s) {
    if (s.ref) await s.conn.call('release', { ref: s.ref }).catch(() => {});
    sources.delete(s.id);
  }
  async function removeOriginal(s) {
    if (s.ref) {
      await s.conn.call('delete', { ref: s.ref, sha256: s.hash });
      return;
    }
    if (!Number.isInteger(s.downloadId))
      throw new Error(
        tr('fuer_diese_datei_ist_kein_sicherer')
      );
    const list = await browser.downloads.search({ id: s.downloadId });
    if (
      list.length !== 1 ||
      list[0].filename !== s.path ||
      list[0].state !== 'complete' ||
      list[0].exists === false
    )
      throw new Error(
        tr('die_urspruengliche_download_datei_ist_nicht')
      );
    const current = await fileFetch(C.pathURL(s.path));
    if ((await C.sha256(current)) !== s.hash)
      throw new Error(
        tr('die_download_datei_wurde_veraendert_und')
      );
    await browser.downloads.removeFile(s.downloadId);
    if (config.eraseHistory)
      await browser.downloads.erase({ id: s.downloadId }).catch(() => {});
  }
  async function cloudPassword(target) {
    const auth = (await browser.storage.session.get('nextcloudAuth'))
      .nextcloudAuth;
    return auth?.base === target.base && auth?.username === target.username
      ? auth.password
      : null;
  }
  async function finishArchive(job) {
    if (job.completeTagging && !job.inboxDone) {
      job.state = 'tagging';
      job.message = tr('archiviert_posteingangs_tags_werden_entfernt');
      try {
        await api(job.base).removeInboxTags(job.documentId);
        job.inboxDone = true;
        delete job.inboxWarning;
      } catch (e) {
        job.inboxWarning =
          tr('posteingangs_tags_konnten_nicht_bestaetigt_entfe') +
          e.message;
        job.state = 'success';
        job.message =
          tr('in_paperless_archiviert_zuordnung_noch_offen');
        return;
      }
    }
    if (job.share && !job.shareURL) {
      job.state = 'sharing';
      job.message = tr('archiviert_oeffentlicher_link_wird_erzeugt');
      try {
        const link = await api(job.base).createShareLink(
          job.documentId,
          job.share
        );
        job.shareURL = link.url;
        job.shareExpiration = link.expiration;
      } catch (e) {
        job.shareWarning =
          tr('oeffentliche_freigabe_nicht_bestaetigt_bitte_die') +
          e.message;
        job.state = 'success';
        job.message =
          tr('in_paperless_archiviert_freigabe_offen_ausgewaeh');
        return;
      }
    }
    if (job.deck) {
      job.state = 'deck';
      job.message = tr('archiviert_deck_karten_werden_angelegt');
      const create = deckQueue.then(async () => {
        const target = job.deck.target;
        const client = new Nextcloud.Client(target.base, target.username, () =>
          cloudPassword(target)
        );
        job.deckLinks ||= [];
        for (const card of job.deck.cards) {
          if (card.done) continue;
          const data = Nextcloud.cardData({
            ...card,
            title: job.metadata.title || job.name,
            url: resultLink(job)
          });
          const url = await client.ensureCard(
            target,
            card,
            data,
            job.allowDeckCreate === true
          );
          card.done = true;
          job.deckLinks.push({ name: card.name, url });
        }
      });
      deckQueue = create.catch(() => {});
      try {
        await create;
        job.deckWarning = false;
        job.deckUncertain = false;
      } catch (e) {
        job.deckWarning = true;
        job.deckUncertain = !!e.uncertain;
        job.state = 'success';
        const count = job.deck.cards.filter((c) => c.done).length;
        job.message = tr('in_paperless_archiviert_deck_x_x', count, job.deck.cards.length, e.message);
        return;
      } finally {
        delete job.allowDeckCreate;
      }
    }
    let message = tr('in_paperless_archiviert');
    if (job.shareURL) message += tr('oeffentlicher_freigabelink_erstellt');
    if (job.inboxDone)
      message += tr('fertig_zugeordnet_keine_posteingangs_tags_gesetz');
    if (job.deck)
      message += tr('x_deck_karte_n_mit_dokumentlink', job.deck.cards.length);
    if (job.deleteLocal) {
      job.state = 'cleanup';
      job.message = tr('archiviert_lokales_original_wird_geprueft_und');
      try {
        await removeOriginal(job.source);
        message += tr('lokales_original_geloescht');
      } catch (e) {
        message += tr('original_bleibt_erhalten_x', e.message);
        job.cleanupWarning = true;
      }
    } else
      message +=
        publicSource(job.source).kind === 'web'
          ? ''
          : tr('lokales_original_beibehalten');
    await release(job.source);
    delete job.source;
    job.state = 'success';
    job.message = message;
  }
  async function monitor(job, maxChecks = 90) {
    job.busy = true;
    job.state = 'processing';
    job.message = tr('paperless_verarbeitet_die_pdf');
    void badge();
    try {
      for (let i = 0; i < maxChecks; i++) {
        const state = await api(job.base).task(job.taskId);
        if (
          ['failed', 'cancelled', 'duplicate_rejected'].includes(state.state)
        ) {
          job.state = state.state;
          job.message =
            state.state === 'duplicate_rejected'
              ? tr('paperless_hat_die_identische_datei_abgelehnt')
              : state.state === 'cancelled'
                ? tr('verarbeitung_durch_paperless_abgebrochen_origina')
                : tr('verarbeitung_in_paperless_fehlgeschlagen_origina');
          return;
        }
        if (state.state === 'success') {
          job.state = 'confirming';
          job.message = tr('archiviertes_dokument_wird_bestaetigt');
          const doc = await api(job.base).request(
            `documents/${state.documentId}/`
          );
          if (Number(doc.id) !== state.documentId)
            throw new Error(
              tr('das_archivierte_dokument_konnte_nicht_bestaetigt')
            );
          if (!job.assignmentRemembered) {
            job.assignmentRemembered = true;
            void window.Paperless.rememberAssignment(
              job.metadata,
              job.base
            ).catch(() => {});
          }
          job.documentId = state.documentId;
          job.documentURL = new URL(
            `documents/${state.documentId}/details`,
            job.base
          ).href;
          await finishArchive(job);
          return;
        }
        job.state = 'processing';
        job.message = tr('paperless_verarbeitet_die_pdf');
        if (i < maxChecks - 1)
          await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      job.state = 'pending';
      job.message =
        tr('noch_keine_bestaetigte_archivierung_original_ble');
    } catch (e) {
      job.state = 'pending';
      job.message = e.message + tr('original_bleibt_erhalten');
    } finally {
      finished(job);
    }
  }
  async function uploadJob(job) {
    job.busy = true;
    job.unread = false;
    job.state = 'uploading';
    job.message = tr('pdf_wird_uebertragen');
    void badge();
    try {
      job.taskId = await api(job.base).upload(
        job.source.blob,
        job.name,
        job.metadata
      );
      await monitor(job);
    } catch (e) {
      job.state = 'uncertain';
      job.message = e.message + tr('vor_erneutem_senden_in_paperless_pruefen');
      finished(job);
    }
  }
  async function run(job) {
    job.busy = true;
    job.unread = false;
    job.state = 'checking';
    job.message = tr('datei_wird_auf_dubletten_geprueft');
    void badge();
    // Serialize preflights so two copies submitted together also see each other.
    const check = checkQueue.then(async () => {
      if (config.base !== job.base)
        throw new Error(tr('die_zieladresse_wurde_geaendert'));
      const hashes = await sourceFingerprints(job.source);
      job.checksum = hashes.sha256;
      const matches = await api(job.base).duplicates(hashes);
      for (const prior of jobs.values()) {
        if (prior.id === job.id) break;
        if (
          prior.base === job.base &&
          prior.checksum === job.checksum &&
          ![
            'failed',
            'cancelled',
            'duplicate_rejected',
            'check_failed'
          ].includes(prior.state)
        ) {
          if (!matches.some((m) => m.id && m.id === prior.documentId))
            matches.push({
              title: prior.name + tr('bereits_in_dieser_sitzung'),
              url: prior.documentURL || '',
              sessionJobId: prior.id
            });
        }
      }
      return matches;
    });
    checkQueue = check.then(
      () => {},
      () => {}
    );
    try {
      const matches = await check;
      const approved =
        matches.length &&
        matches.every((m) =>
          job.approvedDuplicates?.includes(
            m.id
              ? 'document:' + m.id
              : m.sessionJobId
                ? 'job:' + m.sessionJobId
                : ''
          )
        );
      if (approved) job.duplicateApproved = true;
      if (matches.length && !approved) {
        job.duplicates = matches;
        job.state = 'duplicate';
        job.message =
          tr('identische_datei_gefunden_trotzdem_als_weiteres');
        finished(job);
        return;
      }
    } catch (e) {
      job.state = 'check_failed';
      job.message =
        e.message + tr('es_wurde_nichts_hochgeladen_original_bleibt');
      finished(job);
      return;
    }
    await uploadJob(job);
  }
  function usableSource(raw) {
    try {
      const u = new URL(raw);
      return ['http:', 'https:', 'file:', 'blob:'].includes(u.protocol) &&
        !u.username &&
        !u.password
        ? u.href
        : '';
    } catch (_) {
      return '';
    }
  }
  function contextSource(info = {}, tab = {}) {
    // A link or an embedded document is the explicit target; never substitute
    // the outer mail page. Firefox's internal PDF viewer URL is not fetchable.
    if (info.linkUrl) return info.linkUrl;
    const frame = usableSource(info.frameUrl);
    if (info.frameId > 0 && frame) return frame;
    return (
      usableSource(info.pageUrl) ||
      usableSource(tab?.url) ||
      info.pageUrl ||
      tab?.url ||
      ''
    );
  }
  function looksLikePDF(raw, title = '') {
    try {
      return (
        /\.pdf$/i.test(new URL(raw).pathname) || /\.pdf(?:$|\s)/i.test(title)
      );
    } catch (_) {
      return false;
    }
  }
  function pdfName(raw = '', title = '') {
    const titled = String(title || '')
      .split(/[|—–]/)
      .map((part) => part.trim())
      .find((part) => /\.pdf$/i.test(part));
    if (titled) return C.safeName(titled);
    try {
      const name = decodeURIComponent(
        new URL(raw).pathname.split('/').pop() || ''
      );
      if (/\.pdf$/i.test(name)) return C.safeName(name);
    } catch (_) {}
    const match = String(title || '').match(/([^/\\]+?\.pdf)(?:\s|$)/i);
    return match ? C.safeName(match[1].trim()) : '';
  }
  function comparablePDFName(raw = '') {
    return String(raw)
      .split(/[\\/]/)
      .pop()
      .normalize('NFKC')
      .toLocaleLowerCase('de')
      .replace(/\.pdf$/i, '')
      .replace(/\s*\(\d+\)$/, '')
      .trim();
  }
  function viewerSource(info = {}, tab = {}, sourceURL = '') {
    if (info.linkUrl) return false;
    return (
      String(info.pageUrl || '').startsWith('resource://pdf.js/') ||
      looksLikePDF(sourceURL, tab?.title || '')
    );
  }
  async function openUI(
    sourceURL = '',
    profileId = '',
    fromPDFViewer = false,
    sourceName = ''
  ) {
    const ticket = crypto.randomUUID();
    if (sourceURL)
      await browser.storage.session.set({
        ['intent:' + ticket]: {
          url: sourceURL,
          name: pdfName(sourceURL, sourceName),
          profileId,
          viewerSource: !!fromPDFViewer
        }
      });
    try {
      await browser.windows.create({
        type: 'popup',
        width: 560,
        height: 820,
        url:
          browser.runtime.getURL('app.html') +
          '?compact=1' +
          (sourceURL ? '&intent=' + ticket : '')
      });
    } catch (e) {
      if (sourceURL) await browser.storage.session.remove('intent:' + ticket);
      throw e;
    }
  }
  async function rebuildMenus() {
    await ready;
    await browser.contextMenus.removeAll();
    browser.contextMenus.create({
      id: 'send',
      title: tr('an_paperless_senden'),
      contexts: ['page', 'link']
    });
    for (const p of config.profiles)
      browser.contextMenus.create({
        id: 'profile:' + p.id,
        parentId: 'send',
        title: p.name + ' …',
        contexts: ['page', 'link']
      });
    if (config.profiles.length)
      browser.contextMenus.create({
        id: 'custom',
        parentId: 'send',
        title: tr('tags_auswaehlen'),
        contexts: ['page', 'link']
      });
  }
  window.Paperless = {
    async openComposer() {
      // Capture the tab before creating the composer, which changes focus.
      const tabs = await browser.tabs.query({
        active: true,
        lastFocusedWindow: true
      });
      const tab = tabs[0];
      const raw = contextSource({}, tab);
      const pdf = looksLikePDF(raw, tab?.title || '');
      return openUI(pdf ? raw : '', '', pdf, tab?.title || '');
    },
    async openPage(view = 'history') {
      await browser.tabs.create({
        url:
          browser.runtime.getURL('app.html') +
          '#' +
          (view === 'settings' ? 'settings' : 'history')
      });
    },
    async state() {
      await ready;
      const unlocked = !!(await token());
      return {
        previewRevision: authRevision,
        config: structuredClone(config),
        unlocked,
        series: unlocked
          ? structuredClone(series)
          : { enabled: false, inherit: true, assignment: null },
        busy: active(),
        helperAllowed: await browser.permissions.contains({
          permissions: ['nativeMessaging']
        }),
        nextcloudUnlocked: !!(
          config.nextcloud && (await cloudPassword(config.nextcloud))
        )
      };
    },
    async saveSeriesOptions(raw, expectedBase, expectedRevision) {
      await ready;
      if (
        !(await token()) ||
        expectedBase !== config.base ||
        expectedRevision !== authRevision
      )
        throw new Error(tr('die_sitzung_wurde_geaendert_bitte_erneut'));
      series.enabled = raw.enabled === true;
      series.inherit = raw.inherit !== false;
    },
    async saveKeyboard(raw) {
      await ready;
      const shortcuts = Shortcuts.validate(raw.shortcuts);
      const next = { ...config, shortcuts, fastTabs: raw.fastTabs !== false };
      await browser.storage.local.set({ settings: next });
      config = next;
      return this.state();
    },
    async saveSettings(raw) {
      await ready;
      if (active()) throw new Error(tr('bitte_die_laufende_uebertragung_abwarten'));
      const base = C.baseURL(raw.base, !!raw.allowHttp),
        changed = base !== config.base;
      config = {
        base,
        allowHttp: !!raw.allowHttp,
        eraseHistory: !!raw.eraseHistory,
        theme: ['auto', 'light', 'dark'].includes(raw.theme)
          ? raw.theme
          : 'auto',
        profiles: changed ? [] : config.profiles,
        nextcloud: config.nextcloud,
        shortcuts: config.shortcuts,
        fastTabs: config.fastTabs
      };
      // Whitelist only non-secret preferences. Tokens can never reach local storage here.
      await browser.storage.local.set({ settings: config });
      if (changed) {
        authRevision++;
        clearSeries();
        await browser.storage.session.remove('auth');
        catalog = null;
      }
      await rebuildMenus();
      return this.state();
    },
    async unlock(rawToken) {
      await ready;
      if (!config.base)
        throw new Error(tr('bitte_zuerst_die_paperless_adresse_speichern'));
      const key = String(rawToken).trim();
      if (!key || /\s/.test(key))
        throw new Error(
          tr('bitte_einen_gueltigen_api_token_ohne')
        );
      const base = config.base,
        rev = ++authRevision;
      clearSeries();
      const client = new C.API(base, async () => key);
      const tags = await client.list('tags');
      if (rev !== authRevision || base !== config.base)
        throw new Error(
          tr('anmeldung_verworfen_weil_die_sitzung_oder')
        );
      await browser.storage.session.set({ auth: { base, token: key } });
      catalog = null;
      return { tags };
    },
    async lock() {
      authRevision++;
      clearSeries();
      cloudRevision++;
      await browser.storage.session.remove('auth');
      await browser.storage.session.remove('nextcloudAuth');
      catalog = null;
    },
    async connectNextcloud(raw) {
      await ready;
      const rev = ++cloudRevision,
        base = C.baseURL(raw.base),
        username = String(raw.username || '').trim(),
        password = String(raw.password || '');
      if (!password || /[\r\n]/.test(password) || password.length > 4096)
        throw new Error(tr('bitte_ein_gueltiges_nextcloud_app_passwort'));
      const client = new Nextcloud.Client(base, username, async () => password),
        boards = await client.boards();
      if (!boards.length)
        throw new Error(
          tr('keine_bearbeitbaren_deck_boards_gefunden_deck')
        );
      if (rev !== cloudRevision)
        throw new Error(
          tr('nextcloud_anmeldung_wurde_verworfen_weil_die')
        );
      await browser.storage.session.set({
        nextcloudAuth: { base, username, password, boards }
      });
      return boards;
    },
    async deckStacks(boardId) {
      const auth = (await browser.storage.session.get('nextcloudAuth'))
        .nextcloudAuth;
      if (!auth?.boards.some((b) => b.id === Number(boardId)))
        throw new Error(
          tr('zuerst_mit_nextcloud_verbinden_und_ein')
        );
      const client = new Nextcloud.Client(auth.base, auth.username, () =>
        cloudPassword(auth)
      );
      return (await client.stacks(Number(boardId))).map((s) => ({
        id: s.id,
        name: s.name
      }));
    },
    async saveNextcloud(raw) {
      await ready;
      if (active()) throw new Error(tr('bitte_laufende_auftraege_abwarten'));
      const base = C.baseURL(raw.base),
        username = String(raw.username || '').trim(),
        rev = cloudRevision;
      const auth = (await browser.storage.session.get('nextcloudAuth'))
        .nextcloudAuth;
      const board =
        auth?.base === base && auth?.username === username
          ? auth.boards.find((b) => b.id === Number(raw.boardId))
          : null;
      if (!board)
        throw new Error(
          tr('zuerst_mit_nextcloud_verbinden_und_ein')
        );
      const stack = (await this.deckStacks(board.id)).find(
        (s) => s.id === Number(raw.stackId)
      );
      if (!stack)
        throw new Error(tr('bitte_eine_vorhandene_deck_liste_auswaehlen'));
      if (rev !== cloudRevision || active())
        throw new Error(
          tr('sitzung_hat_sich_geaendert_oder_ein')
        );
      config.nextcloud = cleanNextcloud({
        base,
        username,
        boardId: board.id,
        boardName: board.name,
        stackId: stack.id,
        stackName: stack.name
      });
      await browser.storage.local.set({ settings: config });
      return this.state();
    },
    async lockNextcloud() {
      cloudRevision++;
      await browser.storage.session.remove('nextcloudAuth');
      return this.state();
    },
    async metadata(refresh = false) {
      await ready;
      if (!(await token()))
        throw new Error(
          tr('bitte_zuerst_den_api_token_fuer')
        );
      if (catalog && !refresh) return structuredClone(catalog);
      const base = config.base,
        revision = authRevision,
        client = api();
      const keys = [
        'tags',
        'correspondents',
        'document_types',
        'storage_paths',
        'custom_fields'
      ];
      const lists = await Promise.allSettled(
        keys.map((key) => client.list(key))
      );
      if (lists[0].status === 'rejected') throw lists[0].reason;
      const result = { warnings: [] };
      keys.forEach((key, i) => {
        result[key] = lists[i].status === 'fulfilled' ? lists[i].value : [];
        if (lists[i].status === 'rejected')
          result.warnings.push(
            tr('x_keine_leseberechtigung_oder_nicht_verfuegbar', key)
          );
      });
      result.custom_fields_error = lists[4].status === 'rejected';
      if (base !== config.base || revision !== authRevision)
        throw new Error(tr('sitzung_hat_sich_geaendert'));
      catalog = result;
      return structuredClone(result);
    },
    async titleHistory() {
      await ready;
      await titleQueue;
      const data = (await browser.storage.local.get('titleHistory'))
        .titleHistory;
      const titles = data?.[config.base];
      return Array.isArray(titles)
        ? titles
            .filter((t) => typeof t === 'string' && t.length <= 200)
            .slice(0, 50)
        : [];
    },
    async rememberTitle(value, expectedBase = config.base) {
      await ready;
      if (expectedBase !== config.base)
        throw new Error(tr('die_paperless_adresse_hat_sich_geaendert'));
      const base = config.base,
        title = String(value || '')
          .trim()
          .slice(0, 200);
      if (!base || !title) return;
      return queueTitles(async () => {
        const stored = (await browser.storage.local.get('titleHistory'))
          .titleHistory;
        const data =
          stored && typeof stored === 'object' && !Array.isArray(stored)
            ? stored
            : {};
        const previous = Array.isArray(data[base]) ? data[base] : [];
        data[base] = [
          title,
          ...previous.filter(
            (t) =>
              typeof t === 'string' &&
              t.toLocaleLowerCase('de') !== title.toLocaleLowerCase('de')
          )
        ].slice(0, 50);
        await browser.storage.local.set({ titleHistory: data });
      });
    },
    async clearTitleHistory() {
      await ready;
      const base = config.base;
      return queueTitles(async () => {
        const stored = (await browser.storage.local.get('titleHistory'))
          .titleHistory;
        if (!stored || typeof stored !== 'object') return;
        delete stored[base];
        await browser.storage.local.set({ titleHistory: stored });
      });
    },
    async createTag(name, color) {
      const clean = String(name).trim();
      if (!clean) throw new Error(tr('tag_name_fehlt'));
      const tag = await api().request('tags/', {
        method: 'POST',
        json: true,
        body: JSON.stringify({
          name: clean,
          color: /^#[a-f0-9]{6}$/i.test(color) ? color : '#17541f'
        })
      });
      catalog = null;
      return tag;
    },
    async saveProfile(name, raw, existingId = null) {
      const clean = String(name).trim().slice(0, 70);
      if (!clean) throw new Error(tr('profilnamen_eingeben'));
      const old = existingId
        ? config.profiles.find((p) => p.id === existingId)
        : null;
      if (existingId && !old)
        throw new Error(tr('das_profil_existiert_nicht_mehr'));
      const profile = {
        id: old?.id || crypto.randomUUID(),
        name: clean,
        ...C.metadata(raw),
        share: shareOptions(raw.share),
        complete_tagging: raw.complete_tagging === true
      };
      delete profile.title;
      delete profile.created;
      delete profile.custom_fields;
      const profiles = old
        ? config.profiles.map((p) => (p.id === old.id ? profile : p))
        : [...config.profiles, profile];
      await browser.storage.local.set({ settings: { ...config, profiles } });
      config.profiles = profiles;
      await rebuildMenus();
      return profile;
    },
    async assignmentSuggestions(correspondent) {
      await ready;
      await assignmentQueue;
      const history = (await browser.storage.local.get('assignmentHistory'))
        .assignmentHistory;
      return structuredClone(
        (history?.[config.base]?.[String(correspondent)] || []).slice(0, 3)
      );
    },
    async rememberAssignment(metadata, base) {
      const correspondent = metadata.correspondent;
      if (!correspondent) return;
      const choice = {
        tags: C.ids(metadata.tags).sort((a, b) => a - b),
        document_type: metadata.document_type || null
      };
      const key = JSON.stringify(choice),
        task = assignmentQueue.then(async () => {
          const history =
            (await browser.storage.local.get('assignmentHistory'))
              .assignmentHistory || {};
          const byServer = history[base] || {},
            old = byServer[String(correspondent)] || [],
            prior = old.find(
              (x) =>
                JSON.stringify({
                  tags: x.tags,
                  document_type: x.document_type
                }) === key
            );
          const next = {
            ...choice,
            count: (prior?.count || 0) + 1,
            lastUsed: Date.now()
          };
          byServer[String(correspondent)] = [
            next,
            ...old.filter((x) => x !== prior)
          ]
            .sort((a, b) => b.count - a.count || b.lastUsed - a.lastUsed)
            .slice(0, 5);
          history[base] = byServer;
          await browser.storage.local.set({ assignmentHistory: history });
        });
      assignmentQueue = task.catch(() => {});
      return task;
    },
    async clearAssignmentHistory() {
      await ready;
      const base = config.base,
        task = assignmentQueue.then(async () => {
          const history =
            (await browser.storage.local.get('assignmentHistory'))
              .assignmentHistory || {};
          delete history[base];
          await browser.storage.local.set({ assignmentHistory: history });
        });
      assignmentQueue = task.catch(() => {});
      return task;
    },
    async useExistingDuplicate(
      sourceId,
      documentId,
      share = null,
      expectedBase = config.base
    ) {
      await ready;
      const source = sources.get(sourceId),
        base = config.base,
        revision = authRevision;
      if (
        base !== expectedBase ||
        !source ||
        source.used ||
        source.existingBusy
      )
        throw new Error(tr('auswahl_oder_zieladresse_geaendert'));
      if (!(await token())) throw new Error(tr('bitte_sitzung_entsperren'));
      const options = shareOptions(share);
      source.existingBusy = true;
      try {
        const hashes = await sourceFingerprints(source),
          matches = await api(base).duplicates(hashes);
        if (
          base !== config.base ||
          revision !== authRevision ||
          sources.get(sourceId) !== source ||
          source.used
        )
          throw new Error(tr('auswahl_oder_sitzung_geaendert'));
        const match = matches.find((m) => m.id === Number(documentId));
        if (!match)
          throw new Error(
            tr('dieses_dokument_wurde_nicht_als_identische')
          );
        const documentURL = match.url;
        let url = documentURL;
        if (options) {
          source.existingShares ||= new Map();
          const key = JSON.stringify([documentId, options]);
          if (!source.existingShares.has(key))
            source.existingShares.set(
              key,
              api(base)
                .createShareLink(Number(documentId), options)
                .catch(() => {
                  throw new Error(
                    tr('freigabe_nicht_bestaetigt_bitte_share_links')
                  );
                })
            );
          url = (await source.existingShares.get(key)).url;
        }
        let copied = true;
        try {
          await writeClipboard(url);
        } catch (_) {
          copied = false;
        }
        return { url, documentURL, copied };
      } finally {
        source.existingBusy = false;
      }
    },
    async removeProfile(id) {
      config.profiles = config.profiles.filter((p) => p.id !== id);
      await browser.storage.local.set({ settings: config });
      await rebuildMenus();
    },
    async intent(id) {
      const key = 'intent:' + id,
        x = (await browser.storage.session.get(key))[key];
      await browser.storage.session.remove(key);
      return x;
    },
    async chooseFile(file) {
      await C.checkPDF(file);
      return addSource(file, file.name);
    },
    async helperFile(path) {
      return fromHelper(path);
    },
    async testHelper() {
      return connectHelper().call('ping');
    },
    async sourceURL(raw) {
      const u = new URL(raw);
      if (u.protocol === 'file:') {
        const blob = await fileFetch(u.href);
        await C.checkPDF(blob);
        return addSource(blob, C.urlName(u.href), {
          kind: 'local',
          url: u.href
        });
      }
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
        throw new Error(
          tr('diese_url_laesst_sich_nicht_direkt')
        );
      let response;
      try {
        response = await fetch(u.href, {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(60000)
        });
      } catch (_) {
        throw new Error(
          tr('pdf_link_nicht_abrufbar_bei_geschuetzten')
        );
      }
      if (!response.ok) {
        const error = new Error(
          tr('pdf_download_fehlgeschlagen_http_x', response.status)
        );
        if ([401, 403].includes(response.status))
          error.code = 'PDF_SOURCE_PROTECTED';
        throw error;
      }
      if (Number(response.headers.get('Content-Length')) > C.MAX_BYTES)
        throw new Error(tr('pdf_ist_groesser_als_100_mib'));
      if (/text\/html/i.test(response.headers.get('Content-Type') || '')) {
        const error = new Error(
          tr('der_geschuetzte_viewer_liefert_beim_direkten')
        );
        error.code = 'PDF_SOURCE_PROTECTED';
        throw error;
      }
      const reader = response.body.getReader(),
        parts = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > C.MAX_BYTES) {
          await reader.cancel();
          throw new Error(tr('pdf_ist_groesser_als_100_mib'));
        }
        parts.push(value);
      }
      const blob = new Blob(parts, { type: 'application/pdf' });
      try {
        await C.checkPDF(blob);
      } catch (error) {
        if (/^\s*</.test(await blob.slice(0, 64).text())) {
          const protectedError = new Error(
            tr('der_geschuetzte_viewer_liefert_beim_direkten_2')
          );
          protectedError.code = 'PDF_SOURCE_PROTECTED';
          throw protectedError;
        }
        throw error;
      }
      let name = C.urlName(response.url || u.href);
      const disposition = response.headers.get('Content-Disposition') || '';
      const utf = disposition.match(/filename\*=UTF-8''([^;]+)/i),
        plain = disposition.match(/filename="([^"]+)"/i);
      try {
        if (utf) name = decodeURIComponent(utf[1]);
        else if (plain) name = plain[1];
      } catch (_) {}
      if (!/\.pdf$/i.test(name)) name += '.pdf';
      return addSource(blob, name, { kind: 'web', url: u.href });
    },
    async downloads() {
      return (
        await browser.downloads.search({
          state: 'complete',
          exists: true,
          orderBy: ['-startTime'],
          limit: 100
        })
      )
        .filter((d) => /\.pdf$/i.test(d.filename))
        .map((d) => ({
          id: d.id,
          path: d.filename,
          name: d.filename.split(/[\\/]/).pop()
        }));
    },
    async waitForPDFDownload(rawSince, rawExpectedName = '') {
      const since = Number(rawSince),
        now = Date.now();
      if (!Number.isFinite(since) || since < now - 10000 || since > now + 1000)
        throw new Error(
          tr('die_download_ueberwachung_konnte_nicht_sicher')
        );
      const startedAfter = new Date(since).toISOString(),
        expected = comparablePDFName(
          String(rawExpectedName || '').slice(0, 180)
        );
      for (let attempt = 0; attempt < 120; attempt++) {
        const list = await browser.downloads.search({
          state: 'complete',
          exists: true,
          startedAfter,
          orderBy: ['-startTime'],
          limit: 10
        });
        const pdfs = list.filter((d) => /\.pdf$/i.test(d.filename || ''));
        const item = expected
          ? pdfs.find(
              (d) =>
                comparablePDFName(d.filename) === expected ||
                comparablePDFName(C.urlName(d.url || '')) === expected
            )
          : pdfs[0];
        if (item)
          return {
            id: item.id,
            path: item.filename,
            name: item.filename.split(/[\\/]/).pop()
          };
        if (attempt < 119)
          await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error(
        tr('innerhalb_von_zwei_minuten_wurde_kein')
      );
    },
    async chooseDownload(id) {
      const items = await browser.downloads.search({ id });
      if (
        items.length !== 1 ||
        items[0].exists === false ||
        items[0].state !== 'complete'
      )
        throw new Error(tr('download_nicht_mehr_vorhanden'));
      const d = items[0],
        blob = await fileFetch(C.pathURL(d.filename));
      await C.checkPDF(blob);
      return addSource(blob, d.filename.split(/[\\/]/).pop(), {
        downloadId: id,
        path: d.filename,
        kind: 'download',
        hash: await C.sha256(blob)
      });
    },
    async precheckSource(id, expectedBase = config.base) {
      await ready;
      const source = sources.get(id),
        base = config.base,
        revision = authRevision;
      if (!source || source.used)
        throw new Error(tr('dateiauswahl_nicht_mehr_verfuegbar'));
      if (expectedBase !== base)
        throw new Error(tr('die_paperless_adresse_hat_sich_geaendert'));
      if (!(await token())) return { state: 'locked', matches: [] };
      const current = () =>
        sources.get(id) === source &&
        !source.used &&
        base === config.base &&
        revision === authRevision;
      const task = previewQueue.then(async () => {
        if (!current())
          throw new Error(
            tr('dublettenpruefung_verworfen_auswahl_oder_sitzung')
          );
        const hashes = await sourceFingerprints(source);
        if (!current())
          throw new Error(
            tr('dublettenpruefung_verworfen_auswahl_oder_sitzung')
          );
        const matches = await api(base).duplicates(hashes);
        if (!current())
          throw new Error(
            tr('dublettenpruefung_verworfen_auswahl_oder_sitzung')
          );
        for (const job of jobs.values()) {
          if (
            job.base === base &&
            job.checksum === hashes.sha256 &&
            ![
              'failed',
              'cancelled',
              'duplicate_rejected',
              'check_failed'
            ].includes(job.state)
          ) {
            if (!matches.some((m) => m.id && m.id === job.documentId))
              matches.push({
                title: job.name + tr('bereits_in_dieser_sitzung'),
                url: job.documentURL || '',
                sessionJobId: job.id
              });
          }
        }
        return { state: matches.length ? 'duplicate' : 'clear', matches };
      });
      previewQueue = task.catch(() => {});
      return task;
    },
    async removeSource(id) {
      const s = sources.get(id);
      if (s?.existingBusy)
        throw new Error(tr('bitte_die_laufende_linkerzeugung_abwarten'));
      if (s && !s.used) await release(s);
    },
    async beginBatch() {
      const id = crypto.randomUUID();
      batches.set(id, {
        ids: new Set(),
        sealed: false,
        lastText: '',
        copyQueue: Promise.resolve()
      });
      return id;
    },
    async sealBatch(id) {
      const batch = batches.get(id);
      if (!batch) throw new Error(tr('versandgruppe_nicht_mehr_verfuegbar'));
      batch.sealed = true;
      if (!batch.ids.size) {
        batches.delete(id);
        return;
      }
      await queueBatchClipboard(id);
    },
    async start(
      id,
      raw,
      deleteLocal,
      expectedBase = config.base,
      requestedBatch = '',
      approvedDuplicates = []
    ) {
      await ready;
      const revision = authRevision;
      if (expectedBase !== config.base)
        throw new Error(
          tr('die_zieladresse_hat_sich_geaendert_zuordnung')
        );
      if (!(await token())) throw new Error(tr('bitte_api_token_eingeben'));
      const metadata = C.metadata(raw);
      const share = shareOptions(raw.share);
      let definitions = [];
      if (metadata.custom_fields) {
        const data = await this.metadata();
        if (data.custom_fields_error)
          throw new Error(
            tr('benutzerdefinierte_felder_konnten_nicht_geladen_')
          );
        definitions = data.custom_fields;
        metadata.custom_fields = CustomFields.validate(
          metadata.custom_fields,
          data.custom_fields
        );
      }
      const deckIDs = C.ids(raw.deck_fields),
        target = config.nextcloud ? structuredClone(config.nextcloud) : null;
      let deck = null;
      if (deckIDs.length) {
        if (!target || !(await cloudPassword(target)))
          throw new Error(
            tr('bitte_nextcloud_in_den_einstellungen_verbinden')
          );
        const cards = deckIDs.map((id) => {
          const field = definitions.find((f) => Number(f.id) === id),
            date = metadata.custom_fields?.[id];
          if (!field || field.data_type !== 'date' || !date)
            throw new Error(
              tr('fuer_jeden_ausgewaehlten_deck_auftrag_muss')
            );
          CustomFields.dateOnly(date);
          return {
            fieldId: id,
            name: field.name,
            date,
            due: Nextcloud.dueDate(date),
            done: false
          };
        });
        deck = { target, cards };
      }
      if (expectedBase !== config.base || revision !== authRevision)
        throw new Error(
          tr('die_zieladresse_hat_sich_geaendert_bitte')
        );
      const s = sources.get(id);
      if (!s || s.used || s.existingBusy)
        throw new Error(
          tr('datei_nicht_mehr_verfuegbar_oder_bereits')
        );
      if (deleteLocal && !publicSource(s).canDelete)
        throw new Error(
          tr('zum_loeschen_die_datei_ueber_den')
        );
      let batchId = String(requestedBatch || '');
      if (batchId) {
        const batch = batches.get(batchId);
        if (!batch || batch.sealed)
          throw new Error(
            tr('versandgruppe_ist_nicht_mehr_verfuegbar_bitte')
          );
      } else {
        batchId = crypto.randomUUID();
        batches.set(batchId, {
          ids: new Set(),
          sealed: true,
          lastText: '',
          copyQueue: Promise.resolve()
        });
      }
      if (
        !Array.isArray(approvedDuplicates) ||
        approvedDuplicates.some((k) => typeof k !== 'string' || !k)
      )
        throw new Error(tr('ungueltige_dublettenentscheidung'));
      s.used = true;
      const job = {
        id: crypto.randomUUID(),
        source: s,
        name: s.name,
        base: config.base,
        metadata,
        deck,
        share,
        approvedDuplicates: [...approvedDuplicates],
        completeTagging: raw.complete_tagging === true,
        deleteLocal: !!deleteLocal,
        batchId
      };
      jobs.set(job.id, job);
      batches.get(batchId).ids.add(job.id);
      series.assignment = structuredClone({
        tags: metadata.tags,
        correspondent: metadata.correspondent || null,
        document_type: metadata.document_type || null,
        storage_path: metadata.storage_path || null,
        custom_fields: metadata.custom_fields || {},
        created: metadata.created || '',
        complete_tagging: job.completeTagging
      });
      void this.rememberTitle(metadata.title, job.base).catch(() => {});
      void run(job);
      return job.id;
    },
    async decideDuplicate(id, accept) {
      if (typeof accept !== 'boolean')
        throw new Error(tr('bitte_ja_oder_nein_waehlen'));
      await ready;
      if (accept && !(await token()))
        throw new Error(tr('bitte_zuerst_die_sitzung_entsperren'));
      const j = jobs.get(id);
      if (!j || j.busy || j.state !== 'duplicate')
        throw new Error(tr('diese_dublettenentscheidung_ist_nicht_mehr_offen'));
      if (accept) {
        if (j.base !== config.base)
          throw new Error(
            tr('die_zieladresse_wurde_geaendert_bitte_neu')
          );
        j.duplicateApproved = true;
        void uploadJob(j);
      } else {
        j.busy = true;
        await release(j.source);
        delete j.source;
        j.state = 'cancelled';
        j.message = tr('nicht_uebernommen_lokales_original_bleibt_erhalt');
        finished(j);
      }
    },
    async retryDeck(id, allowCreate = false) {
      if (typeof allowCreate !== 'boolean')
        throw new Error(tr('ungueltige_bestaetigung'));
      const j = jobs.get(id);
      if (j?.state === 'success' && j.deckWarning && !j.busy) {
        j.busy = true;
        j.allowDeckCreate = allowCreate;
        void badge();
        void finishArchive(j)
          .catch((e) => {
            j.state = 'success';
            j.deckWarning = true;
            j.message = tr('in_paperless_archiviert_2') + e.message;
          })
          .finally(() => finished(j));
      }
    },
    async retryCheck(id) {
      const j = jobs.get(id);
      if (j?.state === 'check_failed' && !j.busy) void run(j);
    },
    async acknowledgeJob(id) {
      const j = jobs.get(id);
      if (j?.state === 'success') {
        j.unread = false;
        void badge();
      }
    },
    async retryStatus(id) {
      const j = jobs.get(id);
      if (j?.taskId && !j.busy && !['success', 'failed'].includes(j.state))
        void monitor(j);
    },
    async copyJobLink(id) {
      const job = jobs.get(id);
      if (!job?.documentURL)
        throw new Error(
          tr('fuer_diesen_auftrag_ist_noch_kein')
        );
      await writeClipboard(job.documentURL);
      job.linkCopied = true;
      delete job.linkCopyError;
      return job.documentURL;
    },
    async retryInbox(id) {
      const j = jobs.get(id);
      if (j?.state !== 'success' || !j.inboxWarning || j.busy) return;
      j.busy = true;
      void badge();
      void finishArchive(j)
        .catch((e) => {
          j.state = 'success';
          j.inboxWarning = e.message;
        })
        .finally(() => finished(j));
    },
    async documentAssignment(documentId, expectedBase = config.base) {
      await ready;
      if (!Number.isSafeInteger(documentId) || documentId <= 0)
        throw new Error(tr('ungueltige_dokument_id'));
      const base = config.base,
        revision = authRevision;
      if (base !== expectedBase || !(await token()))
        throw new Error(
          tr('bitte_die_sitzung_fuer_diese_paperless')
        );
      const doc = await api(base).request(`documents/${documentId}/`);
      if (revision !== authRevision || base !== config.base || !(await token()))
        throw new Error(
          tr('die_sitzung_wurde_geaendert_zuordnung_nicht')
        );
      if (
        Number(doc.id) !== documentId ||
        !Array.isArray(doc.tags) ||
        doc.tags.some((id) => !Number.isSafeInteger(id) || id <= 0)
      )
        throw new Error(tr('tags_konnten_nicht_sicher_gelesen_werden'));
      const result = { tags: [...new Set(doc.tags)], custom_fields: {} };
      for (const key of ['correspondent', 'document_type', 'storage_path']) {
        const value = doc[key] ?? null;
        if (value !== null && (!Number.isSafeInteger(value) || value <= 0))
          throw new Error(tr('ungueltige_dokumentzuordnung'));
        result[key] = value;
      }
      if (doc.custom_fields !== undefined && !Array.isArray(doc.custom_fields))
        throw new Error(tr('ungueltige_benutzerdefinierte_felder'));
      for (const entry of doc.custom_fields || []) {
        if (!Number.isSafeInteger(entry.field) || entry.field <= 0)
          throw new Error(tr('ungueltige_feld_id'));
        result.custom_fields[entry.field] = entry.value;
      }
      result.custom_fields = CustomFields.cleanMap(result.custom_fields);
      return result;
    },
    async documentPDF(documentId, expectedBase = config.base) {
      await ready;
      if (!Number.isSafeInteger(documentId) || documentId <= 0)
        throw new Error(tr('ungueltige_dokument_id'));
      const base = config.base,
        revision = authRevision;
      if (base !== expectedBase || !(await token())) return null;
      const blob = await api(base).request(
        `documents/${documentId}/preview/?original=true`,
        { pdf: true, timeout: 60000 }
      );
      if (revision !== authRevision || base !== config.base || !(await token()))
        return null;
      return blob;
    },
    async documentPageCount(documentId, expectedBase = config.base) {
      await ready;
      if (!Number.isSafeInteger(documentId) || documentId <= 0)
        throw new Error(tr('ungueltige_dokument_id'));
      const base = config.base,
        revision = authRevision;
      if (base !== expectedBase || !(await token())) return null;
      const document = await api(base).request(`documents/${documentId}/`);
      if (revision !== authRevision || base !== config.base || !(await token()))
        return null;
      return Number.isSafeInteger(document.page_count) &&
        document.page_count > 0
        ? document.page_count
        : null;
    },
    async documentThumbnail(documentId, expectedBase = config.base) {
      await ready;
      if (!Number.isSafeInteger(documentId) || documentId <= 0)
        throw new Error(tr('ungueltige_dokument_id'));
      const base = config.base,
        revision = authRevision;
      if (base !== expectedBase || !(await token())) return null;
      const blob = await api(base).request(`documents/${documentId}/thumb/`, {
        image: true,
        timeout: 15000
      });
      if (revision !== authRevision || base !== config.base || !(await token()))
        return null;
      return blob;
    },
    async jobThumbnail(id) {
      await ready;
      const j = jobs.get(id),
        base = config.base,
        revision = authRevision;
      if (
        j?.state !== 'success' ||
        !Number.isSafeInteger(j.documentId) ||
        j.documentId <= 0 ||
        j.base !== base ||
        !(await token())
      )
        return null;
      const blob = await api(base).request(`documents/${j.documentId}/thumb/`, {
        image: true,
        timeout: 15000
      });
      if (
        revision !== authRevision ||
        base !== config.base ||
        jobs.get(id) !== j ||
        !(await token())
      )
        return null;
      return blob;
    },
    async createJobShare(id, raw) {
      await ready;
      const j = jobs.get(id),
        options = shareOptions(raw);
      if (
        !j?.documentId ||
        j.state !== 'success' ||
        j.busy ||
        j.manualShareBusy ||
        !options
      )
        throw new Error(tr('bitte_die_bestaetigte_archivierung_abwarten'));
      if (j.base !== config.base || !(await token()))
        throw new Error(
          tr('bitte_die_sitzung_fuer_die_paperless')
        );
      if (j.shareWarning && !j.shareURL)
        throw new Error(
          tr('fruehere_freigabe_ist_unklar_bitte_share')
        );
      j.manualShareBusy = true;
      try {
        if (!j.shareURL) {
          const doc = await api(j.base).request(`documents/${j.documentId}/`);
          if (Number(doc.id) !== j.documentId)
            throw new Error(tr('dokument_konnte_nicht_bestaetigt_werden'));
          if (!jobShareRequests.has(id))
            jobShareRequests.set(
              id,
              api(j.base)
                .createShareLink(j.documentId, options)
                .catch(() => {
                  throw new Error(
                    tr('freigabe_nicht_bestaetigt_bitte_share_links')
                  );
                })
            );
          const link = await jobShareRequests.get(id);
          j.shareURL = link.url;
          j.shareExpiration = link.expiration;
        }
        try {
          await writeClipboard(j.shareURL);
          j.linkCopied = true;
          delete j.linkCopyError;
        } catch (_) {
          j.linkCopyError =
            tr('link_erstellt_automatisches_kopieren_nicht_moegl');
        }
        delete j.manualShareError;
        return j.shareURL;
      } catch (e) {
        j.manualShareError = e.message;
        throw e;
      } finally {
        j.manualShareBusy = false;
      }
    },
    async copyShareLink(id) {
      const j = jobs.get(id);
      if (!j?.shareURL)
        throw new Error(tr('noch_kein_oeffentlicher_link_verfuegbar'));
      await writeClipboard(j.shareURL);
      return j.shareURL;
    },
    jobs() {
      return [...jobs.values()].map(
        ({
          source,
          metadata,
          deck,
          checksum,
          lastNotification,
          batchId,
          ...j
        }) => structuredClone(j)
      );
    },
    async discardJob(id) {
      const j = jobs.get(id);
      if (!j || j.busy || j.manualShareBusy) return;
      if (j.source) await release(j.source);
      jobs.delete(id);
      jobShareRequests.delete(id);
      const batch = batches.get(j.batchId);
      if (batch) {
        batch.ids.delete(id);
        if (!batch.ids.size) batches.delete(j.batchId);
      }
      void badge();
    }
  };
  browser.contextMenus.onClicked.addListener((info, tab) => {
    const source = contextSource(info, tab),
      profile = String(info.menuItemId).startsWith('profile:')
        ? String(info.menuItemId).slice(8)
        : '';
    void openUI(
      source,
      profile,
      viewerSource(info, tab, source),
      info.linkText || tab?.title || ''
    ).catch(() =>
      notify(
        tr('versandfenster_konnte_nicht_geoeffnet_werden_bit')
      )
    );
  });

  browser.notifications.onClicked.addListener((id) => {
    if (!id.startsWith('paperless-job:')) return;
    const job = jobs.get(id.slice('paperless-job:'.length));
    const url = job?.state === 'success' ? job.documentURL : '';
    if (url) {
      void window.Paperless.acknowledgeJob(job.id);
      void browser.tabs.create({ url }).catch(() => {});
    } else void window.Paperless.openPage('history').catch(() => {});
  });
  browser.runtime.onInstalled.addListener(() => {
    void rebuildMenus();
  });
  void rebuildMenus();
})();
