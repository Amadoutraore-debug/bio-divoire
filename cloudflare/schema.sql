-- Bio d'Ivoire : base Cloudflare D1 (commandes + comptes administrateur)
-- npx wrangler d1 execute bio-divoire --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ref         TEXT NOT NULL UNIQUE,              -- BI-XXXXXX, donné au client
  client_nom  TEXT NOT NULL,
  telephone   TEXT NOT NULL,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  precision_m INTEGER,
  distance_km REAL,
  repere      TEXT,
  articles    TEXT NOT NULL,                     -- JSON [{id,nom,qte,prix,unite}] (prix relus dans le catalogue)
  sous_total  INTEGER NOT NULL,
  livraison   INTEGER,                           -- NULL = à confirmer par téléphone
  total       INTEGER NOT NULL,
  statut      TEXT NOT NULL DEFAULT 'nouvelle'
              CHECK (statut IN ('nouvelle','preparation','livraison','livree','annulee')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at);
CREATE INDEX IF NOT EXISTS orders_updated ON orders (updated_at);

-- Comptes administrateur (mot de passe haché PBKDF2, jamais en clair)
CREATE TABLE IF NOT EXISTS admins (
  email      TEXT PRIMARY KEY,
  pw_hash    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
-- Invitations à usage unique pour créer (ou réinitialiser) un compte administrateur
CREATE TABLE IF NOT EXISTS invitations (
  code_hash  TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
-- Anti-abus : tentatives de connexion et commandes par adresse IP
CREATE TABLE IF NOT EXISTS limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL,
  window_start TEXT NOT NULL
);
