// Teste das telas do servidor seguro em dois aparelhos simulados (jsdom), contra o "npx wrangler dev" local.
// Uso: npm i jsdom fake-indexeddb  e  node servidor/teste-telas.mjs
import { JSDOM, VirtualConsole } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import fs from "node:fs";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";

const ROOT = new URL("../", import.meta.url).pathname;
const BASE = "http://localhost:8787/";
const wait = ms => new Promise(r => setTimeout(r, ms));
let ok = 0; const step = m => { ok++; console.log("✓ " + m); };

function html() {
  let h = fs.readFileSync(ROOT + "index.html", "utf8");
  for (const f of ["legal/conteudo.js", "lib/servidor.js"]) {
    const tag = `<script src="${f}"></script>`; assert.ok(h.includes(tag), f);
    h = h.replace(tag, () => `<script>${fs.readFileSync(ROOT + f, "utf8")}</script>`);
  }
  return h.replace(/<link[^>]+stylesheet[^>]*>/g, "");
}
const HTML = html();

async function device(name, query = "") {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { const m = String(e && e.message || e); if (!/Not implemented|canvas|scrollTo|getContext/.test(m)) errors.push(m); });
  vc.on("error", e => errors.push(String(e)));
  const dom = new JSDOM(HTML, {
    url: BASE + query, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.indexedDB = new IDBFactory(); w.IDBKeyRange = IDBKeyRange;
      Object.defineProperty(w, "crypto", { value: globalThis.crypto });
      w.fetch = (u, o) => fetch(new URL(u, w.location.href), o);
      w.AbortController = AbortController; w.Response = Response; w.Blob = Blob; w.Headers = Headers;
      w.CompressionStream = CompressionStream; w.DecompressionStream = DecompressionStream;
      w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder; w.structuredClone = structuredClone;
      w.matchMedia = () => ({ matches: false, addListener() { }, removeListener() { }, addEventListener() { }, removeEventListener() { } });
      w.scrollTo = () => { }; w.HTMLElement.prototype.scrollIntoView = () => { };
      Object.defineProperty(w.navigator, "userAgent", { value: name === "A" ? "Mozilla/5.0 (Macintosh) Chrome/140 Safari/537" : "Mozilla/5.0 (iPhone) Version/18 Mobile Safari/604" });
    }
  });
  const w = dom.window;
  for (let i = 0; i < 100 && !(w.eval("typeof ZDB!=='undefined'&&ZDB.booted")); i++) await wait(100);
  await wait(800);
  return { w, dom, errors, $: s => w.document.querySelector(s), ev: c => w.eval(c) };
}
async function until(fn, ms = 15000, what = "condição") { const t = Date.now(); while (Date.now() - t < ms) { try { if (await fn()) return; } catch (e) { } await wait(150); } throw new Error("tempo esgotado: " + what); }
function click(d, sel) { const b = d.$(sel); assert.ok(b, "não achei " + sel); b.click(); }
function fill(d, sel, v) { const i = d.$(sel); assert.ok(i, "não achei " + sel); i.value = v; i.dispatchEvent(new d.w.Event("input", { bubbles: true })); i.dispatchEvent(new d.w.Event("change", { bubbles: true })); }
function submit(d, sel) { const f = d.$(sel); f.dispatchEvent(new d.w.Event("submit", { bubbles: true, cancelable: true })); }
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function totp(secret, off = 0) { let bits = 0, v = 0; const out = []; for (const c of secret.replace(/\s/g, "")) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const st = Math.floor(Date.now() / 30000) + off; const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(st)); const h = createHmac("sha1", Buffer.from(out)).update(msg).digest(); const o = h[19] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0"); }
async function nextWindow() { const s0 = Math.floor(Date.now() / 30000); while (Math.floor(Date.now() / 30000) === s0) await wait(400); }

// ---------- aparelho A: computador da psicóloga, aberto pelo link de acesso ----------
const A = await device("A", "?convite=TESTE-LOCAL-123");
await until(() => A.ev("ZVS._st.available") === true, 10000, "servidor disponível"); step("app abre e encontra o servidor de teste");
// cria um paciente "real" (sem etiqueta de demonstração) direto no estado, como o app faria
A.ev("S.patients.push({id:'pReal1',name:'Paciente Real de Teste',status:'ativo'});S.clinical.pReal1={queixa:'Conteúdo clínico sigiloso de teste'};save()");
assert.ok(!A.$("#zvs-f"), "a criação da conta só abre depois do aceite dos Termos");
{ const acc = A.$("#zv-acc"); if (acc) acc.remove(); } // simula o aceite dos Termos (feito pela psicóloga no app)
await until(() => A.$("#zvs-f"), 10000, "criação da conta aberta pelo link");
assert.equal(A.$("#zvs-code").value, "TESTE-LOCAL-123"); assert.ok(A.$("#zvs-code").closest(".field").hidden, "convite escondido");
assert.ok(!A.w.location.search.includes("convite"), "convite saiu do endereço"); step("link de acesso abre direto 'Criar conta', com o convite já preenchido e tirado do endereço");
fill(A, "#zvs-email", "karina.teste@exemplo.com.br"); fill(A, "#zvs-pw", "curta1"); fill(A, "#zvs-pw2", "curta1");
submit(A, "#zvs-f"); await wait(200); assert.match(A.$("#zvs-err").textContent, /Senha fraca/); step("senha fraca é recusada na tela");
fill(A, "#zvs-pw", "minha frase secreta 2027"); fill(A, "#zvs-pw2", "outra coisa 2027"); submit(A, "#zvs-f"); await wait(200); assert.match(A.$("#zvs-err").textContent, /não conferem/); step("senhas diferentes são recusadas");
fill(A, "#zvs-pw2", "minha frase secreta 2027");
submit(A, "#zvs-f"); await until(() => A.$("#zvs-ok"), 20000, "tela do código de recuperação");
const REC = A.$("#modal .zv-code").textContent.trim(); assert.match(REC, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){5}$/);
assert.ok(!A.$("#modal [data-close]"), "não deveria fechar sem confirmar"); assert.ok(A.$("#zvs-next").disabled); step("código de recuperação mostrado; só continua depois de confirmar que guardou");
A.$("#zvs-ok").checked = true; A.$("#zvs-ok").dispatchEvent(new A.w.Event("change")); click(A, "#zvs-next");
await until(() => A.ev("ZVS._st.status") === "ok" && A.ev("ZVS._st.rec.base") >= 1, 20000, "primeiro envio");
assert.ok(!/autenticador/i.test(A.$("#modal").textContent + A.$("#demo-bar").textContent), "não deve aparecer app autenticador");
step("sem app autenticador: os dados foram cifrados e enviados logo depois (versão " + A.ev("ZVS._st.rec.base") + ")");
await until(() => A.$("#zvs-f-pin") || A.$("#f-pin"), 5000, "sugestão de PIN"); step("app sugere criar o PIN do aparelho"); A.ev("closeModal()");
A.ev("go('personalizar')"); await until(() => /Salvo no servidor/.test((A.$("#zvs-card") || {}).textContent || ""), 8000); step("card mostra 'Salvo no servidor'");
// alteração no aparelho A sobe sozinha
A.ev("S.notes.push({id:'n1',text:'Nota feita no computador',ts:Date.now()});save()");
await until(() => A.ev("ZVS._st.status") === "pending", 3000, "pendente");
await until(() => A.ev("ZVS._st.status") === "ok" && A.ev("ZVS._st.rec.dirty") === false, 20000, "envio automático"); const vA = A.ev("ZVS._st.rec.base"); step("alteração enviada sozinha alguns segundos depois (versão " + vA + ")");

// ---------- aparelho B: celular, entra na mesma conta ----------
const B = await device("B");
await until(() => B.ev("ZVS._st.available") === true, 10000);
assert.ok(!B.ev("S.patients.some(p=>p.id==='pReal1')")); B.ev("go('personalizar')"); await until(() => B.$("#zvs-card [data-act=zvsLogin]"));
assert.ok(!B.$("#zvs-card [data-act=zvsSetup]"), "Criar conta não deve aparecer quando a conta já existe"); step("no celular, só aparece Entrar (a conta já existe)");
click(B, "#zvs-card [data-act=zvsLogin]"); await until(() => B.$("#zvs-f"));
fill(B, "#zvs-email", "karina.teste@exemplo.com.br"); fill(B, "#zvs-pw", "senha errada 123"); submit(B, "#zvs-f");
await until(() => !B.$("#zvs-err").hidden, 20000); assert.match(B.$("#zvs-err").textContent, /incorretos/); step("senha errada é recusada");
fill(B, "#zvs-pw", "minha frase secreta 2027"); B.$("#zvs-go").disabled = false; submit(B, "#zvs-f");
await until(() => B.ev("ZVS._st.status") === "ok" && B.ev("S.patients.some(p=>p.id==='pReal1')"), 20000, "dados no celular");
assert.equal(B.ev("S.clinical.pReal1.queixa"), "Conteúdo clínico sigiloso de teste"); assert.ok(B.ev("S.notes.some(n=>n.id==='n1')"));
step("celular entra e recebe os prontuários do computador");
// celular altera; computador recebe ao voltar para a tela
B.ev("S.notes.push({id:'n2',text:'Nota feita no celular',ts:Date.now()});save()");
await until(() => B.ev("ZVS._st.rec.dirty") === false && B.ev("ZVS._st.rec.base") > vA, 20000, "envio do celular");
Object.defineProperty(A.w.document, "visibilityState", { value: "visible", configurable: true }); A.w.document.dispatchEvent(new A.w.Event("visibilitychange"));
await until(() => A.ev("S.notes.some(n=>n.id==='n2')"), 15000, "computador atualizado"); step("computador recebe a alteração feita no celular");

// conflito: os dois alteram sem sincronizar
A.ev("S.notes.push({id:'cA',text:'conflito A'});save()"); B.ev("S.notes.push({id:'cB',text:'conflito B'});save()");
await until(() => A.ev("ZVS._st.status") === "conflict" || B.ev("ZVS._st.status") === "conflict", 25000, "conflito detectado");
const L = A.ev("ZVS._st.status") === "conflict" ? A : B; const keep = L === A ? "cA" : "cB", other = L === A ? "cB" : "cA";
assert.ok(L.$("#modal [data-act=zvsTakeServer]") && L.$("#modal [data-act=zvsKeepLocal]")); step("alteração ao mesmo tempo nos dois aparelhos abre a escolha de versão (nada é sobrescrito sem perguntar)");
click(L, "#modal [data-act=zvsTakeServer]");
await until(() => L.ev("ZVS._st.status") === "ok" && L.ev(`S.notes.some(n=>n.id==='${other}')`), 20000, "versão do servidor adotada");
const snapKeys = await L.ev("zKeys('snaps')"); assert.ok(snapKeys.some(k => String(k).startsWith("antes-conflito")), "cópia local do conflito"); step("ao usar a versão do servidor, a deste aparelho fica numa cópia local");

// cópias no servidor
click(A, "#zvs-card [data-act=zvsSnaps]"); await until(() => A.$("#modal table"), 10000); assert.ok(A.$("#modal [data-act=zvsRestore]")); step("lista de cópias no servidor abre"); A.ev("closeModal()");
// aparelhos conectados
click(A, "#zvs-card [data-act=zvsDevices]"); await until(() => A.$("#modal table"), 10000); assert.match(A.$("#modal").textContent, /iPhone/); assert.match(A.$("#modal").textContent, /Mac/); step("lista de aparelhos conectados mostra computador e celular"); A.ev("closeModal()");

// esqueci a senha: recuperação no celular
B.ev("ACT.zvsLogoutOk()"); await until(() => !B.ev("ZVS.on()"), 10000); step("sair deste aparelho funciona");
B.ev("ACT.zvsRecover()"); await until(() => B.$("#zvs-rc"));
fill(B, "#zvs-email", "karina.teste@exemplo.com.br"); fill(B, "#zvs-rc", REC.toLowerCase()); fill(B, "#zvs-pw", "nova frase depois de esquecer 1"); fill(B, "#zvs-pw2", "nova frase depois de esquecer 1"); submit(B, "#zvs-f");
try { await until(() => B.ev("ZVS._st.status") === "ok" && B.ev("ZVS.on()") && B.ev("S.patients.some(p=>p.id==='pReal1')"), 30000, "após recuperação"); } catch (e) { console.log("DEBUG", B.ev("JSON.stringify({s:ZVS._st.status,e:ZVS._st.lastErr,rec:ZVS._st.rec&&{...ZVS._st.rec,token:'x'}})"), B.$("#zvs-err") && B.$("#zvs-err").textContent, B.$("#modal") && B.$("#modal").textContent.slice(0,300)); throw e; } step("recuperação com o código: nova senha e dados de volta");
try { await (A.ev("ZVS.push()"), until(() => A.ev("ZVS._st.status") === "login", 20000, "computador desconectado")); } catch (e) { console.log("DEBUG-A", A.ev("JSON.stringify({s:ZVS._st.status,e:ZVS._st.lastErr,c:ZVS._st.conflict,p:!!ZVS._st.pushing})"), A.$("#modal").textContent.slice(0,200)); throw e; } step("depois da recuperação, o computador é desconectado e pede para entrar de novo");

// link de acesso aberto de novo depois que a conta existe: não abre criação
const C = await device("C", "?convite=TESTE-LOCAL-123"); { const acc = C.$("#zv-acc"); if (acc) acc.remove(); }
await until(() => C.ev("ZVS._st.available") === true, 10000); await wait(1500); assert.ok(!C.$("#zvs-f")); step("link de acesso usado de novo não cria outra conta");
assert.deepEqual(A.errors.concat(B.errors).filter(e => !/WebSocket|peer|Notification|AudioContext|Speech/i.test(e)), []); step("sem erros de JavaScript nos dois aparelhos");
console.log(`\n${ok} verificações de interface passaram.`);
process.exit(0);
