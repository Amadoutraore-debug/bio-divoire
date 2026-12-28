# Bio d’Ivoire

Boutique en ligne d'une épicerie bio (en français, prix en FCFA) : fruits, légumes et produits frais livrés à domicile.
En ligne : https://amadoutraore-debug.github.io/bio-divoire/

- `index.html` : la boutique (commande sans inscription : nom, téléphone, position GPS)
- `admin.html` : l'espace administrateur (commandes, produits, abonnés et leurs cartes QR, alerte sonore et notification à chaque nouvelle commande)
- `reglages.json` : position de la boutique et tarifs de livraison (les produits et les abonnés se gèrent dans `admin.html`)
- `config.js` : adresse de l'API
- `cloudflare/` : l'API (Cloudflare Worker) et la base de données (Cloudflare D1) — voir `cloudflare/LISEZMOI.md`
- `images/` : photos Unsplash (voir `images/CREDITS.txt`)

Pour le voir en local : `python -m http.server 8672` dans ce dossier, puis http://localhost:8672
