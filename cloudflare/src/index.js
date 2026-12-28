// Bio d'Ivoire : plateforme en ligne de Bouaké — API sur Cloudflare Workers + base D1.
// Circuit d'une commande : le client commande → l'administrateur confirme → chaque vendeur concerné est prévenu
// et prépare sa part → le livreur attribué récupère les colis chez les vendeurs puis livre le client (paiement à la livraison).
// Les prix et les frais de livraison sont toujours recalculés ici : le total envoyé par le navigateur n'est jamais pris tel quel.
//
// Public :
//   GET  /api/produits                 produits en vente (avec le nom de la boutique)
//   GET  /api/images/:id               photo d'un produit
//   POST /api/devis {articles, lat,lng | abonne}  → {sous_total, livraison, distance_km}
//   POST /api/commandes                passer une commande → {ref, sous_total, livraison, total, distance_km}
//   GET  /api/suivi/:ref               état d'une commande (aucune donnée personnelle)
//   POST /api/abonnement               demande d'abonnement client
//   GET  /api/abonne/:code             accueil d'un abonné qui a scanné son QR code
//   POST /api/vendeurs/inscription     inscription d'un vendeur (à valider par l'administrateur)
// Comptes (Authorization: Bearer <jeton>) :
//   POST /api/login {email,password}   POST /api/invitation {code,email,password}
//   GET  /api/me   POST /api/logout   POST /api/password {password}
//   (anciens chemins /api/admin/login|invitation|me|logout|password conservés)
// Administrateur : /api/admin/…  (commandes, produits, vendeurs, livreurs, abonnés)
// Vendeur        : /api/vendeur/… (commandes à préparer, produits, profil)
// Livreur        : /api/livreur/… (courses)

import R from "../../reglages.json";

const STATUTS = ["nouvelle", "confirmee", "prete", "en_livraison", "livree", "annulee"];
const SESSION_DAYS = 60;
const PBKDF2_ITER = 100000;

const nowIso = () => new Date().toISOString();
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const clean = (v, max) => { const s = String(v ?? "").trim().slice(0, max); return s || null; };
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---------- CORS / réponses ----------
function corsHeaders(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const h = { "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" };
  if (allowed.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
const parse = (o) => o && { ...o, articles: typeof o.articles === "string" ? JSON.parse(o.articles) : o.articles };

// ---------- Limites anti-abus (par adresse IP) ----------
async function limit(env, key, max, minutes, message) {
  const row = await env.DB.prepare("SELECT count, window_start FROM limits WHERE key = ?").bind(key).first();
  const fresh = !row || Date.now() - Date.parse(row.window_start) > minutes * 60000;
  if (!fresh && row.count >= max) throw new HttpError(429, message);
  await env.DB.prepare(
    `INSERT INTO limits (key, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ? THEN 1 ELSE count + 1 END,
                                     window_start = CASE WHEN ? THEN excluded.window_start ELSE window_start END`
  ).bind(key, nowIso(), fresh ? 1 : 0, fresh ? 1 : 0).run();
}
const ipOf = (req) => req.headers.get("CF-Connecting-IP") || "local";

// ---------- Contrôles ----------
function checkPosition(p) {
  const lat = Number(p?.lat), lng = Number(p?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new HttpError(400, "Position GPS obligatoire.");
  }
  const pr = Number(p?.precision_m);
  return { lat, lng, precision: p?.precision_m != null && Number.isFinite(pr) ? Math.min(Math.max(Math.round(pr), 0), 1e6) : null };
}
function checkPhone(v) {
  const tel = clean(v, 20);
  if (!tel || !/^[0-9+ .\-]{8,20}$/.test(tel) || tel.replace(/\D/g, "").length < 8) throw new HttpError(400, "Numéro de téléphone invalide.");
  return tel;
}
function checkName(v, what = "Nom") { const n = clean(v, 80); if (!n) throw new HttpError(400, `${what} obligatoire.`); return n; }
function checkEmail(v) {
  const email = String(v || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) throw new HttpError(400, "Adresse e-mail invalide.");
  return email;
}
const checkNewPassword = (pw) => { if (pw.length < 8 || pw.length > 200) throw new HttpError(400, "Le mot de passe doit faire au moins 8 caractères."); };

// ---------- Livraison : trajet du livreur (retraits chez les vendeurs puis client) ----------
function km(a, b) {
  const r = (x) => (x * Math.PI) / 180, dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
// Ordre des retraits : on commence par le plus éloigné du client, puis le plus proche à chaque étape, et on finit chez le client.
function trajet(retraits, client) {
  const reste = [...retraits];
  if (!reste.length) return 0;
  reste.sort((a, b) => km(b, client) - km(a, client));
  let cur = reste.shift(), d = 0;
  while (reste.length) {
    reste.sort((a, b) => km(cur, a) - km(cur, b));
    const nx = reste.shift(); d += km(cur, nx); cur = nx;
  }
  return (d + km(cur, client)) * (R.livraison.facteur_route || 1);
}
function prixLivraison(dist) {
  const L = R.livraison;
  if (dist > L.distance_max_km) return null; // trop loin : à confirmer par téléphone
  return L.minimum + Math.max(0, Math.ceil(dist - L.km_inclus - 1e-9)) * L.prix_par_km;
}

// Panier → articles au prix de la base, parts par vendeur et lieux de retrait
async function chiffrer(env, lignes) {
  if (!Array.isArray(lignes) || !lignes.length) throw new HttpError(400, "Panier vide.");
  if (lignes.length > 60) throw new HttpError(400, "Trop d'articles.");
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.nom, p.prix, p.unite, p.vendeur_id, v.boutique, v.lat, v.lng
     FROM products p LEFT JOIN vendeurs v ON v.id = p.vendeur_id
     WHERE p.actif = 1 AND (p.vendeur_id IS NULL OR v.statut = 'actif')`
  ).all();
  const catalog = new Map(results.map((r) => [r.id, r]));
  const articles = [], parts = new Map(), retraits = new Map();
  let sousTotal = 0;
  for (const it of lignes) {
    const pr = catalog.get(String(it?.id));
    const q = Math.min(Math.max(parseInt(it?.qte, 10) || 0, 0), 99);
    if (!pr || !q) throw new HttpError(400, "Un article du panier n'est plus en vente. Rechargez la page.");
    if (articles.some((a) => a.id === pr.id)) continue;
    const vid = pr.vendeur_id || 0;
    sousTotal += pr.prix * q;
    articles.push({ id: pr.id, nom: pr.nom, qte: q, prix: pr.prix, unite: pr.unite, vendeur_id: vid, boutique: pr.boutique || "Bio d’Ivoire" });
    parts.set(vid, (parts.get(vid) || 0) + pr.prix * q);
    retraits.set(vid, vid ? { lat: pr.lat, lng: pr.lng } : R.depart_plateforme);
  }
  return { articles, parts, retraits: [...retraits.values()], sousTotal };
}
function devisPour(c, pos) {
  const dist = Math.round(trajet(c.retraits, pos) * 10) / 10;
  const livraison = prixLivraison(dist);
  return { sous_total: c.sousTotal, livraison, total: c.sousTotal + (livraison || 0), distance_km: dist };
}

async function clientDe(env, p) {
  if (p?.abonne) {
    const a = await env.DB.prepare("SELECT * FROM abonnes WHERE code = ?").bind(String(p.abonne)).first();
    if (!a || a.statut !== "actif") throw new HttpError(403, "Ce QR code n'est pas (ou plus) actif. Remplissez le formulaire ou contactez-nous.");
    return { nom: a.nom, tel: a.telephone, repere: a.repere, pos: { lat: a.lat, lng: a.lng, precision: a.precision_m }, abonneId: a.id };
  }
  return { pos: checkPosition(p) };
}

async function devis(env, p) {
  const c = await chiffrer(env, p?.articles);
  const cl = await clientDe(env, p);
  return devisPour(c, cl.pos);
}

const REF_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newRef = () => "BI-" + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => REF_CHARS[b % 32]).join("");

async function passerCommande(env, req, p) {
  const cl = await clientDe(env, p);
  if (!p?.abonne) { cl.nom = checkName(p?.client_nom); cl.tel = checkPhone(p?.telephone); cl.repere = clean(p?.repere, 300); }
  const c = await chiffrer(env, p?.articles);
  await limit(env, "cmd:" + ipOf(req), 15, 60, "Trop de commandes depuis cet appareil. Réessayez dans une heure ou appelez-nous.");
  const d = devisPour(c, cl.pos);
  for (let essai = 0; essai < 5; essai++) {
    const ref = newRef();
    try {
      const row = await env.DB.prepare(
        `INSERT INTO orders (ref, client_nom, telephone, lat, lng, precision_m, distance_km, repere, articles, sous_total, livraison, total, abonne_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
      ).bind(ref, cl.nom, cl.tel, cl.pos.lat, cl.pos.lng, cl.pos.precision, d.distance_km, cl.repere, JSON.stringify(c.articles),
             d.sous_total, d.livraison, d.total, cl.abonneId || null).first();
      await env.DB.batch([...c.parts].map(([vid, montant]) =>
        env.DB.prepare("INSERT INTO order_parts (order_id, vendeur_id, montant) VALUES (?, ?, ?)").bind(row.id, vid, montant)));
      return { ref, ...d };
    } catch (e) {
      if (!/UNIQUE/i.test(String(e?.message))) throw e; // référence déjà prise : on en tire une autre
    }
  }
  throw new HttpError(500, "Erreur serveur, réessayez.");
}

async function suivi(env, ref) {
  return await env.DB.prepare("SELECT ref, statut, created_at, total, livraison FROM orders WHERE ref = ?")
    .bind(String(ref).trim().toUpperCase()).first();
}

// ---------- Produits ----------
const PROD_COLS = "p.id, p.nom, p.prix, p.unite, p.cat, p.img, p.actif, p.ordre, p.vendeur_id, v.boutique";
async function produitsPublics(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${PROD_COLS} FROM products p LEFT JOIN vendeurs v ON v.id = p.vendeur_id
     WHERE p.actif = 1 AND (p.vendeur_id IS NULL OR v.statut = 'actif') ORDER BY p.ordre, p.nom`
  ).all();
  return results;
}
async function produitsDe(env, vendeurId /* undefined = tous */) {
  const q = vendeurId === undefined
    ? env.DB.prepare(`SELECT ${PROD_COLS} FROM products p LEFT JOIN vendeurs v ON v.id = p.vendeur_id ORDER BY p.ordre, p.nom`)
    : env.DB.prepare(`SELECT ${PROD_COLS} FROM products p LEFT JOIN vendeurs v ON v.id = p.vendeur_id WHERE p.vendeur_id = ? ORDER BY p.ordre, p.nom`).bind(vendeurId);
  return (await q.all()).results;
}
const slug = (s) => s.toLowerCase().replace(/œ/g, "oe").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "produit";

// vendeurId : null = administrateur (peut tout modifier), sinon le vendeur ne touche qu'à ses produits
async function enregistrerProduit(env, p, vendeurId) {
  const nom = clean(p?.nom, 80), unite = clean(p?.unite, 30), cat = clean(p?.cat, 40);
  const prix = Math.round(Number(p?.prix));
  if (!nom) throw new HttpError(400, "Nom du produit obligatoire.");
  if (!unite) throw new HttpError(400, "Unité obligatoire (kg, pièce, botte…).");
  if (!cat) throw new HttpError(400, "Catégorie obligatoire.");
  if (!Number.isFinite(prix) || prix <= 0 || prix > 10000000) throw new HttpError(400, "Prix invalide.");
  const actif = p?.actif === false || p?.actif === 0 ? 0 : 1;
  let id = p?.id ? String(p.id) : null;
  const old = id ? await env.DB.prepare("SELECT id, img, vendeur_id FROM products WHERE id = ?").bind(id).first() : null;
  if (id && !old) throw new HttpError(404, "Produit introuvable.");
  if (old && vendeurId != null && old.vendeur_id !== vendeurId) throw new HttpError(403, "Ce produit ne vous appartient pas.");
  if (!id) {
    id = slug(nom);
    while (await env.DB.prepare("SELECT 1 FROM products WHERE id = ?").bind(id).first()) id = slug(nom).slice(0, 24) + "-" + hex(crypto.getRandomValues(new Uint8Array(2)));
  }
  let img = old?.img || null;
  const stmts = [];
  if (p?.photo) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(p.photo));
    if (!m) throw new HttpError(400, "Photo invalide.");
    const bytes = unb64(m[2]);
    if (bytes.length > 900000) throw new HttpError(400, "Photo trop lourde.");
    const imgId = id + "-" + hex(crypto.getRandomValues(new Uint8Array(4)));
    stmts.push(env.DB.prepare("INSERT INTO images (id, mime, data) VALUES (?, ?, ?)").bind(imgId, m[1], bytes));
    if (img && img.startsWith("/api/images/")) stmts.push(env.DB.prepare("DELETE FROM images WHERE id = ?").bind(img.slice(12)));
    img = "/api/images/" + imgId;
  }
  if (!img) throw new HttpError(400, "Ajoutez une photo du produit.");
  if (old) {
    stmts.push(env.DB.prepare("UPDATE products SET nom = ?, prix = ?, unite = ?, cat = ?, img = ?, actif = ?, updated_at = ? WHERE id = ?")
      .bind(nom, prix, unite, cat, img, actif, nowIso(), id));
  } else {
    stmts.push(env.DB.prepare(`INSERT INTO products (id, nom, prix, unite, cat, img, actif, vendeur_id, ordre)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MIN(ordre), 0) - 1 FROM products))`).bind(id, nom, prix, unite, cat, img, actif, vendeurId ?? null));
  }
  await env.DB.batch(stmts);
  return await env.DB.prepare(`SELECT ${PROD_COLS} FROM products p LEFT JOIN vendeurs v ON v.id = p.vendeur_id WHERE p.id = ?`).bind(id).first();
}
async function supprimerProduit(env, id, vendeurId) {
  const p = await env.DB.prepare("SELECT img, vendeur_id FROM products WHERE id = ?").bind(id).first();
  if (!p) throw new HttpError(404, "Produit introuvable.");
  if (vendeurId != null && p.vendeur_id !== vendeurId) throw new HttpError(403, "Ce produit ne vous appartient pas.");
  const st = [env.DB.prepare("DELETE FROM products WHERE id = ?").bind(id)];
  if (p.img && p.img.startsWith("/api/images/")) st.push(env.DB.prepare("DELETE FROM images WHERE id = ?").bind(p.img.slice(12)));
  await env.DB.batch(st);
  return { ok: true };
}
async function image(env, id) {
  const r = await env.DB.prepare("SELECT mime, data FROM images WHERE id = ?").bind(id).first();
  if (!r) return new Response("Introuvable", { status: 404 });
  return new Response(new Uint8Array(r.data), { headers: { "Content-Type": r.mime, "Cache-Control": "public, max-age=31536000, immutable" } });
}

// ---------- Abonnés (clients avec QR code) ----------
const CODE_CHARS = "abcdefghijkmnpqrstuvwxyz23456789";
const newCode = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => CODE_CHARS[b % 32]).join("");

async function demandeAbonnement(env, req, p) {
  const nom = checkName(p?.nom), tel = checkPhone(p?.telephone), pos = checkPosition(p);
  await limit(env, "abo:" + ipOf(req), 5, 60, "Trop de demandes depuis cet appareil. Réessayez plus tard ou appelez-nous.");
  await env.DB.prepare(`INSERT INTO abonnes (code, nom, telephone, lat, lng, precision_m, repere) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(newCode(), nom, tel, pos.lat, pos.lng, pos.precision, clean(p?.repere, 300)).run();
  return { ok: true };
}
async function accueilAbonne(env, code) {
  const a = await env.DB.prepare("SELECT nom, telephone, repere, statut FROM abonnes WHERE code = ?").bind(code).first();
  if (!a) return { statut: "inconnu" };
  return { statut: a.statut, nom: a.nom, repere: a.repere, telephone_fin: a.telephone.replace(/\D/g, "").slice(-2) };
}
async function enregistrerAbonne(env, p) {
  const nom = checkName(p?.nom), tel = checkPhone(p?.telephone), pos = checkPosition(p);
  const repere = clean(p?.repere, 300);
  const statut = ["attente", "actif", "suspendu"].includes(p?.statut) ? p.statut : "actif";
  if (p?.id) {
    const row = await env.DB.prepare(
      `UPDATE abonnes SET nom = ?, telephone = ?, lat = ?, lng = ?, precision_m = ?, repere = ?, statut = ?, updated_at = ? WHERE id = ? RETURNING *`
    ).bind(nom, tel, pos.lat, pos.lng, pos.precision, repere, statut, nowIso(), Number(p.id)).first();
    if (!row) throw new HttpError(404, "Abonné introuvable.");
    return row;
  }
  return await env.DB.prepare(
    `INSERT INTO abonnes (code, nom, telephone, lat, lng, precision_m, repere, statut) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
  ).bind(newCode(), nom, tel, pos.lat, pos.lng, pos.precision, repere, statut).first();
}

// ---------- Mots de passe, comptes et sessions ----------
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITER))}`;
}
async function checkPassword(password, stored) {
  const [kind, iter, salt, hash] = String(stored).split("$");
  if (kind !== "pbkdf2") return false;
  return safeEqual(b64(await pbkdf2(password, unb64(salt), Number(iter))), hash);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function openSession(env, email, role) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowIso()),
    env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), email, exp),
  ]);
  return { token, email, role };
}
async function login(env, req, body) {
  const ip = ipOf(req);
  await limit(env, "login:" + ip, 10, 15, "Trop de tentatives. Réessayez dans 15 minutes.");
  const email = String(body?.email || "").trim().toLowerCase();
  const c = await env.DB.prepare("SELECT email, pw_hash, role FROM comptes WHERE email = ?").bind(email).first();
  if (!c || !(await checkPassword(String(body?.password || ""), c.pw_hash))) throw new HttpError(401, "E-mail ou mot de passe incorrect.");
  if (body?.role && body.role !== c.role) {
    const ou = { admin: "l'espace administrateur (admin.html)", vendeur: "l'espace vendeur (vendeur.html)", livreur: "l'espace livreur (livreur.html)" }[c.role];
    throw new HttpError(403, `Ce compte se connecte dans ${ou}.`);
  }
  await env.DB.prepare("DELETE FROM limits WHERE key = ?").bind("login:" + ip).run();
  return openSession(env, email, c.role);
}

const CODE_INV = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
async function creerInvitation(env, role, refId, email) {
  const code = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => CODE_INV[b % 32]).join("");
  await env.DB.prepare("INSERT INTO invitations (code_hash, expires_at, role, ref_id, email) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(code), new Date(Date.now() + 7 * 86400000).toISOString(), role, refId ?? null, email ?? null).run();
  return code;
}
// Invitation à usage unique : crée un compte (admin, livreur) ou remplace le mot de passe d'un compte existant.
async function invitation(env, req, body) {
  await limit(env, "invit:" + ipOf(req), 10, 15, "Trop de tentatives. Réessayez dans 15 minutes.");
  const code = String(body?.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const pw = String(body?.password || "");
  checkNewPassword(pw);
  const inv = await env.DB.prepare("SELECT * FROM invitations WHERE code_hash = ? AND expires_at > ?").bind(await sha256(code), nowIso()).first();
  if (!inv) throw new HttpError(403, "Lien invalide, expiré ou déjà utilisé. Demandez-en un nouveau.");
  const email = inv.email || checkEmail(body?.email);
  const ex = await env.DB.prepare("SELECT role, ref_id FROM comptes WHERE email = ?").bind(email).first();
  if (ex && !inv.email && !(ex.role === inv.role && (ex.ref_id ?? null) === (inv.ref_id ?? null))) {
    throw new HttpError(409, "Cette adresse e-mail est déjà utilisée par un autre compte.");
  }
  if (!inv.email && inv.ref_id != null) {
    const dup = await env.DB.prepare("SELECT email FROM comptes WHERE role = ? AND ref_id = ? AND email <> ?").bind(inv.role, inv.ref_id, email).first();
    if (dup) throw new HttpError(409, "Ce compte existe déjà. Demandez un lien de nouveau mot de passe.");
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitations WHERE code_hash = ?").bind(inv.code_hash),
    env.DB.prepare(`INSERT INTO comptes (email, pw_hash, role, ref_id) VALUES (?, ?, ?, ?)
                    ON CONFLICT (email) DO UPDATE SET pw_hash = excluded.pw_hash`).bind(email, await hashPassword(pw), inv.role, inv.ref_id ?? null),
    env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(email),
  ]);
  const role = ex ? ex.role : inv.role;
  return openSession(env, email, role);
}
async function inscriptionVendeur(env, req, p) {
  const boutique = checkName(p?.boutique, "Nom de la boutique"), nom = checkName(p?.nom, "Nom du responsable");
  const tel = checkPhone(p?.telephone), email = checkEmail(p?.email), pos = checkPosition(p);
  const pw = String(p?.password || "");
  checkNewPassword(pw);
  await limit(env, "vend:" + ipOf(req), 5, 60, "Trop d'inscriptions depuis cet appareil. Réessayez plus tard.");
  if (await env.DB.prepare("SELECT 1 FROM comptes WHERE email = ?").bind(email).first()) throw new HttpError(409, "Cette adresse e-mail a déjà un compte. Connectez-vous.");
  const v = await env.DB.prepare(`INSERT INTO vendeurs (boutique, nom, telephone, lat, lng, precision_m, repere) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .bind(boutique, nom, tel, pos.lat, pos.lng, pos.precision, clean(p?.repere, 300)).first();
  await env.DB.prepare("INSERT INTO comptes (email, pw_hash, role, ref_id) VALUES (?, ?, 'vendeur', ?)").bind(email, await hashPassword(pw), v.id).run();
  return openSession(env, email, "vendeur");
}

async function session(env, req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "Connexion requise.");
  const th = await sha256(m[1]);
  const s = await env.DB.prepare(
    `SELECT c.email, c.role, c.ref_id FROM sessions s JOIN comptes c ON c.email = s.email WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(th, nowIso()).first();
  if (!s) throw new HttpError(401, "Session expirée, reconnectez-vous.");
  return { ...s, tokenHash: th };
}
async function profil(env, me) {
  if (me.role === "vendeur") return { email: me.email, role: me.role, vendeur: await env.DB.prepare("SELECT * FROM vendeurs WHERE id = ?").bind(me.ref_id).first() };
  if (me.role === "livreur") return { email: me.email, role: me.role, livreur: await env.DB.prepare("SELECT * FROM livreurs WHERE id = ?").bind(me.ref_id).first() };
  return { email: me.email, role: me.role };
}

// ---------- Commandes : vues admin, vendeur, livreur ----------
async function partsDe(env, ids) {
  const results = [];
  for (let i = 0; i < ids.length; i += 90) { // D1 : 100 paramètres au plus par requête
    const chunk = ids.slice(i, i + 90);
    results.push(...(await env.DB.prepare(
      `SELECT op.order_id, op.vendeur_id, op.montant, op.statut, v.boutique, v.nom, v.telephone, v.lat, v.lng, v.repere
       FROM order_parts op LEFT JOIN vendeurs v ON v.id = op.vendeur_id
       WHERE op.order_id IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk).all()).results);
  }
  const m = new Map();
  for (const r of results) {
    if (!r.vendeur_id) Object.assign(r, { boutique: "Bio d’Ivoire (plateforme)", lat: R.depart_plateforme.lat, lng: R.depart_plateforme.lng });
    (m.get(r.order_id) || m.set(r.order_id, []).get(r.order_id)).push(r);
  }
  return m;
}
async function enrichir(env, rows) {
  const parts = await partsDe(env, rows.map((r) => r.id));
  const livIds = [...new Set(rows.map((r) => r.livreur_id).filter(Boolean))];
  const livs = livIds.length
    ? new Map((await env.DB.prepare(`SELECT id, nom, telephone FROM livreurs WHERE id IN (${livIds.map(() => "?").join(",")})`).bind(...livIds).all()).results.map((l) => [l.id, l]))
    : new Map();
  return rows.map((r) => ({ ...parse(r), parts: parts.get(r.id) || [], livreur: livs.get(r.livreur_id) || null }));
}
async function commandesAdmin(env, url) {
  const since = url.searchParams.get("since"), from = url.searchParams.get("from");
  const syncedAt = nowIso(); // pris AVANT la requête : aucune mise à jour ne peut passer entre deux vérifications
  const q = since
    ? env.DB.prepare("SELECT * FROM orders WHERE updated_at >= ? ORDER BY created_at DESC LIMIT 300").bind(since)
    : env.DB.prepare("SELECT * FROM orders WHERE created_at >= ? ORDER BY created_at DESC LIMIT 300").bind(from || new Date(Date.now() - 30 * 86400000).toISOString());
  const commandes = await enrichir(env, (await q.all()).results);
  const att = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM abonnes WHERE statut = 'attente') AS abonnes, (SELECT COUNT(*) FROM vendeurs WHERE statut = 'attente') AS vendeurs"
  ).first();
  return { commandes, now: syncedAt, abonnes_attente: att.abonnes, vendeurs_attente: att.vendeurs };
}
async function majCommande(env, id, champs) {
  const sets = Object.keys(champs).map((k) => `${k} = ?`).join(", ");
  const row = await env.DB.prepare(`UPDATE orders SET ${sets}, updated_at = ? WHERE id = ? RETURNING *`).bind(...Object.values(champs), nowIso(), id).first();
  if (!row) throw new HttpError(404, "Commande introuvable.");
  return row;
}
// Quand tous les vendeurs ont préparé leur part, la commande passe « prête » (si elle était confirmée).
async function verifierPrete(env, orderId) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM order_parts WHERE order_id = ? AND statut <> 'pret'").bind(orderId).first();
  if (r.n === 0) await env.DB.prepare("UPDATE orders SET statut = 'prete', updated_at = ? WHERE id = ? AND statut = 'confirmee'").bind(nowIso(), orderId).run();
  else await env.DB.prepare("UPDATE orders SET updated_at = ? WHERE id = ?").bind(nowIso(), orderId).run();
}

// Le vendeur ne voit que sa part (pas l'adresse ni le téléphone du client), une fois la commande confirmée par l'administrateur.
async function commandesVendeur(env, vid) {
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.ref, o.statut, o.articles, o.created_at, o.updated_at, op.montant, op.statut AS part_statut, l.nom AS livreur_nom, l.telephone AS livreur_tel
     FROM order_parts op JOIN orders o ON o.id = op.order_id LEFT JOIN livreurs l ON l.id = o.livreur_id
     WHERE op.vendeur_id = ? AND o.statut <> 'nouvelle' AND o.created_at >= ?
     ORDER BY o.created_at DESC LIMIT 200`
  ).bind(vid, new Date(Date.now() - 30 * 86400000).toISOString()).all();
  return { now: nowIso(), commandes: results.map((r) => { const o = parse(r); o.articles = o.articles.filter((a) => (a.vendeur_id || 0) === vid); return o; }) };
}
async function coursesLivreur(env, lid) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders WHERE livreur_id = ? AND statut IN ('confirmee','prete','en_livraison','livree') AND created_at >= ? ORDER BY created_at DESC LIMIT 100`
  ).bind(lid, new Date(Date.now() - 14 * 86400000).toISOString()).all();
  return { now: nowIso(), courses: await enrichir(env, results) };
}

// ---------- Routeur ----------
async function route(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : null;
  const GET = req.method === "GET", POST = req.method === "POST";
  let m;

  if (GET && (path === "" || path === "/api")) return { ok: true, service: "Bio d'Ivoire" };
  if (GET && path === "/api/produits") return produitsPublics(env);
  if (POST && path === "/api/devis") return devis(env, body);
  if (POST && path === "/api/commandes") return passerCommande(env, req, body);
  if (GET && (m = /^\/api\/suivi\/([A-Za-z0-9-]{1,20})$/.exec(path))) return suivi(env, m[1]);
  if (POST && path === "/api/abonnement") return demandeAbonnement(env, req, body);
  if (GET && (m = /^\/api\/abonne\/([a-z0-9]{16})$/.exec(path))) return accueilAbonne(env, m[1]);
  if (POST && path === "/api/vendeurs/inscription") return inscriptionVendeur(env, req, body);

  // Comptes (les anciens chemins /api/admin/… restent valables)
  const acc = path.replace(/^\/api\/admin\/(login|invitation|me|logout|password)$/, "/api/$1");
  if (POST && acc === "/api/login") return login(env, req, path.startsWith("/api/admin/") ? { ...body, role: "admin" } : body);
  if (POST && acc === "/api/invitation") return invitation(env, req, body);
  if (["/api/me", "/api/logout", "/api/password"].includes(acc)) {
    const me = await session(env, req);
    if (path.startsWith("/api/admin/") && me.role !== "admin") throw new HttpError(403, "Réservé à l'administrateur.");
    if (GET && acc === "/api/me") return profil(env, me);
    if (POST && acc === "/api/logout") { await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(me.tokenHash).run(); return { ok: true }; }
    if (POST && acc === "/api/password") {
      const pw = String(body?.password || "");
      checkNewPassword(pw);
      await env.DB.batch([
        env.DB.prepare("UPDATE comptes SET pw_hash = ? WHERE email = ?").bind(await hashPassword(pw), me.email),
        env.DB.prepare("DELETE FROM sessions WHERE email = ? AND token_hash <> ?").bind(me.email, me.tokenHash),
      ]);
      return { ok: true };
    }
  }

  // ----- Administrateur -----
  if (path.startsWith("/api/admin/")) {
    const me = await session(env, req);
    if (me.role !== "admin") throw new HttpError(403, "Réservé à l'administrateur.");
    if (GET && path === "/api/admin/commandes") return commandesAdmin(env, url);
    if (POST && (m = /^\/api\/admin\/commandes\/(\d+)\/statut$/.exec(path))) {
      if (!STATUTS.includes(body?.statut)) throw new HttpError(400, "Statut invalide.");
      const id = Number(m[1]);
      await majCommande(env, id, { statut: body.statut });
      if (body.statut === "confirmee") await verifierPrete(env, id);
      return (await enrichir(env, [await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first()]))[0];
    }
    if (POST && (m = /^\/api\/admin\/commandes\/(\d+)\/livreur$/.exec(path))) {
      const lid = body?.livreur_id ? Number(body.livreur_id) : null;
      if (lid && !(await env.DB.prepare("SELECT 1 FROM livreurs WHERE id = ? AND statut = 'actif'").bind(lid).first())) throw new HttpError(400, "Livreur inconnu ou suspendu.");
      const row = await majCommande(env, Number(m[1]), { livreur_id: lid });
      return (await enrichir(env, [row]))[0];
    }
    if (POST && (m = /^\/api\/admin\/commandes\/(\d+)\/part\/(\d+)$/.exec(path))) {
      const st = body?.statut === "pret" ? "pret" : "a_preparer";
      await env.DB.prepare("UPDATE order_parts SET statut = ?, updated_at = ? WHERE order_id = ? AND vendeur_id = ?").bind(st, nowIso(), Number(m[1]), Number(m[2])).run();
      await verifierPrete(env, Number(m[1]));
      return (await enrichir(env, [await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(Number(m[1])).first()]))[0];
    }
    if (GET && path === "/api/admin/produits") return produitsDe(env);
    if (POST && path === "/api/admin/produits") return enregistrerProduit(env, body, null);
    if (POST && (m = /^\/api\/admin\/produits\/([a-z0-9-]{1,40})\/supprimer$/.exec(path))) return supprimerProduit(env, m[1], null);

    if (GET && path === "/api/admin/vendeurs") {
      return (await env.DB.prepare(
        `SELECT v.*, c.email, (SELECT COUNT(*) FROM products p WHERE p.vendeur_id = v.id AND p.actif = 1) AS nb_produits,
                (SELECT COUNT(*) FROM order_parts op WHERE op.vendeur_id = v.id) AS nb_commandes
         FROM vendeurs v LEFT JOIN comptes c ON c.role = 'vendeur' AND c.ref_id = v.id ORDER BY v.statut = 'attente' DESC, v.boutique`
      ).all()).results;
    }
    if (POST && (m = /^\/api\/admin\/vendeurs\/(\d+)\/statut$/.exec(path))) {
      if (!["attente", "actif", "suspendu"].includes(body?.statut)) throw new HttpError(400, "Statut invalide.");
      const row = await env.DB.prepare("UPDATE vendeurs SET statut = ?, updated_at = ? WHERE id = ? RETURNING *").bind(body.statut, nowIso(), Number(m[1])).first();
      if (!row) throw new HttpError(404, "Vendeur introuvable.");
      return row;
    }
    if (POST && (m = /^\/api\/admin\/vendeurs\/(\d+)\/supprimer$/.exec(path))) {
      const id = Number(m[1]);
      await env.DB.batch([
        env.DB.prepare("UPDATE products SET actif = 0 WHERE vendeur_id = ?").bind(id),
        env.DB.prepare("DELETE FROM sessions WHERE email IN (SELECT email FROM comptes WHERE role = 'vendeur' AND ref_id = ?)").bind(id),
        env.DB.prepare("DELETE FROM comptes WHERE role = 'vendeur' AND ref_id = ?").bind(id),
        env.DB.prepare("UPDATE vendeurs SET statut = 'suspendu', updated_at = ? WHERE id = ?").bind(nowIso(), id),
      ]);
      return { ok: true };
    }
    if (GET && path === "/api/admin/livreurs") {
      return (await env.DB.prepare(
        `SELECT l.*, c.email, (SELECT COUNT(*) FROM orders o WHERE o.livreur_id = l.id AND o.statut = 'livree') AS nb_livrees,
                (SELECT COUNT(*) FROM orders o WHERE o.livreur_id = l.id AND o.statut IN ('confirmee','prete','en_livraison')) AS nb_en_cours
         FROM livreurs l LEFT JOIN comptes c ON c.role = 'livreur' AND c.ref_id = l.id ORDER BY l.statut, l.nom`
      ).all()).results;
    }
    if (POST && path === "/api/admin/livreurs") {
      const nom = checkName(body?.nom), tel = checkPhone(body?.telephone);
      const l = await env.DB.prepare("INSERT INTO livreurs (nom, telephone) VALUES (?, ?) RETURNING *").bind(nom, tel).first();
      return { ...l, code: await creerInvitation(env, "livreur", l.id, null) };
    }
    if (POST && (m = /^\/api\/admin\/livreurs\/(\d+)\/statut$/.exec(path))) {
      if (!["actif", "suspendu"].includes(body?.statut)) throw new HttpError(400, "Statut invalide.");
      const row = await env.DB.prepare("UPDATE livreurs SET statut = ? WHERE id = ? RETURNING *").bind(body.statut, Number(m[1])).first();
      if (!row) throw new HttpError(404, "Livreur introuvable.");
      if (body.statut === "suspendu") await env.DB.prepare("DELETE FROM sessions WHERE email IN (SELECT email FROM comptes WHERE role = 'livreur' AND ref_id = ?)").bind(row.id).run();
      return row;
    }
    // Lien (à usage unique, 7 jours) pour un vendeur ou un livreur : créer son compte ou choisir un nouveau mot de passe
    if (POST && path === "/api/admin/lien") {
      const role = body?.role, rid = Number(body?.ref_id);
      if (!["vendeur", "livreur"].includes(role) || !rid) throw new HttpError(400, "Demande invalide.");
      const c = await env.DB.prepare("SELECT email FROM comptes WHERE role = ? AND ref_id = ?").bind(role, rid).first();
      return { code: await creerInvitation(env, role, rid, c?.email || null), email: c?.email || null };
    }

    if (GET && path === "/api/admin/abonnes") {
      return (await env.DB.prepare(
        `SELECT a.*, (SELECT COUNT(*) FROM orders o WHERE o.abonne_id = a.id) AS nb_commandes FROM abonnes a ORDER BY a.statut = 'attente' DESC, a.nom`
      ).all()).results;
    }
    if (POST && path === "/api/admin/abonnes") return enregistrerAbonne(env, body);
    if (POST && (m = /^\/api\/admin\/abonnes\/(\d+)\/nouveau-code$/.exec(path))) {
      const row = await env.DB.prepare("UPDATE abonnes SET code = ?, updated_at = ? WHERE id = ? RETURNING *").bind(newCode(), nowIso(), Number(m[1])).first();
      if (!row) throw new HttpError(404, "Abonné introuvable.");
      return row;
    }
    if (POST && (m = /^\/api\/admin\/abonnes\/(\d+)\/supprimer$/.exec(path))) {
      await env.DB.prepare("DELETE FROM abonnes WHERE id = ?").bind(Number(m[1])).run();
      return { ok: true };
    }
  }

  // ----- Vendeur -----
  if (path.startsWith("/api/vendeur/")) {
    const me = await session(env, req);
    if (me.role !== "vendeur") throw new HttpError(403, "Réservé aux vendeurs.");
    const v = await env.DB.prepare("SELECT * FROM vendeurs WHERE id = ?").bind(me.ref_id).first();
    if (POST && path === "/api/vendeur/profil") {
      const boutique = checkName(body?.boutique, "Nom de la boutique"), nom = checkName(body?.nom, "Nom du responsable");
      const tel = checkPhone(body?.telephone), pos = checkPosition(body);
      return await env.DB.prepare(
        "UPDATE vendeurs SET boutique = ?, nom = ?, telephone = ?, lat = ?, lng = ?, precision_m = ?, repere = ?, updated_at = ? WHERE id = ? RETURNING *"
      ).bind(boutique, nom, tel, pos.lat, pos.lng, pos.precision, clean(body?.repere, 300), nowIso(), v.id).first();
    }
    if (!v || v.statut !== "actif") throw new HttpError(403, v?.statut === "suspendu" ? "Votre boutique est suspendue. Contactez l'administrateur." : "Votre boutique est en attente de validation par l'administrateur.");
    if (GET && path === "/api/vendeur/commandes") return commandesVendeur(env, v.id);
    if (POST && (m = /^\/api\/vendeur\/commandes\/(\d+)\/pret$/.exec(path))) {
      const st = body?.pret === false ? "a_preparer" : "pret";
      const r = await env.DB.prepare(
        `UPDATE order_parts SET statut = ?, updated_at = ? WHERE order_id = ? AND vendeur_id = ?
         AND order_id IN (SELECT id FROM orders WHERE statut IN ('confirmee','prete')) RETURNING order_id`
      ).bind(st, nowIso(), Number(m[1]), v.id).first();
      if (!r) throw new HttpError(409, "Cette commande ne peut plus être modifiée.");
      if (st === "a_preparer") await env.DB.prepare("UPDATE orders SET statut = 'confirmee', updated_at = ? WHERE id = ? AND statut = 'prete'").bind(nowIso(), r.order_id).run();
      else await verifierPrete(env, r.order_id);
      return { ok: true };
    }
    if (GET && path === "/api/vendeur/produits") return produitsDe(env, v.id);
    if (POST && path === "/api/vendeur/produits") return enregistrerProduit(env, body, v.id);
    if (POST && (m = /^\/api\/vendeur\/produits\/([a-z0-9-]{1,40})\/supprimer$/.exec(path))) return supprimerProduit(env, m[1], v.id);
  }

  // ----- Livreur -----
  if (path.startsWith("/api/livreur/")) {
    const me = await session(env, req);
    if (me.role !== "livreur") throw new HttpError(403, "Réservé aux livreurs.");
    const l = await env.DB.prepare("SELECT * FROM livreurs WHERE id = ?").bind(me.ref_id).first();
    if (!l || l.statut !== "actif") throw new HttpError(403, "Votre compte livreur est suspendu. Contactez l'administrateur.");
    if (GET && path === "/api/livreur/courses") return coursesLivreur(env, l.id);
    if (POST && (m = /^\/api\/livreur\/commandes\/(\d+)\/statut$/.exec(path))) {
      const st = body?.statut;
      const from = { en_livraison: ["confirmee", "prete"], livree: ["en_livraison"] }[st];
      if (!from) throw new HttpError(400, "Statut invalide.");
      const row = await env.DB.prepare(
        `UPDATE orders SET statut = ?, updated_at = ? WHERE id = ? AND livreur_id = ? AND statut IN (${from.map(() => "?").join(",")}) RETURNING *`
      ).bind(st, nowIso(), Number(m[1]), l.id, ...from).first();
      if (!row) throw new HttpError(409, "Cette course a changé entre-temps. Actualisez la page.");
      return (await enrichir(env, [row]))[0];
    }
  }
  throw new HttpError(404, "Introuvable.");
}

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const im = req.method === "GET" && /^\/api\/images\/([a-z0-9-]{1,60})$/.exec(new URL(req.url).pathname);
    if (im) return image(env, im[1]);
    let res;
    try {
      res = json(await route(req, env));
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      res = json({ error: e instanceof HttpError ? e.message : "Erreur serveur." }, e instanceof HttpError ? e.status : 500);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};
