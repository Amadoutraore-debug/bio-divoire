/* Réglages du site Bio d’Ivoire — lu par la boutique (index.html) et par l'espace administrateur (admin.html).
   Produits, prix et tarifs de livraison : voir catalogue.json. */
window.BIO_CONFIG = {
  /* API Cloudflare (Worker + base D1) qui reçoit les commandes : dossier cloudflare/ */
  API: 'https://bio-divoire-api.voiceoftraore.workers.dev',
  /* Pour les essais sur l'ordinateur (npx wrangler dev) */
  API_LOCALE: ''
};
