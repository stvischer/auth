# Spec Delta

## MODIFIED Requirements

### Requirement: Framework-neutral core with adapters
Die Server-Integration MUSS (SHALL) einen framework-neutralen Kern bereitstellen (`verifyRequest`, den Back-Channel-Handler, die Funktion zum Anhängen des WebSockets, die Anmelde- und Token-Endpunkte, die Offline-Endpunkte) und dazu schlanke Adapter für Express, Fastify, Koa und Fetch-API-Handler unter Node, wie in `framework-drivers` festgelegt. Die Adapter DÜRFEN NICHT (SHALL NOT) eigene Auth-Logik enthalten: Jede Prüfung und jede Antwort kommt aus dem Kern.

#### Scenario: Plain Node http server
- **WHEN** ein Kunde das Node-Modul `http` ohne Framework verwendet
- **THEN** lassen sich die Kernfunktionen direkt verwenden, um Routen zu schützen und die Auth-Endpunkte einzuhängen

#### Scenario: Framework-Server
- **WHEN** ein Kunde eines der unterstützten Frameworks verwendet
- **THEN** hängt der passende Adapter die Auth-Endpunkte ein, schützt Routen und hängt den WebSocket an, mit denselben Ergebnissen wie beim Kern mit reinem `http`
