// Bio d'Ivoire : API sur Cloudflare Workers + base D1.
// Les prix et les frais de livraison sont recalculés ici à partir de catalogue.json (le même fichier que la boutique) :
// le total envoyé par le navigateur n'est jamais pris tel quel.
//
// Public :
//   POST /api/commandes                 passer une commande → {ref, sous_total, livraison, total, distance_km}
//   GET  /api/suivi/:ref                état d'une commande (aucune donnée personnelle)
// Administrateur (Authorization: Bearer <jeton>) :
//   POST /api/admin/invitation {code,email,password}  créer son compte avec un code d'invitation
//   POST /api/admin/login {email,password} → {token,email}
//   GET  /api/admin/me   POST /api/admin/logout   POST /api/admin/password {password}
//   GET  /api/admin/commandes?since=ISO | ?from=ISO
//   POST /api/admin/commandes/:id/statut {statut}

import CATALOGUE from "../../catalogue.json";

const STATUTS = ["nouvelle", "preparation", "livraison", "livree", "annulee"];
const SESSION_DAYS = 60;
const PBKDF2_ITER = 100000;
const PRODUITS = new Map(CATALOGUE.produits.map((p) => [p.id, p]));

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
  if (allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) && env.DEV === "1") h["Access-Control-Allow-Origin"] = origin;
  return h;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
const rowOut = (o) => o && { ...o, articles: typeof o.articles === "string" ? JSON.parse(o.articles) : o.articles };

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

// ---------- Commandes ----------
function km(a, b) {
  const R = 6371, r = (x) => (x * Math.PI) / 180, dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function fraisLivraison(sousTotal, dist) {
  if (sousTotal >= CATALOGUE.livraison_gratuite) return 0;
  const t = CATALOGUE.tarifs.find((t) => dist <= t.jusqua);
  return t ? t.prix : null; // null = au-delà des tranches, à confirmer par téléphone
}
const REF_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newRef = () => "BI-" + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => REF_CHARS[b % 32]).join("");

async function passerCommande(env, req, p) {
  const nom = clean(p?.client_nom, 80), tel = clean(p?.telephone, 20), repere = clean(p?.repere, 300);
  if (!nom) throw new HttpError(400, "Nom obligatoire.");
  if (!tel || !/^[0-9+ .\-]{8,20}$/.test(tel) || tel.replace(/\D/g, "").length < 8) throw new HttpError(400, "Numéro de téléphone invalide.");
  const lat = Number(p?.lat), lng = Number(p?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new HttpError(400, "Position GPS obligatoire.");
  }
  const precision = Number.isFinite(Number(p?.precision_m)) ? Math.min(Math.max(Math.round(Number(p.precision_m)), 0), 1e6) : null;
  if (!Array.isArray(p?.articles) || !p.articles.length) throw new HttpError(400, "Panier vide.");
  if (p.articles.length > 60) throw new HttpError(400, "Trop d'articles.");

  const articles = [];
  let sousTotal = 0;
  for (const it of p.articles) {
    const pr = PRODUITS.get(String(it?.id));
    const q = Math.min(Math.max(parseInt(it?.qte, 10) || 0, 0), 99);
    if (!pr || !q) throw new HttpError(400, "Un article du panier n'existe plus. Rechargez la page.");
    if (articles.some((a) => a.id === pr.id)) continue;
    sousTotal += pr.prix * q;
    articles.push({ id: pr.id, nom: pr.nom, qte: q, prix: pr.prix, unite: pr.u });
  }
  await limit(env, "cmd:" + ipOf(req), 15, 60, "Trop de commandes depuis cet appareil. Réessayez dans une heure ou appelez-nous.");

  const dist = Math.round(km(CATALOGUE.boutique, { lat, lng }) * 10) / 10;
  const livraison = fraisLivraison(sousTotal, dist);
  const total = sousTotal + (livraison || 0);
  for (let essai = 0; essai < 5; essai++) {
    const ref = newRef();
    try {
      await env.DB.prepare(
        `INSERT INTO orders (ref, client_nom, telephone, lat, lng, precision_m, distance_km, repere, articles, sous_total, livraison, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(ref, nom, tel, lat, lng, precision, dist, repere, JSON.stringify(articles), sousTotal, livraison, total).run();
      return { ref, sous_total: sousTotal, livraison, total, distance_km: dist };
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

// ---------- Mots de passe et sessions ----------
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
const checkNewPassword = (pw) => { if (pw.length < 8 || pw.length > 200) throw new HttpError(400, "Le mot de passe doit faire au moins 8 caractères."); };

async function openSession(env, email) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowIso()),
    env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), email, exp),
  ]);
  return { token, email };
}

async function login(env, req, body) {
  const ip = ipOf(req);
  await limit(env, "login:" + ip, 10, 15, "Trop de tentatives. Réessayez dans 15 minutes.");
  const email = String(body?.email || "").trim().toLowerCase();
  const a = await env.DB.prepare("SELECT email, pw_hash FROM admins WHERE email = ?").bind(email).first();
  if (!a || !(await checkPassword(String(body?.password || ""), a.pw_hash))) throw new HttpError(401, "E-mail ou mot de passe incorrect.");
  await env.DB.prepare("DELETE FROM limits WHERE key = ?").bind("login:" + ip).run();
  return openSession(env, email);
}

// Création (ou réinitialisation) d'un compte avec un code d'invitation à usage unique.
async function invitation(env, req, body) {
  await limit(env, "invit:" + ipOf(req), 10, 15, "Trop de tentatives. Réessayez dans 15 minutes.");
  const code = String(body?.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const email = String(body?.email || "").trim().toLowerCase();
  const pw = String(body?.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) throw new HttpError(400, "Adresse e-mail invalide.");
  checkNewPassword(pw);
  const ch = await sha256(code);
  const del = await env.DB.prepare("DELETE FROM invitations WHERE code_hash = ? AND expires_at > ? RETURNING code_hash").bind(ch, nowIso()).first();
  if (!del) throw new HttpError(403, "Code d'invitation invalide, expiré ou déjà utilisé.");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO admins (email, pw_hash) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET pw_hash = excluded.pw_hash")
      .bind(email, await hashPassword(pw)),
    env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(email),
  ]);
  return openSession(env, email);
}

async function requireAdmin(env, req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "Connexion requise.");
  const th = await sha256(m[1]);
  const s = await env.DB.prepare(
    `SELECT s.email FROM sessions s JOIN admins a ON a.email = s.email WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(th, nowIso()).first();
  if (!s) throw new HttpError(401, "Session expirée, reconnectez-vous.");
  return { email: s.email, tokenHash: th };
}

// ---------- Routeur ----------
async function route(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : null;
  let m;

  if (req.method === "GET" && (path === "" || path === "/api")) return { ok: true, service: "Bio d'Ivoire" };
  if (req.method === "POST" && path === "/api/commandes") return passerCommande(env, req, body);
  if (req.method === "GET" && (m = /^\/api\/suivi\/([A-Za-z0-9-]{1,20})$/.exec(path))) return suivi(env, m[1]);

  if (req.method === "POST" && path === "/api/admin/login") return login(env, req, body);
  if (req.method === "POST" && path === "/api/admin/invitation") return invitation(env, req, body);
  if (path.startsWith("/api/admin/")) {
    const me = await requireAdmin(env, req);
    if (req.method === "GET" && path === "/api/admin/me") return { email: me.email };
    if (req.method === "POST" && path === "/api/admin/logout") {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(me.tokenHash).run();
      return { ok: true };
    }
    if (req.method === "POST" && path === "/api/admin/password") {
      const pw = String(body?.password || "");
      checkNewPassword(pw);
      await env.DB.batch([
        env.DB.prepare("UPDATE admins SET pw_hash = ? WHERE email = ?").bind(await hashPassword(pw), me.email),
        env.DB.prepare("DELETE FROM sessions WHERE email = ? AND token_hash <> ?").bind(me.email, me.tokenHash),
      ]);
      return { ok: true };
    }
    if (req.method === "GET" && path === "/api/admin/commandes") {
      const since = url.searchParams.get("since"), from = url.searchParams.get("from");
      const syncedAt = nowIso(); // pris AVANT la requête : aucune mise à jour ne peut passer entre deux vérifications
      const q = since
        ? env.DB.prepare("SELECT * FROM orders WHERE updated_at >= ? ORDER BY created_at DESC LIMIT 500").bind(since)
        : env.DB.prepare("SELECT * FROM orders WHERE created_at >= ? ORDER BY created_at DESC LIMIT 500")
            .bind(from || new Date(Date.now() - 30 * 86400000).toISOString());
      const { results } = await q.all();
      return { commandes: results.map(rowOut), now: syncedAt };
    }
    if (req.method === "POST" && (m = /^\/api\/admin\/commandes\/(\d+)\/statut$/.exec(path))) {
      const statut = body?.statut;
      if (!STATUTS.includes(statut)) throw new HttpError(400, "Statut invalide.");
      const row = await env.DB.prepare("UPDATE orders SET statut = ?, updated_at = ? WHERE id = ? RETURNING *")
        .bind(statut, nowIso(), Number(m[1])).first();
      if (!row) throw new HttpError(404, "Commande introuvable.");
      return rowOut(row);
    }
  }
  throw new HttpError(404, "Introuvable.");
}

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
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
