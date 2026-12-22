# Spec Delta

## ADDED Requirements

### Requirement: Wirksamer Schalter für Offline-Anmeldungen
Offline-Anmeldungen MÜSSEN (SHALL) nur wirksam eingeschaltet sein, wenn die Option `offlineLogin` des Kunden-Servers an ist und der zentrale Schalter des Kunden beim Lizenzserver nicht aus ist. Nur dann gilt ein Kunde im Sinne der Anforderung „Offline login“ als für Offline-Anmeldungen eingeschaltet. `/auth/status` MUSS (SHALL) den zentralen Schalter und den wirksamen Zustand getrennt melden.

#### Scenario: Lokal an, zentral aus
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, die gültige Lease `offline_login: false` enthält und ein Benutzer sich während eines Ausfalls anmelden will
- **THEN** scheitert die Anmeldung mit `central_login_unavailable`, und bestehende Sitzungen laufen über die Offline-Fortsetzung weiter

#### Scenario: Beide an
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, die gültige Lease `offline_login: true` enthält und ein gespeicherter Benutzer sich während eines Ausfalls mit korrekten Zugangsdaten anmeldet
- **THEN** erhält er ein Offline-Access-Token

#### Scenario: Status zeigt beide Schalter
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat und der zentrale Schalter aus ist
- **THEN** meldet `/auth/status` den zentralen Schalter als aus und Offline-Anmeldungen als nicht wirksam

### Requirement: Quellen des zentralen Schalters
Den zentralen Schalter MUSS (SHALL) der Kunden-Server aus dem jeweils neuesten dieser Signale übernehmen: dem Claim `offline_login` einer gültigen Lease, dem Feld `offline_login` der Antwort einer weitergeleiteten Anmeldung, und einer Ablehnung des Account-Syncs mit `403 offline_login_disabled`, die als aus zählt. Ohne jedes Signal MUSS (SHALL) er den Schalter als unbekannt behandeln und nur seiner Option folgen. Der Schalter MUSS (SHALL) einen Neustart überdauern.

#### Scenario: Lease ohne den Claim
- **WHEN** die gültige Lease keinen Claim `offline_login` enthält, etwa von einem älteren Lizenzserver, und der Account-Sync mit `403 offline_login_disabled` abgelehnt wird
- **THEN** behandelt der Kunden-Server den zentralen Schalter als aus

#### Scenario: Neustart während eines Ausfalls
- **WHEN** der zentrale Schalter zuletzt als aus bekannt war und der Kunden-Server während eines Ausfalls neu startet
- **THEN** bleiben Offline-Anmeldungen nicht wirksam

#### Scenario: Zentral wieder eingeschaltet
- **WHEN** der zentrale Schalter von aus auf an wechselt und sich ein Benutzer danach online anmeldet
- **THEN** wird der Benutzer wieder gespeichert und kann sich bei einem späteren Ausfall offline anmelden

### Requirement: Zentrales Ausschalten leert den Passwortspeicher
Erfährt der Kunden-Server, dass der zentrale Schalter aus ist, während seine Option `offlineLogin` an ist, MUSS (SHALL) er alle gespeicherten Passwort-Hashes löschen und den Widerspruch einmal im Log melden. Das MUSS (SHALL) spätestens beim nächsten Lease-Abruf oder Account-Sync nach dem Umschalten geschehen.

#### Scenario: Zentral ausgeschaltet im laufenden Betrieb
- **WHEN** Offline-Anmeldungen wirksam eingeschaltet sind, Benutzer gespeichert sind und der Kunde beim Lizenzserver auf `offlineLogin` aus gestellt wird
- **THEN** ist der Passwortspeicher nach dem nächsten Lease-Abruf leer, und der Widerspruch steht genau einmal im Log

#### Scenario: Gespeicherter Benutzer nach dem Ausschalten
- **WHEN** der Passwortspeicher wegen des zentralen Schalters geleert wurde und ein früher gespeicherter Benutzer sich während eines Ausfalls anmelden will
- **THEN** scheitert die Anmeldung mit `central_login_unavailable`
