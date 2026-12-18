# Merge-Warteschlange und Migrationen (autoMerge)

Seit 18.12.2026 merged der Runner abgenommene PRs selbst und führt ihre Migrationen gegen TEST aus. Code: `runner/merge.ts`, Tests in `runner/main.test.ts` (`node --test runner/main.test.ts` im Job-Image).

Dieser Fork (viacero) übernimmt den Stand aus `helloElevengreen/software-factory` und ergänzt nummerierte Supabase-Migrationen (`migrationStyle: "numbered"`), siehe unten.

## Ablauf je Durchlauf

1. **Abgleich:** Migrationen von main ab Nummer `trackedFrom`, die TEST noch fehlen, werden in Reihenfolge ausgeführt (auch nach einem Merge von Hand). Gibt es eine Lücke, hält die Warteschlange an.
2. **Kandidaten:** zuerst offene Migrations-PRs `factory/<n>-migration`, dann Issues im Status Review (ohne offenen Änderungswunsch, ohne „Abnahme nicht bestanden“, PR kein Entwurf, ohne Label `kein-automerge`).
3. **Einstufung** je Head-Commit:
   - **frei:** keine kritischen Stellen, oder Regeln und Rechte nur auf Tabellen und Funktionen, die dieselbe Migration neu anlegt.
   - **Graubereich → KI-Sicherheitsreview:** `SECURITY DEFINER`, `GRANT`/`REVOKE` auf bestehende Objekte, `UPDATE` bestehender Daten, Lösch-Logik in Funktionen, Schemas `auth`/`storage`, Code mit Zugriffslogik oder Service-Role. Urteil „sicher“ → Merge, sonst an Menschen.
   - **Mensch:** `DELETE`, `TRUNCATE`, `DROP TABLE/COLUMN/SCHEMA`, Policies auf bestehenden Tabellen, RLS aus, Owner-Wechsel, geänderte alte Migrationen, `.factory/`, `.github/`, `AGENTS.md`, `CLAUDE.md`, `drizzle.config.ts`.
4. **Freigabe** (nur Stufe Mensch oder Review „menschen“): Approve im PR oder Kommentar `/freigabe` im PR, von einer Person aus `autoMerge.approvers` (Standard: `allowedUsers`). Eine reicht. Gilt für den freigegebenen Stand: Kommen danach Commits, bleibt die Freigabe gültig, solange der Inhalt des PRs gleich ist (Fingerabdruck des Diffs gegen main ohne `features/INDEX.md`, Journal, Snapshots und Migrationsnummern). Sonst braucht es eine neue.
5. **Merge** (höchstens einer pro Durchlauf, braucht einen freien Agent-Platz): frischer Klon, main einholen, Migrationen auf die nächste freie Nummer (SQL, Snapshot, Journal), bei neuem main die Checks aus `.factory/setup.json` im Job-Image, Probelauf aller neuen Migrationen gegen TEST in einer Transaktion mit Rollback, Push, Squash-Merge, Migrationen ausführen, Gegenprobe in `drizzle.__drizzle_migrations`, Label `migriert`.
6. **Konflikt in `features/INDEX.md`** löst die Factory selbst: Stand von main, dazu die Zeilen, die der PR geändert oder angelegt hat (je ID).
7. **Fehler vor dem Merge** (anderer Konflikt, Checks, Probelauf) → Kommentar „Merge nicht möglich“, Issue zurück an die Entwicklung (`rework:merge`, höchstens `maxReworks` Mal, dann `failed`).
   **Fehler nach dem Merge** → Datei `/var/lib/software-factory/merge-paused`, Kommentar im Issue. Nach der Klärung von Hand: `rm /var/lib/software-factory/merge-paused`.

## Datenbankzugang (TEST, einmalig eingerichtet)

Nicht im Repo der App und nicht nach LIVE übertragen. Angelegt über den Lovable-Connector (Rolle `postgres`).

- Schema `factory_ops` (kein Zugriff für `public`) mit drei `SECURITY DEFINER`-Funktionen:
  - `apply_migration(tag, sql, hash, created_at)`: überspringt bekannte Hashes, prüft `sha256(sql) = hash`, führt aus, trägt in `drizzle.__drizzle_migrations` ein.
  - `applied()`: Hashes und Zeitpunkte aus `drizzle.__drizzle_migrations`.
  - `dry_run(sql)`: führt aus und rollt zurück, liefert `ok` oder die Fehlermeldung.
  - `run_sql(sql)`: nur lesend (`transaction_read_only`), für Diagnosen.
- Login-Rolle `factory_migrator` (`noinherit`, `connection limit 3`, `statement_timeout 120s`) darf nur diese Funktionen aufrufen, keine Tabelle direkt.
- Verbindung in `/etc/software-factory/testdb.env` (0600): `TEST_DB_URL=postgresql://factory_migrator:…@db.<ref>.supabase.co:5432/postgres?sslmode=require`. Direkt über IPv6.

## Konfiguration

```json
"autoMerge": { "enabled": true, "approvers": ["andreas86viacero", "maelcorboz"], "trackedFrom": 38 }
```

Ausschalten: `"enabled": false` (wird beim nächsten Durchlauf gelesen, kein Neustart nötig). Einzelnen PR ausnehmen: Label `kein-automerge`.

## Nummerierte Supabase-Migrationen (`migrationStyle: "numbered"`, viacero CCF-App)

- Migrationen liegen als `supabase/migrations/NNN_name.sql` ohne Journal und ohne Snapshots.
- **Abgleich** über den Namen: `factory_ops.applied()` liefert die Namen (ohne `.sql`) aus `public._ccf_migrations`. Fehlende Migrationen ab `trackedFrom` (Standard 1) laufen in Reihenfolge der Nummer.
- **Umnummerieren** beim Merge: neue Migrationen des PRs bekommen die Nummern hinter der höchsten auf main (Stellenzahl wie main, mindestens drei).
- **Fingerabdruck** ignoriert die Nummer im Dateinamen, Freigaben bleiben beim Umnummerieren gültig.
- **`humanPaths`**: zusätzliche Pfade, die immer eine Freigabe brauchen (viacero: `build/`, `deploy.py`, weil sie Live bedienen).
- **INDEX.md**: Schlüssel sind beliebige IDs der Form `ABC-123` (FEAT-, BUG-, CCF- …).

### Datenbankzugang viacero (TEST, selbst gehostetes Supabase, einmalig eingerichtet)

Direkter Zugang statt Lovable-Umweg, Skript `factory_ops.sql` (liegt im Doku-Ordner von viacero, nicht im App-Repo, nie nach LIVE):

- Schema `factory_ops` mit `applied()`, `apply_migration(tag, sql, hash, created_at)` und `dry_run(sql)`, alle `SECURITY DEFINER`, Eigentümer `postgres`. `apply_migration` prüft Name und `sha256(sql) = hash`, führt aus, trägt in `public._ccf_migrations` (Name mit `.sql`) und `factory_ops.migration_log` (Hash) ein.
- Login-Rolle `factory_migrator` (`noinherit`, `connection limit 3`, `statement_timeout 120s`), darf nur diese drei Funktionen aufrufen.
- Die Datenbank veröffentlicht keinen Port. `/etc/software-factory/testdb.env` (0600) enthält `TEST_DB_URL=postgresql://factory_migrator:…@supabase-db:5432/postgres?sslmode=disable` und `TEST_DB_CONTAINER=supabase-db`; der Runner ersetzt den Host bei jeder Verbindung durch die aktuelle IP des Containers (`docker inspect`). Agenten-Container erreichen das Supabase-Netz nicht und kennen das Passwort nicht.

```json
"autoMerge": { "enabled": true, "approvers": ["andreas86viacero"], "migrationStyle": "numbered", "migrationDir": "supabase/migrations", "trackedFrom": 1, "humanPaths": ["build/", "deploy.py"], "reviewContext": "eine Supabase/Postgres-Web-App für Treibhausgasbilanzen (Mandanten: Unternehmen mit Standorten, Rollen Berater, Unternehmens-Admin, Standort-Erfasser, Row Level Security)" }
```
