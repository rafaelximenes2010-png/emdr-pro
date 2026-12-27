/* =====================================================================
   ZOEVITA · conexão com o servidor seguro (cliente)

   - Login com e-mail, senha e 2º fator (aplicativo autenticador).
   - A senha nunca sai do aparelho: dela se derivam (PBKDF2-SHA256, 600 mil
     iterações) uma chave de login e uma chave que embrulha a chave do cofre.
   - O prontuário (estado completo do app) é compactado e cifrado aqui
     (AES-256-GCM) antes de ir ao servidor. O servidor só vê dados cifrados.
   - Código de recuperação: abre a chave do cofre se a senha for esquecida.
   - Cópias no servidor: últimas 30 versões, 1 por dia (30 dias) e 1 por mês.
   Este arquivo é carregado antes do script principal; ZVS.install() e
   ZVS.boot() são chamados por ele quando o app está pronto.
   ===================================================================== */
(function (G) {
  "use strict";
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64e = b => { const u = b instanceof Uint8Array ? b : new Uint8Array(b); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const rnd = n => crypto.getRandomValues(new Uint8Array(n));
  const AAD = enc.encode("ZOEVITA-cofre-v1");
  const ITER = 600000, REC_ITER = 200000;

  /* ---------------- criptografia (também roda no Node para os testes) ---------------- */
  const ZVC = {
    ITER,
    async derive(secret, saltB64, iter, label) {
      const base = await crypto.subtle.importKey("raw", enc.encode(String(secret).normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: b64d(saltB64), iterations: iter, hash: "SHA-256" }, base, 256);
      const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveBits", "deriveKey"]);
      const salt = new Uint8Array(0);
      const auth = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`zoevita/${label}/auth/v1`) }, hk, 256);
      const kek = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`zoevita/${label}/kek/v1`) }, hk, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
      return { auth: b64e(auth), kek };
    },
    fromPassword(pw, salt, iter) { return ZVC.derive(pw, salt, iter, "senha"); },
    fromRecovery(code, salt) { return ZVC.derive(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ""), salt, REC_ITER, "recuperacao"); },
    newSalt: () => b64e(rnd(16)),
    newVaultKey: () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]),
    async wrap(key, kek) { const iv = rnd(12); const ct = await crypto.subtle.wrapKey("raw", key, kek, { name: "AES-GCM", iv }); const out = new Uint8Array(12 + ct.byteLength); out.set(iv); out.set(new Uint8Array(ct), 12); return b64e(out); },
    async unwrap(w, kek, extractable) { const u = b64d(w); return crypto.subtle.unwrapKey("raw", u.subarray(12), kek, { name: "AES-GCM", iv: u.subarray(0, 12) }, { name: "AES-GCM", length: 256 }, !!extractable, ["encrypt", "decrypt"]); },
    recoveryCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; const r = rnd(24); return [...r].map(x => A[x & 31]).join("").replace(/(.{4})(?=.)/g, "$1-"); },
    async gz(u, mode) {
      if (typeof CompressionStream === "undefined") return null;
      const s = new Blob([u]).stream().pipeThrough(mode ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
      return new Uint8Array(await new Response(s).arrayBuffer());
    },
    /* formato: "ZV" | versão 1 | 1 = gzip, 0 = sem | iv (12) | dados cifrados */
    async seal(key, obj) {
      const raw = enc.encode(JSON.stringify(obj)); const z = await ZVC.gz(raw, true);
      const iv = rnd(12); const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, z || raw));
      const out = new Uint8Array(16 + ct.length); out.set([0x5a, 0x56, 1, z ? 1 : 0]); out.set(iv, 4); out.set(ct, 16); return out;
    },
    async open(key, u) {
      u = new Uint8Array(u); if (u[0] !== 0x5a || u[1] !== 0x56 || u[2] !== 1) throw new Error("formato desconhecido");
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(4, 16), additionalData: AAD }, key, u.subarray(16)));
      return JSON.parse(dec.decode(u[3] ? await ZVC.gz(pt, false) : pt));
    },
    async sha(u) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", u))].map(x => x.toString(16).padStart(2, "0")).join(""); }
  };
  G.ZVC = ZVC;
  if (typeof document === "undefined") return; // Node: só a parte de criptografia

  /* ---------------- conexão ---------------- */
  const API = (() => {
    try { const o = localStorage.getItem("zv.api"); if (o && /^https:\/\/[a-z0-9.-]+$/i.test(o)) return o; } catch (e) { }
    const h = location.hostname;
    if (h === "app.zoevita.net.br" || /\.workers\.dev$/.test(h) || h === "localhost" || h === "127.0.0.1") return location.origin;
    return "https://app.zoevita.net.br";
  })();
  const deviceName = () => { const u = navigator.userAgent; const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "Aparelho"; const b = /Edg\//.test(u) ? "Edge" : /Chrome\//.test(u) ? "Chrome" : /Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : ""; return (os + (b ? " · " + b : "")).slice(0, 60); };
  const st = { available: null, rec: null, key: null, busy: false, timer: 0, lastErr: "", status: "off", conflict: null, pushing: null };
  // rec (guardado no banco do aparelho): {token,email,name,base,dirty,lastOk,totp}
  const recSave = () => zPut("kv", "srv", st.rec ? { ...st.rec } : null).catch(() => { });
  const keySave = k => zPut("kv", "srvkey", k);

  async function call(path, opt = {}) {
    const h = { "x-zv-device": deviceName(), ...(opt.headers || {}) };
    if (st.rec && st.rec.token && !opt.noAuth) h.authorization = "Bearer " + st.rec.token;
    if (opt.json !== undefined) { h["content-type"] = "application/json"; opt.body = JSON.stringify(opt.json); }
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), opt.timeout || 30000);
    let r; try { r = await fetch(API + path, { method: opt.method || (opt.body ? "POST" : "GET"), headers: h, body: opt.body, signal: ctl.signal, cache: "no-store", credentials: "omit" }); }
    catch (e) { const err = new Error("Sem conexão com o servidor."); err.offline = true; throw err; } finally { clearTimeout(tm); }
    if (opt.raw && r.ok) return r;
    let j = {}; try { j = r.status === 204 ? {} : await r.json(); } catch (e) { }
    if (!r.ok) { const err = new Error(j.error || ("Erro " + r.status)); err.status = r.status; err.data = j; throw err; }
    return j;
  }

  /* ---------------- estado e envio ---------------- */
  const on = () => !!(st.rec && st.rec.token && st.key);
  function setStatus(s, err) { st.status = s; st.lastErr = err || ""; try { if (typeof renderDemoBar === "function") renderDemoBar(); } catch (e) { } paintCard(); }
  function changed() { if (!on() || st.quiet) return; st.rec.dirty = true; recSave(); clearTimeout(st.timer); st.timer = setTimeout(push, 8000); if (st.status !== "conflict") setStatus("pending"); }
  async function push() {
    clearTimeout(st.timer); if (!on() || !S || st.conflict) return;
    if (st.pushing) { st.again = true; return st.pushing; }
    st.pushing = (async () => {
      try {
        setStatus("sending");
        const bytes = await ZVC.seal(st.key, S); const sha = await ZVC.sha(bytes);
        const j = await call("/api/vault", { method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream", "x-zv-base": String(st.rec.base || 0), "x-zv-sha": sha }, timeout: 120000 });
        st.rec.base = j.vault.version; st.rec.dirty = false; st.rec.lastOk = Date.now(); await recSave(); setStatus("ok");
      } catch (e) { await failed(e); }
      finally { st.pushing = null; if (st.again) { st.again = false; if (st.rec && st.rec.dirty) st.timer = setTimeout(push, 1500); } }
    })();
    return st.pushing;
  }
  async function failed(e) {
    if (e.status === 409) return conflict(e.data && e.data.vault);
    if (e.status === 401) { setStatus("login", "Sua sessão no servidor terminou. Entre de novo para continuar salvando no servidor."); return; }
    if (e.status === 403 && e.data && e.data.need2faSetup) { setStatus("2fa", e.message); return; }
    setStatus("error", e.offline ? "Sem internet: os dados estão salvos neste aparelho e vão para o servidor quando a conexão voltar." : e.message);
    clearTimeout(st.timer); st.timer = setTimeout(push, e.offline ? 30000 : 60000);
  }
  async function download(v) {
    const r = await call("/api/vault/data" + (v ? "?v=" + v : ""), { raw: true, timeout: 120000 });
    if (r.status === 204) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    const sha = r.headers.get("x-zv-sha"); if (sha && sha !== await ZVC.sha(bytes)) throw new Error("A cópia baixada veio corrompida. Tente de novo.");
    return { data: await ZVC.open(st.key, bytes), version: +r.headers.get("x-zv-version") };
  }
  function adopt(d, why) {
    const prevAudit = (S && S.audit || []).slice();
    try { if (typeof emdrTeardown === "function") emdrTeardown(); } catch (e) { }
    st.quiet = true;
    try {
      S = d; S.cfg = { ...DEF_CFG, ...S.cfg };
      S.audit = [...(S.audit || []), ...prevAudit].filter((a, i, arr) => arr.findIndex(b => b.ts === a.ts && b.action === a.action) === i).sort((a, b) => b.ts - a.ts).slice(0, 3000);
      migrate();
    } finally { st.quiet = false; clearTimeout(st.timer); }
    if (why) audit(why);
  }
  async function pull(silent) {
    if (!on()) return;
    const j = await call("/api/vault", { timeout: 8000 }); const v = j.vault;
    if (!v.version) { if (S) { st.rec.dirty = true; await push(); } return; }
    if (v.version === st.rec.base) { if (st.rec.dirty) await push(); else setStatus("ok"); return; }
    if (st.rec.dirty && st.rec.base) return conflict(v); // aparelho que já sincronizou e tem alterações próprias
    const got = await download(); await zSnapBefore(st.rec.base ? "servidor" : "antes-do-servidor");
    adopt(got.data, null); st.rec.base = got.version; st.rec.dirty = false; st.rec.lastOk = Date.now(); await recSave();
    try { zFlush(); } catch (e) { }
    setStatus("ok"); const m = document.getElementById("modal");
    if (!m || m.hidden) { try { route(); } catch (e) { } }
    toast("Dados atualizados com o que foi salvo em outro aparelho");
  }
  async function conflict(v) {
    st.conflict = v || true; setStatus("conflict", "Os dados foram alterados em outro aparelho.");
    const when = v && v.updated ? fmtDT(v.updated) : "";
    modal("Dados alterados em outro aparelho", `<p style="margin-top:0">O servidor tem uma versão mais nova${when ? `, salva em <b>${esc(when)}</b>${v.device ? ` (${esc(v.device)})` : ""}` : ""}. Este aparelho também tem alterações que ainda não foram enviadas.</p>
      <p class="hint">Escolha qual versão continua valendo. A outra não se perde: fica guardada como cópia (no aparelho ou no servidor).</p>
      <div class="form-actions"><span class="sp"></span><button class="btn" data-act="zvsKeepLocal">Manter a deste aparelho</button><button class="btn primary" data-act="zvsTakeServer">Usar a do servidor</button></div>`);
  }

  /* ---------------- fluxos de conta ---------------- */
  async function finishLogin(j, kek, pwWrapped) {
    const key = await ZVC.unwrap(pwWrapped || j.wrappedPw, kek, false);
    st.key = key; await keySave(key);
    st.rec = { token: j.token, email: j.user.email, name: j.user.name, totp: !!j.user.totp, base: 0, dirty: false, lastOk: 0 };
    await recSave();
  }
  async function firstSync(remote) {
    // remote = metadados do cofre no servidor
    if (!remote || !remote.version) { st.rec.dirty = true; await recSave(); await push(); return "enviado"; }
    const got = await download();
    const localReal = S && (S.patients || []).some(p => !p.demo);
    if (localReal) await zSnapBefore("antes-do-servidor");
    adopt(got.data, "Dados carregados do servidor seguro"); st.rec.base = got.version; st.rec.dirty = false; st.rec.lastOk = Date.now(); await recSave();
    try { zFlush(); } catch (e) { }
    return localReal ? "substituido" : "carregado";
  }
  const busy = (btn, txt) => { if (btn) { btn.disabled = true; btn.dataset.t = btn.textContent; btn.textContent = txt; } };
  const unbusy = btn => { if (btn) { btn.disabled = false; if (btn.dataset.t) btn.textContent = btn.dataset.t; } };
  const pwOk = p => p.length >= 10 && /[A-Za-z]/.test(p) && /[^A-Za-z]/.test(p);
  const PW_HINT = "No mínimo 10 caracteres, com letras e números ou símbolos. Uma frase curta é ótima: ela protege os prontuários e não pode ser recuperada por ninguém.";
  const errBox = (id, msg) => { const e = $("#" + id); if (e) { e.textContent = msg; e.hidden = !msg; } };

  function setupModal() {
    if (!canClinical()) { toast("Somente a psicóloga cria a conta do servidor"); return; }
    modal("Criar conta no servidor seguro", `<form id="zvs-f" class="form" autocomplete="on">
      <p class="hint" style="margin:0">Os prontuários passam a ser guardados cifrados no servidor, com cópias automáticas. A chave fica só com você: nem o suporte consegue ler os dados.</p>
      <div class="field"><label for="zvs-name">Seu nome</label><input id="zvs-name" autocomplete="name" value="${esc((typeof profile === "function" && profile().name) || "")}" required></div>
      <div class="field"><label for="zvs-email">E-mail de acesso</label><input id="zvs-email" type="email" autocomplete="username" required></div>
      <div class="row2"><div class="field"><label for="zvs-pw">Senha</label><input id="zvs-pw" type="password" autocomplete="new-password" minlength="10" required></div><div class="field"><label for="zvs-pw2">Repita a senha</label><input id="zvs-pw2" type="password" autocomplete="new-password" minlength="10" required></div></div>
      <p class="hint" style="margin:0">${PW_HINT}</p>
      <div class="field"><label for="zvs-code">Código de convite</label><input id="zvs-code" autocomplete="off" spellcheck="false" required></div>
      <p class="zv-lock-err" id="zvs-err" role="alert" hidden></p>
      <div class="form-actions"><span class="sp"></span><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary" id="zvs-go">Criar conta</button></div></form>`);
    $("#zvs-f").addEventListener("submit", async e => {
      e.preventDefault(); const pw = $("#zvs-pw").value, btn = $("#zvs-go"); errBox("zvs-err", "");
      if (!pwOk(pw)) return errBox("zvs-err", "Senha fraca. " + PW_HINT); if (pw !== $("#zvs-pw2").value) return errBox("zvs-err", "As senhas não conferem.");
      busy(btn, "Protegendo a senha…");
      try {
        const salt = ZVC.newSalt(), recSalt = ZVC.newSalt(), code = ZVC.recoveryCode();
        const d = await ZVC.fromPassword(pw, salt, ITER), r = await ZVC.fromRecovery(code, recSalt);
        const vk = await ZVC.newVaultKey();
        const wrappedPw = await ZVC.wrap(vk, d.kek), wrappedRec = await ZVC.wrap(vk, r.kek);
        const j = await call("/api/setup", { json: { email: $("#zvs-email").value, name: $("#zvs-name").value, setup: $("#zvs-code").value.trim(), salt, iter: ITER, auth: d.auth, wrappedPw, recSalt, recAuth: r.auth, wrappedRec }, noAuth: true });
        await finishLogin(j, d.kek, wrappedPw);
        audit("Conta criada no servidor seguro");
        recoveryModal(code, () => totpModal(true));
      } catch (x) { unbusy(btn); errBox("zvs-err", x.message); }
    });
  }
  function recoveryModal(code, next) {
    modal("Guarde o código de recuperação", `<p style="margin-top:0">Se você esquecer a senha, <b>só este código</b> abre os prontuários. Sem a senha e sem ele, os dados não podem ser recuperados por ninguém.</p>
      <div class="zv-code" style="font-size:1.05rem;word-break:break-all">${esc(code)}</div>
      <p class="hint">Anote em papel e guarde em local seguro, longe do celular. Não fotografe nem envie por mensagem. Ele aparece só agora.</p>
      <label class="chk"><input type="checkbox" id="zvs-ok"> Anotei o código e guardei em local seguro</label>
      <div class="form-actions"><span class="sp"></span><button class="btn primary" id="zvs-next" disabled>Continuar</button></div>`);
    $("#zvs-ok").addEventListener("change", e => { $("#zvs-next").disabled = !e.target.checked; });
    $("#zvs-next").addEventListener("click", () => { closeModal(); next && next(); });
    const x = document.querySelector("#modal [data-close]"); if (x) x.remove(); // não fecha sem confirmar
  }
  async function totpModal(first) {
    let j; try { j = await call("/api/2fa/start", { method: "POST" }); } catch (e) { toast(e.message); return; }
    const qr = qrSvg(j.uri);
    modal("Ligar o 2º fator", `<p style="margin-top:0">Além da senha, o servidor vai pedir um código de 6 números do aplicativo autenticador (Google Authenticator, Microsoft Authenticator ou o app Senhas do iPhone).</p>
      <ol class="hint" style="margin:0 0 8px 18px;padding:0"><li>Abra o aplicativo autenticador e escolha adicionar conta.</li><li>Leia o código abaixo com a câmera${/iPhone|iPad|Android/.test(navigator.userAgent) ? ", ou toque em <b>Abrir no autenticador</b>" : ""}.</li><li>Digite o código de 6 números que aparecer.</li></ol>
      ${qr ? `<div style="display:flex;justify-content:center;margin:8px 0"><div style="background:#fff;padding:10px;border-radius:10px;width:200px">${qr}</div></div>` : ""}
      <p class="hint" style="text-align:center;margin:0">Chave para digitar: <code style="user-select:all;word-break:break-all">${esc(j.secret.replace(/(.{4})/g, "$1 ").trim())}</code><br><a href="${esc(j.uri)}">Abrir no autenticador</a></p>
      <form id="zvs-tf" class="form"><div class="field"><label for="zvs-t">Código de 6 números</label><input id="zvs-t" class="zv-pin" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
      <p class="zv-lock-err" id="zvs-err" role="alert" hidden></p>
      <div class="form-actions"><span class="sp"></span><button class="btn primary" id="zvs-go">Confirmar</button></div></form>`);
    $("#zvs-tf").addEventListener("submit", async e => {
      e.preventDefault(); const btn = $("#zvs-go"); busy(btn, "Confirmando…"); errBox("zvs-err", "");
      try {
        await call("/api/2fa/confirm", { json: { code: $("#zvs-t").value } });
        st.rec.totp = true; await recSave(); audit("2º fator ligado no servidor seguro"); closeModal();
        if (first) {
          const how = await firstSync(null); setStatus("ok");
          toast(how === "enviado" ? "Pronto: os dados foram cifrados e enviados ao servidor" : "Pronto");
          if (typeof secOn === "function" && !secOn() && typeof ACT !== "undefined" && ACT.pinSet) setTimeout(() => { toast("Crie também um PIN para bloquear este aparelho"); ACT.pinSet(); }, 600);
        } else { await pull(true).catch(failed); }
      } catch (x) { unbusy(btn); errBox("zvs-err", x.message); }
    });
  }
  function loginModal(prefill) {
    modal("Entrar no servidor seguro", `<form id="zvs-f" class="form" autocomplete="on">
      <div class="field"><label for="zvs-email">E-mail</label><input id="zvs-email" type="email" autocomplete="username" value="${esc(prefill || (st.rec && st.rec.email) || "")}" required></div>
      <div class="field"><label for="zvs-pw">Senha</label><input id="zvs-pw" type="password" autocomplete="current-password" required></div>
      <div class="field" id="zvs-tw" hidden><label for="zvs-t">Código do autenticador</label><input id="zvs-t" class="zv-pin" inputmode="numeric" autocomplete="one-time-code" maxlength="6"></div>
      <p class="zv-lock-err" id="zvs-err" role="alert" hidden></p>
      <div class="form-actions"><button type="button" class="btn ghost" data-act="zvsRecover">Esqueci a senha</button><span class="sp"></span><button class="btn primary" id="zvs-go">Entrar</button></div></form>`);
    let d = null, lastPw = "", lastEmail = "";
    $("#zvs-f").addEventListener("submit", async e => {
      e.preventDefault(); const btn = $("#zvs-go"); errBox("zvs-err", ""); busy(btn, "Conferindo…");
      const email = $("#zvs-email").value.trim(), pw = $("#zvs-pw").value;
      try {
        if (!d || pw !== lastPw || email !== lastEmail) { const pre = await call("/api/prelogin", { json: { email }, noAuth: true }); d = await ZVC.fromPassword(pw, pre.salt, pre.iter); lastPw = pw; lastEmail = email; }
        const code = $("#zvs-t").value;
        let j; try { j = await call("/api/login", { json: { email, auth: d.auth, code: code || undefined }, noAuth: true }); }
        catch (x) { if (x.status === 401 && x.data && x.data.need2fa) { $("#zvs-tw").hidden = false; $("#zvs-t").focus(); unbusy(btn); return; } throw x; }
        await finishLogin(j, d.kek);
        audit("Entrada no servidor seguro"); closeModal();
        if (!j.user.totp) { totpModal(false); return; }
        const how = await firstSync(j.vault); setStatus("ok");
        if (typeof route === "function") route();
        toast(how === "substituido" ? "Dados carregados do servidor. Os que estavam neste aparelho ficaram numa cópia local." : how === "enviado" ? "Dados enviados ao servidor" : "Dados carregados do servidor");
      } catch (x) { unbusy(btn); errBox("zvs-err", x.status === 429 && x.data.retry ? `${x.message} (${Math.ceil(x.data.retry / 60)} min)` : x.message); }
    });
  }
  function recoverModal() {
    modal("Recuperar acesso", `<form id="zvs-f" class="form">
      <p class="hint" style="margin:0">Use o código de recuperação que você anotou ao criar a conta. Você vai criar uma senha nova e ligar o 2º fator de novo. Os outros aparelhos serão desconectados.</p>
      <div class="field"><label for="zvs-email">E-mail</label><input id="zvs-email" type="email" autocomplete="username" value="${esc((st.rec && st.rec.email) || "")}" required></div>
      <div class="field"><label for="zvs-rc">Código de recuperação</label><input id="zvs-rc" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" required></div>
      <div class="row2"><div class="field"><label for="zvs-pw">Nova senha</label><input id="zvs-pw" type="password" autocomplete="new-password" required></div><div class="field"><label for="zvs-pw2">Repita</label><input id="zvs-pw2" type="password" autocomplete="new-password" required></div></div>
      <p class="zv-lock-err" id="zvs-err" role="alert" hidden></p>
      <div class="form-actions"><span class="sp"></span><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary" id="zvs-go">Recuperar</button></div></form>`);
    $("#zvs-f").addEventListener("submit", async e => {
      e.preventDefault(); const btn = $("#zvs-go"), pw = $("#zvs-pw").value, email = $("#zvs-email").value.trim(); errBox("zvs-err", "");
      if (!pwOk(pw)) return errBox("zvs-err", "Senha fraca. " + PW_HINT); if (pw !== $("#zvs-pw2").value) return errBox("zvs-err", "As senhas não conferem.");
      busy(btn, "Conferindo o código…");
      try {
        const pre = await call("/api/prelogin", { json: { email }, noAuth: true });
        const r = await ZVC.fromRecovery($("#zvs-rc").value, pre.recSalt);
        const k = await call("/api/recover", { json: { email, recAuth: r.auth, step: "keys" }, noAuth: true });
        const vk = await ZVC.unwrap(k.wrappedRec, r.kek, true);
        const salt = ZVC.newSalt(), d = await ZVC.fromPassword(pw, salt, ITER), wrappedPw = await ZVC.wrap(vk, d.kek);
        const j = await call("/api/recover", { json: { email, recAuth: r.auth, salt, iter: ITER, auth: d.auth, wrappedPw }, noAuth: true });
        await finishLogin(j, d.kek, wrappedPw); audit("Acesso ao servidor recuperado com o código de recuperação");
        totpModal(false);
      } catch (x) { unbusy(btn); errBox("zvs-err", x.message); }
    });
  }
  function passwordModal() {
    modal("Trocar a senha do servidor", `<form id="zvs-f" class="form">
      <div class="field"><label for="zvs-old">Senha atual</label><input id="zvs-old" type="password" autocomplete="current-password" required></div>
      <div class="row2"><div class="field"><label for="zvs-pw">Nova senha</label><input id="zvs-pw" type="password" autocomplete="new-password" required></div><div class="field"><label for="zvs-pw2">Repita</label><input id="zvs-pw2" type="password" autocomplete="new-password" required></div></div>
      <div class="field"><label for="zvs-t">Código do autenticador</label><input id="zvs-t" class="zv-pin" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
      <p class="hint" style="margin:0">O código de recuperação continua o mesmo. Os outros aparelhos serão desconectados.</p>
      <p class="zv-lock-err" id="zvs-err" role="alert" hidden></p>
      <div class="form-actions"><span class="sp"></span><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary" id="zvs-go">Trocar senha</button></div></form>`);
    $("#zvs-f").addEventListener("submit", async e => {
      e.preventDefault(); const btn = $("#zvs-go"), pw = $("#zvs-pw").value; errBox("zvs-err", "");
      if (!pwOk(pw)) return errBox("zvs-err", "Senha fraca. " + PW_HINT); if (pw !== $("#zvs-pw2").value) return errBox("zvs-err", "As senhas não conferem.");
      busy(btn, "Protegendo a senha…");
      try {
        const pre = await call("/api/prelogin", { json: { email: st.rec.email }, noAuth: true });
        const old = await ZVC.fromPassword($("#zvs-old").value, pre.salt, pre.iter);
        const me = await call("/api/me");
        let vk; try { vk = await ZVC.unwrap(me.wrappedPw, old.kek, true); } catch (x) { throw new Error("Senha atual incorreta."); }
        const salt = ZVC.newSalt(), d = await ZVC.fromPassword(pw, salt, ITER);
        await call("/api/password", { json: { oldAuth: old.auth, code: $("#zvs-t").value, salt, iter: ITER, auth: d.auth, wrappedPw: await ZVC.wrap(vk, d.kek) } });
        audit("Senha do servidor seguro trocada"); closeModal(); toast("Senha trocada");
      } catch (x) { unbusy(btn); errBox("zvs-err", x.message); }
    });
  }
  async function snapsModal() {
    let j; try { j = await call("/api/snapshots"); } catch (e) { return failed(e); }
    const KIND = { diaria: "Cópia do dia", mensal: "Cópia do mês", "antes-restaurar": "Antes de uma restauração" };
    const kb = n => n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB";
    const row = (label, x) => `<tr><td>${esc(label)}</td><td>${esc(fmtDT(x.created))}</td><td>${kb(x.size)}</td><td>${x.version === j.vault.version ? "<b>atual</b>" : `<button class="btn sm" data-act="zvsRestore" data-v="${x.version}">Restaurar</button>`}</td></tr>`;
    modal("Cópias no servidor", `<p class="hint" style="margin-top:0">O servidor guarda as últimas 30 versões, uma cópia por dia dos últimos 30 dias e uma por mês do último ano. Restaurar não apaga nada: a versão atual também fica guardada.</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Cópia</th><th>Salva em</th><th>Tamanho</th><th></th></tr></thead><tbody>
      ${j.recent.map(x => row("Versão " + x.version + (x.device ? " · " + x.device : ""), x)).join("")}
      ${j.snapshots.map(x => row(KIND[x.kind] || x.kind, x)).join("") || ""}
      </tbody></table></div>`, true);
  }

  /* ---------------- interface ---------------- */
  function statusLine() {
    if (st.available === false) return "Servidor seguro indisponível neste endereço.";
    if (!st.rec || !st.rec.token) return "";
    const t = st.rec.lastOk ? new Date(st.rec.lastOk).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "";
    return { ok: `Salvo no servidor seguro${t ? " às " + t : ""}.`, pending: "Alterações serão enviadas ao servidor em instantes.", sending: "Enviando ao servidor…", conflict: "Há uma versão diferente no servidor: escolha qual manter.", login: st.lastErr, "2fa": "Ligue o 2º fator para continuar salvando no servidor.", error: st.lastErr, off: "Conectando ao servidor…" }[st.status] || "";
  }
  function bannerHtml() {
    if (!on()) return "";
    const bad = ["error", "login", "2fa", "conflict"].includes(st.status);
    return `<b>${bad ? "Servidor seguro: atenção" : "Servidor seguro"}</b><span>${esc(statusLine())}</span>${bad ? `<span class="sp"></span><button class="btn sm" data-act="${st.status === "login" ? "zvsLogin" : st.status === "2fa" ? "zvs2fa" : st.status === "conflict" ? "zvsConflict" : "zvsPush"}">${st.status === "login" ? "Entrar" : st.status === "2fa" ? "Ligar 2º fator" : st.status === "conflict" ? "Resolver" : "Tentar de novo"}</button>` : ""}`;
  }
  function cardInner() {
    if (st.available === null) return `<p class="hint" style="margin:0">Verificando o servidor seguro…</p>`;
    if (st.available === false && !(st.rec && st.rec.token)) return `<p class="hint" style="margin:0">O servidor seguro ainda não está ligado para este endereço. Por enquanto, os dados ficam só neste aparelho: baixe a cópia protegida com regularidade.</p>`;
    if (!st.rec || !st.rec.token || !st.key) return `<p class="hint" style="margin:0">Com o servidor seguro, os prontuários ficam cifrados fora do aparelho, com cópias automáticas diárias, e você pode usar o mesmo cadastro no celular e no computador. Entrar pede senha e o código do aplicativo autenticador.</p>
      <div class="form-actions">${st.setup ? `<button class="btn primary" data-act="zvsSetup">Criar conta</button>` : ""}<button class="btn ${st.setup ? "" : "primary"}" data-act="zvsLogin">Entrar</button></div>`;
    return `<dl class="kv"><div><dt>Conta</dt><dd>${esc(st.rec.email)}</dd></div><div><dt>Situação</dt><dd>${esc(statusLine())}</dd></div><div><dt>Proteção</dt><dd>Criptografia de ponta a ponta (AES-256) · 2º fator ${st.rec.totp ? "ligado" : "<b>desligado</b>"}</dd></div></dl>
      <div class="form-actions"><button class="btn primary" data-act="zvsPush">Salvar no servidor agora</button><button class="btn" data-act="zvsSnaps">Cópias no servidor</button><button class="btn" data-act="zvsDevices">Aparelhos conectados</button><button class="btn" data-act="zvsPassword">Trocar senha</button><button class="btn ghost" data-act="zvsLogout">Sair deste aparelho</button></div>`;
  }
  function cardHtml() { return `<section class="panel" id="pz-srv"><h2>Servidor seguro</h2><div id="zvs-card">${cardInner()}</div></section>`; }
  function paintCard() { const c = document.getElementById("zvs-card"); if (c) c.innerHTML = cardInner(); }

  /* QR code (usa lib/qrcode.min.js se existir) */
  function qrSvg(text) { try { if (typeof qrcode !== "function") return ""; const q = qrcode(0, "M"); q.addData(text); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); } catch (e) { return ""; } }

  function install() {
    ACT.zvsSetup = () => setupModal();
    ACT.zvsLogin = () => loginModal();
    ACT.zvsRecover = () => recoverModal();
    ACT.zvs2fa = () => totpModal(false);
    ACT.zvsPassword = () => passwordModal();
    ACT.zvsSnaps = () => snapsModal();
    ACT.zvsConflict = () => conflict(st.conflict && st.conflict.version ? st.conflict : null);
    ACT.zvsPush = async () => { if (!on()) return loginModal(); st.rec.dirty = true; await push(); if (st.status === "ok") toast("Salvo no servidor"); };
    ACT.zvsTakeServer = async () => {
      closeModal(); try { const got = await download(); await zSnapBefore("conflito"); adopt(got.data, "Versão do servidor adotada; a deste aparelho ficou numa cópia local"); st.rec.base = got.version; st.rec.dirty = false; st.rec.lastOk = Date.now(); st.conflict = null; await recSave(); zFlush(); setStatus("ok"); route(); toast("Usando a versão do servidor"); } catch (e) { st.conflict = null; failed(e); }
    };
    ACT.zvsKeepLocal = async () => {
      closeModal(); try { const j = await call("/api/vault"); st.rec.base = j.vault.version; st.conflict = null; audit("Versão deste aparelho mantida; a do servidor ficou guardada como cópia"); st.rec.dirty = true; await recSave(); await push(); toast("Mantida a versão deste aparelho"); } catch (e) { st.conflict = null; failed(e); }
    };
    ACT.zvsRestore = async d => {
      const v = +d.v; modal("Restaurar cópia do servidor", `<p style="margin-top:0">Os dados de todos os aparelhos voltam para a versão ${v}. A versão atual fica guardada no servidor e pode ser restaurada depois.</p><div class="form-actions"><span class="sp"></span><button class="btn ghost" data-close>Cancelar</button><button class="btn danger solid" data-act="zvsRestoreOk" data-v="${v}">Restaurar</button></div>`);
    };
    ACT.zvsRestoreOk = async d => {
      closeModal(); try { if (st.rec.dirty) await push(); await call("/api/snapshots/restore", { json: { version: +d.v } }); await zSnapBefore("restaurar-servidor"); const got = await download(); adopt(got.data, "Cópia do servidor restaurada (versão " + d.v + ")"); st.rec.base = got.version; st.rec.dirty = false; st.rec.lastOk = Date.now(); await recSave(); zFlush(); setStatus("ok"); go("painel"); route(); toast("Cópia restaurada"); } catch (e) { failed(e); }
    };
    ACT.zvsDevices = async () => {
      let j; try { j = await call("/api/me"); } catch (e) { return failed(e); }
      modal("Aparelhos conectados", `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Aparelho</th><th>Entrou em</th><th>Último uso</th></tr></thead><tbody>${j.sessions.map(x => `<tr><td>${esc(x.device || "Aparelho")}${x.me ? " <b>(este)</b>" : ""}</td><td>${esc(fmtDT(x.created))}</td><td>${esc(fmtDT(x.last))}</td></tr>`).join("")}</tbody></table></div>
        <p class="hint">Se não reconhecer algum aparelho, desconecte os outros e troque a senha.</p><div class="form-actions"><span class="sp"></span><button class="btn danger solid" data-act="zvsLogoutAll">Desconectar os outros aparelhos</button></div>`);
    };
    ACT.zvsLogoutAll = async () => { try { await call("/api/logout-all", { method: "POST" }); audit("Outros aparelhos desconectados do servidor"); closeModal(); toast("Outros aparelhos desconectados"); } catch (e) { toast(e.message); } };
    ACT.zvsLogout = () => modal("Sair deste aparelho", `<p style="margin-top:0">${st.rec && st.rec.dirty ? "<b>Há alterações ainda não enviadas ao servidor.</b> " : ""}Os dados continuam neste aparelho (cifrados), mas deixam de ser salvos no servidor até você entrar de novo.</p><div class="form-actions"><span class="sp"></span><button class="btn ghost" data-close>Cancelar</button><button class="btn danger solid" data-act="zvsLogoutOk">Sair</button></div>`);
    ACT.zvsLogoutOk = async () => { closeModal(); try { if (st.rec.dirty) await push(); } catch (e) { } try { await call("/api/logout", { method: "POST" }); } catch (e) { } audit("Saída do servidor seguro neste aparelho"); st.rec = null; st.key = null; await recSave(); await zPut("kv", "srvkey", null).catch(() => { }); setStatus("off"); toast("Você saiu do servidor neste aparelho"); };
    window.addEventListener("online", () => { if (on() && st.rec.dirty) push(); });
    document.addEventListener("visibilitychange", () => { if (!on()) return; if (document.visibilityState === "hidden") { if (st.rec.dirty) push(); } else pull(true).catch(failed); });
  }

  async function boot() {
    if (typeof PATIENT !== "undefined" && PATIENT) return; // página do paciente (teleconsulta): nada de servidor
    try { const h = await call("/api/health", { noAuth: true, timeout: 5000 }); st.available = !!h.ok; st.setup = !!h.setup; } catch (e) { st.available = e.offline ? null : false; }
    try { st.rec = await zGet("kv", "srv") || null; st.key = await zGet("kv", "srvkey") || null; } catch (e) { st.rec = null; }
    if (!on()) { paintCard(); return; }
    setStatus("ok");
    if (!st.rec.totp) { setStatus("2fa"); return; }
    try { await pull(true); } catch (e) { failed(e); }
  }

  G.ZVS = { install, boot, changed, push, cardHtml, bannerHtml, on, get api() { return API; }, _st: st };
})(typeof window !== "undefined" ? window : globalThis);
