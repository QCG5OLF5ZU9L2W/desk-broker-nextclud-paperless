# Datenschutzerklärung – Paperless Send

Stand: Dezember 2026, gültig ab Version 2.4.13 (unverändert in 2.5.0)

Paperless Send ist eine Firefox-Erweiterung, die PDF-Dokumente an eine vom
Nutzer selbst betriebene oder gewählte Paperless-ngx-Instanz überträgt. Der
Entwickler betreibt keine eigenen Server und erhält keinerlei Daten.

## Welche Daten verarbeitet werden

- **Dokumentinhalte:** PDFs, die du ausdrücklich zum Senden auswählst
  (aus Webseiten, Downloads oder der Dateiauswahl).
- **Metadaten:** Titel, Datum, Tags, Korrespondent, Dokumenttyp, Speicherpfad
  und benutzerdefinierte Felder, die du einträgst.
- **Adressen von Webseiten/Downloads:** die URL eines PDFs, das du über das
  Kontextmenü oder den Download-Workflow übernimmst, um die Datei abzurufen.
- **Zugangsdaten:** Paperless-API-Token und optional Nextcloud-Benutzername
  und App-Passwort.

## Wohin Daten übertragen werden

Ausschließlich an die Server, die du in den Einstellungen selbst einträgst:

- deine Paperless-ngx-Instanz (Upload, Metadaten, Dublettenprüfung,
  Freigabelinks),
- optional deine Nextcloud-Instanz (Deck-Karten).

Es gibt keine Übertragung an den Entwickler oder an Dritte, keine Telemetrie,
keine Analyse- oder Werbedienste und keinen Fernabruf von Code.

## Speicherung im Browser

- **Sitzungsspeicher** (`storage.session`, wird beim Beenden von Firefox oder
  beim Sperren gelöscht): API-Token, Nextcloud-Zugangsdaten, zuletzt genutzte
  Tags.
- **Lokaler Speicher** (`storage.local`): nur nicht geheime Einstellungen –
  Server-Adressen, Profile, Tastenkürzel, Design, optionale Titelhistorie.
  Zugangsdaten werden dort nie gespeichert.

## Optionaler Hilfsprozess (Native Messaging)

Nur wenn du ihn separat installierst und die Berechtigung erteilst, kann die
Erweiterung lokale Originaldateien nach bestätigter Archivierung löschen. Der
Hilfsprozess läuft lokal und überträgt keine Daten ins Netz.

## Deine Kontrolle

Du kannst die Erweiterung jederzeit sperren (Zugangsdaten werden verworfen),
Einstellungen und Historie in den Einstellungen löschen oder die Erweiterung
entfernen; dabei löscht Firefox alle gespeicherten Daten der Erweiterung.

Kontakt: https://github.com/QCG5OLF5ZU9L2W/desk-broker-nextclud-paperless/issues

---

## Privacy Policy (English)

Paperless Send sends PDFs and the metadata you enter only to the Paperless-ngx
server, and optionally the Nextcloud server, that you configure yourself. The
developer runs no servers and receives no data. There is no telemetry,
analytics, advertising or remote code. API tokens and Nextcloud app passwords
are kept only in session storage and are discarded on lock or browser exit;
local storage holds only non-secret settings. The optional native helper, if
installed, only deletes local files after confirmed archiving and makes no
network connections.
