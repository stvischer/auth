# Spec Delta

## MODIFIED Requirements

### Requirement: License lease issuance
Der Lizenzserver MUSS (SHALL) authentifizierten Kunden-Servern signierte Lizenz-Leases ausstellen. Die Lease MUSS (SHALL) nach der für die Lizenz eingestellten Kulanzzeit ablaufen (Standard 72 Stunden). Eine Lease MUSS (SHALL) den aktuellen `status` und `max_sessions` der Lizenz tragen, die UUID des Servers, für den sie ausgestellt wurde (`srv`), und den Claim `offline_login`. Dieser Claim ist ein Boolean: `true` genau dann, wenn Offline-Anmeldungen für den Kunden eingeschaltet sind.

#### Scenario: Lease for an active license
- **WHEN** der Server von Kunde A mit gültigen Client-Zugangsdaten eine Lease anfordert, während die Lizenz von A aktiv ist
- **THEN** gibt der Lizenzserver eine signierte Lease mit `status: active` zurück, die nach der Kulanzzeit abläuft

#### Scenario: Lease for another customer
- **WHEN** der Server von Kunde A eine Lease für Kunde B anfordert
- **THEN** wird die Anfrage mit `403` abgelehnt

#### Scenario: Lease mit dem Schalter für Offline-Anmeldungen
- **WHEN** der Server von Kunde A eine Lease anfordert und für A Offline-Anmeldungen ausgeschaltet sind
- **THEN** enthält die signierte Lease `offline_login: false`, und nachdem sie für A eingeschaltet wurden, enthält die nächste Lease `offline_login: true`
