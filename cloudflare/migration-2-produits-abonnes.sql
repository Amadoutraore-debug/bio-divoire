-- Bio d'Ivoire, étape 2 : produits gérés depuis l'espace administrateur + abonnés avec QR code
-- npx wrangler d1 execute bio-divoire --remote --file=migration-2-produits-abonnes.sql
-- (puis seed-produits.sql une seule fois pour reprendre les 45 produits de départ)

CREATE TABLE IF NOT EXISTS products (
  id         TEXT PRIMARY KEY,                   -- ex. tomates, p-k3x9…
  nom        TEXT NOT NULL,
  prix       INTEGER NOT NULL CHECK (prix > 0),
  unite      TEXT NOT NULL,
  cat        TEXT NOT NULL,
  img        TEXT,                               -- images/p-x.jpg (site) ou /api/images/<id> (photo envoyée)
  actif      INTEGER NOT NULL DEFAULT 1,         -- 0 = retiré de la vente (récupérable)
  ordre      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Photos envoyées depuis l'espace administrateur (réduites à 800 px dans le navigateur)
CREATE TABLE IF NOT EXISTS images (
  id         TEXT PRIMARY KEY,
  mime       TEXT NOT NULL,
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Abonnés : coordonnées et position enregistrées une fois, QR code personnel pour commander sans formulaire
CREATE TABLE IF NOT EXISTS abonnes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,              -- secret contenu dans le QR code
  nom         TEXT NOT NULL,
  telephone   TEXT NOT NULL,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  precision_m INTEGER,
  repere      TEXT,
  statut      TEXT NOT NULL DEFAULT 'attente' CHECK (statut IN ('attente','actif','suspendu')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
ALTER TABLE orders ADD COLUMN abonne_id INTEGER;
