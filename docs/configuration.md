# Konfigurationshandbuch

Dieses Handbuch beschreibt jede Einstellung der drei Pakete, wie sie zusammenhängen und welche Werte für welchen Betrieb passen. Es richtet sich an alle, die einen Lizenzserver betreiben oder einen Kunden-Server anbinden.

Wie das System funktioniert, erklärt das [Haupt-README](../README.md). Das Protokoll zwischen den Paketen steht in [`protocol.md`](protocol.md).

## Inhalt

1. [Überblick: was wo konfiguriert wird](#1-überblick-was-wo-konfiguriert-wird)
2. [Lizenzserver](#2-lizenzserver)
3. [Kunden und Lizenzen (Seed-Datei und CLI)](#3-kunden-und-lizenzen-seed-datei-und-cli)
4. [Kunden-Server (`@stvischer/auth-server`)](#4-kunden-server-stvischerauth-server)
5. [Client (`@stvischer/auth-client`)](#5-client-stvischerauth-client)
6. [Timer aufeinander abstimmen](#6-timer-aufeinander-abstimmen)
7. [Beispielkonfigurationen](#7-beispielkonfigurationen)
8. [Fehlermeldungen beim Start](#8-fehlermeldungen-beim-start)
9. [Checkliste vor der Inbetriebnahme](#9-checkliste-vor-der-inbetriebnahme)

## 1. Überblick: was wo konfiguriert wird

| Ebene | Wo | Wer setzt es |
| --- | --- | --- |
| Lizenzserver | Umgebungsvariablen für `license-server start`, oder Optionen von `createLicenseServer()` | Betreiber des Lizenzservers |
| Kunden, Lizenzen, Accounts | Seed-Datei und Verwaltungs-CLI des Lizenzservers, gespeichert in dessen Datenbank | Betreiber des Lizenzservers |
| Kunden-Server | Optionen von `createAuthServer()`. Das Paket liest keine Umgebungsvariablen, die Anwendung übersetzt sie | Betreiber des Kunden-Servers |
| Client | Optionen von `createAuthClient()` im Frontend | Entwickler der Anwendung |

### Werte, die zusammenpassen müssen

Diese Werte stehen an zwei oder drei Stellen. Passen sie nicht, scheitern Anmeldungen oder Logouts, meist erst beim ersten Aufruf und nicht beim Start.

| Wert | Lizenzserver | Kunden-Server | Client |
| --- | --- | --- | --- |
| Adresse des Lizenzservers | `ISSUER` | `issuer`, genau so geschrieben (ein abschließender `/` wird auf beiden Seiten entfernt) | – |
| Client-ID | `client.clientId` in der Seed-Datei | `clientId` | `clientId` (benennt nur Locks, Kanal und IndexedDB; üblich ist derselbe Wert) |
| Client-Secret | `client.clientSecret` (gespeichert wird nur der Hash) | `clientSecret` | – |
| Audience | `client.audience` | `audience` | – |
| Öffentliche Adresse des Kunden-Servers | `client.backchannelLogoutUri` = `<publicUrl>/auth/backchannel-logout` | `publicUrl` (Standard: `audience`) | `serverUrl` |
| Offline-Anmeldung | `client.offlineLogin` bzw. `customer offline-login` | `offlineLogin` | – |
| Rücksprung-Adresse | – | Origin von `publicUrl` oder ein Eintrag in `redirectUris` | `redirectUri` |
| Lebensdauer des Access-Tokens | `ACCESS_TOKEN_TTL_S` | `accessTokenTtlSeconds` (gleicher Wert, siehe [Timer](#6-timer-aufeinander-abstimmen)) | – |

Die UUID des Kunden-Servers (`serverId`) muss beim Lizenzserver nicht eingetragen werden. Er registriert sie beim ersten Aufruf und meldet dabei den erwarteten Alarm `new_server_uuid`.

### Adressen und https

Alle öffentlichen Adressen müssen `https://` verwenden: `ISSUER`, `issuer`, `publicUrl` und jeder Eintrag in `redirectUris`. `http://` ist nur für Hosts `localhost` und `*.localhost` erlaubt, und nur mit `allowInsecureLocalhost` (Lizenzserver: `ALLOW_INSECURE_LOCALHOST=true`). Beide Server schreiben dann beim Start eine Warnung ins Log. Diese Einstellung gehört nie in eine Produktion.

## 2. Lizenzserver

### 2.1 Umgebungsvariablen von `license-server`

Die CLI übersetzt diese Variablen in Optionen von `createLicenseServer()`. Leere Variablen gelten als nicht gesetzt.

| Variable | Option | Standard | Befehle | Bedeutung |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | `databaseUrl` | Pflicht | alle | Datenbank, siehe [2.3](#23-datenbank) |
| `ISSUER` | `issuer` | Pflicht | `start` | Öffentliche Adresse des Lizenzservers, https. Steht als `iss` in jedem Token |
| `KEYS_DIR` | `keysDir` | Pflicht | `start`, `keys` | Verzeichnis für `keys.json`, siehe [2.4](#24-signaturschlüssel-keys_dir) |
| `PORT` | – | `3000` | `start` | Port, auf dem der Server lauscht |
| `REDIS_URL` | `redisUrl` | keiner | `start` | Veröffentlicht `session.revoked` zusätzlich auf dem Redis-Kanal `license:session.revoked` |
| `METRICS_TOKEN` | `metricsToken` | keiner | `start` | Bearer-Token für `GET /metrics`, mindestens 32 Zeichen. Ohne Token antwortet `/metrics` mit 404 |
| `ACCESS_TOKEN_TTL_S` | `accessTokenTtlSeconds` | `300` | `start` | Lebensdauer der Access-Tokens in Sekunden |
| `REFRESH_TOKEN_TTL_S` | `refreshTokenTtlSeconds` | `1209600` (14 Tage) | `start` | Lebensdauer der Refresh-Tokens |
| `LEASE_GRACE_PERIOD_S` | `defaultLeaseGraceSeconds` | `259200` (72 h) | `start`, `seed` | Kulanzzeit für Lizenzen ohne eigene `leaseGracePeriodSeconds` |
| `KEY_ROTATION_OVERLAP_S` | `keyRotationOverlapSeconds` | `86400` | `start` | Wie lange ein ausgemusterter Schlüssel in der JWKS bleibt |
| `OUTBOX_POLL_INTERVAL_MS` | `outboxPollIntervalMs` | `500` | `start` | Abfrageintervall des Outbox-Workers |
| `CLOCK_DRIFT_ALERT_MS` | `clockDriftAlertMs` | `30000` | `start` | Ab dieser Uhrzeitabweichung eines Kunden-Servers gibt es einen Alarm |
| `ALLOW_INSECURE_LOCALHOST` | `allowInsecureLocalhost` | `false` | `start` | Nur der Wert `true` schaltet es ein. Nur für die Entwicklung |
| `SEED_FILE` | – | keiner | `start` | Spielt diese Seed-Datei beim Start ein, wenn die Datenbank leer ist |

Zahlen müssen positive ganze Zahlen sein. Sonst bricht die CLI mit z. B. `ACCESS_TOKEN_TTL_S must be a positive integer, got "5m"` ab.

### 2.2 Optionen nur im eigenen Code

Einige Optionen gibt es nicht als Umgebungsvariable. Wer sie braucht, startet den Server selbst:

```js
import { createLicenseServer } from '@stvischer/license-server';

const server = await createLicenseServer({
  issuer: process.env.ISSUER,
  databaseUrl: process.env.DATABASE_URL,
  keysDir: process.env.KEYS_DIR,
  rateLimits: { ip: { max: 60 } },                  // nur den geänderten Teil angeben
  backchannel: { alertAfterAttempts: 3 },
  offlineAlerts: { longSeconds: 30 * 60 },
  onAlert: (alert) => pager.send(alert),
  log: (...args) => logger.info(...args),
});
await server.listen(Number(process.env.PORT ?? 3000));
process.on('SIGTERM', () => server.close());
```

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `idTokenTtlSeconds` | `300` | Lebensdauer des ID-Tokens |
| `rateLimits.account` | 10 pro 60 s | Anmeldeversuche pro E-Mail-Adresse, über alle Kunden |
| `rateLimits.ip` | 30 pro 60 s | Anmeldeversuche pro Benutzer-IP. Die IP meldet der Kunden-Server mit (`end_user_ip`); fehlt sie, zählt die Adresse der Verbindung |
| `rateLimits.server` | 600 pro 60 s | Anmeldeversuche pro Kunden-Server-UUID |
| `backchannel.baseMs` / `maxMs` | `1000` / `300000` | Wartezeit vor der ersten Wiederholung eines Back-Channel-Logouts, verdoppelt bis höchstens `maxMs` |
| `backchannel.alertAfterAttempts` | `5` | Nach so vielen Fehlversuchen kommt der Alarm `backchannel_failing` |
| `backchannel.maxAttempts` | `30` | Danach gibt der Worker auf (Alarm `backchannel_gave_up`) |
| `backchannel.timeoutMs` | `5000` | Timeout einer einzelnen Back-Channel-Anfrage |
| `offlineAlerts.longSeconds` | `3600` | Eine gemeldete Offline-Phase, die länger dauert, löst `long_offline_period` aus |
| `offlineAlerts.repeatedCount` / `repeatedWindowSeconds` | `3` / `86400` | So viele Offline-Phasen eines Servers in diesem Zeitfenster lösen `repeated_offline_periods` aus |
| `cleanupIntervalSeconds` | `300` | Abstand, in dem abgelaufene OIDC-Einträge gelöscht werden |
| `onAlert` | ins Log | `(alert) => void`. `alert.type` ist einer von `new_server_uuid`, `clock_drift`, `backchannel_failing`, `backchannel_gave_up`, `long_offline_period`, `repeated_offline_periods` |
| `log` | Konsole | `(...args) => void`. Der Standard schreibt mit Zeitstempel und `[license-server]` über `console.log` |

Rate-Limits haben die Form `{ max, windowSeconds }`. Fehlende Teile kommen aus den Standardwerten, das gilt auch für `backchannel` und `offlineAlerts`. Die Limits zählen im Arbeitsspeicher jeder Instanz: Bei mehreren Instanzen hinter einem Load-Balancer liegt das wirksame Limit bis zum Faktor der Instanzanzahl höher.

`createLicenseServer()` prüft die Optionen beim Aufruf und wirft bei einem Fehler einen `ConfigurationError` (siehe [8](#8-fehlermeldungen-beim-start)). `resolveOptions(options)` prüft eine Konfiguration, ohne etwas zu starten.

### 2.3 Datenbank

Das Schema von `DATABASE_URL` wählt die Datenbank:

| Datenbank | Mindestversion | Beispiel | Mehrere Instanzen |
| --- | --- | --- | --- |
| MariaDB (InnoDB) | 11.4 | `mariadb://license:<pw>@db:3306/license` | ja |
| MySQL (InnoDB) | 8.4 | `mysql://license:<pw>@db:3306/license?allowPublicKeyRetrieval=true` | ja |
| PostgreSQL | 15 | `postgres://license:<pw>@db:5432/license` | ja |
| SQLite | 3.35 | `sqlite:/var/lib/license-server/license.db` | nein |

- **Rechte:** Der Benutzer braucht volle Rechte auf seiner Datenbank, weil `start` und jeder Verwaltungsbefehl die Migrationen anwendet (Tabellen und Indizes anlegen und ändern).
- **Sonderzeichen im Passwort** müssen in der URL prozentkodiert sein, z. B. `@` als `%40`.
- **MariaDB oder MySQL** erkennt der Lizenzserver an der Version des Servers, nicht am Schema. `mysql://` vor einer MariaDB funktioniert.
- **MySQL ohne TLS** braucht `?allowPublicKeyRetrieval=true`, sonst scheitert die Anmeldung des Connectors an der Datenbank (Standard-Plugin `caching_sha2_password`). Mit TLS reicht `?ssl=true`.
- **PostgreSQL** braucht das Paket `pg` (`npm install pg`). Ein anderes Schema als `public`: `?options=-csearch_path%3Dlicense`. Die Zeitzone der Verbindung setzt der Lizenzserver selbst auf UTC.
- **SQLite** legt die Datei beim ersten Start an. Relative Pfade gelten ab dem Arbeitsverzeichnis, `sqlite::memory:` hält alles im Speicher (nur für Tests). Ab Node.js 22.13 ist `node:sqlite` ohne Flag verfügbar, davor braucht Node `--experimental-sqlite`.
- **Zu alte Server** brechen den Start vor jeder Migration ab.
- Ein Umzug bestehender Daten zwischen verschiedenen Datenbanken ist nicht vorgesehen.

Migrationen laufen bei `start`, `migrate` und jedem Verwaltungsbefehl automatisch. `license-server migrate` lässt sie getrennt vom Start laufen, etwa in einem Deployment-Schritt vor dem Ausrollen.

### 2.4 Signaturschlüssel (`KEYS_DIR`)

- **Inhalt:** `keys.json` mit den ES256-Schlüsseln. Beim ersten Start entsteht der erste Schlüssel. Das Verzeichnis enthält den privaten Signaturschlüssel: nur für den Benutzer des Dienstes lesbar machen, auf ein persistentes Volume legen und ins Backup nehmen.
- **Verlust:** Ohne `keys.json` erzeugt der nächste Start einen neuen Schlüssel. Alle ausgestellten Tokens und Leases werden ungültig, Kunden-Server arbeiten erst nach dem nächsten Lease-Abruf wieder offline.
- **Rotation:** `license-server keys rotate` legt einen neuen Schlüssel an. Danach jede Instanz neu starten. Der alte Schlüssel bleibt für `KEY_ROTATION_OVERLAP_S` in der JWKS, damit ausgestellte Tokens gültig bleiben. Die Überlappung muss mindestens so lang sein wie die längste Lebensdauer eines signierten Tokens, also mindestens `ACCESS_TOKEN_TTL_S`.
- **Mehrere Instanzen** können sich ein `KEYS_DIR` teilen, etwa über ein gemeinsames Volume. Jede Änderung an `keys.json` läuft unter der Sperrdatei `keys.json.lock`. Eine Sperre, die ein abgestürzter Prozess hinterlassen hat, wird nach 30 Sekunden entfernt. Das Verzeichnis muss deshalb für alle Instanzen beschreibbar sein.

### 2.5 Mehrere Instanzen

Mehrere Instanzen des Lizenzservers hinter einem Load-Balancer brauchen:

- dieselbe Datenbank (MariaDB, MySQL oder PostgreSQL, nicht SQLite),
- dasselbe `KEYS_DIR` oder eine identische Kopie davon,
- dieselben Werte für `ISSUER` und alle Timer.

Redis ist dafür nicht nötig: Einzelsitzung, Outbox und Sitzungen laufen über die Datenbank. Jede Instanz arbeitet die Outbox ab, die Zeilen werden dabei gesperrt (`FOR UPDATE SKIP LOCKED`), so dass jeder Back-Channel-Logout nur einmal verschickt wird. Die Rate-Limits zählen pro Instanz (siehe [2.2](#22-optionen-nur-im-eigenen-code)).

### 2.6 Netzwerk und Reverse-Proxy

Der Lizenzserver spricht nur HTTP und gehört hinter einen TLS-terminierenden Proxy.

| Pfad | Erreichbar für |
| --- | --- |
| `/.well-known/openid-configuration`, `/jwks` | Kunden-Server |
| `/token`, `/token/revocation` | Kunden-Server |
| `/sync/lease`, `/sync/accounts`, `/sync/offline-events`, `/session/logout` | Kunden-Server |
| `/healthz` | nur internes Netz. Gibt die Fehlermeldung der Datenbank zurück |
| `/metrics` | nur internes Netz, mit `Authorization: Bearer <METRICS_TOKEN>` |

Browser von Endbenutzern sprechen nie direkt mit dem Lizenzserver. Er muss außerdem die Back-Channel-Adressen der Kunden-Server erreichen (ausgehend, https).

## 3. Kunden und Lizenzen (Seed-Datei und CLI)

### 3.1 Aufbau der Seed-Datei

```json
{
  "$comment": "Schlüssel mit $ am Anfang werden ignoriert",
  "customers": [
    {
      "id": "customer-a",
      "name": "Kunde A",
      "license": {
        "status": "active",
        "expiresAt": "2027-12-31T23:59:59Z",
        "maxSessions": 1,
        "leaseGracePeriodSeconds": 259200
      },
      "client": {
        "clientId": "customer-a",
        "clientSecret": "${CUSTOMER_A_SECRET}",
        "audience": "https://app.kunde-a.example",
        "backchannelLogoutUri": "https://app.kunde-a.example/auth/backchannel-logout",
        "offlineLogin": true
      },
      "accounts": [{ "email": "alice@kunde-a.example", "password": "${ALICE_INITIAL_PASSWORD}", "name": "Alice" }]
    }
  ]
}
```

| Feld | Pflicht | Standard | Bedeutung |
| --- | --- | --- | --- |
| `id` | ja | | Kennung des Kunden. Steht als `customer_id` in den Tokens und ist das Argument der CLI-Befehle |
| `name` | | = `id` | Anzeigename |
| `license.id` | | `<id>-license` | Kennung der Lizenz (`license_id` in den Tokens) |
| `license.status` | | `active` | `active` oder `suspended` |
| `license.expiresAt` | | `null` (läuft nicht ab) | ISO-8601-Zeitpunkt |
| `license.maxSessions` | | `1` | Gleichzeitige Sitzungen pro Account. Bei einer neuen Anmeldung über diesem Wert werden die ältesten beendet (Grund `superseded`) |
| `license.leaseGracePeriodSeconds` | | `LEASE_GRACE_PERIOD_S` | Wie lange die Kunden-Server dieses Kunden ohne Lizenzserver arbeiten dürfen |
| `client.clientId` | ja | | OAuth-Client-ID des Kunden-Servers |
| `client.clientSecret` | ja | | Gespeichert wird nur `sha256:<hex>`. Ein langer Zufallswert, z. B. `openssl rand -hex 32` |
| `client.audience` | ja | | Öffentliche Adresse des Kunden-Servers. Steht als `aud` in den Tokens |
| `client.backchannelLogoutUri` | | keiner | `<publicUrl>/auth/backchannel-logout`. Ohne diese Adresse erfährt der Kunden-Server von beendeten Sitzungen erst bei der nächsten Token-Erneuerung |
| `client.offlineLogin` | | `false` | Zentraler Schalter der Offline-Anmeldung für diesen Kunden |
| `client.redirectUris`, `client.postLogoutRedirectUris` | | `[]` | Werden gespeichert, aber nicht gebraucht: Kunden-Server melden über den Password-Relay-Grant an, nicht über den Autorisierungsendpunkt |
| `accounts[].email` | ja | | Eindeutig über alle Kunden. Ein Account gehört zu genau einem Kunden |
| `accounts[].password` | ja | | Anfangspasswort, gespeichert als argon2id-Hash |
| `accounts[].name` | | `""` | Anzeigename (`name` im ID-Token) |

Verhalten beim Einspielen:

- **Platzhalter:** `${VAR}` (Großbuchstaben, Ziffern, `_`) wird aus der Umgebung ersetzt. Fehlt eine Variable, bricht das Einspielen mit `seed data needs the environment variable VAR` ab.
- **Wiederholtes Einspielen** ändert nichts an dem, was die CLI verwaltet: `license.status`, `license.expiresAt`, `license.leaseGracePeriodSeconds` und `client.offlineLogin` gelten nur beim Anlegen eines Kunden. Danach werden sie mit `license suspend|resume`, `license expire`, `license grace` und `customer offline-login` geändert.
- Aktualisiert werden dagegen `name`, `license.maxSessions` und alle übrigen Felder von `client` (Secret, Audience, Back-Channel-Adresse). So lässt sich etwa ein Client-Secret über die Seed-Datei austauschen.
- Existierende Accounts werden übersprungen, ihre Passwörter also nicht zurückgesetzt.
- **`--if-empty`** bzw. `SEED_FILE` beim Start spielen nur in eine leere Datenbank ein. So lässt sich dieselbe Datei bei jedem Deployment mitgeben.
- Jeder Kunde wird in einer eigenen Transaktion angelegt.

### 3.2 Verwaltung im laufenden Betrieb

Die CLI braucht nur `DATABASE_URL` (für `keys rotate` außerdem `KEYS_DIR`) und wirkt sofort, auch auf laufende Instanzen.

| Befehl | Wirkung |
| --- | --- |
| `account add <email> --customer <id> --password <pw> [--name <name>]` | Neuer Account |
| `account password <email> --password <pw>` | Neues Passwort. Kunden-Server verwerfen beim nächsten Account-Sync ihren gespeicherten Prüfwert |
| `account disable\|enable <email>` | `disable` beendet sofort alle Sitzungen des Accounts |
| `server list [--customer <id>] [--json]` | UUIDs der Kunden-Server mit erstem und letztem Kontakt und Uhrzeitabweichung |
| `server block\|unblock <uuid>` | Ein gesperrter Server bekommt `403 server_blocked` |
| `license show\|suspend\|resume <kunde>` | `suspend` beendet alle Sitzungen (Grund `license_invalid`) |
| `license grace <kunde> <dauer>` | Kulanzzeit der Lease. Wirkt ab dem nächsten Lease-Abruf der Kunden-Server |
| `license expire <kunde> <ISO-Datum\|now\|never>` | Ablaufdatum. Ein Zeitpunkt in der Vergangenheit beendet die Sitzungen sofort |
| `customer offline-login <kunde> on\|off` | Zentraler Schalter der Offline-Anmeldung |
| `keys rotate` | Neuer Signaturschlüssel, siehe [2.4](#24-signaturschlüssel-keys_dir) |

Dauern dürfen als Sekunden (`600`) oder mit Einheit angegeben werden: `30s`, `10m`, `72h`, `3d`.

Passwörter auf der Kommandozeile landen in der Shell-History. Besser aus einer Variablen übergeben: `--password "$NEW_PASSWORD"`.

## 4. Kunden-Server (`@stvischer/auth-server`)

### 4.1 Pflichtangaben

| Option | Bedeutung |
| --- | --- |
| `serverId` | UUID dieses Kunden-Servers, einmal mit `uuidgen` erzeugt. Wird bei jedem Aufruf als `X-Server-Id` mitgeschickt. Alle Instanzen desselben Servers teilen sie; ein neuer Wert gilt beim Lizenzserver als neuer Server |
| `issuer` | `ISSUER` des Lizenzservers |
| `audience` | `client.audience` des Kunden |
| `clientId`, `clientSecret` | Client-Zugangsdaten des Kunden |
| `stateDir` | Verzeichnis für den Zustand, siehe [4.5](#45-zustandsverzeichnis-statedir) |

### 4.2 Adressen und Netzwerk

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `publicUrl` | `audience` | Öffentliche Adresse dieses Servers. Issuer der Offline-Tokens, `htu` der Offline-Nachweise und Grundlage der Back-Channel-Adresse |
| `redirectUris` | `[]` | Weitere erlaubte Rücksprung-Adressen. Adressen auf dem Origin von `publicUrl` sind immer erlaubt |
| `trustedProxies` | `[]` | Reverse-Proxys, deren `X-Forwarded-For` geglaubt wird: IP-Adressen, CIDR-Bereiche oder `loopback`. Hinter einem Proxy Pflicht, sonst teilen sich alle Benutzer das IP-Rate-Limit des Proxys |
| `fetch` | `globalThis.fetch` | Eigene `fetch`-Funktion für die Aufrufe an den Lizenzserver, etwa über einen ausgehenden Proxy oder mit eigenem TLS-Agent |
| `allowInsecureLocalhost` | `false` | Nur für die Entwicklung |

Der Kunden-Server bedient alle Routen unter `/auth/`. Der Proxy davor muss den WebSocket `/auth/events` durchreichen (`Upgrade`-Header) und darf `POST /auth/backchannel-logout` nicht hinter eine Anmeldung legen: Der Lizenzserver ruft ihn direkt auf.

### 4.3 Offline-Betrieb

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `offlineLogin` | `false` | Bei Online-Anmeldungen verschlüsselte Passwort-Prüfwerte speichern und Anmeldungen während eines Ausfalls erlauben. Wirkt nur, wenn der Schalter auch beim Lizenzserver an ist |
| `offlineStoreKey` | Pflicht mit `offlineLogin` | Schlüssel des Passwortspeichers. Mindestens 16 Zeichen verlangt, empfohlen 32 Zufallsbytes (`openssl rand -hex 32`). Er wird nicht gestreckt. Nicht im `stateDir` ablegen und getrennt davon sichern: Ohne ihn sind die gespeicherten Prüfwerte unbrauchbar |
| `credentialStore` | SQLite im `stateDir` | Eigener Adapter für den Passwortspeicher, siehe [README](../packages/server-integration/README.md#adapter-für-den-passwortspeicher). Mit eigenem Adapter ist `offlineStoreKey` nicht Pflicht |

Die Offline-Fortsetzung bestehender Sitzungen braucht keine Option: Sie ist immer an, solange eine gültige Lease vorliegt. Ihre Grenzen setzen die Timer in [4.7](#47-timer).

Ausschalten: `offlineLogin: false` setzen und neu starten, oder den Schalter beim Lizenzserver ausschalten. In beiden Fällen löscht der Kunden-Server die gespeicherten Prüfwerte.

### 4.4 Mehrere Instanzen

| Option | Bedeutung |
| --- | --- |
| `redisUrl` | Gemeinsamer Zustand: Sperrliste, Sperrzeitpunkte der Offline-Anmeldungen, Autorisierungscodes und Verteilung der WebSocket-Nachrichten |

Alle Instanzen eines Kunden-Servers brauchen dieselbe `serverId`, dieselben Client-Zugangsdaten, denselben `offlineStoreKey`, denselben Inhalt von `stateDir` und dieselbe `redisUrl`. Ohne Redis erreicht ein Back-Channel-Logout nur die WebSockets der Instanz, bei der er ankommt, und ein Autorisierungscode lässt sich nur bei der Instanz einlösen, die ihn ausgestellt hat.

### 4.5 Zustandsverzeichnis (`stateDir`)

`stateDir` enthält den Offline-Signaturschlüssel des Servers, den JWKS-Cache, die zuletzt geholte Lease, den Laufzeitzustand (unter anderem den zuletzt bekannten zentralen Schalter der Offline-Anmeldung) und den Passwortspeicher. Das Verzeichnis muss beschreibbar und persistent sein und gehört ins Backup.

Geht es verloren, holt der Server beim nächsten Start Lease und JWKS neu, sobald der Lizenzserver erreichbar ist. Bis dahin ist kein Offline-Betrieb möglich, und gespeicherte Prüfwerte für die Offline-Anmeldung müssen durch neue Online-Anmeldungen wieder entstehen.

### 4.6 Anmeldeformular und Rate-Limits

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `loginForm.title` | `Sign in` | Seitentitel und Überschrift |
| `loginForm.css` | | Eigenes CSS nach dem Standard-CSS. Wird nicht escaped: nie Benutzereingaben eintragen |
| `loginForm.logoUrl` | | Bild über der Überschrift, auch als `data:`-URI |
| `rateLimits.account` | 10 pro 60 s | Anmeldeversuche pro E-Mail-Adresse an diesem Server, Offline-Anmeldungen eingeschlossen |
| `rateLimits.ip` | 30 pro 60 s | Anmeldeversuche pro Benutzer-IP (nach `trustedProxies`) |
| `log` | Konsole | Alle Meldungen des Pakets |

Die Texte des Formulars sind auf Englisch und nicht konfigurierbar.

### 4.7 Timer

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `accessTokenTtlSeconds` | `300` | Muss `ACCESS_TOKEN_TTL_S` des Lizenzservers entsprechen. Bestimmt, wie lange Widerrufe in der Sperrliste bleiben |
| `offlineTokenTtlSeconds` | `900` | Lebensdauer der Offline-Access-Tokens |
| `leaseFetchIntervalSeconds` | `3600` | Abstand der Lease-Abrufe im Online-Betrieb |
| `accountSyncIntervalSeconds` | = `leaseFetchIntervalSeconds` | Abstand des Account-Syncs |
| `healthCheck.intervalSeconds` | `15` | Abstand der Zustandsprüfungen des Lizenzservers |
| `healthCheck.failuresToOffline` | `3` | Fehlgeschlagene Prüfungen bis zum Wechsel nach offline |
| `healthCheck.successesToOnline` | `2` | Erfolgreiche Prüfungen bis zum Wechsel zurück |
| `healthCheck.timeoutMs` | `5000` | Timeout jedes Aufrufs an den Lizenzserver, auch der Weiterleitung von Anmeldungen |
| `offlineSessionMaxAgeSeconds` | `43200` (12 h) | Höchstalter einer Sitzung (ab Anmeldung), die offline weiterläuft |
| `reauthGraceSeconds` | `600` | Wie lange Sitzungen aus einer Offline-Anmeldung nach der Wiederherstellung weiterlaufen |
| `leewaySeconds` | `30` | Toleranz für Uhrzeitabweichungen bei der Tokenprüfung |
| `jwksRefetchMinIntervalSeconds` | `30` | Mindestabstand der JWKS-Abrufe bei unbekannter `kid` |
| `authorizationCodeTtlSeconds` | `60` | Lebensdauer der Autorisierungscodes |
| `webSocket.intervalSeconds` | `30` | Ping-Intervall des WebSockets. Zwei verpasste Pongs schließen ihn |
| `webSocket.authTimeoutSeconds` | `10` | Frist für die `auth`-Nachricht nach dem Verbinden |

### 4.8 Umgebungsvariablen übersetzen

Das Paket liest keine Umgebungsvariablen. Eine bewährte Belegung ist die der Sandbox ([`sandbox/customer-server/config.mjs`](../sandbox/customer-server/config.mjs)), die jeden Fehler mit dem Namen der Variablen meldet:

| Variable | Option |
| --- | --- |
| `SERVER_ID` | `serverId` |
| `ISSUER_URL` | `issuer` |
| `PUBLIC_URL` | `publicUrl`; die Sandbox setzt `audience` auf dessen Origin |
| `CLIENT_ID`, `CLIENT_SECRET` | `clientId`, `clientSecret` |
| `STATE_DIR` | `stateDir` |
| `OFFLINE_LOGIN` (`true`/`false`), `OFFLINE_STORE_KEY` | `offlineLogin`, `offlineStoreKey` |
| `REDIS_URL` | `redisUrl` |
| `TRUSTED_PROXIES` (kommagetrennt) | `trustedProxies` |
| `ACCESS_TOKEN_TTL_S`, `OFFLINE_TOKEN_TTL_S`, `LEASE_FETCH_INTERVAL_S`, `OFFLINE_SESSION_MAX_AGE_S`, `REAUTH_GRACE_S` | die gleichnamigen Timer |
| `HEALTH_CHECK_INTERVAL_S`, `HEALTH_CHECK_FAILURES_TO_OFFLINE`, `HEALTH_CHECK_SUCCESSES_TO_ONLINE` | `healthCheck.*` |

Kürzer geht es so:

```js
const auth = await createAuthServer({
  serverId: process.env.SERVER_ID,
  issuer: process.env.ISSUER_URL,
  audience: process.env.PUBLIC_URL,
  clientId: process.env.CLIENT_ID,
  clientSecret: process.env.CLIENT_SECRET,
  stateDir: process.env.STATE_DIR,
  offlineLogin: process.env.OFFLINE_LOGIN === 'true',
  offlineStoreKey: process.env.OFFLINE_STORE_KEY,
  redisUrl: process.env.REDIS_URL || undefined,
  trustedProxies: (process.env.TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});
```

Geheimnisse (`CLIENT_SECRET`, `OFFLINE_STORE_KEY`, Passwörter in `REDIS_URL`) gehören in eine `.env`-Datei mit eingeschränkten Rechten oder in einen Secret-Store, nie ins Log.

## 5. Client (`@stvischer/auth-client`)

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `serverUrl` | Pflicht | Der Kunden-Server (`publicUrl`) |
| `clientId` | Pflicht | Benennt Web Locks, BroadcastChannel und IndexedDB |
| `redirectUri` | Browser: `${location.origin}/` | Muss auf dem Origin des Kunden-Servers liegen oder in dessen `redirectUris` stehen |
| `storage` | IndexedDB im Browser, Arbeitsspeicher in Node | `{ get, set, delete }`, asynchron |
| `authorize` | keiner | `(url) => Promise<callbackUrl>` für Node und Tests |
| `navigate` | `location.assign` | Wie `login()` weiterleitet |
| `tabs` | automatisch | `false` erzwingt den Einzel-Tab-Modus |
| `sessionEvents` | `true` | WebSocket für Sitzungsereignisse öffnen |
| `fetch`, `WebSocket` | global | Austauschbare Implementierungen |
| `refreshSkewSeconds` | `30` | So lange vor Ablauf wird erneuert, höchstens die halbe Lebensdauer |
| `modePollIntervalSeconds` | `15` | Abfrage von `/auth/status` im Offline-Modus |
| `reconnect.baseMs` / `maxMs` | `1000` / `30000` | Wartezeit bis zum Neuverbinden des WebSockets |
| `followerTimeoutMs` | `5000` | Wartezeit eines Tabs auf den Leader, bevor er übernimmt |
| `helloTimeoutMs` | `300` | Wartezeit eines neuen Tabs auf den Zustand der anderen |

Das Paket `@stvischer/auth-server` setzt keine CORS-Header. Die Anwendung läuft deshalb am besten auf demselben Origin wie der Kunden-Server, bei getrennten Diensten über denselben Reverse-Proxy. Eine Rücksprung-Adresse auf einem anderen Origin muss in `redirectUris` stehen.

## 6. Timer aufeinander abstimmen

Die Standardwerte passen zueinander. Wer sie ändert, sollte diese Zusammenhänge beachten:

| Zusammenhang | Regel |
| --- | --- |
| Widerruf einer Sitzung | Ein widerrufenes Access-Token gilt höchstens `ACCESS_TOKEN_TTL_S` lang dort weiter, wo die Sperrliste es nicht kennt. Kürzer heißt sicherer, aber mehr Refreshs. `accessTokenTtlSeconds` beim Kunden-Server muss gleich groß sein, sonst verfallen Einträge der Sperrliste zu früh |
| Schlüsselrotation | `KEY_ROTATION_OVERLAP_S` ≥ `ACCESS_TOKEN_TTL_S`, besser deutlich länger. Kunden-Server holen die JWKS bei unbekannter `kid` neu, höchstens alle `jwksRefetchMinIntervalSeconds` |
| Lease | Die Kulanzzeit (`leaseGracePeriodSeconds`) muss deutlich länger sein als `leaseFetchIntervalSeconds`, sonst läuft die Lease schon im Online-Betrieb ab, wenn ein Abruf scheitert. Faustregel: mindestens das Zehnfache |
| Wechsel nach offline | Dauert `healthCheck.intervalSeconds` × `failuresToOffline` (Standard 45 s). Kürzer reagiert schneller, wechselt aber auch bei kurzen Netzaussetzern |
| Timeout der Aufrufe | `healthCheck.timeoutMs` gilt auch für die Weiterleitung einer Anmeldung und muss die Passwortprüfung beim Lizenzserver (argon2id) einschließen. Nicht zu knapp wählen, sonst scheitern Anmeldungen unter Last und der Server wechselt grundlos nach offline |
| Offline-Fortsetzung | Eine Sitzung läuft offline höchstens bis `auth_time` + `offlineSessionMaxAgeSeconds` und nie über das Ende der Lease hinaus. Jede Erneuerung eines Offline-Tokens (`offlineTokenTtlSeconds`) prüft Sperrliste und Lease erneut |
| Nach der Wiederherstellung | Sitzungen aus einer Offline-Anmeldung laufen noch `reauthGraceSeconds`. Lang genug wählen, dass Benutzer eine Arbeit abschließen können |
| Uhrzeit | Alle Hosts brauchen NTP. `leewaySeconds` (30 s) deckt kleine Abweichungen ab, `CLOCK_DRIFT_ALERT_MS` meldet größere |
| Client | `refreshSkewSeconds` muss kleiner sein als die halbe Lebensdauer des Access-Tokens; der Client begrenzt ihn selbst darauf |

Wie lange ein Kunden-Server bei einem Ausfall höchstens arbeitet, ohne von Sperrungen beim Lizenzserver zu erfahren: bis zum Ende der Lease, also bis zu `leaseGracePeriodSeconds` nach dem letzten erfolgreichen Abruf. Diesen Wert so kurz wählen, wie der Betrieb des Kunden es erlaubt.

## 7. Beispielkonfigurationen

### 7.1 Entwicklung auf einem Rechner

```sh
# Lizenzserver
export DATABASE_URL=sqlite:./data/license.db
export ISSUER=http://localhost:3000
export KEYS_DIR=./data/keys
export ALLOW_INSECURE_LOCALHOST=true
export SEED_FILE=./customers.json CUSTOMER_A_SECRET=dev-secret ALICE_INITIAL_PASSWORD=alice
license-server start
```

```js
// Kunden-Server
const auth = await createAuthServer({
  serverId: '0b4d3a4e-6f1c-4c55-9a51-2d6f0c1e8a10',
  issuer: 'http://localhost:3000',
  audience: 'http://localhost:8080',
  clientId: 'customer-a',
  clientSecret: 'dev-secret',
  stateDir: './data/auth',
  allowInsecureLocalhost: true,
});
```

Die [Sandbox](../sandbox/README.md) bringt eine fertige Umgebung mit Docker mit, einschließlich kurzer Timer zum Ausprobieren des Offline-Betriebs.

### 7.2 Produktion mit einer Instanz je Seite

```sh
# Lizenzserver
DATABASE_URL=postgres://license:<pw>@db.internal:5432/license
ISSUER=https://license.example.com
KEYS_DIR=/var/lib/license-server/keys
METRICS_TOKEN=<openssl rand -hex 32>
PORT=3000
```

```sh
# Kunden-Server (.env, übersetzt wie in 4.8)
SERVER_ID=<uuidgen>
ISSUER_URL=https://license.example.com
PUBLIC_URL=https://app.kunde-a.example
CLIENT_ID=customer-a
CLIENT_SECRET=<wie in der Seed-Datei>
STATE_DIR=/var/lib/kunde-a/auth
OFFLINE_LOGIN=true
OFFLINE_STORE_KEY=<openssl rand -hex 32, getrennt gesichert>
TRUSTED_PROXIES=10.0.0.5
```

### 7.3 Produktion mit mehreren Instanzen

- **Lizenzserver:** zwei oder mehr Instanzen mit derselben Umgebung wie in 7.2, dazu ein gemeinsames Volume für `KEYS_DIR`. MariaDB, MySQL oder PostgreSQL. Optional `REDIS_URL`, wenn andere Dienste `license:session.revoked` abonnieren.
- **Kunden-Server:** alle Instanzen mit derselben `.env` (gleiche `SERVER_ID`), gemeinsamem `STATE_DIR` und `REDIS_URL=redis://redis.internal:6379/0`. Der Load-Balancer muss WebSockets unterstützen; Sticky Sessions sind nicht nötig.

## 8. Fehlermeldungen beim Start

Beide Server prüfen ihre Konfiguration, bevor sie etwas starten, und brechen mit einer Meldung ab, die die Einstellung nennt.

| Meldung | Ursache |
| --- | --- |
| `ISSUER is required`, `DATABASE_URL is required`, `KEYS_DIR is required` | Variable für `license-server start` fehlt |
| `issuer must use https (got http://…)` | `http://` ohne `allowInsecureLocalhost` oder auf einem anderen Host als `*.localhost` |
| `metricsToken must be a string of at least 32 characters` | `METRICS_TOKEN` zu kurz |
| `… must be a positive integer` | Timer des Lizenzservers ist keine positive ganze Zahl |
| Datenbankversion zu alt | Server unter der Mindestversion aus [2.3](#23-datenbank) |
| `needs the "pg" package … npm install pg` | `postgres://` ohne installiertes `pg` |
| `SERVER_ID (option serverId) is required` / `must be a UUID` | `serverId` fehlt oder ist keine UUID |
| `option issuer is required` (ebenso `audience`, `clientId`, `clientSecret`, `stateDir`) | Pflichtoption des Kunden-Servers fehlt |
| `offlineStoreKey is required when offlineLogin is true` | Offline-Anmeldung ohne Schlüssel |
| `offlineStoreKey must be at least 16 characters` | Schlüssel zu kurz |
| `trustedProxies: …` | Eintrag ist keine IP-Adresse, kein CIDR-Bereich und nicht `loopback` |

Der Kunden-Server ruft den Lizenzserver beim Start nicht auf. Falsche Zugangsdaten zeigen sich erst bei der ersten Anmeldung (`invalid_client`), eine falsche `audience` daran, dass die Tokens bei der Prüfung abgelehnt werden. `GET /auth/status` zeigt, ob Lease und Verbindung stimmen.

## 9. Checkliste vor der Inbetriebnahme

Lizenzserver:

- [ ] `ISSUER` ist die öffentliche https-Adresse, `ALLOW_INSECURE_LOCALHOST` ist nicht gesetzt.
- [ ] `KEYS_DIR` liegt auf einem persistenten, gesicherten Volume und ist nur für den Dienst lesbar.
- [ ] Die Datenbank ist im Backup.
- [ ] `/healthz` und `/metrics` sind von außen nicht erreichbar.
- [ ] `onAlert` ist an ein Alarmsystem angeschlossen, oder die `ALERT`-Zeilen im Log werden überwacht.

Pro Kunde:

- [ ] `clientSecret` ist ein Zufallswert und steht nur in der Seed-Umgebung und beim Kunden-Server.
- [ ] `audience` und `backchannelLogoutUri` zeigen auf die öffentliche Adresse des Kunden-Servers.
- [ ] Die Kulanzzeit der Lease ist mit dem Kunden abgestimmt.
- [ ] `offlineLogin` ist nur eingeschaltet, wenn der Kunde Anmeldungen während eines Ausfalls braucht.

Pro Kunden-Server:

- [ ] `serverId` ist eine eigene UUID, für alle Instanzen gleich.
- [ ] `stateDir` ist persistent und gesichert; `offlineStoreKey` liegt getrennt davon.
- [ ] `trustedProxies` enthält den eigenen Reverse-Proxy.
- [ ] Bei mehreren Instanzen: gemeinsame `redisUrl` und gemeinsames `stateDir`.
- [ ] Nach dem ersten Start: `GET /auth/status` zeigt den `issuer`, `lease.valid: true` und, mit Offline-Anmeldung, `offlineLogin: true`.
- [ ] Der Alarm `new_server_uuid` beim Lizenzserver ist erwartet und bestätigt.
