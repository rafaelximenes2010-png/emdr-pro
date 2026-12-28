/* =====================================================================
   ZOEVITA · Retransmissão da teleconsulta (TURN da Cloudflare)
   ---------------------------------------------------------------------
   Quando a internet do paciente ou da psicóloga não deixa o vídeo ir
   direto de um aparelho ao outro (muito comum no 4G/5G e em redes de
   empresa), o app passa a conexão por um servidor de retransmissão.
   Este Worker entrega ao app credenciais curtas (4 horas) desse servidor.
   O vídeo continua cifrado de ponta a ponta (WebRTC/DTLS-SRTP): a
   retransmissão só repassa pacotes, não consegue ver nem ouvir a sessão.

   Segredos (Settings › Variables): TURN_KEY_ID, TURN_KEY_API_TOKEN
   Rota:  GET /ice  →  { iceServers:[...] }
   Custo: os primeiros 1.000 GB por mês são grátis na Cloudflare.
   ===================================================================== */
const ORIGINS=/^https:\/\/((app\.)?zoevita\.net\.br|rafaelximenes2010-png\.github\.io)$/;
let cache=null,cacheAt=0,cookie='';
export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ORIGINS.test(origin) ? origin : 'https://app.zoevita.net.br', 'Vary': 'Origin', 'Cache-Control': 'no-store' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    if (url.pathname === '/ping') return new Response('ok', { headers: cors });
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain' } });
    if (url.pathname !== '/ice' || req.method !== 'GET') return new Response('Not found', { status: 404, headers: cors });
    if (origin && !ORIGINS.test(origin)) return new Response('Forbidden', { status: 403, headers: cors });
    if (!cache || Date.now() - cacheAt > 30 * 60e3) {
      const h = { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' };
      if (cookie) h.Cookie = cookie;
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, { method: 'POST', headers: h, body: JSON.stringify({ ttl: 14400 }) });
      if (!r.ok) return new Response(JSON.stringify({ error: 'turn', status: r.status }), { status: 502, headers: { ...cors, 'Content-Type': 'application/json' } });
      const sc = r.headers.get('Set-Cookie'); if (sc) cookie = sc.split(';')[0];
      cache = await r.json(); cacheAt = Date.now();
    }
    return new Response(JSON.stringify(cache), { headers: { ...cors, 'Content-Type': 'application/json' } });
  }
};
