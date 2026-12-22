# license-server-storage Specification

## Purpose

Legt fest, auf welchen Datenbanken der Lizenzserver läuft, wie er die Datenbank aus seiner Konfiguration auswählt und dass sein Verhalten von der gewählten Datenbank nicht abhängt.

## Requirements

### Requirement: Unterstützte Datenbanken
Der Lizenzserver MUSS (SHALL) mit MariaDB 11.4 oder neuer, MySQL 8.4 oder neuer, PostgreSQL 15 oder neuer und SQLite über das eingebaute `node:sqlite` von Node.js laufen. Welche Datenbank er verwendet, MUSS (SHALL) allein aus dem Schema der Datenbank-URL (`databaseUrl` bzw. `DATABASE_URL`) folgen: `mariadb:`, `mysql:`, `postgres:`, `postgresql:` oder `sqlite:`.

#### Scenario: PostgreSQL-URL
- **WHEN** der Lizenzserver mit `DATABASE_URL=postgres://license:pw@db:5432/license` gestartet wird
- **THEN** verbindet er sich mit PostgreSQL, wendet die Migrationen an und bedient Anmeldungen

#### Scenario: SQLite-Datei
- **WHEN** der Lizenzserver mit `DATABASE_URL=sqlite:/var/lib/license/license.db` gestartet wird und die Datei fehlt
- **THEN** legt er die Datei an, wendet die Migrationen an und bedient Anmeldungen

#### Scenario: Unbekanntes Schema
- **WHEN** die Datenbank-URL mit `mongodb://` beginnt
- **THEN** startet der Lizenzserver nicht, und die Fehlermeldung nennt die unterstützten Schemata

### Requirement: MariaDB und MySQL werden am Server erkannt
Bei den Schemata `mariadb:` und `mysql:` MUSS (SHALL) der Lizenzserver anhand der Serverversion erkennen, ob MariaDB oder MySQL antwortet, und dessen SQL-Dialekt verwenden. Das Schema der URL DARF NICHT (SHALL NOT) diese Erkennung übersteuern.

#### Scenario: MariaDB hinter einer mysql-URL
- **WHEN** eine bestehende Installation `mysql://…` gegen MariaDB 11.4 verwendet
- **THEN** läuft der Lizenzserver unverändert weiter

#### Scenario: Echtes MySQL
- **WHEN** die URL `mysql://…` auf einen MySQL-8.4-Server zeigt
- **THEN** verwendet der Lizenzserver SQL, das MySQL 8.4 ohne Warnungen über veraltete Syntax ausführt

### Requirement: Zu alte Datenbankversion
Der Lizenzserver MUSS (SHALL) beim Start die Version des Datenbankservers prüfen. Liegt sie unter der Mindestversion des Dialekts, MUSS (SHALL) der Start mit einer Meldung abbrechen, die gefundene und geforderte Version nennt, bevor eine Migration läuft.

#### Scenario: PostgreSQL 13
- **WHEN** die URL auf einen PostgreSQL-13-Server zeigt
- **THEN** bricht der Start ab, die Meldung nennt 13 und 15, und die Datenbank bleibt unverändert

### Requirement: Datenbank-Client nur bei Bedarf geladen
Der Client für PostgreSQL MUSS (SHALL) eine optionale Abhängigkeit des Pakets sein. Der Lizenzserver DARF ihn NICHT (SHALL NOT) laden, solange die URL nicht PostgreSQL wählt. Fehlt er dann, MUSS (SHALL) der Start mit einer Meldung abbrechen, die das zu installierende Paket nennt. Installation und Import des Pakets DÜRFEN NICHT (SHALL NOT) ihn verlangen.

#### Scenario: MariaDB ohne PostgreSQL-Client
- **WHEN** das Paket ohne den PostgreSQL-Client installiert ist und die URL MariaDB wählt
- **THEN** startet der Lizenzserver normal

#### Scenario: PostgreSQL ohne Client
- **WHEN** das Paket ohne den PostgreSQL-Client installiert ist und die URL `postgres://` lautet
- **THEN** bricht der Start ab, und die Meldung nennt das fehlende Paket

### Requirement: Migrationen für jede Datenbank
Jede Schemaversion MUSS (SHALL) für jede unterstützte Datenbank vorliegen, mit derselben Versionsnummer und demselben Namen. Die Migrationen MÜSSEN (SHALL) eine leere Datenbank jedes Dialekts auf den aktuellen Stand bringen. Gleichzeitig startende Instanzen DÜRFEN NICHT (SHALL NOT) eine Migration doppelt anwenden.

#### Scenario: Leere Datenbank
- **WHEN** der Lizenzserver gegen eine leere Datenbank eines beliebigen unterstützten Dialekts startet
- **THEN** sind danach alle Schemaversionen in derselben Reihenfolge wie bei MariaDB als angewendet vermerkt

#### Scenario: Bestehende MariaDB-Datenbank
- **WHEN** der Lizenzserver nach dem Update gegen eine MariaDB-Datenbank startet, die schon alle bisherigen Migrationen hat
- **THEN** wendet er keine Migration an, und alle Daten bleiben erhalten

#### Scenario: Zwei Instanzen starten gleichzeitig
- **WHEN** zwei Instanzen gleichzeitig gegen dieselbe leere MariaDB-, MySQL- oder PostgreSQL-Datenbank starten
- **THEN** wird jede Migration genau einmal angewendet, und beide Instanzen starten

### Requirement: Gleiches Verhalten unter jeder Datenbank
Bei gleichen Anfragen und gleichem Zustand MUSS (SHALL) der Lizenzserver unter jeder unterstützten Datenbank dieselben Antworten liefern, dieselben Sitzungen anlegen und widerrufen und dieselben Ereignisse und Back-Channel-Zustellungen erzeugen. Zeitstempel MÜSSEN (SHALL) unabhängig von der Zeitzone des Datenbankservers und des Hosts als UTC gespeichert und gelesen werden.

#### Scenario: Gemeinsame Testsuite
- **WHEN** die Testsuite des Lizenzservers gegen MariaDB, MySQL, PostgreSQL und SQLite läuft
- **THEN** besteht sie gegen jede Datenbank ohne datenbankspezifische Ausnahmen

#### Scenario: Datenbankserver in anderer Zeitzone
- **WHEN** der Datenbankserver in der Zeitzone `Europe/Berlin` läuft und eine Lizenz mit `expiresAt` 2027-01-01T00:00:00Z gespeichert wird
- **THEN** liest der Lizenzserver genau diesen Zeitpunkt zurück und lehnt Anmeldungen ab diesem Zeitpunkt ab

### Requirement: SQLite nur für eine Instanz
Mit SQLite MUSS (SHALL) der Lizenzserver als einzelne Instanz korrekt arbeiten, auch bei gleichzeitigen Anfragen innerhalb dieser Instanz. Der Betrieb mehrerer Instanzen auf derselben SQLite-Datei wird nicht unterstützt, und die Dokumentation MUSS (SHALL) das sagen. Mehrere Instanzen MÜSSEN (SHALL) mit MariaDB, MySQL und PostgreSQL möglich sein.

#### Scenario: Gleichzeitige Anmeldungen auf SQLite
- **WHEN** auf einem Lizenzserver mit SQLite zwei Anmeldungen für dasselbe Konto gleichzeitig abgeschlossen werden
- **THEN** bleibt genau eine Sitzung aktiv, und die andere ist mit `superseded` widerrufen

#### Scenario: Zwei Outbox-Worker auf PostgreSQL
- **WHEN** zwei Instanzen des Lizenzservers auf derselben PostgreSQL-Datenbank laufen und ein Widerruf in die Outbox geschrieben wird
- **THEN** wird die Back-Channel-Zustellung genau einmal ausgeführt
