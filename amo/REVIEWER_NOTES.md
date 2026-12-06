# Notes to Reviewer – Paperless Send 2.5.0 (listed)

Paste into “Notes to Reviewer” when submitting. The source is plain, readable
JavaScript – no bundler, minifier, transpiler or third-party library. The XPI
is a direct ZIP of the `extension/` folder (`python3 build.py`), so no separate
source upload should be required; the full repository is public under GPL-3.0:
https://github.com/QCG5OLF5ZU9L2W/desk-broker-nextclud-paperless

## What the add-on does

Unofficial uploader for a user-hosted Paperless-ngx document server. The user
enters their own server URL and API token; PDFs chosen by the user are uploaded
with metadata. Optional: Nextcloud Deck cards, Paperless share links, and
deletion of local originals through an optional native helper.

## Remote connections

Only to the Paperless-ngx and (optional) Nextcloud URLs the user enters in the
settings, plus fetching a PDF the user explicitly chose (context menu / link).
No developer servers, no telemetry, no remote code, no `eval`.

## Permissions

- `<all_urls>`: PDFs are sent from arbitrary webmail/portal sites; the add-on
  fetches the chosen PDF URL with the user’s cookies, and talks to self-hosted
  Paperless/Nextcloud servers whose host is unknown at build time.
- `tabs`: read the active tab’s URL when the toolbar button/context menu is used
  on a PDF, and open the composer/settings page.
- `downloads`: detect a PDF the user downloads from a protected portal view or
  after annotating in Firefox’s PDF viewer, and offer it for upload.
- `contextMenus`, `notifications`, `clipboardWrite` (copy share link),
  `storage`.
- optional `nativeMessaging`: requested at runtime only if the user enables
  “delete local originals”; the helper (`native/`) is installed separately and
  is not part of the XPI.

## Data collection declaration

Since 2.5.0 the declaration is identical to the previously listed 2.4.0 (eight categories), because uploaded PDFs may contain personal, financial, health or correspondence data. Summary of the original reasoning:


`data_collection_permissions.required`: `browsingActivity` (PDF/download URLs),
`websiteContent` (PDF bytes), `authenticationInfo` (API token / app password) –
all transmitted only to the user’s own servers.

## Credentials

Tokens/passwords live only in `storage.session` and are removed on lock;
`storage.local` holds non-secret settings only (see `saveSettings` in
`background.js`).

## How to test

A Paperless-ngx instance is needed. Quickest local setup:

```
docker run -d -p 8000:8000 -e PAPERLESS_ADMIN_USER=admin \
  -e PAPERLESS_ADMIN_PASSWORD=admin ghcr.io/paperless-ngx/paperless-ngx:latest
```

(needs Redis; see https://docs.paperless-ngx.com/setup/ – the docker-compose
file is simplest). Then in Paperless: profile → create API token. In the
add-on: Settings → Paperless URL `http://localhost:8000` with “allow HTTP”
checked → paste token → “Entsperren”. Open any PDF link → right-click →
“An Paperless senden …” → “Senden”.

_Test credentials for a hosted instance: (fill in if you want to provide one)_

## Changes in 2.5.0

- Successor of listed 2.4.0 on this entry. Stored `settings` are read unchanged.
- Permission change vs. 2.4.0: `<all_urls>` and `tabs` are now required instead of `activeTab` plus optional `https://*/*` (reasons under Permissions). Existing users will see Firefox's permission prompt on update.
- Add-on ID is now `send-to-paperless-ngx@paperless-send.local` (this listed AMO entry). The former ID `paperless-send@local` belonged to a separate, unlisted self-distributed entry. The optional native helper (not part of the XPI) allows both IDs during the transition.

- Internationalisation via the standard `browser.i18n` API: `_locales/` for de, en (default_locale), fr, es, nl, pl. All UI strings moved from code to `messages.json`.
- New file `i18n.js` (≈90 lines, readable): wraps `browser.i18n.getMessage` and localises static HTML via `data-i18n*` attributes using `textContent`/`setAttribute` only. Two messages contain `<strong>`/`<code>`; these are built with `createElement` + `textContent` (no `innerHTML`).
- Manifest: `default_locale`, `__MSG_extensionDescription__`, `__MSG_browserActionTitle__`. Permissions, CSP, ID, remote hosts and data-collection declaration unchanged.

## Changes in 2.4.13

- Fix: Paperless “Long Text” custom fields crashed the custom-field list in
  Firefox (“setting getter-only property "type"” on `<textarea>`).
- Manifest: `gecko_android.strict_min_version` 142 (silences the linter
  warning about `data_collection_permissions`), `homepage_url`.
- No permission, CSP, ID or remote-host changes.
