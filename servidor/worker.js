/* =====================================================================
   ZOEVITA · servidor seguro (Cloudflare Worker "zoevita-api" + D1)

   Princípio: criptografia de ponta a ponta. O prontuário é cifrado no
   aparelho (AES-256-GCM) com a chave do cofre, que só a senha da
   profissional ou o código de recuperação abrem. O servidor guarda:
     - o cofre já cifrado, em versões, com cópias diárias e mensais;
     - a chave do cofre "embrulhada" (ilegível sem a senha);
     - um hash da chave de login (derivada no aparelho; a senha nunca sai dele);
     - o segredo do 2º fator (TOTP, opcional e hoje desligado no app), cifrado com a chave do servidor.
   Nem quem administra a conta Cloudflare consegue ler os prontuários.

   Perfis: a conta criada pelo convite é a da psicóloga responsável (com CRP),
   a única que lê e grava o cofre dos prontuários e suas cópias. Contas de
   equipe (recepção, atendimento), quando existirem, não têm acesso a eles.

   Variáveis (Settings › Variables, todas como Secret):
     PEPPER      texto aleatório longo (pimenta dos hashes)
     TOTP_KEY    32 bytes em base64 (cifra os segredos do 2º fator)
     SETUP_CODE  código de convite para criar a conta (uso único na prática)
     ORIGINS     origens permitidas, separadas por vírgula
   Ligação D1: DB
   Gatilho: cron diário "0 6 * * *" (03h em Recife) para as cópias.
   ===================================================================== */

const VERSION = "1.0.0";
const CHUNK = 1_000_000;                 // 1 MB por linha (limite do D1: 2 MB)
const MAX_BODY = 60_000_000;             // 60 MB por cofre
const SESSION_MAX = 30 * 864e5;          // sessão do aparelho: até 30 dias
const SESSION_IDLE = 3 * 864e5;          // ...ou 3 dias sem uso
const KEEP_RECENT = 30;                  // últimas 30 versões sempre guardadas
const KEEP_DAILY = 30, KEEP_MONTHLY = 13;
const MIN_ITER = 300_000;

/* ---------- utilitários ---------- */
const enc = new TextEncoder();
const b64e = b => { const u = new Uint8Array(b); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64u = b => b64e(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const now = () => Date.now();
async function sha256hex(data) { return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data)); }
async function hmac(keyStr, msg, algo = "SHA-256") {
  const k = await crypto.subtle.importKey("raw", typeof keyStr === "string" ? enc.encode(keyStr) : keyStr, { name: "HMAC", hash: algo }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, typeof msg === "string" ? enc.encode(msg) : msg));
}
function same(a, b) { // comparação em tempo constante
  if (typeof a !== "string" || typeof b !== "string") return false;
  let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const isB64 = (s, min = 1, max = 4096) => typeof s === "string" && s.length >= min && s.length <= max && /^[A-Za-z0-9+/=_-]+$/.test(s);
const normEmail = e => String(e || "").trim().toLowerCase();
const okEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
const dayRecife = (t = now()) => new Date(t - 3 * 3600e3).toISOString().slice(0, 10);
const devName = req => String(req.headers.get("x-zv-device") || "").replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 60);

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }

/* ---------- respostas e CORS ---------- */
function origins(env) { return String(env.ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean); }
const allowed = (req, env, o) => o === new URL(req.url).origin || origins(env).includes(o);
function corsHeaders(req, env) {
  const o = req.headers.get("origin"); const h = {};
  if (o && o !== new URL(req.url).origin && origins(env).includes(o)) {
    h["Access-Control-Allow-Origin"] = o; h["Vary"] = "Origin";
    h["Access-Control-Allow-Headers"] = "authorization, content-type, x-zv-base, x-zv-sha, x-zv-device";
    h["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    h["Access-Control-Expose-Headers"] = "x-zv-version, x-zv-sha";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}
const SEC = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"
};
function json(req, env, body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...SEC, ...corsHeaders(req, env), ...extra } });
}

/* ---------- registro (sem conteúdo clínico) ---------- */
async function ipTag(req, env) { const ip = req.headers.get("cf-connecting-ip") || ""; return ip ? hex(await hmac(env.PEPPER, "ip:" + ip)).slice(0, 16) : ""; }
async function log(env, req, uid, event) {
  try { await env.DB.prepare("INSERT INTO audit (ts,user_id,event,ip,device) VALUES (?,?,?,?,?)").bind(now(), uid || null, event, await ipTag(req, env), devName(req)).run(); } catch (e) { }
}

/* ---------- limite de tentativas ---------- */
async function throttle(env, key, max, windowMs) {
  const t = now(); const r = await env.DB.prepare("SELECT n, until FROM throttle WHERE k=?").bind(key).first();
  if (r && r.until > t && r.n >= max) throw new HttpError(429, "Muitas tentativas. Aguarde alguns minutos e tente de novo.", { retry: Math.ceil((r.until - t) / 1000) });
  if (!r || r.until <= t) await env.DB.prepare("INSERT OR REPLACE INTO throttle (k,n,until) VALUES (?,1,?)").bind(key, t + windowMs).run();
  else await env.DB.prepare("UPDATE throttle SET n=n+1 WHERE k=?").bind(key).run();
}

/* ---------- 2º fator (TOTP, RFC 6238) ---------- */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32e(u) { let bits = 0, v = 0, out = ""; for (const x of u) { v = (v << 8) | x; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += B32[(v << (5 - bits)) & 31]; return out; }
function b32d(s) { let bits = 0, v = 0; const out = []; for (const c of s.replace(/=+$/, "")) { const i = B32.indexOf(c); if (i < 0) continue; v = (v << 5) | i; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return new Uint8Array(out); }
async function totpAt(secret, step) {
  const msg = new Uint8Array(8); let s = step; for (let i = 7; i >= 0; i--) { msg[i] = s & 255; s = Math.floor(s / 256); }
  const h = await hmac(b32d(secret), msg, "SHA-1"); const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, "0");
}
async function totpCheck(secret, code, lastStep) {
  code = String(code || "").replace(/\D/g, ""); if (code.length !== 6) return 0;
  const st = Math.floor(now() / 30000);
  for (const d of [0, -1, 1]) { const s = st + d; if (s <= lastStep) continue; if (same(await totpAt(secret, s), code)) return s; }
  return 0;
}
async function serverKey(env) { return crypto.subtle.importKey("raw", b64d(env.TOTP_KEY), "AES-GCM", false, ["encrypt", "decrypt"]); }
async function sealSecret(env, txt) { const iv = rnd(12); const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await serverKey(env), enc.encode(txt)); return b64e(iv) + "." + b64e(ct); }
async function openSecret(env, s) { const [iv, ct] = String(s).split("."); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(iv) }, await serverKey(env), b64d(ct))); }

/* ---------- sessões ---------- */
async function newSession(env, req, uid) {
  const tok = b64u(rnd(32)), t = now();
  await env.DB.prepare("INSERT INTO sessions (token_hash,user_id,created,last_seen,expires,device) VALUES (?,?,?,?,?,?)").bind(await sha256hex(tok), uid, t, t, t + SESSION_MAX, devName(req)).run();
  return tok;
}
async function auth(env, req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") || "");
  if (!m) throw new HttpError(401, "Entre na sua conta.");
  const th = await sha256hex(m[1]), t = now();
  const s = await env.DB.prepare("SELECT s.*, u.vault_id, u.email, u.name, u.role, u.totp_on FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?").bind(th).first();
  if (!s || s.expires < t || t - s.last_seen > SESSION_IDLE) { if (s) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(th).run(); throw new HttpError(401, "Sua sessão terminou. Entre de novo."); }
  if (t - s.last_seen > 60e3) await env.DB.prepare("UPDATE sessions SET last_seen=? WHERE token_hash=?").bind(t, th).run();
  return { ...s, token_hash: th };
}
const authHash = (env, a) => sha256hex(env.PEPPER + "|auth|" + a);

/* ---------- leitura do corpo ---------- */
async function body(req) { try { const j = await req.json(); if (!j || typeof j !== "object") throw 0; return j; } catch (e) { throw new HttpError(400, "Pedido inválido."); } }
function needKeys(j, keys) { for (const k of keys) if (!isB64(j[k], 8, 8192)) throw new HttpError(400, "Pedido inválido (" + k + ")."); }

/* ---------- cofre ---------- */
async function vaultMeta(env, vid) { return env.DB.prepare("SELECT version, updated, size, chunks, sha, device FROM vaults WHERE id=?").bind(vid).first(); }
async function readVersion(env, vid, version) {
  const rows = await env.DB.prepare("SELECT idx, data FROM blobs WHERE vault_id=? AND version=? ORDER BY idx").bind(vid, version).all();
  const parts = rows.results.map(r => new Uint8Array(r.data)); const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
}
async function writeVersion(env, vid, version, bytes, device, sha) {
  const st = [], n = Math.max(1, Math.ceil(bytes.length / CHUNK));
  for (let i = 0; i < n; i++) st.push(env.DB.prepare("INSERT OR REPLACE INTO blobs (vault_id,version,idx,data) VALUES (?,?,?,?)").bind(vid, version, i, bytes.subarray(i * CHUNK, (i + 1) * CHUNK)));
  st.push(env.DB.prepare("INSERT OR REPLACE INTO versions (vault_id,version,created,size,chunks,sha,device) VALUES (?,?,?,?,?,?,?)").bind(vid, version, now(), bytes.length, n, sha, device));
  // grava em lotes para não passar do tamanho de um pedido
  for (let i = 0; i < st.length; i += 8) await env.DB.batch(st.slice(i, i + 8));
  return { n };
}
async function prune(env, vid) {
  const m = await vaultMeta(env, vid); if (!m) return;
  const keep = "version > ? OR version IN (SELECT version FROM snapshots WHERE vault_id=?)";
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM blobs WHERE vault_id=? AND NOT (${keep})`).bind(vid, m.version - KEEP_RECENT, vid),
    env.DB.prepare(`DELETE FROM versions WHERE vault_id=? AND NOT (${keep})`).bind(vid, m.version - KEEP_RECENT, vid)
  ]);
}

/* ---------- rotas ---------- */
async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, ""), M = req.method;

  if (p === "/api/health" && M === "GET") {
    const u = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    return json(req, env, { ok: true, app: "ZOEVITA", api: VERSION, setup: !u || !u.n });
  }

  /* Criar a conta (só com o código de convite e só enquanto não houver conta) */
  if (p === "/api/setup" && M === "POST") {
    await throttle(env, "setup:" + await ipTag(req, env), 5, 15 * 60e3);
    const j = await body(req); const email = normEmail(j.email);
    if (!env.SETUP_CODE || !same(String(j.setup || ""), env.SETUP_CODE)) { await log(env, req, null, "Código de convite incorreto"); throw new HttpError(403, "Código de convite incorreto."); }
    const has = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    if (has && has.n) throw new HttpError(409, "A conta já foi criada. Entre com o e-mail e a senha.");
    if (!okEmail(email)) throw new HttpError(400, "E-mail inválido.");
    const crp = String(j.crp || "").trim().slice(0, 40); if (!/\d/.test(crp)) throw new HttpError(400, "Informe o CRP da psicóloga responsável.");
    needKeys(j, ["salt", "auth", "wrappedPw", "recSalt", "recAuth", "wrappedRec"]);
    const iter = Math.floor(+j.iter); if (!(iter >= MIN_ITER && iter <= 5e6)) throw new HttpError(400, "Parâmetros de senha fracos.");
    const uid = crypto.randomUUID(), vid = crypto.randomUUID(), t = now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO vaults (id,version,updated) VALUES (?,0,?)").bind(vid, t),
      env.DB.prepare("INSERT INTO users (id,email,name,role,crp,vault_id,kdf_salt,kdf_iter,auth_hash,wrapped_pw,rec_salt,rec_hash,wrapped_rec,created,updated) VALUES (?,?,?,'psicologa',?,?,?,?,?,?,?,?,?,?,?)")
        .bind(uid, email, String(j.name || "").slice(0, 120), crp, vid, j.salt, iter, await authHash(env, j.auth), j.wrappedPw, j.recSalt, await authHash(env, j.recAuth), j.wrappedRec, t, t)
    ]);
    await log(env, req, uid, "Conta criada");
    const token = await newSession(env, req, uid);
    return json(req, env, { token, user: { email, name: j.name || "", role: "psicologa", crp, totp: false }, vault: { version: 0 } });
  }

  /* Parâmetros para o aparelho derivar a chave (não revela se o e-mail existe) */
  if (p === "/api/prelogin" && M === "POST") {
    await throttle(env, "pre:" + await ipTag(req, env), 30, 10 * 60e3);
    const j = await body(req); const email = normEmail(j.email);
    const u = await env.DB.prepare("SELECT kdf_salt, kdf_iter, rec_salt FROM users WHERE email=?").bind(email).first();
    if (u) return json(req, env, { salt: u.kdf_salt, iter: u.kdf_iter, recSalt: u.rec_salt });
    const fake = await hmac(env.PEPPER, "fake:" + email);
    return json(req, env, { salt: b64e(fake.subarray(0, 16)), iter: 600000, recSalt: b64e(fake.subarray(16, 32)) });
  }

  /* Entrar: chave de login + 2º fator */
  if (p === "/api/login" && M === "POST") {
    const ipk = "login:" + await ipTag(req, env); await throttle(env, ipk, 20, 15 * 60e3);
    const j = await body(req); const email = normEmail(j.email); const t = now();
    const u = await env.DB.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
    const bad = async (msg, why) => { if (u) { const f = u.fails + 1; const lock = f >= 5 ? t + Math.min(3600e3, 60e3 * 2 ** (f - 5)) : 0; await env.DB.prepare("UPDATE users SET fails=?, locked_until=? WHERE id=?").bind(f, lock, u.id).run(); await log(env, req, u.id, why); } throw new HttpError(401, msg); };
    if (u && u.locked_until > t) throw new HttpError(429, "Conta bloqueada por tentativas erradas. Aguarde alguns minutos.", { retry: Math.ceil((u.locked_until - t) / 1000) });
    if (!u || !isB64(j.auth, 8) || !same(await authHash(env, j.auth), u.auth_hash)) return bad("E-mail ou senha incorretos.", "Senha incorreta");
    if (u.totp_on) {
      if (!j.code) return json(req, env, { need2fa: true }, 401);
      const step = await totpCheck(await openSecret(env, u.totp_enc), j.code, u.totp_last);
      if (!step) return bad("Código do autenticador incorreto.", "Código do 2º fator incorreto");
      await env.DB.prepare("UPDATE users SET totp_last=? WHERE id=?").bind(step, u.id).run();
    }
    await env.DB.prepare("UPDATE users SET fails=0, locked_until=0 WHERE id=?").bind(u.id).run();
    const token = await newSession(env, req, u.id); await log(env, req, u.id, "Entrada na conta");
    const v = await vaultMeta(env, u.vault_id);
    return json(req, env, { token, user: { email: u.email, name: u.name, role: u.role, crp: u.crp, totp: !!u.totp_on }, wrappedPw: u.wrapped_pw, vault: v });
  }

  /* Recuperar acesso com o código de recuperação: define nova senha e desliga o 2º fator */
  if (p === "/api/recover" && M === "POST") {
    await throttle(env, "rec:" + await ipTag(req, env), 8, 60 * 60e3);
    const j = await body(req); const email = normEmail(j.email);
    const u = await env.DB.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
    if (!u || !isB64(j.recAuth, 8) || !same(await authHash(env, j.recAuth), u.rec_hash)) { if (u) await log(env, req, u.id, "Código de recuperação incorreto"); throw new HttpError(401, "E-mail ou código de recuperação incorretos."); }
    if (j.step === "keys") return json(req, env, { wrappedRec: u.wrapped_rec });
    needKeys(j, ["salt", "auth", "wrappedPw"]);
    const iter = Math.floor(+j.iter); if (!(iter >= MIN_ITER && iter <= 5e6)) throw new HttpError(400, "Parâmetros de senha fracos.");
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET kdf_salt=?, kdf_iter=?, auth_hash=?, wrapped_pw=?, totp_on=0, totp_enc=NULL, totp_last=0, fails=0, locked_until=0, updated=? WHERE id=?").bind(j.salt, iter, await authHash(env, j.auth), j.wrappedPw, now(), u.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(u.id)
    ]);
    await log(env, req, u.id, "Acesso recuperado com o código; nova senha; 2º fator desligado; todos os aparelhos desconectados");
    const token = await newSession(env, req, u.id);
    return json(req, env, { token, user: { email: u.email, name: u.name, role: u.role, crp: u.crp, totp: false }, vault: await vaultMeta(env, u.vault_id) });
  }

  /* daqui em diante, só com sessão */
  const s = await auth(env, req);

  if (p === "/api/me" && M === "GET") {
    const u = await env.DB.prepare("SELECT email, name, role, crp, totp_on, wrapped_pw FROM users WHERE id=?").bind(s.user_id).first();
    const ss = await env.DB.prepare("SELECT device, created, last_seen, token_hash FROM sessions WHERE user_id=? ORDER BY last_seen DESC").bind(s.user_id).all();
    return json(req, env, { user: { email: u.email, name: u.name, role: u.role, crp: u.crp, totp: !!u.totp_on }, wrappedPw: u.role === "psicologa" ? u.wrapped_pw : null, vault: u.role === "psicologa" ? await vaultMeta(env, s.vault_id) : null,
      sessions: ss.results.map(x => ({ device: x.device, created: x.created, last: x.last_seen, me: x.token_hash === s.token_hash })) });
  }
  if (p === "/api/logout" && M === "POST") { await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(s.token_hash).run(); await log(env, req, s.user_id, "Saída da conta"); return json(req, env, { ok: true }); }
  if (p === "/api/logout-all" && M === "POST") { await env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").bind(s.user_id, s.token_hash).run(); await log(env, req, s.user_id, "Outros aparelhos desconectados"); return json(req, env, { ok: true }); }

  /* 2º fator: gerar e confirmar */
  if (p === "/api/2fa/start" && M === "POST") {
    const secret = b32e(rnd(20));
    await env.DB.prepare("UPDATE users SET totp_enc=?, totp_on=0, totp_last=0 WHERE id=? AND totp_on=0").bind(await sealSecret(env, secret), s.user_id).run();
    const u = await env.DB.prepare("SELECT totp_on FROM users WHERE id=?").bind(s.user_id).first();
    if (u.totp_on) throw new HttpError(409, "O 2º fator já está ligado.");
    const label = encodeURIComponent("ZOEVITA:" + s.email);
    return json(req, env, { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=ZOEVITA&algorithm=SHA1&digits=6&period=30` });
  }
  if (p === "/api/2fa/confirm" && M === "POST") {
    const j = await body(req); const u = await env.DB.prepare("SELECT totp_enc, totp_on, totp_last FROM users WHERE id=?").bind(s.user_id).first();
    if (!u.totp_enc || u.totp_on) throw new HttpError(409, "Gere um novo código primeiro.");
    const step = await totpCheck(await openSecret(env, u.totp_enc), j.code, u.totp_last);
    if (!step) throw new HttpError(400, "Código incorreto. Confira o horário do celular e tente de novo.");
    await env.DB.prepare("UPDATE users SET totp_on=1, totp_last=?, updated=? WHERE id=?").bind(step, now(), s.user_id).run();
    await log(env, req, s.user_id, "2º fator ligado"); return json(req, env, { ok: true });
  }

  /* Trocar a senha (pede a chave atual e, com 2º fator ligado, o código) */
  if (p === "/api/password" && M === "POST") {
    const j = await body(req); const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(s.user_id).first();
    if (!isB64(j.oldAuth, 8) || !same(await authHash(env, j.oldAuth), u.auth_hash)) { await log(env, req, u.id, "Senha atual incorreta ao trocar a senha"); throw new HttpError(401, "Senha atual incorreta."); }
    if (u.totp_on) { const step = await totpCheck(await openSecret(env, u.totp_enc), j.code, u.totp_last); if (!step) throw new HttpError(401, "Código do autenticador incorreto."); await env.DB.prepare("UPDATE users SET totp_last=? WHERE id=?").bind(step, u.id).run(); }
    needKeys(j, ["salt", "auth", "wrappedPw"]);
    const iter = Math.floor(+j.iter); if (!(iter >= MIN_ITER && iter <= 5e6)) throw new HttpError(400, "Parâmetros de senha fracos.");
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET kdf_salt=?, kdf_iter=?, auth_hash=?, wrapped_pw=?, updated=? WHERE id=?").bind(j.salt, iter, await authHash(env, j.auth), j.wrappedPw, now(), u.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").bind(u.id, s.token_hash)
    ]);
    await log(env, req, u.id, "Senha trocada; outros aparelhos desconectados"); return json(req, env, { ok: true });
  }

  /* Prontuários e cópias: só a psicóloga responsável */
  if ((p.startsWith("/api/vault") || p.startsWith("/api/snapshots")) && s.role !== "psicologa") { await log(env, req, s.user_id, "Acesso negado a prontuários (perfil sem CRP)"); throw new HttpError(403, "Somente a psicóloga responsável acessa os prontuários e as cópias."); }

  /* Cofre: ler o estado atual, baixar e enviar (com controle de versão) */
  if (p === "/api/vault" && M === "GET") return json(req, env, { vault: await vaultMeta(env, s.vault_id) });
  if (p === "/api/vault/data" && M === "GET") {
    const m = await vaultMeta(env, s.vault_id); const v = url.searchParams.has("v") ? Math.floor(+url.searchParams.get("v")) : m.version;
    if (!v) return new Response(null, { status: 204, headers: { ...SEC, ...corsHeaders(req, env) } });
    const meta = await env.DB.prepare("SELECT sha FROM versions WHERE vault_id=? AND version=?").bind(s.vault_id, v).first();
    if (!meta) throw new HttpError(404, "Versão não encontrada.");
    const bytes = await readVersion(env, s.vault_id, v);
    if (v !== m.version) await log(env, req, s.user_id, "Cópia antiga do cofre baixada (versão " + v + ")");
    return new Response(bytes, { headers: { "content-type": "application/octet-stream", "x-zv-version": String(v), "x-zv-sha": meta.sha, ...SEC, ...corsHeaders(req, env) } });
  }
  if (p === "/api/vault" && M === "PUT") {
    const base = Math.floor(+req.headers.get("x-zv-base")); const len = +req.headers.get("content-length") || 0;
    if (len > MAX_BODY) throw new HttpError(413, "Os dados passaram do limite do servidor.");
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_BODY) throw new HttpError(400, "Envio vazio ou grande demais.");
    if (bytes[0] !== 0x5a || bytes[1] !== 0x56) throw new HttpError(400, "Formato inválido: o servidor só aceita dados cifrados pela ZOEVITA."); // "ZV"
    // A integridade é garantida pela criptografia (AES-GCM rejeita qualquer alteração ao abrir no aparelho).
    // O servidor guarda a impressão SHA-256 calculada pelo aparelho, sem refazer a conta (economiza CPU no plano gratuito).
    const sha = String(req.headers.get("x-zv-sha") || ""); if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, "Envio sem impressão digital válida.");
    const m = await vaultMeta(env, s.vault_id);
    if (base !== m.version) return json(req, env, { conflict: true, vault: m }, 409);
    const next = m.version + 1, device = devName(req);
    const w = await writeVersion(env, s.vault_id, next, bytes, device, sha);
    const r = await env.DB.prepare("UPDATE vaults SET version=?, updated=?, size=?, chunks=?, sha=?, device=? WHERE id=? AND version=?").bind(next, now(), bytes.length, w.n, sha, device, s.vault_id, base).run();
    if (!r.meta.changes) { await env.DB.batch([env.DB.prepare("DELETE FROM blobs WHERE vault_id=? AND version=?").bind(s.vault_id, next), env.DB.prepare("DELETE FROM versions WHERE vault_id=? AND version=?").bind(s.vault_id, next)]); return json(req, env, { conflict: true, vault: await vaultMeta(env, s.vault_id) }, 409); }
    if (next === 1) await log(env, req, s.user_id, "Primeiro envio do cofre ao servidor");
    await prune(env, s.vault_id);
    return json(req, env, { ok: true, vault: await vaultMeta(env, s.vault_id) });
  }

  /* Cópias guardadas no servidor */
  if (p === "/api/snapshots" && M === "GET") {
    const r = await env.DB.prepare("SELECT s.kind, s.day, s.version, s.created, v.size, v.device FROM snapshots s JOIN versions v ON v.vault_id=s.vault_id AND v.version=s.version WHERE s.vault_id=? ORDER BY s.created DESC LIMIT 100").bind(s.vault_id).all();
    const rec = await env.DB.prepare("SELECT version, created, size, device FROM versions WHERE vault_id=? ORDER BY version DESC LIMIT 10").bind(s.vault_id).all();
    return json(req, env, { snapshots: r.results, recent: rec.results, vault: await vaultMeta(env, s.vault_id) });
  }
  if (p === "/api/snapshots/restore" && M === "POST") {
    const j = await body(req); const v = Math.floor(+j.version); const m = await vaultMeta(env, s.vault_id);
    const meta = await env.DB.prepare("SELECT * FROM versions WHERE vault_id=? AND version=?").bind(s.vault_id, v).first();
    if (!meta) throw new HttpError(404, "Cópia não encontrada.");
    if (v === m.version) return json(req, env, { ok: true, vault: m });
    const bytes = await readVersion(env, s.vault_id, v);
    await env.DB.prepare("INSERT OR REPLACE INTO snapshots (vault_id,kind,day,version,created) VALUES (?,?,?,?,?)").bind(s.vault_id, "antes-restaurar", new Date().toISOString(), m.version, now()).run();
    const next = m.version + 1; const w = await writeVersion(env, s.vault_id, next, bytes, "restauração da versão " + v, meta.sha);
    await env.DB.prepare("UPDATE vaults SET version=?, updated=?, size=?, chunks=?, sha=?, device=? WHERE id=?").bind(next, now(), bytes.length, w.n, meta.sha, "restauração da versão " + v, s.vault_id).run();
    const old = await env.DB.prepare("SELECT day FROM snapshots WHERE vault_id=? AND kind='antes-restaurar' ORDER BY created DESC LIMIT -1 OFFSET 10").bind(s.vault_id).all();
    for (const o of old.results) await env.DB.prepare("DELETE FROM snapshots WHERE vault_id=? AND kind='antes-restaurar' AND day=?").bind(s.vault_id, o.day).run();
    await log(env, req, s.user_id, `Cópia do servidor restaurada (versão ${v}); estado anterior guardado`);
    return json(req, env, { ok: true, vault: await vaultMeta(env, s.vault_id) });
  }

  if (p === "/api/audit" && M === "GET") {
    const r = await env.DB.prepare("SELECT ts, event, ip, device FROM audit WHERE user_id=? ORDER BY ts DESC LIMIT 200").bind(s.user_id).all();
    return json(req, env, { events: r.results });
  }

  throw new HttpError(404, "Endereço não encontrado.");
}

/* ---------- cópias diárias e limpeza (cron) ---------- */
async function daily(env) {
  const t = now(), day = dayRecife(t), month = day.slice(0, 7) + "-01";
  const vs = await env.DB.prepare("SELECT id, version FROM vaults WHERE version > 0").all();
  for (const v of vs.results) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO snapshots (vault_id,kind,day,version,created) VALUES (?,?,?,?,?)").bind(v.id, "diaria", day, v.version, t),
      env.DB.prepare("INSERT OR IGNORE INTO snapshots (vault_id,kind,day,version,created) VALUES (?,?,?,?,?)").bind(v.id, "mensal", month, v.version, t),
      env.DB.prepare("DELETE FROM snapshots WHERE vault_id=? AND kind='diaria' AND day < ?").bind(v.id, dayRecife(t - KEEP_DAILY * 864e5)),
      env.DB.prepare("DELETE FROM snapshots WHERE vault_id=? AND kind='mensal' AND day < ?").bind(v.id, dayRecife(t - KEEP_MONTHLY * 31 * 864e5))
    ]);
    await prune(env, v.id);
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires < ? OR last_seen < ?").bind(t, t - SESSION_IDLE),
    env.DB.prepare("DELETE FROM throttle WHERE until < ?").bind(t),
    env.DB.prepare("DELETE FROM audit WHERE ts < ?").bind(t - 5 * 365 * 864e5)
  ]);
}

/* ---------- só no ambiente de teste: serve o app a partir de um ramo do GitHub ---------- */
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", json: "application/json", webmanifest: "application/manifest+json", png: "image/png", svg: "image/svg+xml", woff2: "font/woff2", webp: "image/webp", pdf: "application/pdf" };
async function appFromSource(req, env, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Método não permitido", { status: 405 });
  let path = url.pathname; if (path.endsWith("/")) path += "index.html";
  if (path.includes("..") || /^\/(servidor|app|\.github|docs)\//.test(path)) return new Response("Não encontrado", { status: 404 });
  const r = await fetch(env.APP_SOURCE + path, { cf: { cacheTtl: 30 } });
  if (!r.ok) return new Response("Não encontrado", { status: 404 });
  const ext = (path.split(".").pop() || "").toLowerCase();
  return new Response(r.body, { headers: { "content-type": TYPES[ext] || "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "strict-transport-security": "max-age=31536000", "x-robots-tag": "noindex" } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.APP_SOURCE ? appFromSource(req, env, url) : new Response("ZOEVITA · servidor seguro", { status: 404, headers: SEC });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req, env) });
    const o = req.headers.get("origin");
    if (o && !allowed(req, env, o)) return json(req, env, { error: "Origem não permitida." }, 403);
    try { return await route(req, env, url); }
    catch (e) {
      if (e instanceof HttpError) return json(req, env, { error: e.message, ...(e.extra || {}) }, e.status, e.extra && e.extra.retry ? { "Retry-After": String(e.extra.retry) } : {});
      console.error("erro", e && e.stack || e);
      return json(req, env, { error: "Erro no servidor. Seus dados continuam guardados no aparelho." }, 500);
    }
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(daily(env)); },
  _test: { daily, totpAt, b32e }
};
