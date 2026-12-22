# Spec Delta

## ADDED Requirements

### Requirement: Kein Speichern ohne zentrale Freigabe
Der Kunden-Server DARF NICHT (SHALL NOT) bei einer weitergeleiteten Anmeldung Zugangsdaten speichern, wenn Offline-Anmeldungen nicht wirksam eingeschaltet sind (siehe `offline-fallback`, „Wirksamer Schalter für Offline-Anmeldungen“). Meldet die Antwort der weitergeleiteten Anmeldung `offline_login: false`, DARF NICHT (SHALL NOT) er für diese Anmeldung etwas speichern, auch wenn seine Option `offlineLogin` an ist.

#### Scenario: Zentral nicht freigeschaltet
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, Alice sich online anmeldet und die Antwort des Lizenzservers `offline_login: false` enthält
- **THEN** gelingt die Anmeldung, aber für Alice wird nichts im Passwortspeicher abgelegt

#### Scenario: Zentral freigeschaltet
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, Alice sich online anmeldet und die Antwort des Lizenzservers `offline_login: true` enthält
- **THEN** wird Alice wie bisher im Passwortspeicher abgelegt
