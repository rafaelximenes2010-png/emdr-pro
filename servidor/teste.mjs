// Teste de ponta a ponta do servidor seguro ZOEVITA.
// Uso: com "npx wrangler dev" rodando (servidor/), rode:  node servidor/teste.mjs [endereço] [código de convite]
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
await import("../lib/servidor.js");
const ZVC = globalThis.ZVC;
const BASE = process.argv[2] || "http://127.0.0.1:8787";
const SETUP = process.argv[3] || "TESTE-LOCAL-123";
const EMAIL = "teste+" + Date.now() + "@exemplo.com.br";
let token = "", ok = 0;
const step = (m) => { ok++; console.log("✓ " + m); };

async function call(path, { method, json, body, headers = {}, auth = true, origin } = {}) {
  const h = { "x-zv-device": "Teste automático", ...headers };
  if (auth && token) h.authorization = "Bearer " + token;
  if (origin) h.origin = origin;
  if (json !== undefined) { h["content-type"] = "application/json"; body = JSON.stringify(json); }
  const r = await fetch(BASE + path, { method: method || (body ? "POST" : "GET"), headers: h, body });
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : new Uint8Array(await r.arrayBuffer());
  return { status: r.status, data, headers: r.headers };
}
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32d(s) { let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
function totp(secret, offset = 0) {
  const st = Math.floor(Date.now() / 30000) + offset; const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(st));
  const h = createHmac("sha1", b32d(secret)).update(msg).digest(); const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0");
}

// dados de exemplo (fictícios)
const S = { patients: [{ id: "p1", name: "Paciente Fictício Teste", cpf: "000.000.000-00" }], appts: [], clinical: { p1: { queixa: "Texto clínico secreto de teste" } }, audit: [] };

// 1. saúde
let r = await call("/api/health", { auth: false }); assert.equal(r.status, 200); assert.equal(r.data.ok, true); step("servidor responde");

// 2. criar conta
const PW = "frase de teste segura 2026", salt = ZVC.newSalt(), recSalt = ZVC.newSalt(), REC = ZVC.recoveryCode();
const d = await ZVC.fromPassword(PW, salt, ZVC.ITER), rc = await ZVC.fromRecovery(REC, recSalt);
const vk = await ZVC.newVaultKey();
const setup = { email: EMAIL, name: "Teste", salt, iter: ZVC.ITER, auth: d.auth, wrappedPw: await ZVC.wrap(vk, d.kek), recSalt, recAuth: rc.auth, wrappedRec: await ZVC.wrap(vk, rc.kek) };
r = await call("/api/setup", { json: { ...setup, setup: "errado" }, auth: false }); assert.equal(r.status, 403); step("convite errado é recusado");
r = await call("/api/setup", { json: { ...setup, setup: SETUP, iter: 1000 }, auth: false }); assert.equal(r.status, 400); step("parâmetros de senha fracos são recusados");
r = await call("/api/setup", { json: { ...setup, setup: SETUP }, auth: false }); assert.equal(r.status, 400); step("conta sem CRP é recusada");
setup.crp = "CRP 00/00000";
r = await call("/api/setup", { json: { ...setup, setup: SETUP }, auth: false });
if (r.status === 409) { console.log("(já existe conta neste banco: rode com um banco limpo)"); process.exit(2); }
assert.equal(r.status, 200, JSON.stringify(r.data)); token = r.data.token; assert.equal(r.data.user.role, "psicologa"); step("conta da psicóloga criada, com CRP");
r = await call("/api/setup", { json: { ...setup, email: "outra@exemplo.com", setup: SETUP }, auth: false }); assert.equal(r.status, 409); step("só uma conta pode ser criada com o convite");

// 3. sem 2º fator, nada de prontuário
r = await call("/api/vault"); assert.equal(r.status, 200); step("cofre disponível só com e-mail e senha (sem app autenticador)");

// 4. 2º fator: recurso opcional do servidor (o app não oferece hoje); testado para não quebrar
r = await call("/api/2fa/start", { method: "POST" }); assert.equal(r.status, 200); const SECRET = r.data.secret; assert.match(r.data.uri, /^otpauth:\/\/totp\//);
r = await call("/api/2fa/confirm", { json: { code: "000000" } }); assert.equal(r.status, 400); step("código errado do autenticador é recusado");
r = await call("/api/2fa/confirm", { json: { code: totp(SECRET) } }); assert.equal(r.status, 200); step("2º fator opcional funciona se um dia for ligado");

// 5. enviar cofre cifrado
const sealed = await ZVC.seal(vk, S);
assert.ok(!Buffer.from(sealed).toString("latin1").includes("Fictício") && !Buffer.from(sealed).includes("Texto clínico"), "dados em claro no envio");
const put = async (bytes, base) => call("/api/vault", { method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream", "x-zv-base": String(base), "x-zv-sha": await ZVC.sha(bytes) } });
r = await call("/api/vault", { method: "PUT", body: Buffer.from(JSON.stringify(S)), headers: { "x-zv-base": "0", "x-zv-sha": "0".repeat(64) } }); assert.equal(r.status, 400); step("servidor recusa dados não cifrados");
r = await put(sealed, 0); assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.vault.version, 1); step("cofre cifrado enviado (versão 1)");
r = await put(sealed, 0); assert.equal(r.status, 409); assert.equal(r.data.conflict, true); step("envio com versão velha vira conflito (não sobrescreve)");

// 6. baixar e abrir
r = await call("/api/vault/data"); assert.equal(r.status, 200); const back = await ZVC.open(vk, r.data); assert.deepEqual(back, S); step("cofre baixado e aberto igual ao original");
await assert.rejects(ZVC.open(await ZVC.newVaultKey(), r.data)); step("outra chave não abre o cofre");

// 7. cofre grande (vários pedaços de 1 MB)
const big = { ...S, notes: Array.from({ length: 7000 }, (_, i) => ({ id: i, t: [...crypto.getRandomValues(new Uint8Array(400))].map(x => x.toString(36)).join("") })) };
const bigSealed = await ZVC.seal(vk, big); assert.ok(bigSealed.length > 2_000_000, "teste grande pequeno demais: " + bigSealed.length);
r = await put(bigSealed, 1); assert.equal(r.status, 200, JSON.stringify(r.data)); assert.ok(r.data.vault.chunks >= 3);
r = await call("/api/vault/data"); assert.deepEqual(await ZVC.open(vk, r.data), big); step(`cofre de ${(bigSealed.length / 1e6).toFixed(1)} MB em ${Math.ceil(bigSealed.length / 1e6)} pedaços, íntegro`);
r = await put(sealed, 2); assert.equal(r.status, 200); assert.equal(r.data.vault.version, 3);

// 8. entrar de novo (senha + 2º fator), outro aparelho
const tok1 = token; token = "";
r = await call("/api/prelogin", { json: { email: EMAIL }, auth: false }); assert.equal(r.data.salt, salt);
const fake = await call("/api/prelogin", { json: { email: "naoexiste@exemplo.com" }, auth: false }); assert.equal(fake.status, 200); assert.ok(fake.data.salt);
const fake2 = await call("/api/prelogin", { json: { email: "naoexiste@exemplo.com" }, auth: false }); assert.equal(fake.data.salt, fake2.data.salt); step("pré-login não revela se o e-mail existe");
const dl = await ZVC.fromPassword(PW, r.data.salt, r.data.iter);
r = await call("/api/login", { json: { email: EMAIL, auth: dl.auth }, auth: false }); assert.equal(r.status, 401); assert.equal(r.data.need2fa, true); step("senha certa sem código pede o 2º fator");
r = await call("/api/login", { json: { email: EMAIL, auth: dl.auth, code: totp(SECRET, 1) }, auth: false }); assert.equal(r.status, 200, JSON.stringify(r.data)); token = r.data.token;
const vk2 = await ZVC.unwrap(r.data.wrappedPw, dl.kek, false);
r = await call("/api/vault/data"); assert.deepEqual(await ZVC.open(vk2, r.data), S); step("outro aparelho entra com senha + código e abre os dados");
r = await call("/api/login", { json: { email: EMAIL, auth: dl.auth, code: totp(SECRET, 1) }, auth: false }); assert.equal(r.status, 401); step("o mesmo código não pode ser usado duas vezes");
r = await call("/api/me"); assert.equal(r.data.sessions.length, 2); step("lista de aparelhos conectados");
r = await call("/api/logout-all", { method: "POST" }); assert.equal(r.status, 200);
{ const t = token; token = tok1; r = await call("/api/vault"); assert.equal(r.status, 401); token = t; } step("desconectar os outros aparelhos funciona");

// 9. cópias (cron diário) e restauração
r = await fetch(BASE + "/cdn-cgi/handler/scheduled?cron=0+6+*+*+*"); assert.equal(r.status, 200); await new Promise(z => setTimeout(z, 800));
r = await call("/api/snapshots"); assert.ok(r.data.snapshots.some(x => x.kind === "diaria")); assert.ok(r.data.snapshots.some(x => x.kind === "mensal")); step("cópia diária e mensal criadas pelo agendamento");
r = await call("/api/snapshots/restore", { json: { version: 2 } }); assert.equal(r.status, 200); assert.equal(r.data.vault.version, 4);
r = await call("/api/vault/data"); assert.deepEqual(await ZVC.open(vk2, r.data), big);
r = await call("/api/snapshots"); assert.ok(r.data.snapshots.some(x => x.kind === "antes-restaurar" && x.version === 3)); step("restaurar a versão 2 funciona e guarda a versão anterior");
r = await call("/api/audit"); assert.ok(r.data.events.length > 5); assert.ok(!JSON.stringify(r.data).includes("Fictício")); step("registro de acessos sem conteúdo clínico");

// 10. trocar senha
const PW2 = "outra frase de teste 2027"; const salt2 = ZVC.newSalt(); const d2 = await ZVC.fromPassword(PW2, salt2, ZVC.ITER);
const vkx = await ZVC.unwrap((await call("/api/me")).data.wrappedPw, dl.kek, true);
// o login usou o código do próximo intervalo de 30 s; espera o intervalo virar para não repetir código
{ const s0 = Math.floor(Date.now() / 30000); while (Math.floor(Date.now() / 30000) === s0) await new Promise(z => setTimeout(z, 500)); }
r = await call("/api/password", { json: { oldAuth: dl.auth, code: totp(SECRET, 1), salt: salt2, iter: ZVC.ITER, auth: d2.auth, wrappedPw: await ZVC.wrap(vkx, d2.kek) } });
assert.equal(r.status, 200, JSON.stringify(r.data)); step("senha trocada (com 2º fator)");

// 11. recuperação com o código
token = "";
r = await call("/api/recover", { json: { email: EMAIL, recAuth: (await ZVC.fromRecovery("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF", recSalt)).auth, step: "keys" }, auth: false }); assert.equal(r.status, 401); step("código de recuperação errado é recusado");
const rr = await ZVC.fromRecovery(REC.toLowerCase(), (await call("/api/prelogin", { json: { email: EMAIL }, auth: false })).data.recSalt);
r = await call("/api/recover", { json: { email: EMAIL, recAuth: rr.auth, step: "keys" }, auth: false }); assert.equal(r.status, 200);
const vkr = await ZVC.unwrap(r.data.wrappedRec, rr.kek, true);
const PW3 = "terceira frase de teste 2028", salt3 = ZVC.newSalt(), d3 = await ZVC.fromPassword(PW3, salt3, ZVC.ITER);
r = await call("/api/recover", { json: { email: EMAIL, recAuth: rr.auth, salt: salt3, iter: ZVC.ITER, auth: d3.auth, wrappedPw: await ZVC.wrap(vkr, d3.kek) }, auth: false }); assert.equal(r.status, 200); token = r.data.token;
r = await call("/api/vault"); assert.equal(r.status, 200); step("recuperação: nova senha funciona (e desliga o 2º fator, se houver)");
r = await call("/api/2fa/start", { method: "POST" }); const SECRET2 = r.data.secret; r = await call("/api/2fa/confirm", { json: { code: totp(SECRET2) } }); assert.equal(r.status, 200);
r = await call("/api/vault/data"); assert.deepEqual(await ZVC.open(vkr, r.data), big); step("depois da recuperação os prontuários abrem com a nova senha");
const old = await call("/api/login", { json: { email: EMAIL, auth: d2.auth, code: totp(SECRET2, 1) }, auth: false }); assert.equal(old.status, 401); step("senha antiga deixa de funcionar");

// 12. origem não permitida
r = await call("/api/health", { auth: false, origin: "https://site-estranho.com" }); assert.equal(r.status, 403); step("outros sites não conseguem usar o servidor");

// 13. bloqueio por tentativas
token = "";
let last; for (let i = 0; i < 6; i++) last = await call("/api/login", { json: { email: EMAIL, auth: dl.auth }, auth: false });
assert.equal(last.status, 429); step("conta bloqueia depois de 5 senhas erradas");

console.log(`\n${ok} verificações passaram.`);
