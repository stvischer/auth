# Proposal

## Why

`openspec validate --specs --strict` scheitert an drei Specs: `customer-server-login`, `offline-fallback` und `sandbox-customer-server`. Fünf Anforderungen haben einen Text von mehr als 500 Zeichen und beschreiben jeweils mehrere Verhaltensweisen in einem Absatz. Das ist nur eine Warnung, `--strict` macht daraus aber einen Fehler. Außerdem lässt sich so schlecht erkennen, welches Szenario welches Verhalten prüft.

## What Changes

Jede der fünf Anforderungen wird auf ein Verhalten gekürzt. Dabei bleiben Überschrift und alle bisherigen Szenarien erhalten. Jedes herausgelöste Verhalten wird eine eigene Anforderung mit eigenem Szenario. Der Wortlaut der herausgelösten Sätze bleibt, und **das Verhalten des Systems ändert sich nicht**. Neue Szenarien beschreiben nur, was der Code heute schon tut.

- `customer-server-login` / „Login form on the customer server“ → dazu „Authorization codes are single-use and short-lived“ und „Login attempts are rate-limited“.
- `customer-server-login` / „Credentials stored at first login“ → dazu „Password hash salt“, „Credential hashes are encrypted at rest“, „No plaintext or reversible passwords“ und „Credential store tied to the server UUID“.
- `offline-fallback` / „Continuation of existing sessions while offline“ → dazu „Offline access tokens“.
- `offline-fallback` / „Offline login“ → dazu „Stored users follow central account changes“ und „Offline login switched off“.
- `sandbox-customer-server` / „One customer server, configured from the environment“ → dazu „Server UUID from the customer's .env file“ und „Configuration is checked and logged at start“.

## Capabilities

### New Capabilities

Keine.

### Modified Capabilities

- `customer-server-login`: zwei Anforderungen gekürzt, sechs neue, die jeweils ein bisher mitgeregeltes Verhalten tragen.
- `offline-fallback`: zwei Anforderungen gekürzt, drei neue.
- `sandbox-customer-server`: eine Anforderung gekürzt, zwei neue.

## Impact

- Nur `openspec/specs/` (nach dem Archivieren). Kein Code, keine Tests, keine Dokumentation außerhalb von OpenSpec.
- Danach besteht `openspec validate --specs --strict` für alle Specs.
