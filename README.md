# Bio d’Ivoire

Plateforme en ligne de Bouaké (en français, prix en FCFA) : des vendeurs y proposent fruits, légumes et produits frais, livrés à domicile par des livreurs. Paiement à la livraison.
En ligne : https://amadoutraore-debug.github.io/bio-divoire/

- `index.html` : la boutique (commande sans inscription : nom, téléphone, position GPS)
- `vendeur.html` : l'espace vendeur (inscription, produits, commandes à préparer)
- `livreur.html` : l'espace livreur (courses : retraits puis livraison)
- `espace.js`, `espace.css` : code et style communs aux espaces vendeur et livreur
- `admin.html` : l'espace administrateur (confirmation des commandes, vendeurs, livreurs) (commandes, produits, abonnés et leurs cartes QR, alerte sonore et notification à chaque nouvelle commande)
- `reglages.json` : prix de la livraison selon la distance (les produits et les abonnés se gèrent dans `admin.html`)
- `config.js` : adresse de l'API
- `cloudflare/` : l'API (Cloudflare Worker) et la base de données (Cloudflare D1) — voir `cloudflare/LISEZMOI.md`
- `images/` : photos Unsplash (voir `images/CREDITS.txt`)

Pour le voir en local : `python -m http.server 8672` dans ce dossier, puis http://localhost:8672
