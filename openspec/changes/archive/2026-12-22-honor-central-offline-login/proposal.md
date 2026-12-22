# Proposal

## Why

Ob ein Kunde Offline-Anmeldungen nutzen darf, wird an zwei Stellen eingestellt. Beim Lizenzserver ist es `client.offlineLogin` des Kunden, beim Kunden-Server die Option `offlineLogin`. Der Kunden-Server beachtet aber nur seine eigene Option. Ist sie an und der zentrale Schalter aus, passiert Folgendes:

- **Prüfwerte werden trotzdem gespeichert.** Der Kunden-Server legt bei jeder Online-Anmeldung Passwort-Prüfwerte ab, obwohl der Kunde für Offline-Anmeldungen nicht freigeschaltet ist. Gerade diese Prüfwerte sind das Risiko, das die Sicherheitsabwägung im README beschreibt.
- **Offline-Anmeldungen funktionieren.** Bei einem Ausfall des Lizenzservers können sich Benutzer offline anmelden.
- **Der Account-Sync scheitert still.** Der Lizenzserver beantwortet `/sync/accounts` mit `403 offline_login_disabled`. Gesperrte Accounts und geänderte Passwörter erreichen den lokalen Passwortspeicher deshalb nie. Ein gesperrter Benutzer kann sich während eines Ausfalls weiter anmelden.

Die Spec sagt „When `offlineLogin` is enabled for the customer“, regelt aber nicht, welcher Schalter gilt. Das README beschreibt die Lücke seit der Change `http-drivers`. Behoben ist sie bisher nicht.

## What Changes

- **Die Lease trägt den zentralen Schalter.** Der Lizenzserver nimmt den Claim `offline_login` (boolean) in jede signierte Lease auf. Die Lease wird ohnehin regelmäßig geholt und gilt auch offline. Damit kennt der Kunden-Server den Schalter auch während eines Ausfalls, und zwar fälschungssicher.
- **Offline-Anmeldung nur, wenn beide Schalter an sind.** Der Kunden-Server erlaubt Offline-Anmeldungen und speichert Prüfwerte nur, wenn seine Option `offlineLogin` an ist **und** der zentrale Schalter. Als zentrales Signal zählen die gültige Lease, das Feld `offline_login` in der Antwort einer weitergeleiteten Anmeldung und ein `403 offline_login_disabled` beim Account-Sync. Das jeweils neueste Signal gilt.
- **Zentral ausgeschaltet heißt: Speicher leeren.** Erfährt der Kunden-Server, dass der zentrale Schalter aus ist, löscht er alle gespeicherten Prüfwerte, wie beim Ausschalten der lokalen Option. Offline-Anmeldungen scheitern dann mit `central_login_unavailable`. Bestehende Sitzungen laufen über die Offline-Fortsetzung weiter.
- **Zentral wieder eingeschaltet:** Ab der nächsten Online-Anmeldung eines Benutzers werden wieder Prüfwerte gespeichert.
- **Sichtbarkeit.** `/auth/status` zeigt den zentralen Schalter und den wirksamen Zustand getrennt. Ein Widerspruch (lokal an, zentral aus) wird einmal im Log gemeldet.
- **Ältere Lizenzserver.** Fehlt der Claim in der Lease, verlässt sich der Kunden-Server auf die beiden anderen Signale. Ein Lizenzserver derselben Release-Reihe sendet den Claim immer.

## Capabilities

### New Capabilities

Keine.

### Modified Capabilities
- `license-validation`: Die Anforderung „License lease issuance“ verlangt den Claim `offline_login` in der Lease.
- `offline-fallback`: drei neue Anforderungen. „Wirksamer Schalter für Offline-Anmeldungen“ verlangt, dass beide Schalter an sind, und legt fest, was „für den Kunden eingeschaltet“ in der bestehenden Anforderung „Offline login“ bedeutet. „Quellen des zentralen Schalters“ regelt, woher der Kunden-Server den Schalter kennt. „Zentrales Ausschalten leert den Passwortspeicher“ regelt das Leeren.
- `customer-server-login`: neue Anforderung „Kein Speichern ohne zentrale Freigabe“, die „Credentials stored at first login“ ergänzt.

Die bestehenden Anforderungen „Offline login“ und „Credentials stored at first login“ bleiben unverändert. Die neuen Anforderungen präzisieren sie, statt die langen Blöcke umzuschreiben.

## Impact

- **license-server:** `signer.lease()` und der Lease-Handler in `src/sync.js` fügen `offline_login` hinzu. Keine Migration, der Wert steht schon in `customers.offline_login`.
- **server-integration:** In `src/auth-server.js` wertet das Paket den Schalter aus. Betroffen sind der Lease-Claim, das Feld `offline_login` der Relay-Antwort und das `403` beim Account-Sync. Dazu kommen das Leeren des Speichers, die Felder in `/auth/status`, die Log-Meldung, Tests und das README (Abschnitte „Gegenstück beim Lizenzserver“ und „Offline-Betrieb“).
- **docs/protocol.md:** Abschnitt 9 (Lease-Claims) und Abschnitt 8 (`/auth/status`).
- **client:** keine Änderung.
- **Verhalten:** Bei Kunden, deren zentraler Schalter aus ist, deren Kunden-Server aber `offlineLogin: true` setzt, sind Offline-Anmeldungen künftig nicht mehr möglich, und gespeicherte Prüfwerte werden gelöscht. Das ist beabsichtigt. Betroffene Kunden sollten vorher geprüft werden.
