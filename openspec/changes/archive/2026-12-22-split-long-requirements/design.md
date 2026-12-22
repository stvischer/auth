# Design

## Context

Siehe proposal.md. Betroffen sind fünf Anforderungen in drei Specs. Ihre Texte sind 553 bis 1041 Zeichen lang. Code, Tests und Dokumentation sind nicht betroffen.

## Goals / Non-Goals

**Goals:**
- Jede Anforderung beschreibt ein Verhalten und ist höchstens 500 Zeichen lang, sodass `openspec validate --specs --strict` besteht.
- Die Bedeutung der Specs bleibt gleich.

**Non-Goals:**
- Keine inhaltlichen Änderungen und keine neuen Anforderungen an das System.
- Keine Überarbeitung anderer Specs oder Anforderungen.

## Decisions

### D1. Sätze verschieben, nicht umschreiben

Jeder herausgelöste Satz wird wörtlich in seine neue Anforderung übernommen. In der gekürzten Anforderung bleiben die übrigen Sätze unverändert stehen. Ein Skript hat geprüft, dass die behaltenen und die verschobenen Sätze zusammen genau den alten Text ergeben. So kann beim Aufteilen keine Aussage verloren gehen oder sich verändern.

*Alternative:* Die Texte neu formulieren. Verworfen, weil sich dabei leicht die Bedeutung verschiebt, und das wäre im Review kaum zu erkennen.

### D2. Alte Szenarien bleiben bei der gekürzten Anforderung

Die gekürzten Anforderungen behalten unter `MODIFIED` ihre Überschrift und alle Szenarien, auch die, die jetzt eher eine der neuen Anforderungen prüfen. Ein Beispiel ist „Server UUID changed“, das inhaltlich zu „Credential store tied to the server UUID“ gehört. So geht beim Archivieren kein Szenario verloren, und Verweise auf Szenarien bleiben gültig.

### D3. Neue Szenarien nur für bestehendes Verhalten

Jede neue Anforderung braucht mindestens ein Szenario. Jedes neue Szenario wurde gegen den Code geprüft, damit die Specs kein Verhalten versprechen, das es nicht gibt. Geprüft wurden der Ablauf der Codes nach 60 s mit `invalid_grant`, das Rate-Limit mit `429` vor der Passwortprüfung, Salt und Nonce in `credentials.js`, die Obergrenze von `offlineTokenTtlSeconds` (900 s), das Löschen beim Account-Sync und die Prüfung der Umgebungsvariablen in der Sandbox. Wo der Code eine Obergrenze hat, sagt das Szenario „höchstens“. Ein Beispiel: Das Offline-Token kann vor 15 Minuten ablaufen.

## Risks / Trade-offs

- [Die neuen Szenarien haben bisher keine eigenen Tests] → Sie beschreiben Verhalten, das der Code schon hat und das bestehende Tests zum Teil abdecken. Eigene Tests sind nicht Teil dieser Change.
