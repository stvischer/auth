# Design

## Context

Die Motivation steht in proposal.md, das geforderte Verhalten in den Spec-Deltas. Der heutige Code hat diese Eigenschaften:

- **Lizenzserver.** `customers.offline_login` hält den zentralen Schalter. `repo.findClient()` liefert ihn als `client.offlineLogin`.
  - Der Relay-Grant (`src/oidc/provider.js`) sendet ihn in der Token-Antwort als `offline_login`.
  - `GET /sync/accounts` (`src/sync.js`) lehnt mit `403 offline_login_disabled` ab, wenn er aus ist.
  - `signer.lease()` (`src/signer.js`) kennt ihn nicht.
- **Kunden-Server.** In `src/auth-server.js` hängt „Offline-Anmeldung eingeschaltet“ allein an `credentials !== null`, also an der lokalen Option.
  - `onlineLogin` verwirft `offline_login` aus der Relay-Antwort.
  - `syncAccounts` scheitert bei `403` und landet nur im Log (`account sync failed`).
- **Lease auf dem Kunden-Server.** Der Lease-Manager (`src/lease.js`) prüft die Signatur, speichert die Lease im `stateDir` und lädt sie beim Start wieder. Ihre Claims sind über `lease.claims` erreichbar.
- **Laufzeitzustand.** `runtime.json` im `stateDir` hält den Laufzeitzustand über Neustarts. Mit Redis teilen sich mehrere Instanzen das `stateDir`, nicht aber `runtime`.

## Goals / Non-Goals

**Goals:**
- Ein Ort im Kunden-Server entscheidet, ob Offline-Anmeldungen wirksam sind. Jede Stelle, die heute `credentials` prüft, fragt diesen Ort.
- Der zentrale Schalter ist auch offline bekannt und fälschungssicher.
- Keine Migration, kein neuer Endpunkt.

**Non-Goals:**
- Den Schalter dem Kunden-Server per Push mitteilen. Die Lease wird regelmäßig geholt, und die Spec erlaubt die Verzögerung bis zum nächsten Abruf.
- Die lokale Option entfernen. Ein Kunden-Server darf Offline-Anmeldungen weiter für sich ausschalten, auch wenn der Kunde zentral freigeschaltet ist.
- Die Instanzen eines Kunden-Servers sofort abstimmen. Jede Instanz liest den Schalter selbst aus Lease, Relay-Antwort und Sync.

## Decisions

### D1. Der Schalter in der Lease

`signer.lease()` bekommt `offlineLogin` und schreibt den Claim `offline_login` (boolean). Der Lease-Handler übergibt `client.offlineLogin`.

- **Warum die Lease:** Sie ist signiert, wird im Online-Betrieb regelmäßig geholt (`leaseFetchIntervalSeconds`, nach einer Wiederherstellung sofort) und liegt offline gespeichert vor. Ein Angreifer auf dem Netz kann den Schalter darin nicht einschalten.
- *Alternative:* nur die Relay-Antwort und das `403` beim Sync auswerten. Das reicht nicht. Ohne Anmeldungen und bei langem Sync-Intervall bliebe der Schalter lange unbekannt, und nach einem Neustart während eines Ausfalls wäre er ganz weg.
- *Alternative:* ein eigener Endpunkt `/sync/config`. Er wäre ein weiterer Aufruf ohne Mehrwert gegenüber der Lease.

### D2. Ein Zustand für den zentralen Schalter

`auth-server.js` bekommt den Zustand `centralOfflineLogin = { value: true | false | null, at, source }`. Er wird in `runtime.json` gespeichert, und `null` bedeutet unbekannt. Drei Quellen setzen ihn, jede mit dem Empfangszeitpunkt:

| Quelle | Wert |
| --- | --- |
| `lease.fetch()` mit Claim `offline_login` | der Claim |
| Antwort der weitergeleiteten Anmeldung mit Feld `offline_login` | das Feld |
| `central.accounts()` scheitert mit `CentralError` `offline_login_disabled` (403) | `false` |
| `central.accounts()` gelingt | `true` |

Ein Signal überschreibt den Zustand nur, wenn es neuer ist. Die Reihenfolge der Aufrufe in einem Prozess genügt dafür. Beim Start gilt der gespeicherte Zustand. Fehlt er, gilt der Claim der gespeicherten Lease. Sonst ist der Schalter unbekannt.

Darauf baut eine Funktion auf: `offlineLoginEffective() = credentials !== null && centralOfflineLogin.value !== false`. Sie ersetzt die heutigen Prüfungen auf `credentials` an vier Stellen: `onlineLogin` (Speichern), `offlineLoginFlow` (Anmeldung), `syncAccounts` und `status()`.

- *Warum unbekannt als „erlaubt“ zählt:* So verhält sich der Kunden-Server bei einem älteren Lizenzserver ohne Claim wie bisher. Sobald ein `403` beim Sync oder ein `offline_login: false` ankommt, gilt der Schalter als aus.
- **Sync weiter versuchen:** Auch bei zentral aus wird der Sync weiter versucht, solange die lokale Option an ist. Nur so wird das Wiedereinschalten bemerkt, wenn es keine Lease mit Claim gibt.

### D3. Leeren beim Wechsel auf aus

Wechselt `centralOfflineLogin.value` auf `false`, während die lokale Option an ist, ruft der Kunden-Server `credentials.deleteAll()` auf. Das ist derselbe Weg wie beim Ausschalten der lokalen Option. Dazu schreibt er eine Log-Zeile, die beide Schalter nennt. Die Zeile kommt einmal pro Wechsel, nicht bei jedem Signal.

- **Das Speicherobjekt bleibt bestehen.** Wird zentral wieder eingeschaltet, füllt die nächste Online-Anmeldung den Speicher wieder. Ein Neustart ist nicht nötig.
- **Eine Relay-Antwort mit `offline_login: false`** setzt den Schalter und verhindert das Speichern dieser einen Anmeldung im selben Zug. Es gibt keinen Zwischenzustand, in dem gespeichert und gleich wieder gelöscht wird.

### D4. Sichtbarkeit in `/auth/status`

- **`offlineLogin` ändert seine Bedeutung.** Bisher hieß es „lokal eingeschaltet“, künftig heißt es „wirksam“. Der Client liest das Feld nicht, ein Test prüft es.
- **Neues Feld `centralOfflineLogin`:** `{ "value": true | false | null, "source": "lease" | "login" | "sync" | null, "at": "<ISO>" | null }`.
- **Protokoll:** `docs/protocol.md` Abschnitt 8 nennt beide Felder.

### D5. Tests

- **Lizenzserver:** Ein Test in `packages/license-server/test/sync-and-backchannel.test.js` prüft den Claim `offline_login` in der Lease, für einen ein- und einen ausgeschalteten Kunden. Die Test-Helfer legen beide Fälle schon an. Der Contract-Test im Wurzelverzeichnis prüft das Claim-Set der Lease gegen `docs/protocol.md`.
- **Kunden-Server:**
  - Die Lizenzserver-Attrappe (`test/fake-license-server.js`) bekommt einen Schalter `setOfflineLogin(bool)`. Er steuert den Lease-Claim, das Relay-Feld und das `403` beim Sync.
  - Die Tests in `offline.test.js` decken die Szenarien der Spec ab: lokal an und zentral aus, beide an, Lease ohne Claim mit `403`, Neustart während eines Ausfalls, Wiedereinschalten, Leeren mit genau einer Log-Zeile und `/auth/status`.

## Risks / Trade-offs

- [Kunden, die heute lokal an und zentral aus betrieben werden, verlieren Offline-Anmeldungen und ihre gespeicherten Prüfwerte.] → Das ist beabsichtigt (Proposal, Verhalten). Das CHANGELOG nennt es als Verhaltensänderung, und vor dem Update kann man es über `GET /auth/status` prüfen: Steht `lease` auf gültig und scheitert der Sync im Log mit `403`, ist der Kunde betroffen.
- [Bis zum nächsten Lease-Abruf gilt nach dem zentralen Ausschalten noch der alte Zustand, im Standard bis zu einer Stunde.] → Die Spec erlaubt das. Wer es schneller braucht, verkürzt `leaseFetchIntervalSeconds`. Jede Online-Anmeldung meldet den Schalter zusätzlich sofort.
- [Eine Instanz ohne frische Signale kann kurz anders entscheiden als ihre Nachbarn.] → Alle Instanzen holen Leases und sehen Anmeldungen. Die Abweichung ist durch das Lease-Intervall begrenzt.
- [Ein Fehler beim Leeren, etwa ein Fehler im eigenen `credentialStore`, lässt Prüfwerte stehen.] → `offlineLoginEffective()` ist trotzdem falsch, Offline-Anmeldungen scheitern also. Der Fehler wird geloggt, und das Leeren wird beim nächsten Signal erneut versucht.

## Migration Plan

Lizenzserver und Kunden-Server derselben Release-Reihe werden zusammen ausgeliefert, in beliebiger Reihenfolge:

- **Erst der Kunden-Server:** Er bekommt noch Leases ohne Claim und richtet sich nach dem `403` beim Sync.
- **Erst der Lizenzserver:** Ältere Kunden-Server ignorieren den neuen Claim.

Zurückrollen heißt, die alte Version einzuspielen. Gelöschte Prüfwerte entstehen bei der nächsten Online-Anmeldung neu, sofern beide Schalter an sind.
