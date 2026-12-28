/* Bio d'Ivoire — outils communs aux espaces vendeur et livreur (connexion, alertes, GPS, photos). */
const $ = s => document.querySelector(s);
const CFG = window.BIO_CONFIG || {}, API = (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && CFG.API_LOCALE) || CFG.API || '';
const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => Math.round(n).toLocaleString('fr-FR').replace(/\s/g, ' ') + ' FCFA';
const telHref = t => 'tel:' + String(t).replace(/[^0-9+]/g, '');
function wa(tel){ let d = String(tel).replace(/\D/g, ''); if (d.length === 10) d = '225' + d; return 'https://wa.me/' + d; }
const mapUrl = (lat, lng) => `https://www.google.com/maps?q=${lat},${lng}`;
const dirUrl = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
const dateFr = iso => { const d = new Date(iso); return d.toLocaleDateString('fr-FR') + ' à ' + d.toLocaleTimeString('fr-FR', {hour: '2-digit', minute: '2-digit'}); };

const Espace = {
  role: '', key: '', token: '', onLogout: null,
  init(role){ this.role = role; this.key = 'bio_token_' + role; this.token = localStorage.getItem(this.key) || ''; },
  async api(path, opts = {}){
    const r = await fetch(API + path, {...opts, headers: {'Content-Type': 'application/json', ...(this.token ? {Authorization: 'Bearer ' + this.token} : {})}});
    const d = await r.json().catch(() => null);
    if (r.status === 401 && this.token && path !== '/api/login') { this.forget(); if (this.onLogout) this.onLogout((d && d.error) || 'Session expirée, reconnectez-vous.'); throw new Error('401'); }
    if (!r.ok) throw new Error((d && d.error) || 'Erreur ' + r.status);
    return d;
  },
  save(token){ this.token = token; localStorage.setItem(this.key, token); },
  forget(){ this.token = ''; localStorage.removeItem(this.key); },
  async logout(){ try { await this.api('/api/logout', {method: 'POST'}); } catch (e) {} this.forget(); location.reload(); },
  errText(e){ return e.message === 'Failed to fetch' ? 'Pas de connexion Internet. Réessayez.' : e.message; }
};

/* ---------- Alertes : son, titre de l'onglet, notification ---------- */
const Alerte = {
  unread: 0, base: document.title,
  beep(){
    try {
      const a = new (window.AudioContext || window.webkitAudioContext)();
      [0, .28, .56].forEach(t => { const o = a.createOscillator(), g = a.createGain(); o.frequency.value = t === .28 ? 1175 : 880; o.connect(g); g.connect(a.destination); g.gain.setValueAtTime(.25, a.currentTime + t); g.gain.exponentialRampToValueAtTime(.001, a.currentTime + t + .22); o.start(a.currentTime + t); o.stop(a.currentTime + t + .24); });
    } catch (e) {}
  },
  show(title, body, tag){
    this.unread++; this.beep();
    $('#alert-txt').textContent = this.unread > 1 ? `${this.unread} nouveautés — touchez pour les voir` : title + (body ? ' — ' + body : '');
    $('#alert').classList.add('show');
    document.title = `(${this.unread}) ${title}`;
    try { if ('Notification' in window && Notification.permission === 'granted') new Notification(title, {body: body || '', tag: tag || title}); } catch (e) {}
  },
  clear(){ this.unread = 0; $('#alert').classList.remove('show'); document.title = this.base; },
  button(){
    const b = $('#notif');
    if (!b) return;
    if (!('Notification' in window)) { b.hidden = true; return; }
    if (Notification.permission === 'granted') { b.textContent = 'Notifications activées ✓'; b.classList.remove('y'); b.classList.add('ghost'); }
    else if (Notification.permission === 'denied') { b.textContent = 'Notifications bloquées'; b.disabled = true; }
    b.onclick = () => { this.beep(); if ('Notification' in window) Notification.requestPermission().then(() => this.button()); };
  }
};
document.addEventListener('click', e => { if (e.target.closest('#alert')) Alerte.clear(); });
addEventListener('focus', () => { if (Alerte.unread) Alerte.clear(); });

/* ---------- Position GPS ---------- */
function gps(out, done){
  if (!navigator.geolocation) { out.textContent = 'La localisation est impossible sur cet appareil.'; out.className = 'msg err'; return; }
  out.textContent = 'Recherche de la position…'; out.className = 'msg';
  navigator.geolocation.getCurrentPosition(p => {
    const pos = {lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6), precision_m: Math.round(p.coords.accuracy)};
    out.innerHTML = `✓ Position trouvée (± ${pos.precision_m} m) — <a href="${mapUrl(pos.lat, pos.lng)}" target="_blank" rel="noopener">vérifier sur la carte</a>`; out.className = 'msg ok';
    done(pos);
  }, e => {
    out.textContent = e.code === 1 ? 'Localisation refusée : autorisez la position pour ce site, puis réessayez.' : 'Position introuvable : activez le GPS, puis réessayez.'; out.className = 'msg err';
  }, {enableHighAccuracy: true, timeout: 20000, maximumAge: 0});
}

/* ---------- Photo réduite à 800 px ---------- */
function reduirePhoto(file){
  return new Promise((ok, ko) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, 800 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); ok(c.toDataURL('image/jpeg', .82));
    };
    img.onerror = () => ko(new Error('Cette image ne peut pas être lue. Essayez une photo JPG ou PNG.'));
    img.src = url;
  });
}
const imgUrl = p => !p.img ? '' : p.img.startsWith('/api/') ? API + p.img : p.img;
