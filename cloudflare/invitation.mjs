// Crée un code d'invitation à usage unique (valable 7 jours) pour créer ou réinitialiser un compte administrateur.
// Usage, dans le dossier cloudflare :
//   node invitation.mjs            → base en ligne (Cloudflare)
//   node invitation.mjs --local    → base locale de test (wrangler dev)
// Seule l'empreinte du code est enregistrée dans la base. La personne ouvre ensuite le lien affiché
// et choisit elle-même son e-mail et son mot de passe.
import { createHash, randomInt, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const code = Array.from({ length: 10 }, () => CHARS[randomInt(32)]).join("");
const hash = createHash("sha256").update(code).digest("hex");
const exp = new Date(Date.now() + 7 * 86400000).toISOString();
const sql = `DELETE FROM invitations WHERE expires_at < '${new Date().toISOString()}'; ` +
  `INSERT INTO invitations (code_hash, expires_at) VALUES ('${hash}', '${exp}');`;

const local = process.argv.includes("--local");
const tmp = join(tmpdir(), `bio-invit-${randomBytes(6).toString("hex")}.sql`);
writeFileSync(tmp, sql);
try {
  execFileSync("npx", ["wrangler", "d1", "execute", "bio-divoire", local ? "--local" : "--remote", "--yes", `--file="${tmp}"`],
    { stdio: ["ignore", "ignore", "inherit"], shell: true });
} finally { rmSync(tmp, { force: true }); }
const site = local ? "http://localhost:8672" : "https://amadoutraore-debug.github.io/bio-divoire";
console.log(`\nCode d'invitation : ${code}  (valable 7 jours, une seule fois)`);
console.log(`Lien : ${site}/admin.html#invitation=${code}`);
