# Tasks

## 1. Specs aufteilen

- [x] 1.1 Die Deltas für `customer-server-login`, `offline-fallback` und `sandbox-customer-server` schreiben. Prüfen, dass die behaltenen und die verschobenen Sätze zusammen genau den alten Text jeder Anforderung ergeben und `openspec validate split-long-requirements --strict` besteht
- [x] 1.2 Jedes neue Szenario gegen den Code prüfen: `codes.js`, `auth-server.js` (Rate-Limit, Account-Sync), `credentials.js`, `tokens.js` und `sandbox/customer-server/config.mjs`

## 2. Abschluss

- [x] 2.1 Die Change archivieren, die Specs dabei synchronisieren und prüfen, dass `openspec validate --specs --strict` für alle Specs besteht
