-- Bio d'Ivoire, étape 3 : plateforme multi-vendeurs + livreurs
-- npx wrangler d1 execute bio-divoire --remote --file=migration-3-plateforme.sql

-- Comptes de connexion (administrateur, vendeur, livreur)
CREATE TABLE IF NOT EXISTS comptes (
  email      TEXT PRIMARY KEY,
  pw_hash    TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('admin','vendeur','livreur')),
  ref_id     INTEGER,                            -- vendeurs.id ou livreurs.id
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT OR IGNORE INTO comptes (email, pw_hash, role, created_at) SELECT email, pw_hash, 'admin', created_at FROM admins;

CREATE TABLE IF NOT EXISTS vendeurs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  boutique    TEXT NOT NULL,
  nom         TEXT NOT NULL,                     -- responsable
  telephone   TEXT NOT NULL,
  lat         REAL NOT NULL,                     -- lieu où le livreur récupère les produits
  lng         REAL NOT NULL,
  precision_m INTEGER,
  repere      TEXT,
  statut      TEXT NOT NULL DEFAULT 'attente' CHECK (statut IN ('attente','actif','suspendu')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS livreurs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  nom        TEXT NOT NULL,
  telephone  TEXT NOT NULL,
  statut     TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif','suspendu')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
ALTER TABLE products ADD COLUMN vendeur_id INTEGER;   -- NULL = produit de la plateforme

-- Invitations : pour qui et quel rôle (admin, livreur, ou nouveau mot de passe d'un compte existant)
ALTER TABLE invitations ADD COLUMN role TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE invitations ADD COLUMN ref_id INTEGER;
ALTER TABLE invitations ADD COLUMN email TEXT;

-- Nouveaux statuts de commande : la table est reconstruite (SQLite ne modifie pas une contrainte)
CREATE TABLE orders_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ref         TEXT NOT NULL UNIQUE,
  client_nom  TEXT NOT NULL,
  telephone   TEXT NOT NULL,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  precision_m INTEGER,
  distance_km REAL,                              -- trajet estimé du livreur (retraits + livraison)
  repere      TEXT,
  articles    TEXT NOT NULL,
  sous_total  INTEGER NOT NULL,
  livraison   INTEGER,
  total       INTEGER NOT NULL,
  statut      TEXT NOT NULL DEFAULT 'nouvelle'
              CHECK (statut IN ('nouvelle','confirmee','prete','en_livraison','livree','annulee')),
  abonne_id   INTEGER,
  livreur_id  INTEGER,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO orders_new (id, ref, client_nom, telephone, lat, lng, precision_m, distance_km, repere, articles, sous_total, livraison, total, statut, abonne_id, created_at, updated_at)
  SELECT id, ref, client_nom, telephone, lat, lng, precision_m, distance_km, repere, articles, sous_total, livraison, total,
         CASE statut WHEN 'preparation' THEN 'confirmee' WHEN 'livraison' THEN 'en_livraison' ELSE statut END,
         abonne_id, created_at, updated_at FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at);
CREATE INDEX IF NOT EXISTS orders_updated ON orders (updated_at);
CREATE INDEX IF NOT EXISTS orders_livreur ON orders (livreur_id);

-- Part de chaque vendeur dans une commande (vendeur_id 0 = produits de la plateforme)
CREATE TABLE IF NOT EXISTS order_parts (
  order_id   INTEGER NOT NULL,
  vendeur_id INTEGER NOT NULL,
  montant    INTEGER NOT NULL,
  statut     TEXT NOT NULL DEFAULT 'a_preparer' CHECK (statut IN ('a_preparer','pret')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (order_id, vendeur_id)
);
CREATE INDEX IF NOT EXISTS parts_vendeur ON order_parts (vendeur_id);
