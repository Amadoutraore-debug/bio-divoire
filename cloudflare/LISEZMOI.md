# Bio d’Ivoire sur Cloudflare

Les commandes et les comptes administrateur sont dans **Cloudflare D1** (base `bio-divoire`). L'**API Cloudflare Worker** (`src/index.js`) est en ligne sur https://bio-divoire-api.voiceoftraore.workers.dev. Le site reste sur GitHub Pages.

- Les **produits** (nom, prix, unité, catégorie, photo, en vente ou retiré) sont dans la base et se gèrent dans l'espace administrateur, onglet « Produits ». Les photos envoyées sont réduites à 800 px et stockées dans D1.
- L'API recalcule elle-même les prix (base) et les frais de livraison (`../reglages.json`) : un client ne peut pas modifier son total.
- **Abonnés** : nom, téléphone et position du domicile enregistrés une fois. Chacun a un QR code personnel (lien `…/#abonne=<code>`) : en le scannant, le téléphone est reconnu et la commande part sans formulaire. Demande depuis le site (« Devenir abonné ») à valider dans l'onglet « Abonnés », ou ajout direct par l'administrateur. « Nouveau QR code » désactive l'ancien (carte perdue).
- Comptes administrateur : mot de passe haché (PBKDF2), sessions de 60 jours.
- Nouvelles commandes : l'espace administrateur vérifie toutes les 10 secondes (son, bandeau, notification du navigateur). La page doit rester ouverte.
- Anti-abus : 15 commandes par heure et par adresse IP, 10 essais de connexion par quart d'heure.

## Modifier la position de la boutique ou les tarifs de livraison
Modifier `../reglages.json`, puis :
```
npx wrangler deploy        (dans ce dossier)
```
et publier le site (git push). Les deux doivent avoir la même version des réglages.

## Créer un compte administrateur ou changer un mot de passe oublié
```
node invitation.mjs
```
Affiche un lien à usage unique (valable 7 jours). La personne l'ouvre et choisit elle-même son e-mail et son mot de passe.
Avec un e-mail déjà existant, le lien remplace son mot de passe.

## Tester en local
```
npx wrangler d1 execute bio-divoire --local --file=schema.sql
npx wrangler d1 execute bio-divoire --local --file=migration-2-produits-abonnes.sql
npx wrangler d1 execute bio-divoire --local --file=seed-produits.sql
node invitation.mjs --local
npx wrangler dev --port 8787
```
Puis mettre `API_LOCALE: 'http://localhost:8787'` dans `../config.js` (à remettre à `''` avant de publier).

## Limites gratuites
- Workers : 100 000 requêtes par jour. Un espace administrateur ouvert toute la journée en consomme environ 8 600.
- D1 : 5 millions de lignes lues et 100 000 écrites par jour, 500 Mo.
