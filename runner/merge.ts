// Software Factory – Merge-Warteschlange und Migrationen
// Nach bestandener Abnahme merged der Runner die PRs einzeln: main einholen, Migrationen auf die nächste freie
// Nummer setzen, Checks erneut, Probelauf der Migrationen gegen TEST (mit Rollback), Squash-Merge, Migrationen
// gegen TEST ausführen und gegenprüfen. PRs, die Rechte, Sicherheitsregeln oder Daten löschen, warten auf die
// Freigabe eines Menschen. Bei einem Fehler nach dem Merge hält die Warteschlange an, bis ein Mensch sie freigibt.
//
// Datenbankzugang: Login-Rolle factory_migrator, die nur drei Funktionen im Schema factory_ops aufrufen darf
// (apply_migration, applied, dry_run). Verbindung aus autoMerge.dbEnv (Standard /etc/software-factory/testdb.env).
//
// Zwei Arten von Migrationen:
// - "drizzle" (Standard): drizzle/migrations/NNNN_name.sql mit meta/_journal.json und Snapshots, Buchführung über Hashes
// - "numbered": supabase/migrations/NNN_name.sql ohne Journal, Buchführung über den Namen (applied() liefert tag)

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

export type MigrationStyle = "drizzle" | "numbered";

export type AutoMergeConfig = {
  enabled: boolean;
  /** GitHub-Logins, die sensible PRs freigeben dürfen. Einer reicht. Standard: allowedUsers */
  approvers?: string[];
  /** Datei mit TEST_DB_URL (Rolle factory_migrator), optional TEST_DB_CONTAINER (Host der URL = IP dieses Containers) */
  dbEnv?: string;
  /** Ab dieser Migrationsnummer gleicht die Factory TEST mit main ab */
  trackedFrom?: number;
  /** Modell für den Sicherheitsreview im Graubereich */
  reviewModel?: string;
  migrationDir?: string;
  /** Art der Migrationen, Standard "drizzle" */
  migrationStyle?: MigrationStyle;
  /** Weitere Pfade (Präfix), deren Änderung immer eine Freigabe braucht, z. B. Live-Deploy-Skripte */
  humanPaths?: string[];
  /** Wo TEST Buch führt (nur für Meldungen) */
  ledger?: string;
  /** Satz über die App für den Sicherheitsreview (Mandanten, Rollen) */
  reviewContext?: string;
};

type Cfg = { dataDir: string; allowedUsers?: string[]; maxReworks: number; autoMerge?: AutoMergeConfig };
type Comment = { author: { login: string } | null; body: string; createdAt: string };
type Issue = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: Comment[] };

/** Was der Runner dem Modul mitgibt (vermeidet einen Import-Kreis mit main.ts und hält die Tests ohne GitHub). */
export type Ctx = {
  run: (cmd: string[], opts?: { input?: string; env?: Record<string, string>; timeoutMs?: number }) => Promise<string>;
  gh: (args: string[], input?: string) => Promise<string>;
  log: (event: string, data?: Record<string, unknown>) => void;
  comment: (repo: string, n: number, stage: string, text: string) => Promise<void>;
  setStage: (repo: string, issue: Issue, stage: string) => Promise<void>;
  syncBoard: (url: string, status: string) => Promise<void>;
  stageOf: (issue: Issue) => string | undefined;
  readJobFile: (path: string, maxBytes?: number) => string | null;
  imageFor: (repo: string) => Promise<string>;
  limits: string[];
  containerUid: number;
  factoryLogin: string;
  mark: string;
  /** Hat ein Mensch seit dem letzten Factory-Kommentar etwas geschrieben (Änderungswunsch)? Dann nicht mergen. */
  hasOpenRequest: (issue: Issue) => boolean;
};

const styleOf = (cfg: Cfg): MigrationStyle => cfg.autoMerge?.migrationStyle ?? "drizzle";
const migDirOf = (cfg: Cfg) => (cfg.autoMerge?.migrationDir ?? (styleOf(cfg) === "numbered" ? "supabase/migrations" : "drizzle/migrations")).replace(/\/$/, "");
const ledgerOf = (cfg: Cfg) => cfg.autoMerge?.ledger ?? (styleOf(cfg) === "numbered" ? "public._ccf_migrations" : "drizzle.__drizzle_migrations");
const MIG_FILE = /^(\d+)_[^/]+\.sql$/;
export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const pausedFile = (cfg: Cfg) => join(cfg.dataDir, "merge-paused");
const stateFile = (cfg: Cfg) => join(cfg.dataDir, "merge", "state.json");

// ---------- Einstufung: frei, Graubereich (KI-Sicherheitsreview) oder Mensch ----------

export type Level = "safe" | "gray" | "human";
export type PrFile = { filename: string; status: string; patch?: string };

/** SQL ohne Kommentare und Zeichenketten-Inhalte, klein geschrieben. */
export function stripSql(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, (m) => m.replace(/'[^']*'/g, "''")) // Funktionskörper behalten, Texte leeren
    .replace(/'(?:[^']|'')*'/g, "''")
    .toLowerCase();
}

const IDENT = `(?:"?([a-z_][\\w$]*)"?\\.)?"?([a-z_][\\w$]*)"?`;

/** Bewertet eine neue Migration. critical → Mensch, gray → KI-Sicherheitsreview.
 *  Funktionskörper ($$ … $$) sind Logik zur Laufzeit, keine Änderung beim Migrieren: Löschbefehle darin sind Graubereich. */
export function analyzeSql(sql: string): { critical: string[]; gray: string[] } {
  const all = stripSql(sql);
  const bodies = [...all.matchAll(/\$([a-z_]*)\$([\s\S]*?)\$\1\$/g)].map((m) => m[2]);
  const s = all.replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/g, " $$$$ ");
  const critical = new Set<string>();
  const gray = new Set<string>();
  const newTables = new Set<string>();
  const newFunctions = new Set<string>();
  for (const m of s.matchAll(new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?${IDENT}`, "g"))) newTables.add(`${m[1] ?? "public"}.${m[2]}`);
  for (const m of s.matchAll(new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+${IDENT}`, "g"))) newFunctions.add(`${m[1] ?? "public"}.${m[2]}`);
  const isNew = (schema: string | undefined, name: string) => newTables.has(`${schema ?? "public"}.${name}`);
  const isNewFn = (schema: string | undefined, name: string) => newFunctions.has(`${schema ?? "public"}.${name}`);
  const q = (schema: string | undefined, name: string) => `${schema ? schema + "." : ""}${name}`;

  if (/\bdrop\s+(table|schema|database|column)\b/.test(s)) critical.add("löscht Tabellen, Spalten oder Schemas (DROP)");
  if (/\btruncate\b/.test(s)) critical.add("leert Tabellen (TRUNCATE)");
  if (/\bdelete\s+from\b/.test(s)) critical.add("löscht Daten (DELETE)");
  if (/\balter\s+policy\b/.test(s)) critical.add("ändert eine bestehende Sicherheitsregel (ALTER POLICY)");
  if (/\b(disable|no\s+force)\s+row\s+level\s+security\b/.test(s)) critical.add("schaltet Zeilenschutz (RLS) ab");
  if (/\bowner\s+to\b/.test(s)) critical.add("ändert den Eigentümer eines Objekts");
  for (const m of s.matchAll(new RegExp(`\\b(create|drop)\\s+policy\\s+(?:if\\s+exists\\s+)?(?:"[^"]*"|[\\w$]+)\\s+on\\s+${IDENT}`, "g"))) {
    if (!isNew(m[2], m[3])) critical.add(`Sicherheitsregel auf bestehender Tabelle ${q(m[2], m[3])} (${m[1].toUpperCase()} POLICY)`);
  }

  if (/\bsecurity\s+definer\b/.test(s)) gray.add("Funktion mit erweiterten Rechten (SECURITY DEFINER)");
  if (/\bdrop\s+function\b/.test(s)) gray.add("entfernt eine Funktion (DROP FUNCTION)");
  if (/\bauth\.[a-z_]+/.test(s)) gray.add("berührt das Schema auth");
  if (/\bstorage\.[a-z_]+/.test(s)) gray.add("berührt das Schema storage");
  if (bodies.some((b) => /\b(delete\s+from|truncate|drop\s+(table|schema|column))\b/.test(b))) gray.add("Funktion mit Lösch-Logik zur Laufzeit");
  for (const m of s.matchAll(/\b(grant|revoke)\s+([\s\S]*?)\s+(to|from)\s+/g)) {
    const on = m[2].match(new RegExp(`\\bon\\s+(table\\s+|function\\s+|schema\\s+|sequence\\s+|all\\s+\\w+\\s+in\\s+schema\\s+)?${IDENT}`));
    const verb = m[1].toUpperCase();
    if (!on) { gray.add(`${verb} von Rollen`); continue; }
    const kind = (on[1] ?? "table ").trim();
    const own = (kind === "table" && isNew(on[2], on[3])) || (kind === "function" && isNewFn(on[2], on[3]));
    if (!own) gray.add(`${verb} auf bestehendes Objekt ${q(on[2], on[3])}`);
  }
  for (const m of s.matchAll(new RegExp(`alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${IDENT}\\s+enable\\s+row\\s+level\\s+security`, "g"))) {
    if (!isNew(m[1], m[2])) gray.add(`schaltet Zeilenschutz auf bestehender Tabelle ${m[2]} ein`);
  }
  for (const m of s.matchAll(new RegExp(`\\bupdate\\s+(?:only\\s+)?${IDENT}\\s+(?:as\\s+\\w+\\s+|\\w+\\s+)?set\\b`, "g"))) {
    if (!isNew(m[1], m[2])) gray.add(`ändert bestehende Daten (UPDATE ${m[2]})`);
  }
  return { critical: [...critical], gray: [...gray] };
}

const HUMAN_PATHS = /^(\.factory\/|\.github\/|AGENTS\.md$|CLAUDE\.md$|drizzle\.config\.ts$|supabase\/config\.toml$)/;
const GRAY_PATHS = /(^|\/)supabase\/functions\/|auth|polic|permission|rls|role|admin|security|service[-_]?role/i;
const GRAY_CODE = /service_role|SERVICE_ROLE_KEY|supabaseAdmin|auth\.admin|security\s+definer/i;

/** Einstufung eines PRs. `sqlByPath`: voller Inhalt der neuen Migrationen. `humanPaths`: weitere Präfixe, die immer eine Freigabe brauchen. */
export function classify(files: PrFile[], sqlByPath: Record<string, string>, migDir = "drizzle/migrations", humanPaths: string[] = []): { level: Level; reasons: string[] } {
  const human: string[] = [];
  const gray: string[] = [];
  for (const f of files) {
    if (humanPaths.some((p) => f.filename === p || f.filename.startsWith(p.endsWith("/") ? p : p + "/"))) {
      human.push(`ändert ${f.filename} (Live-Deploy oder Werkzeuge außerhalb der Factory)`);
      continue;
    }
    const inMig = f.filename.startsWith(migDir + "/");
    if (inMig && f.filename.endsWith(".sql")) {
      if (f.status !== "added") { human.push(`ändert oder entfernt die bestehende Migration ${f.filename}`); continue; }
      const a = analyzeSql(sqlByPath[f.filename] ?? "");
      human.push(...a.critical.map((r) => `${f.filename}: ${r}`));
      gray.push(...a.gray.map((r) => `${f.filename}: ${r}`));
      continue;
    }
    if (inMig) continue; // Journal und Snapshots
    if (HUMAN_PATHS.test(f.filename)) { human.push(`ändert ${f.filename} (Regeln oder Werkzeuge der Factory)`); continue; }
    const added = (f.patch ?? "").split("\n").filter((l) => l.startsWith("+")).join("\n");
    if (GRAY_PATHS.test(f.filename.replace(/_authenticated\//g, ""))) gray.push(`Code mit Zugriffslogik: ${f.filename}`);
    else if (GRAY_CODE.test(added)) gray.push(`Code mit erweiterten Rechten: ${f.filename}`);
  }
  if (human.length) return { level: "human", reasons: [...human, ...gray] };
  if (gray.length) return { level: "gray", reasons: gray };
  return { level: "safe", reasons: [] };
}

// ---------- Freigabe durch einen Menschen ----------

/** Hat eine berechtigte Person nach dem letzten Commit freigegeben (Approve im PR oder Kommentar /freigabe)? */
export function approvedBy(
  approvers: string[], factoryLogin: string, lastCommitAt: string,
  reviews: { author: { login: string } | null; state: string; submittedAt: string }[], comments: Comment[],
): string | null {
  const ok = (login?: string) => !!login && login.toLowerCase() !== factoryLogin.toLowerCase() && approvers.some((a) => a.toLowerCase() === login.toLowerCase());
  const after = (t: string) => Date.parse(t) >= Date.parse(lastCommitAt);
  const r = reviews.find((r) => r.state === "APPROVED" && ok(r.author?.login) && after(r.submittedAt));
  if (r) return r.author!.login;
  const c = comments.find((c) => /^\/freigabe\b/i.test(c.body.trim()) && ok(c.author?.login) && after(c.createdAt));
  return c ? c.author!.login : null;
}

/** Jüngste Freigabe einer berechtigten Person, egal ob vor oder nach dem letzten Commit. */
export function latestApproval(
  approvers: string[], factoryLogin: string,
  reviews: { author: { login: string } | null; state: string; submittedAt: string }[], comments: Comment[],
): { login: string; at: string } | null {
  const ok = (login?: string) => !!login && login.toLowerCase() !== factoryLogin.toLowerCase() && approvers.some((a) => a.toLowerCase() === login.toLowerCase());
  const all = [
    ...reviews.filter((r) => r.state === "APPROVED" && ok(r.author?.login)).map((r) => ({ login: r.author!.login, at: r.submittedAt })),
    ...comments.filter((c) => /^\/freigabe\b/i.test(c.body.trim()) && ok(c.author?.login)).map((c) => ({ login: c.author!.login, at: c.createdAt })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return all.at(-1) ?? null;
}

/**
 * Fingerabdruck des Inhalts eines PRs (Diff gegen main). Unberücksichtigt bleibt, was beim Einholen von main
 * ohnehin neu entsteht: features/INDEX.md, Journal und Snapshots der Migrationen, die Nummer im Migrationsnamen,
 * Zeilennummern und Kontextzeilen. Gleicher Fingerabdruck = gleicher Inhalt, eine Freigabe bleibt gültig.
 */
export function prFingerprint(diff: string, migDir = "drizzle/migrations"): string {
  const files: string[][] = [];
  let cur: string[] | null = null;
  for (const line of diff.split("\n")) {
    const m = line.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (m) {
      const path = m[2];
      const skip = path === INDEX_PATH || path.startsWith(`${migDir}/meta/`);
      cur = skip ? null : [`F ${path.startsWith(migDir + "/") ? path.replace(/\/\d+_/, "/") : path}`];
      if (cur) files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^(\+\+\+|---) /.test(line)) continue;
    if (line.startsWith("+") || line.startsWith("-")) cur.push(line);
  }
  return sha256(files.map((f) => f.join("\n")).sort().join("\n\n"));
}

// ---------- features/INDEX.md ----------

export const INDEX_PATH = "features/INDEX.md";
const indexKey = (l: string) => l.match(/^\|\s*([A-Z]{2,}-\d+)\s*\|/)?.[1] ?? null;

/**
 * Löst einen Konflikt in features/INDEX.md: Der Stand von main gilt, die Zeilen, die der PR geändert oder neu
 * angelegt hat, werden je ID übernommen (ersetzt oder nach der letzten Zeile gleichen Typs eingefügt).
 */
export function mergeIndex(base: string, ours: string, theirs: string): string {
  const baseLines = new Set(base.split("\n"));
  const out = theirs.split("\n");
  for (const line of ours.split("\n")) {
    const key = indexKey(line);
    if (!key || baseLines.has(line)) continue;
    const at = out.findIndex((l) => indexKey(l) === key);
    if (at >= 0) { out[at] = line; continue; }
    const type = key.split("-")[0] + "-";
    let sameType = -1, anyRow = -1;
    out.forEach((l, i) => { const k = indexKey(l); if (k) { anyRow = i; if (k.startsWith(type)) sameType = i; } });
    const pos = sameType >= 0 ? sameType : anyRow;
    if (pos >= 0) out.splice(pos + 1, 0, line); else out.push(line);
  }
  return out.join("\n");
}

// ---------- Migrationen umnummerieren ----------

export type JournalEntry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
export type Journal = { entries: JournalEntry[]; [k: string]: unknown };
export type PrMigration = { tag: string; sql: string; snapshot: string | null };

/** Setzt die neuen Migrationen eines PRs hinter die letzte Migration von main. */
export function renumber(main: Journal, pr: Journal | null, migs: PrMigration[]) {
  const journal: Journal = JSON.parse(JSON.stringify(main));
  let next = Math.max(-1, ...main.entries.map((e) => e.idx)) + 1;
  let when = Math.max(0, ...main.entries.map((e) => e.when));
  const out: { from: string; tag: string; sql: string; snapshot: string | null; when: number }[] = [];
  for (const m of [...migs].sort((a, b) => a.tag.localeCompare(b.tag))) {
    const tag = `${String(next).padStart(4, "0")}_${m.tag.replace(/^\d+_/, "")}`;
    const pe = pr?.entries.find((e) => e.tag === m.tag);
    when = Math.max(when + 10_000, pe?.when ?? 0);
    journal.entries.push({ idx: next, version: pe?.version ?? main.entries.at(-1)?.version ?? "7", when, tag, breakpoints: pe?.breakpoints ?? true });
    out.push({ from: m.tag, tag, sql: m.sql, snapshot: m.snapshot, when });
    next++;
  }
  return { journal, migrations: out, changed: out.some((o) => o.from !== o.tag) };
}

/** Nummerierte Migrationen ohne Journal (supabase/migrations/NNN_name.sql): neue Migrationen des PRs hinter die
 *  höchste Nummer von main setzen. Stellenzahl wie auf main (mindestens 3). */
export function renumberNumbered(mainTags: string[], migs: { tag: string; sql: string }[]) {
  const nums = mainTags.map((t) => Number(t.match(/^\d+/)?.[0] ?? -1));
  const width = Math.max(3, ...mainTags.map((t) => t.match(/^\d+/)?.[0].length ?? 0));
  let next = Math.max(0, ...nums) + 1;
  const out: { from: string; tag: string; sql: string; snapshot: null; when: number }[] = [];
  for (const m of [...migs].sort((a, b) => Number(a.tag.match(/^\d+/)![0]) - Number(b.tag.match(/^\d+/)![0]) || a.tag.localeCompare(b.tag))) {
    out.push({ from: m.tag, tag: `${String(next).padStart(width, "0")}_${m.tag.replace(/^\d+_/, "")}`, sql: m.sql, snapshot: null, when: 0 });
    next++;
  }
  return { migrations: out, changed: out.some((o) => o.from !== o.tag) };
}

// ---------- Zustand ----------

type PrState = { sha: string; level: Level; reasons: string[]; verdict?: "sicher" | "menschen"; why?: string; asked?: boolean; retryAt?: number };
function loadState(cfg: Cfg): Record<string, PrState> {
  try { return JSON.parse(readFileSync(stateFile(cfg), "utf8")); } catch { return {}; }
}
function saveState(cfg: Cfg, s: Record<string, PrState>) {
  mkdirSync(dirname(stateFile(cfg)), { recursive: true });
  writeFileSync(stateFile(cfg), JSON.stringify(s, null, 2));
}
export function pausedReason(cfg: Cfg): string | null {
  try { return JSON.parse(readFileSync(pausedFile(cfg), "utf8")).reason ?? "angehalten"; } catch { return existsSync(pausedFile(cfg)) ? "angehalten" : null; }
}
function pause(ctx: Ctx, cfg: Cfg, repo: string, reason: string) {
  writeFileSync(pausedFile(cfg), JSON.stringify({ at: new Date().toISOString(), repo, reason }, null, 2));
  ctx.log("merge:paused", { repo, reason });
}

// ---------- Datenbank (TEST) ----------

async function withDb<T>(cfg: Cfg, fn: (sql: any) => Promise<T>): Promise<T> {
  const env = readFileSync(cfg.autoMerge?.dbEnv ?? "/etc/software-factory/testdb.env", "utf8");
  let url = env.match(/^TEST_DB_URL=(.*)$/m)?.[1]?.trim();
  if (!url) throw new Error("TEST_DB_URL fehlt");
  // Datenbank im Docker-Netz ohne veröffentlichten Port: Host der URL durch die aktuelle IP des Containers ersetzen
  const container = env.match(/^TEST_DB_CONTAINER=(.*)$/m)?.[1]?.trim();
  if (container) {
    const p = Bun.spawnSync(["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", container]);
    const ip = p.stdout.toString().trim().split(/\s+/)[0];
    if (p.exitCode !== 0 || !ip) throw new Error(`Container ${container} nicht gefunden`);
    url = withHost(url, ip);
  }
  const { SQL } = await import("bun");
  const sql = new SQL(url, { max: 1, idleTimeout: 5, connectionTimeout: 15 }); // Rolle factory_migrator hat ein Verbindungslimit von 3
  try { return await fn(sql); } finally { await sql.close(); }
}
/** Ersetzt den Host einer Postgres-URL (Zugangsdaten und Rest bleiben). */
export function withHost(url: string, host: string): string {
  return url.replace(/^(postgres(?:ql)?:\/\/(?:[^@/]*@)?)([^:/?]+)/, `$1${host}`);
}
/** Was TEST schon hat: Hashes (drizzle) oder Namen ohne .sql (numbered). */
const appliedKeys = (cfg: Cfg) => withDb(cfg, async (sql) => styleOf(cfg) === "numbered"
  ? new Set<string>((await sql`select tag from factory_ops.applied()`).map((r: any) => r.tag))
  : new Set<string>((await sql`select hash from factory_ops.applied()`).map((r: any) => r.hash)));

/** Nummerierte Migrationen auf main ab `from`, in Reihenfolge (Pfade direkt im Migrationsordner). */
export function numberedOnMain(paths: string[], migDir: string, from: number): { tag: string; num: number }[] {
  return paths
    .filter((p) => p.startsWith(migDir + "/") && MIG_FILE.test(p.slice(migDir.length + 1)))
    .map((p) => { const tag = p.slice(migDir.length + 1, -4); return { tag, num: Number(tag.match(/^\d+/)![0]) }; })
    .filter((m) => m.num >= from)
    .sort((a, b) => a.num - b.num || a.tag.localeCompare(b.tag));
}
const dryRun = (cfg: Cfg, text: string) => withDb(cfg, async (sql) => (await sql`select factory_ops.dry_run(${text}) as r`)[0].r as string);

// ---------- Migrationen von main gegen TEST abgleichen ----------

const lastSynced = new Map<string, string>(); // repo → main-SHA, der vollständig auf TEST ist
const blobCache = new Map<string, string>();
export const migrationsInSync = (repo: string) => lastSynced.has(repo);

/** Führt Migrationen von main aus, die TEST noch fehlen (in Reihenfolge), und prüft gegen. */
export async function syncMigrations(ctx: Ctx, cfg: Cfg, repo: string): Promise<{ ok: boolean; applied: string[]; error?: string }> {
  if (pausedReason(cfg)) return { ok: false, applied: [], error: pausedReason(cfg)! };
  const migDir = migDirOf(cfg);
  const mainSha = (await ctx.gh(["api", `repos/${repo}/commits/main`, "--jq", ".sha"])).trim();
  if (lastSynced.get(repo) === mainSha) return { ok: true, applied: [] };
  lastSynced.delete(repo);
  const tree: { path: string; sha: string }[] = JSON.parse(await ctx.gh(["api", `repos/${repo}/git/trees/${mainSha}?recursive=1`, "--jq", "[.tree[] | {path, sha}]"]));
  const blob = async (path: string) => {
    const t = tree.find((x) => x.path === path);
    if (!t) throw new Error(`${path} fehlt auf main`);
    if (!blobCache.has(t.sha)) blobCache.set(t.sha, await ctx.gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/git/blobs/${t.sha}`]));
    return blobCache.get(t.sha)!;
  };
  const numbered = styleOf(cfg) === "numbered";
  const from = cfg.autoMerge?.trackedFrom ?? (numbered ? 1 : 38);
  const entries: { tag: string; when: number }[] = numbered
    ? numberedOnMain(tree.map((t) => t.path), migDir, from).map((m) => ({ tag: m.tag, when: 0 }))
    : (JSON.parse(await blob(`${migDir}/meta/_journal.json`)) as Journal).entries.filter((e) => e.idx >= from).sort((a, b) => a.idx - b.idx);
  const migs: { tag: string; when: number; sql: string; hash: string; key: string }[] = [];
  for (const e of entries) { const sql = await blob(`${migDir}/${e.tag}.sql`); const hash = sha256(sql); migs.push({ ...e, sql, hash, key: numbered ? e.tag : hash }); }
  const have = await appliedKeys(cfg);
  const missing = migs.filter((m) => !have.has(m.key));
  if (!missing.length) { lastSynced.set(repo, mainSha); return { ok: true, applied: [] }; }
  const first = migs.indexOf(missing[0]);
  if (migs.slice(first).some((m) => have.has(m.key))) {
    const error = `Lücke: ${missing.map((m) => m.tag).join(", ")} fehlen auf TEST, spätere Migrationen sind aber schon ausgeführt. Bitte von Hand prüfen.`;
    pause(ctx, cfg, repo, error);
    return { ok: false, applied: [], error };
  }
  const applied: string[] = [];
  for (const m of missing) {
    try {
      const r = await withDb(cfg, async (sql) => (await sql`select factory_ops.apply_migration(${m.tag}, ${m.sql}, ${m.hash}, ${String(m.when)}::bigint) as r`)[0].r);
      ctx.log("migration:applied", { repo, tag: m.tag, result: r });
      applied.push(m.tag);
    } catch (e) {
      const error = `Migration ${m.tag} ist auf TEST fehlgeschlagen: ${String((e as any)?.message ?? e).slice(0, 500)}`;
      pause(ctx, cfg, repo, error);
      return { ok: false, applied, error };
    }
  }
  const after = await appliedKeys(cfg);
  const still = missing.filter((m) => !after.has(m.key));
  if (still.length) {
    const error = `Gegenprobe fehlgeschlagen: ${still.map((m) => m.tag).join(", ")} nicht in ${ledgerOf(cfg)}.`;
    pause(ctx, cfg, repo, error);
    return { ok: false, applied, error };
  }
  lastSynced.set(repo, mainSha);
  return { ok: true, applied };
}

// ---------- KI-Sicherheitsreview (Graubereich) ----------

let modelCache: string | null = null;
/** Neuestes Modell der Familie über die Models API (keine fest eingetragene Versions-ID, siehe Playbook Regel 9). */
async function latestModel(key: string, prefix: string): Promise<string> {
  if (modelCache) return modelCache;
  const res = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(30_000) });
  const data: any = await res.json();
  const id = (data.data ?? []).map((m: any) => m.id).find((id: string) => id.startsWith(prefix));
  if (!id) throw new Error(`kein Modell mit ${prefix} gefunden`);
  return (modelCache = id);
}

const DEFAULT_REVIEW_CONTEXT = "eine Supabase/Postgres-Web-App (Mandanten, Rollen, Row Level Security)";

async function securityReview(cfg: Cfg, title: string, reasons: string[], files: PrFile[], sqlByPath: Record<string, string>): Promise<{ verdict: "sicher" | "menschen"; why: string }> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { verdict: "menschen", why: "Kein API-Schlüssel für den Sicherheitsreview, deshalb an Menschen." };
  let material = "";
  for (const [p, s] of Object.entries(sqlByPath)) material += `\n\n### Migration ${p}\n\`\`\`sql\n${s}\n\`\`\``;
  for (const f of files.filter((f) => !f.filename.endsWith(".sql") && f.patch)) material += `\n\n### Diff ${f.filename}\n\`\`\`diff\n${f.patch}\n\`\`\``;
  material = material.slice(0, 150_000);
  const system = [
    `Du bist Sicherheitsprüfer für ${cfg.autoMerge?.reviewContext ?? DEFAULT_REVIEW_CONTEXT}.`,
    "Ein automatischer Filter hat Stellen markiert, die Rechte oder Sicherheitsregeln berühren könnten. Entscheide, ob der PR ohne Menschen gemergt werden darf.",
    "\"sicher\" nur, wenn du sicher bist, dass er keine bestehenden Rechte erweitert, keine Mandantentrennung aufweicht, keine Daten löscht oder unkontrolliert ändert und SECURITY-DEFINER-Funktionen Eingaben und Aufrufer korrekt prüfen (z. B. auth.uid(), Zugehörigkeit zum Mandanten, fester search_path).",
    "Im Zweifel \"menschen\". Antworte nur mit JSON: {\"urteil\":\"sicher\"|\"menschen\",\"begruendung\":\"2-5 Sätze auf Deutsch\"}",
  ].join("\n");
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.autoMerge?.reviewModel ?? await latestModel(key, "claude-opus-"), max_tokens: 2000, system,
        messages: [{ role: "user", content: `PR: ${title}\n\nMarkiert:\n${reasons.map((r) => `- ${r}`).join("\n")}\n\nInhalt:${material}` }],
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const data: any = await res.json();
    if (!res.ok) return { verdict: "menschen", why: `Sicherheitsreview nicht erreichbar (${res.status}), deshalb an Menschen.` };
    const text = (data.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const j = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "{}");
    return { verdict: j.urteil === "sicher" ? "sicher" : "menschen", why: String(j.begruendung ?? "").slice(0, 1500) || "ohne Begründung" };
  } catch (e) {
    return { verdict: "menschen", why: `Sicherheitsreview fehlgeschlagen (${String(e).slice(0, 200)}), deshalb an Menschen.` };
  }
}

// ---------- Warteschlange ----------

const UNRESOLVED_TEXT = "Abnahme nicht bestanden, du entscheidest";

/** Merge-Rückgaben an die Entwicklung seit der letzten Freigabe der Prüfung. */
export function mergeReworks(issue: Issue, mark: string, factoryLogin: string): number {
  let n = 0;
  for (const c of issue.comments) {
    if (c.author?.login !== factoryLogin) continue;
    if (c.body.includes(`${mark}approved:`)) n = 0;
    else if (c.body.includes(`${mark}rework:merge`)) n++;
  }
  return n;
}

/** Ein Durchlauf: Migrationen abgleichen, dann höchstens einen PR mergen. `slots.free` > 0 nötig für den Merge. */
export async function mergeQueue(ctx: Ctx, cfg: Cfg, repo: string, issues: Issue[], slots: { free: number }) {
  if (!cfg.autoMerge?.enabled) return;
  const paused = pausedReason(cfg);
  if (paused) { ctx.log("merge:paused", { repo, reason: paused }); return; }
  const sync = await syncMigrations(ctx, cfg, repo);
  if (!sync.ok) return;

  const state = loadState(cfg);
  const approvers = cfg.autoMerge.approvers ?? cfg.allowedUsers ?? [];
  const migDir = migDirOf(cfg);
  const open = JSON.parse(await ctx.gh(["pr", "list", "-R", repo, "--state", "open", "--limit", "100",
    "--json", "number,url,title,headRefName,headRefOid,isDraft,labels"]));
  // Reihenfolge: zuerst eigene Migrations-PRs (factory/<n>-migration, sie machen TEST für den Bau bereit), dann abgenommene PRs
  const candidates: { issue: Issue; pr: any; migrationPr: boolean }[] = [];
  for (const pr of open) {
    const m = String(pr.headRefName).match(/^factory\/(\d+)-migration$/);
    const issue = m && issues.find((i) => i.number === Number(m[1]));
    if (issue && ctx.stageOf(issue) !== "done") candidates.push({ issue, pr, migrationPr: true });
  }
  for (const issue of issues.filter((i) => ctx.stageOf(i) === "review").sort((a, b) => a.number - b.number)) {
    const lastFactory = [...issue.comments].reverse().find((c) => c.author?.login === ctx.factoryLogin && c.body.includes(ctx.mark));
    if (lastFactory?.body.includes(UNRESOLVED_TEXT)) continue; // Abnahme nicht bestanden: Mensch entscheidet
    if (ctx.hasOpenRequest(issue)) continue; // Änderungswunsch offen: zuerst die Entwicklung
    const pr = open.find((p: any) => p.headRefName === `factory/${issue.number}`);
    if (pr) candidates.push({ issue, pr, migrationPr: false });
  }
  for (const { issue, pr, migrationPr } of candidates) {
    if (pr.isDraft || pr.labels.some((l: any) => l.name === "kein-automerge")) continue;

    const key = `${repo}#${pr.number}`;
    let st = state[key];
    if (!st || st.sha !== pr.headRefOid) {
      const files: PrFile[] = (await ctx.gh(["api", "--paginate", `repos/${repo}/pulls/${pr.number}/files`, "--jq", ".[] | {filename, status, patch} | @json"]))
        .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
      if (migrationPr && files.some((f) => !f.filename.startsWith(migDir + "/") && !/^(tests?|__tests__)\//.test(f.filename))) {
        ctx.log("merge:skip", { repo, pr: pr.number, reason: "Migrations-PR enthält mehr als Migrationen" });
        continue;
      }
      const sqlByPath: Record<string, string> = {};
      for (const f of files.filter((f) => f.filename.startsWith(migDir + "/") && f.filename.endsWith(".sql") && f.status === "added")) {
        sqlByPath[f.filename] = await ctx.gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${f.filename}?ref=${pr.headRefOid}`]);
      }
      const c = classify(files, sqlByPath, migDir, cfg.autoMerge.humanPaths ?? []);
      st = { sha: pr.headRefOid, level: c.level, reasons: c.reasons };
      if (c.level === "gray") Object.assign(st, await securityReview(cfg, pr.title, c.reasons, files, sqlByPath));
      state[key] = st;
      saveState(cfg, state);
      ctx.log("merge:classified", { repo, pr: pr.number, level: st.level, verdict: st.verdict ?? null });
    }

    const needsHuman = st.level === "human" || (st.level === "gray" && st.verdict !== "sicher");
    let approver: string | null = null;
    if (needsHuman) {
      const v = JSON.parse(await ctx.gh(["pr", "view", String(pr.number), "-R", repo, "--json", "reviews,comments,commits"]));
      const lastCommitAt = v.commits.at(-1)?.committedDate ?? "1970-01-01T00:00:00Z";
      approver = approvedBy(approvers, ctx.factoryLogin, lastCommitAt, v.reviews ?? [], v.comments ?? []);
      if (!approver) {
        // Freigabe vor dem letzten Commit: bleibt gültig, wenn sich am Inhalt des PRs nichts geändert hat (nur main eingeholt)
        const a = latestApproval(approvers, ctx.factoryLogin, v.reviews ?? [], v.comments ?? []);
        const approvedSha = a && (v.commits as { oid: string; committedDate: string }[]).filter((c) => Date.parse(c.committedDate) <= Date.parse(a.at)).at(-1)?.oid;
        if (a && approvedSha && approvedSha !== pr.headRefOid) {
          const diffOf = (sha: string) => ctx.gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${repo}/compare/main...${sha}`]);
          const same = await Promise.all([diffOf(approvedSha), diffOf(pr.headRefOid)])
            .then(([d1, d2]) => prFingerprint(d1, migDir) === prFingerprint(d2, migDir), () => false);
          if (same) { approver = a.login; ctx.log("merge:approval-kept", { repo, pr: pr.number, approver, approvedSha }); }
        }
      }
      if (!approver) {
        if (!st.asked) {
          const why = st.level === "gray" ? `\n\n**Sicherheitsreview (KI):** ${st.why}` : "";
          await ctx.gh(["pr", "comment", String(pr.number), "-R", repo, "--body-file", "-"],
            `${ctx.mark}freigabe -->\n### 🔐 Freigabe nötig vor dem automatischen Merge\n\nDieser PR berührt Rechte, Sicherheitsregeln oder löscht Daten:\n\n${st.reasons.map((r) => `- ${r}`).join("\n")}${why}\n\n` +
            `Eine Freigabe reicht (${approvers.map((a) => `@${a}`).join(" oder ")}): **Approve** im PR oder Kommentar \`/freigabe\` hier im PR. Danach merged die Factory und führt die Migrationen gegen TEST aus.\n\n_Ändert ein neuer Commit den Inhalt des PRs, braucht er eine neue Freigabe. Reines Einholen von main zählt nicht._`);
          st.asked = true;
          saveState(cfg, state);
        }
        continue;
      }
    }
    if (slots.free <= 0) { ctx.log("merge:waiting-slot", { repo, pr: pr.number }); return; }
    if (st.retryAt && st.retryAt > Date.now()) continue;
    const r = await mergeOne(ctx, cfg, repo, issue, pr, st, approver, migrationPr);
    if (r === "infra") { st.retryAt = Date.now() + 30 * 60_000; saveState(cfg, state); }
    return; // höchstens ein Merge pro Durchlauf
  }
}

async function rework(ctx: Ctx, cfg: Cfg, repo: string, issue: Issue, why: string) {
  if (mergeReworks(issue, ctx.mark, ctx.factoryLogin) >= cfg.maxReworks) {
    await ctx.setStage(repo, issue, "failed");
    await ctx.syncBoard(issue.url, "failed");
    await ctx.comment(repo, issue.number, "failed:build",
      `### ⚠️ Automatischer Merge mehrfach gescheitert\n\n${why}\n\n_Schreib einen Kommentar mit einem Hinweis, dann versucht die Factory es erneut._`);
    return;
  }
  await ctx.comment(repo, issue.number, "rework:merge",
    `### 🔁 Merge nicht möglich, zurück in die Entwicklung\n\n${why}\n\n_Hole main in den Branch (\`git fetch && git merge origin/main\`), behebe das und lass \`factory-verify\` laufen. Migrationsnummern setzt die Factory beim Merge selbst._`);
  await ctx.setStage(repo, issue, "working");
  await ctx.syncBoard(issue.url, "working");
  ctx.log("merge:rework", { repo, issue: issue.number, why: why.slice(0, 300) });
}

async function mergeOne(ctx: Ctx, cfg: Cfg, repo: string, issue: Issue, pr: { number: number; url: string; title: string; headRefOid: string; headRefName: string }, st: PrState, approver: string | null, migrationPr = false): Promise<"infra" | void> {
  const migDir = migDirOf(cfg);
  const journalPath = `${migDir}/meta/_journal.json`;
  const root = join(cfg.dataDir, "merge", repo.replace("/", "__"));
  const dir = join(root, "repo");
  const branch = pr.headRefName;
  const gitBase = ["git", "-c", "safe.directory=*", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
    "-c", `user.name=${ctx.factoryLogin}`, "-c", `user.email=${ctx.factoryLogin}@users.noreply.github.com`];
  const git = (args: string[], timeoutMs?: number) => ctx.run([...gitBase, "-C", dir, ...args], { timeoutMs });
  const ok = (args: string[]) => git(args).then(() => true, () => false);
  ctx.log("merge:start", { repo, pr: pr.number, level: st.level, approver });

  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  await ctx.run([...gitBase, "clone", "--quiet", `https://github.com/${repo}.git`, dir], { timeoutMs: 10 * 60_000 });
  await git(["checkout", "--quiet", branch]);
  if ((await git(["rev-parse", "HEAD"])).trim() !== pr.headRefOid) { ctx.log("merge:moved", { repo, pr: pr.number }); return; }

  // Neue Migrationen des PRs
  const status = (await git(["diff", "--name-status", "--no-renames", "origin/main...HEAD", "--", migDir])).trim().split("\n").filter(Boolean);
  const migPaths = status.filter((l) => l.startsWith("A\t")).map((l) => l.slice(2)).filter((p) => new RegExp(`^${migDir}/\\d+_[^/]+\\.sql$`).test(p));
  const prMigs: PrMigration[] = [];
  for (const p of migPaths) {
    const tag = p.slice(migDir.length + 1, -4);
    const snapPath = `${migDir}/meta/${tag.match(/^\d+/)![0]}_snapshot.json`;
    prMigs.push({ tag, sql: await git(["show", `HEAD:${p}`]), snapshot: await git(["show", `HEAD:${snapPath}`]).catch(() => null) });
  }
  const numbered = styleOf(cfg) === "numbered";
  const prSnapPaths = numbered ? [] : status.filter((l) => l.startsWith("A\t")).map((l) => l.slice(2)).filter((p) => p.startsWith(`${migDir}/meta/`) && p.endsWith("_snapshot.json"));
  const mainJournalText = numbered ? "" : await git(["show", `origin/main:${journalPath}`]);
  const mainJournal: Journal = numbered ? { entries: [] } : JSON.parse(mainJournalText);
  const prJournal: Journal | null = numbered ? null : await git(["show", `HEAD:${journalPath}`]).then((t) => JSON.parse(t), () => null);

  // main einholen
  const upToDate = await ok(["merge-base", "--is-ancestor", "origin/main", "HEAD"]);
  let merged = false;
  if (!upToDate) {
    await git(["merge", "--no-edit", "--no-commit", "origin/main"]).catch(() => {});
    const conflicts = (await git(["diff", "--name-only", "--diff-filter=U"])).trim().split("\n").filter(Boolean);
    if (conflicts.includes(INDEX_PATH)) {
      // Feature-Liste: Stand von main plus die Zeilen dieses PRs
      const stage = (n: number) => git(["show", `:${n}:${INDEX_PATH}`]).catch(() => "");
      writeFileSync(join(dir, INDEX_PATH), mergeIndex(await stage(1), await stage(2), await stage(3)));
      await git(["add", "--", INDEX_PATH]);
      ctx.log("merge:index-resolved", { repo, pr: pr.number });
    }
    const bad = conflicts.filter((f) => !f.startsWith(migDir + "/") && f !== INDEX_PATH);
    if (bad.length) {
      await git(["merge", "--abort"]).catch(() => {});
      return rework(ctx, cfg, repo, issue, `Merge-Konflikt mit main in: ${bad.map((f) => `\`${f}\``).join(", ")}.`);
    }
    merged = true;
  }

  // Migrationsnummern hinter main setzen
  const mainTags = numbered
    ? (await git(["ls-tree", "--name-only", "origin/main", `${migDir}/`])).split("\n").map((p) => p.trim().slice(migDir.length + 1))
        .filter((f) => MIG_FILE.test(f)).map((f) => f.slice(0, -4))
    : [];
  const ren = numbered ? renumberNumbered(mainTags, prMigs) : renumber(mainJournal, prJournal, prMigs);
  if (merged || ren.changed) {
    const inMain = async (p: string) => ok(["cat-file", "-e", `origin/main:${p}`]);
    for (const p of [...migPaths, ...prSnapPaths, ...(numbered ? [] : [journalPath])]) {
      if (await inMain(p)) await git(["checkout", "origin/main", "--", p]);
      else { await git(["rm", "-q", "-f", "--ignore-unmatch", "--", p]); rmSync(join(dir, p), { force: true }); }
    }
    for (const m of ren.migrations) {
      writeFileSync(join(dir, migDir, `${m.tag}.sql`), m.sql);
      if (m.snapshot) writeFileSync(join(dir, migDir, "meta", `${m.tag.match(/^\d+/)![0]}_snapshot.json`), m.snapshot);
    }
    if ("journal" in ren) writeFileSync(join(dir, journalPath), JSON.stringify(ren.journal, null, 2) + (mainJournalText.endsWith("\n") ? "\n" : ""));
    await git(["add", "-A", "--", migDir]);
    const left = (await git(["diff", "--name-only", "--diff-filter=U"])).trim();
    if (left) {
      await git(["merge", "--abort"]).catch(() => {});
      return rework(ctx, cfg, repo, issue, `Merge-Konflikt in Migrationsdateien, die der PR nicht neu anlegt: ${left.split("\n").map((f) => `\`${f}\``).join(", ")}.`);
    }
    const msg = merged ? `Merge main in ${branch}, Migrationen auf ${ren.migrations.map((m) => m.tag.match(/^\d+/)![0]).join(", ") || "-"}` : `Migrationen auf freie Nummern gesetzt: ${ren.migrations.map((m) => `${m.from} → ${m.tag}`).join(", ")}`;
    if (merged || (await git(["status", "--porcelain"])).trim()) await git(["commit", "-q", "--no-verify", "-m", msg]);
  }

  // Checks erneut, wenn main dazugekommen ist (im Job-Image, ohne Zugangsdaten)
  if (merged) {
    const setup = JSON.parse(readFileSync(join(dir, ".factory/setup.json"), "utf8"));
    rmSync(join(root, "verify.json"), { force: true });
    await ctx.run(["chown", "-R", `${ctx.containerUid}:${ctx.containerUid}`, root]);
    const name = "sf-merge-check";
    await ctx.run(["docker", "rm", "-f", name]).catch(() => {});
    // Vorschauen anhalten, damit der Build den Speicher hat; syncPreviews startet sie im nächsten Durchlauf neu
    const previews = (await ctx.run(["docker", "ps", "-q", "--filter", "label=sf.preview=1"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
    if (previews.length) { await ctx.run(["docker", "stop", ...previews]).catch(() => {}); ctx.log("merge:previews-stopped", { repo, count: previews.length }); }
    const out = await ctx.run(["docker", "run", "--rm", "--name", name, ...ctx.limits, "-v", `${root}:/work`, "--entrypoint", "bash",
      await ctx.imageFor(repo), "-lc", `cd /work/repo && ${setup.install ?? "true"} && factory-verify`], { timeoutMs: 40 * 60_000 })
      .catch((e) => { ctx.run(["docker", "rm", "-f", name]).catch(() => {}); return `FEHLER ${String(e)}`; });
    let verify: any = null;
    try { verify = JSON.parse(ctx.readJobFile(join(root, "verify.json"), 200_000) ?? ""); } catch {}
    const head = (await git(["rev-parse", "HEAD"])).trim();
    const killed = /SIGKILL|Forced quit|exit(?:ed)? (?:with )?(?:code )?137|out of memory/i.test(out + JSON.stringify(verify?.results ?? []));
    if (killed || (!verify && out.startsWith("FEHLER"))) {
      // Server-Problem (Speicher, Zeitlimit, Docker), kein Fehler im PR: nicht an die Entwicklung zurückgeben, später erneut
      ctx.log("merge:infra", { repo, pr: pr.number, tail: out.slice(-400) });
      return "infra";
    }
    if (!verify || verify.ok !== true || verify.sha !== head) {
      const failed = (verify?.results ?? []).filter((r: any) => r.exit !== 0).map((r: any) => `**${r.name}** (\`${r.cmd}\`):\n\`\`\`\n${String(r.tail).replace(/```/g, "'''").slice(-1500)}\n\`\`\``).join("\n\n");
      return rework(ctx, cfg, repo, issue, `Nach dem Einholen von main sind die Checks nicht grün.\n\n${failed || "```\n" + out.slice(-1500).replace(/```/g, "'''") + "\n```"}`);
    }
  }

  // Probelauf der Migrationen gegen TEST (alles in einer Transaktion, danach Rollback)
  if (ren.migrations.length) {
    const r = await dryRun(cfg, ren.migrations.map((m) => m.sql).join(";\n"));
    if (r !== "ok") return rework(ctx, cfg, repo, issue, `Probelauf der Migrationen ${ren.migrations.map((m) => `\`${m.tag}\``).join(", ")} gegen TEST gescheitert:\n\n\`\`\`\n${r.slice(0, 1500)}\n\`\`\``);
  }

  // Push und Squash-Merge
  const head = (await git(["rev-parse", "HEAD"])).trim();
  if (head !== pr.headRefOid) await git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], 5 * 60_000);
  let mergedOk = false;
  let lastErr = "";
  for (let i = 0; i < 6 && !mergedOk; i++) {
    if (i) await Bun.sleep(10_000);
    try { await ctx.gh(["pr", "merge", String(pr.number), "-R", repo, "--squash", "--match-head-commit", head]); mergedOk = true; }
    catch (e) { lastErr = String(e); }
  }
  if (!mergedOk) { ctx.log("merge:error", { repo, pr: pr.number, error: lastErr.slice(0, 500) }); return; }
  ctx.log("merge:merged", { repo, pr: pr.number, migrations: ren.migrations.map((m) => m.tag) });

  // Migrationen gegen TEST ausführen und gegenprüfen
  const sync = await syncMigrations(ctx, cfg, repo);
  const how = st.level === "safe" ? "ohne Rechte- oder Löschänderungen" : st.level === "gray" && st.verdict === "sicher" ? `Sicherheitsreview (KI): sicher. ${st.why ?? ""}` : `freigegeben von @${approver}`;
  let text = `### 🚀 Automatisch gemergt: ${pr.url}\n\n- Einstufung: ${how}\n`;
  if (ren.migrations.length) text += `- Migrationen: ${ren.migrations.map((m) => (m.from !== m.tag ? `\`${m.tag}\` (war \`${m.from}\`)` : `\`${m.tag}\``)).join(", ")}\n`;
  if (sync.ok) {
    if (ren.migrations.length && !migrationPr) {
      await ctx.gh(["issue", "edit", String(issue.number), "-R", repo, "--add-label", "migriert"]).catch(() => {});
      text += `- Auf TEST ausgeführt und gegengeprüft (${ledgerOf(cfg)}), Label \`migriert\` gesetzt.\n`;
    }
  } else {
    text += `\n**⛔ Migration auf TEST fehlgeschlagen, die Merge-Warteschlange ist angehalten.**\n\n\`\`\`\n${(sync.error ?? "").replace(/```/g, "'''")}\n\`\`\`\n\n_Bitte von Hand prüfen und danach auf dem Server \`rm ${pausedFile(cfg)}\` ausführen._`;
  }
  if (migrationPr && sync.ok) {
    // Bau wartet auf diese Migration: Rückfrage automatisch beantworten und weiterbauen lassen
    text += `\n_TEST hat jetzt das neue Schema. Der Bau kann gegen TEST prüfen._`;
    if (ctx.stageOf(issue) === "question") {
      await ctx.comment(repo, issue.number, "rework:migration", text.replace("### 🚀 Automatisch gemergt", "### 🚀 Migration automatisch gemergt und ausgeführt") +
        `\n\nMach mit dem Bau weiter, prüfe jetzt gegen TEST und öffne danach den Pull Request.`);
      await ctx.setStage(repo, issue, "working");
      await ctx.syncBoard(issue.url, "working");
      return;
    }
  }
  await ctx.comment(repo, issue.number, migrationPr ? "migrated" : "merged", text);
}
