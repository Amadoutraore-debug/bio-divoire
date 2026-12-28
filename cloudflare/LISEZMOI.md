# Bio d’Ivoire sur Cloudflare

Plateforme en ligne de Bouaké : des vendeurs y mettent leurs produits, les clients commandent, Bio d’Ivoire vérifie, les vendeurs préparent, un livreur récupère et livre. Paiement en espèces à la livraison.

- API : **Cloudflare Worker** `src/index.js`, en ligne sur https://bio-divoire-api.voiceoftraore.workers.dev
- Base : **Cloudflare D1** `bio-divoire` (commandes, produits et photos, vendeurs, livreurs, abonnés, comptes)
- Site : GitHub Pages (`index.html` clients, `admin.html` administrateur, `vendeur.html` vendeurs, `livreur.html` livreurs)

## Circuit d'une commande
1. Le client commande (formulaire avec GPS, ou QR code d'abonné). Statut « À confirmer ».
2. L'administrateur vérifie, choisit un livreur et touche « Confirmer et prévenir les vendeurs ».
3. Chaque vendeur concerné voit sa part (sans les coordonnées du client) dans son espace, l'emballe et touche « C'est prêt ». Quand tout est prêt : « Prête à récupérer ».
4. Le livreur voit l'itinéraire de chaque retrait puis du client, touche « J'ai récupéré tous les colis », puis « Livrée et encaissée ».
Chaque espace vérifie les nouveautés (administrateur : 10 s, vendeurs et livreurs : 30 s) et sonne. La page doit rester ouverte.

## Prix de la livraison (`../reglages.json`)
500 F jusqu'à 2 km de trajet, puis 100 F par km commencé. Trajet = passage chez chaque vendeur puis chez le client (vol d'oiseau × 1,3 pour les routes). Au-delà de 30 km : à confirmer par téléphone. Le prix est toujours recalculé par l'API.
Après une modification de `reglages.json` : `npx wrangler deploy` (dans ce dossier) puis publier le site.

## Comptes
- Vendeurs : inscription sur `vendeur.html#inscription`, validation dans l'onglet « Vendeurs ».
- Livreurs : « + Ajouter un livreur » dans l'espace admin → lien à usage unique (7 jours) envoyé par WhatsApp.
- Mot de passe oublié (vendeur ou livreur) : bouton « Lien nouveau mot de passe » dans l'espace admin.
- Administrateur : `node invitation.mjs` affiche un lien pour créer un compte administrateur ou changer son mot de passe.
Mots de passe hachés (PBKDF2), sessions de 60 jours.

## Fichiers SQL (à appliquer dans l'ordre sur une base neuve)
`schema.sql`, `migration-2-produits-abonnes.sql`, `seed-produits.sql`, `migration-3-plateforme.sql`
```
npx wrangler d1 execute bio-divoire --remote --file=<fichier>
```

## Tester en local
Appliquer les fichiers SQL avec `--local`, puis `npx wrangler dev --port 8787`, et mettre `API_LOCALE: 'http://localhost:8787'` dans `../config.js` (à remettre à `''` avant de publier).

## Limites gratuites
- Workers : 100 000 requêtes par jour. Espace admin ouvert toute la journée ≈ 8 600 ; chaque vendeur ou livreur connecté toute la journée ≈ 2 900. Au-delà d'une trentaine d'espaces ouverts en permanence, passer à l'offre payante Workers (5 $/mois).
- D1 : 5 millions de lignes lues et 100 000 écrites par jour, 500 Mo.
