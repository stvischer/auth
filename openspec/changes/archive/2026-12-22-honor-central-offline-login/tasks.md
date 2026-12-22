# Tasks

## 1. Lizenzserver: Schalter in der Lease (Design D1)

- [x] 1.1 `signer.lease()` in `packages/license-server/src/signer.js` um `offlineLogin` erweitern und den Claim `offline_login` (boolean) schreiben. Der Lease-Handler in `src/sync.js` übergibt `client.offlineLogin`. In `test/sync-and-backchannel.test.js` einen Test ergänzen, der `offline_login: true` und `false` für die beiden Kunden der Test-Helfer prüft. Mit `npm test -w packages/license-server` prüfen
- [x] 1.2 `docs/protocol.md` Abschnitt 9 um den Claim `offline_login` ergänzen und den Contract-Test im Wurzelverzeichnis, falls er das Claim-Set der Lease prüft, nachziehen. Mit `npm run test:contract` prüfen (mit `TEST_DATABASE_URL`)

## 2. Kunden-Server: zentraler Schalter (Design D2, D3)

- [x] 2.1 Die Lizenzserver-Attrappe `packages/server-integration/test/fake-license-server.js` um `setOfflineLogin(bool)` erweitern. Der Schalter steuert den Lease-Claim, das Feld `offline_login` der Relay-Antwort und das `403 offline_login_disabled` beim Account-Sync, und eine Option lässt den Lease-Claim ganz weg. Prüfen, dass die vorhandenen Tests unverändert bestehen
- [x] 2.2 In `src/auth-server.js` den Zustand `centralOfflineLogin` (`value`, `at`, `source`) einführen. Er wird in `runtime.json` gespeichert und beim Start aus dem gespeicherten Zustand oder dem Claim der gespeicherten Lease gesetzt. Gesetzt wird er von `lease.fetch()`, von der Relay-Antwort und vom Ergebnis des Account-Syncs. Dazu kommt `offlineLoginEffective()`, das die Prüfungen auf `credentials` in `onlineLogin`, `offlineLoginFlow`, `syncAccounts` und `status()` ersetzt. In `offline.test.js` Tests für „Lokal an, zentral aus“, „Beide an“, „Lease ohne den Claim“ (mit `403`), „Neustart während eines Ausfalls“ und „Zentral nicht freigeschaltet“ (kein Speichern bei `offline_login: false`) ergänzen und mit `npm test -w packages/server-integration` prüfen
- [x] 2.3 Beim Wechsel auf zentral aus bei lokal an `credentials.deleteAll()` aufrufen und genau eine Log-Zeile pro Wechsel schreiben. Scheitert das Leeren, wird es beim nächsten Signal wiederholt. Tests für „Zentral ausgeschaltet im laufenden Betrieb“ (Speicher nach dem nächsten Lease-Abruf leer, eine Log-Zeile), „Gespeicherter Benutzer nach dem Ausschalten“ und „Zentral wieder eingeschaltet“ ergänzen und mit `npm test -w packages/server-integration` prüfen

## 3. Sichtbarkeit und Dokumentation (Design D4)

- [x] 3.1 `/auth/status` meldet `offlineLogin` als wirksamen Zustand und das neue Feld `centralOfflineLogin` (`value`, `source`, `at`). `docs/protocol.md` Abschnitt 8 nachziehen. Einen Test für „Status zeigt beide Schalter“ ergänzen und prüfen, dass die Konformitäts-Testsuite der Treiber (`test/drivers.test.js`) weiter besteht
- [x] 3.2 Im README von `server-integration` die Zeile zu `offlineLogin` im Abschnitt „Gegenstück beim Lizenzserver“ und den Abschnitt „Offline-Betrieb“ auf das neue Verhalten umstellen. Im CHANGELOG beider Pakete die Änderung unter „Unreleased“ eintragen, mit der Verhaltensänderung für Kunden, die lokal an und zentral aus betrieben werden. Mit `npm run format:check` prüfen

## 4. Abschließende Prüfungen

- [x] 4.1 `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:contract` und `npm run test:e2e` ausführen, Contract- und E2E-Tests mit `TEST_DATABASE_URL` und `TEST_REDIS_URL`, und prüfen, dass alle bestehen
- [x] 4.2 `openspec validate honor-central-offline-login --strict` ausführen und prüfen, dass es weder Fehler noch Warnungen meldet

## Workflow follow-up

- Die Change erst nach `http-drivers` archivieren. Beide berühren das README von `server-integration` und `docs/protocol.md`.
- Nach dem Archivieren prüfen, dass die drei neuen Anforderungen in `openspec/specs/offline-fallback/spec.md` und die neue Anforderung in `openspec/specs/customer-server-login/spec.md` stehen und „License lease issuance“ den Claim `offline_login` nennt.
