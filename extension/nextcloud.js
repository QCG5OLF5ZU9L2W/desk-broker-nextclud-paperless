'use strict';
(function (root) {
  const id = (value) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0)
      throw new Error(tr('ungueltige_deck_id'));
    return n;
  };
  const md = (value) =>
    String(value)
      .replace(/[\\`*_{}\[\]()<>#!|]/g, '\\$&')
      .replace(/[\r\n]+/g, ' ');
  function dueDate(date) {
    CustomFields.dateOnly(date);
    const [y, m, d] = date.split('-').map(Number),
      local = new Date();
    local.setFullYear(y, m - 1, d);
    local.setHours(23, 59, 0, 0);
    return local.toISOString();
  }
  function cardData({ name, title, date, url, due }) {
    CustomFields.dateOnly(date);
    const link = new URL(url);
    if (
      !['http:', 'https:'].includes(link.protocol) ||
      link.username ||
      link.password
    )
      throw new Error(tr('ungueltiger_paperless_link'));
    const href = link.href.replace(/[()]/g, (c) => encodeURIComponent(c));
    return {
      title: `${name}: ${title}`.replace(/[\r\n]+/g, ' ').slice(0, 255),
      type: 'plain',
      order: 999,
      duedate: due || dueDate(date),
      description: tr('x_x_x_dokument_in_paperless', md(name), date, md(title), href)
    };
  }
  function matches(card, data) {
    return (
      card &&
      !card.deletedAt &&
      card.title === data.title &&
      card.description === data.description &&
      new Date(card.duedate).getTime() === new Date(data.duedate).getTime()
    );
  }
  class Client {
    constructor(base, username, passwordProvider, fetcher = fetch) {
      this.base = Core.baseURL(base);
      this.username = String(username).trim();
      this.passwordProvider = passwordProvider;
      this.fetcher = fetcher.bind(root);
      if (!this.username || /[:\r\n]/.test(this.username))
        throw new Error(
          tr('bitte_einen_gueltigen_nextcloud_benutzernamen_ei')
        );
    }
    async request(path, { method = 'GET', body } = {}) {
      // Only locally constructed Deck routes; no server-provided links with credentials.
      if (
        !/^boards(?:\/[1-9]\d*(?:\/stacks(?:\/[1-9]\d*(?:\/cards(?:\/[1-9]\d*)?)?)?)?)?$/.test(
          path
        )
      )
        throw new Error(tr('ungueltiger_deck_api_pfad'));
      const url = new URL('index.php/apps/deck/api/v1.0/' + path, this.base)
          .href,
        password = await this.passwordProvider();
      if (!password)
        throw new Error(
          tr('nextcloud_sitzung_gesperrt_in_den_einstellungen')
        );
      const bytes = new TextEncoder().encode(this.username + ':' + password),
        auth = btoa(Array.from(bytes, (c) => String.fromCharCode(c)).join(''));
      let response;
      try {
        response = await this.fetcher(url, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
          headers: {
            Authorization: 'Basic ' + auth,
            'OCS-APIRequest': 'true',
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(30000)
        });
      } catch (_) {
        const e = new Error(
          tr('nextcloud_nicht_erreichbar_oder_anfrage_unterbro')
        );
        e.uncertain = method === 'POST';
        throw e;
      }
      if (!response.ok) {
        const e = new Error(
          tr('deck_anfrage_fehlgeschlagen_http_x_anmeldung', response.status)
        );
        e.uncertain = method === 'POST' && response.status >= 500;
        throw e;
      }
      try {
        return await response.json();
      } catch (_) {
        const e = new Error(tr('deck_lieferte_keine_gueltige_json_antwort'));
        e.uncertain = method === 'POST';
        throw e;
      }
    }
    async boards() {
      const data = await this.request('boards');
      if (!Array.isArray(data))
        throw new Error(tr('deck_liefert_keine_board_liste'));
      return data
        .filter(
          (b) =>
            !b.archived &&
            !b.deletedAt &&
            b.permissions?.PERMISSION_EDIT === true
        )
        .map((b) => ({ id: id(b.id), name: String(b.title) }));
    }
    async stacks(board) {
      const data = await this.request(`boards/${id(board)}/stacks`);
      if (!Array.isArray(data)) throw new Error(tr('deck_liefert_keine_listen'));
      return data
        .filter((s) => !s.deletedAt)
        .map((s) => ({ ...s, id: id(s.id), name: String(s.title) }));
    }
    async ensureCard(target, entry, data, allowCreate = false) {
      const board = id(target.boardId),
        stack = id(target.stackId),
        route = `boards/${board}/stacks/${stack}/cards`;
      // Search all lists in this board as cards may have been moved after creation.
      const stacks = await this.stacks(board);
      const known = stacks
        .flatMap((s) => (s.cards || []).map((card) => ({ card, stack: s.id })))
        .find((x) =>
          entry.cardId
            ? Number(x.card.id) === entry.cardId
            : matches(x.card, data)
        );
      if (known) {
        if (!matches(known.card, data))
          throw new Error(
            tr('die_vorhandene_deck_karte_wurde_geaendert')
          );
        entry.cardId = id(known.card.id);
        entry.attempted = false;
        return this.cardLink(board, entry.cardId);
      }
      if (entry.cardId)
        throw new Error(
          tr('die_bereits_angelegte_deck_karte_ist')
        );
      if (entry.attempted && !allowCreate) {
        const e = new Error(
          tr('die_kartenanlage_wurde_nicht_eindeutig_bestaetig')
        );
        e.uncertain = true;
        throw e;
      }
      if (!stacks.some((s) => s.id === stack))
        throw new Error(tr('die_gewaehlte_deck_liste_existiert_nicht'));
      entry.attempted = true;
      let card;
      try {
        card = await this.request(route, { method: 'POST', body: data });
      } catch (e) {
        entry.attempted = !!e.uncertain;
        throw e;
      }
      if (!card?.id) {
        const e = new Error(tr('deck_hat_keine_karten_id_bestaetigt'));
        e.uncertain = true;
        throw e;
      }
      entry.cardId = id(card.id);
      if (!matches(card, data))
        card = await this.request(`${route}/${entry.cardId}`);
      if (!matches(card, data))
        throw new Error(
          tr('deck_hat_datum_und_dokumentlink_noch')
        );
      entry.attempted = false;
      return this.cardLink(board, entry.cardId);
    }
    cardLink(board, card) {
      return new URL(
        `index.php/apps/deck/#/board/${id(board)}/card/${id(card)}`,
        this.base
      ).href;
    }
  }
  root.Nextcloud = { Client, dueDate, cardData, matches };
})(globalThis);
