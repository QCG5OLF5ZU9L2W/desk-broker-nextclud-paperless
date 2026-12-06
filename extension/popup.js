'use strict';
(async () => {
  const P = (await browser.runtime.getBackgroundPage()).Paperless;
  const duplicatePreviews = new DuplicatePreview(P);
  const $ = (id) => document.getElementById(id);
  const node = (tag, text, cls = '') => {
    const n = document.createElement(tag);
    n.textContent = text;
    n.className = cls;
    return n;
  };
  const action = async (fn) => {
    try {
      await fn();
    } catch (e) {
      $('error').textContent = e.message;
    }
  };
  const button = (text, fn) => {
    const b = node('button', text, 'quiet');
    b.onclick = () => action(fn);
    return b;
  };
  $('compose').onclick = () =>
    action(async () => {
      await P.openComposer();
      window.close();
    });
  $('settings').onclick = () =>
    action(async () => {
      await P.openPage('settings');
      window.close();
    });
  $('history').onclick = () =>
    action(async () => {
      await P.openPage('history');
      window.close();
    });
  $('lock-session').onclick = () =>
    action(async () => {
      await P.lock();
      await render();
    });
  let signature = '';
  const pendingShares = new Set(),
    thumbnails = new Map();
  let previewContext = '',
    previewGeneration = 0;
  function hideZoom() {
    for (const tile of document.querySelectorAll('.job-thumbnail'))
      tile.dataset.zoomDismissed = 'true';
  }
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      const active = document.querySelector(
        '.job-thumbnail:not([data-zoom-dismissed]):is(:hover,:focus-visible)'
      );
      if (active) {
        event.preventDefault();
        event.stopPropagation();
        hideZoom();
      }
    },
    true
  );
  window.addEventListener('blur', hideZoom);
  function clearThumbnails() {
    hideZoom();
    previewGeneration++;
    for (const item of thumbnails.values())
      if (item.url) URL.revokeObjectURL(item.url);
    thumbnails.clear();
  }
  function thumbnail(j, top) {
    const link = node('div', '', 'job-thumbnail'),
      img = node('img');
    img.alt = tr('pdf_vorschau_x', j.name);
    img.width = 120;
    img.height = 160;
    link.hidden = true;
    link.append(img);
    top.append(link);
    const zoom = node('div', '', 'thumbnail-zoom'),
      large = node('img');
    large.alt = '';
    zoom.setAttribute('aria-hidden', 'true');
    zoom.append(large);
    link.append(zoom);
    duplicatePreviews.pages.attach(link, zoom, large, j.documentId, j.base);
    link.onmouseenter =
      link.onfocus =
      link.onmouseleave =
      link.onblur =
        () => {
          delete link.dataset.zoomDismissed;
        };
    const generation = previewGeneration;
    if (!thumbnails.has(j.id)) {
      const item = { url: null, error: '' };
      thumbnails.set(j.id, item);
      item.promise = Promise.resolve()
        .then(() => P.jobThumbnail(j.id))
        .then((blob) => {
          if (
            !blob ||
            generation !== previewGeneration ||
            thumbnails.get(j.id) !== item
          )
            return null;
          item.url = URL.createObjectURL(blob);
          return item.url;
        })
        .catch((e) => {
          item.error = e.message || tr('bildabruf_fehlgeschlagen');
          return null;
        });
    }
    thumbnails.get(j.id).promise.then((url) => {
      if (generation !== previewGeneration) return;
      if (!url) {
        const error = thumbnails.get(j.id)?.error;
        if (error) {
          const hint = node(
            'p',
            tr('pdf_vorschau_nicht_verfuegbar') + error,
            'muted small thumbnail-error'
          );
          top.append(hint);
        }
        return;
      }
      img.onload = () => {
        if (generation === previewGeneration) {
          link.hidden = false;
          top.classList.add('has-thumbnail');
          link.tabIndex = 0;
          link.setAttribute('aria-label', tr('pdf_vorschau_vergroessern') + j.name);
          large.src = url;
        }
      };
      img.onerror = () => {
        link.hidden = true;
        top.classList.remove('has-thumbnail');
        top.append(
          node(
            'p',
            tr('pdf_vorschau_konnte_nicht_angezeigt_werden'),
            'muted small thumbnail-error'
          )
        );
      };
      img.src = url;
    });
  }
  async function render() {
    const state = await P.state();
    duplicatePreviews.sync(state);
    document.documentElement.dataset.theme =
      state.config.theme === 'auto'
        ? matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : state.config.theme;
    $('session').textContent = state.unlocked
      ? tr('sitzung_verbunden_token_nur_im_speicher')
      : tr('sitzung_gesperrt_2');
    $('lock-session').disabled = !state.unlocked || state.busy;
    const context = JSON.stringify([
      state.unlocked,
      state.config.base,
      state.previewRevision
    ]);
    if (context !== previewContext) {
      clearThumbnails();
      previewContext = context;
    }
    const list = P.jobs().reverse(),
      next = JSON.stringify([context, list, [...pendingShares]]);
    const ids = new Set(list.map((j) => j.id));
    for (const [id, item] of thumbnails)
      if (!ids.has(id)) {
        if (item.url) URL.revokeObjectURL(item.url);
        thumbnails.delete(id);
      }

    $('job-summary').textContent =
      tr('x_laufend_x_archiviert_x_mit', list.filter((j) => j.busy).length, list.filter((j) => j.state === 'success').length, list.filter((j) => ['duplicate', 'check_failed', 'duplicate_rejected', 'pending', 'uncertain', 'failed'].includes(j.state) || j.deckWarning || j.cleanupWarning || j.shareWarning || j.inboxWarning).length);
    if (next === signature) return;
    signature = next;
    $('popup-jobs').replaceChildren();
    if (!list.length)
      $('popup-jobs').append(
        node(
          'p',
          tr('noch_keine_auftraege_rechtsklick_auf_eine'),
          'empty'
        )
      );
    const labels = {
      tagging: tr('posteingangs_tags_werden_entfernt'),
      sharing: tr('freigabelink_wird_erzeugt'),
      checking: tr('dublettenpruefung'),
      uploading: tr('wird_gesendet'),
      processing: tr('in_verarbeitung'),
      confirming: tr('wird_bestaetigt'),
      deck: tr('deck_karten_werden_angelegt'),
      cleanup: tr('original_wird_geloescht'),
      success: tr('archiviert'),
      failed: tr('fehlgeschlagen'),
      pending: tr('status_offen'),
      uncertain: tr('ergebnis_unklar'),
      duplicate: tr('entscheidung_erforderlich'),
      duplicate_rejected: tr('duplikat_abgelehnt'),
      check_failed: tr('pruefung_fehlgeschlagen'),
      cancelled: tr('abgebrochen')
    };
    for (const j of list) {
      const card = node('article', '', 'card job ' + j.state),
        top = node('div', '', 'job-top');
      if (
        state.unlocked &&
        j.state === 'success' &&
        j.documentId &&
        j.documentURL
      )
        thumbnail(j, top);
      top.append(
        node('h3', j.name),
        node(
          'span',
          j.inboxWarning
            ? tr('archiviert_zuordnung_offen')
            : j.shareWarning
              ? tr('archiviert_freigabe_offen')
              : j.deckWarning
                ? tr('archiviert_deck_offen')
                : j.cleanupWarning
                  ? tr('archiviert_original_erhalten')
                  : j.linkCopied
                    ? tr('archiviert_link_kopiert')
                    : labels[j.state] || tr('wartet'),
          'badge'
        )
      );
      card.append(top);
      if (j.busy) {
        const progress = document.createElement('progress');
        progress.setAttribute('aria-label', labels[j.state] || tr('auftrag_laeuft'));
        card.append(progress);
      }
      card.append(node('p', j.message || tr('auftrag_gestartet')));
      if (j.linkCopied)
        card.append(
          node(
            'p',
            j.shareURL
              ? tr('oeffentlicher_link_automatisch_kopiert_mit_strg')
              : tr('paperless_link_automatisch_kopiert_mit_strg'),
            'muted small'
          )
        );
      if (j.linkCopyError)
        card.append(node('p', j.linkCopyError, 'muted small'));
      const actions = node('div', '', 'job-actions');
      if (j.documentURL) {
        const a = node('a', tr('in_paperless_oeffnen'));
        a.href = j.documentURL;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        actions.append(
          a,
          button(tr('link_kopieren'), async () => {
            await P.copyJobLink(j.id);
            await render();
          })
        );
      }
      if (j.shareURL) {
        const a = node('a', tr('oeffentliches_dokument_oeffnen'));
        a.href = j.shareURL;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        actions.append(
          a,
          button(tr('oeffentlichen_link_kopieren'), () => P.copyShareLink(j.id))
        );
      }
      if (
        j.documentURL &&
        j.state === 'success' &&
        !j.shareURL &&
        !j.shareWarning
      ) {
        const panel = node('div', '', 'popup-share'),
          choices = node('div', '', 'popup-share-choices');
        const busy = !!j.busy || !!j.manualShareBusy || pendingShares.has(j.id);
        panel.append(
          node(
            'span',
            busy ? tr('link_wird_erzeugt') : tr('oeffentlicher_link'),
            'popup-share-label'
          )
        );
        const controls = [];
        for (const [days, label] of [
          [7, tr('n_tage_title', 7)],
          [30, tr('n_tage_title', 30)],
          [0, tr('unbefristet')]
        ]) {
          const create = button(label, async () => {
            if (create.disabled || pendingShares.has(j.id)) return;
            pendingShares.add(j.id);
            controls.forEach((b) => {
              b.disabled = true;
            });
            try {
              await P.createJobShare(j.id, { days, archive: false });
              $('error').textContent = '';
            } finally {
              pendingShares.delete(j.id);
              signature = '';
              await render();
            }
          });
          create.type = 'button';
          create.className = 'quiet share-shortcut';
          create.disabled = busy || !state.unlocked;
          create.title = tr('oeffentlichen_link_x_erzeugen_und_kopieren', label);
          create.setAttribute(
            'aria-label',
            tr('oeffentlichen_link_fuer_x_erzeugen_und', label)
          );
          controls.push(create);
          choices.append(create);
        }
        panel.append(choices);
        if (!state.unlocked)
          panel.append(
            node(
              'p',
              tr('zum_erzeugen_zuerst_die_sitzung_in'),
              'muted small'
            )
          );
        card.append(panel);
      }
      if (j.manualShareError)
        card.append(node('p', j.manualShareError, 'error'));
      if (j.inboxWarning) {
        card.append(node('p', j.inboxWarning, 'error'));
        if (!j.busy)
          actions.append(
            button(tr('posteingangs_tags_erneut_entfernen'), () =>
              P.retryInbox(j.id)
            )
          );
      }
      if (j.shareWarning) card.append(node('p', j.shareWarning, 'error'));
      if (!j.busy && j.taskId && ['pending', 'uncertain'].includes(j.state))
        actions.append(
          button(tr('status_pruefen'), async () => {
            await P.retryStatus(j.id);
            await render();
          })
        );
      if (j.state === 'duplicate') {
        const matches = node('ul', '', 'duplicate-matches');
        for (const match of j.duplicates || []) {
          const item = node('li', '');
          if (match.url) {
            const a = node('a', match.title);
            a.href = match.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            duplicatePreviews.bind(a, match.id, j.base);
            item.append(a);
          } else item.textContent = match.title;
          matches.append(item);
        }
        card.append(
          matches,
          node(
            'p',
            tr('ja_sendet_die_unveraenderte_pdf_paperless'),
            'muted small'
          )
        );
        const no = button(tr('nein_nicht_uebernehmen'), async () => {
          await P.decideDuplicate(j.id, false);
          await render();
        });
        no.className = 'secondary';
        const yes = button(tr('ja_trotzdem_uebernehmen'), async () => {
          await P.decideDuplicate(j.id, true);
          await render();
        });
        yes.className = 'primary';
        actions.append(no, yes);
      }
      if (j.state === 'check_failed' && !j.busy)
        actions.append(
          button(tr('pruefung_wiederholen'), async () => {
            await P.retryCheck(j.id);
            await render();
          })
        );
      for (const item of j.deckLinks || []) {
        const a = node('a', tr('deck') + item.name);
        a.href = item.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        actions.append(a);
      }
      if (j.deckWarning && !j.busy) {
        actions.append(button(tr('deck_erneut_pruefen'), () => P.retryDeck(j.id)));
        if (j.deckUncertain)
          actions.append(
            button(tr('kartenanlage_erneut_zulassen'), async () => {
              if (
                window.confirm(
                  tr('die_letzte_kartenanlage_ist_unklar_bitte')
                )
              )
                await P.retryDeck(j.id, true);
            })
          );
      }
      if (j.state === 'success' && j.unread)
        actions.append(
          button(tr('als_gelesen_markieren'), async () => {
            await P.acknowledgeJob(j.id);
            await render();
          })
        );
      if (!j.busy && !j.manualShareBusy)
        actions.append(
          button(tr('entfernen'), async () => {
            await P.discardJob(j.id);
            await render();
          })
        );
      card.append(actions);
      $('popup-jobs').append(card);
    }
  }
  await render();
  const timer = setInterval(() => action(render), 750);
  window.addEventListener('unload', () => {
    clearInterval(timer);
    clearThumbnails();
  });
})().catch(() => {
  document.getElementById('error').textContent =
    tr('hintergrundseite_nicht_verfuegbar_erweiterung_ne');
});
