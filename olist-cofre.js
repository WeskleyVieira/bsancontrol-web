'use strict';
// olist-cofre.js — KEEPALIVE DA OLIST NA NUVEM (30/11/2026, OK do Weskley).
//
// Por quê: a autorização da API da Olist (realm da Tiny) tem refresh_token de 24h que ROTACIONA a cada uso (o antigo morre
// logo depois). O keepalive rodava no PC; com o PC desligado mais de 24h (fim de semana 28-29/11) as 3 contas morreram e só
// relogando voltaram. Aqui a NUVEM (Render, sempre ligado) vira a ÚNICA dona do refresh_token:
//   • a cada 10 min confere as contas e renova a que estiver com o acesso a menos de 70 min de vencer (acesso dura 4h);
//   • o PC nunca mais renova: pede o access_token pronto em GET /api/interno/olist-token (olist-token.js do pipeline);
//   • o login manual (tiny-auth.js) manda o refresh novo para cá (POST /api/interno/olist-cofre/registrar).
// Segurança: refresh_token, client_secret e access_token ficam CIFRADOS (AES-256-GCM, chave na env OLIST_COFRE_KEY do Render);
// as rotas exigem o cabeçalho x-olist-cofre, conferido pelo hash (env OLIST_COFRE_PC_HASH) — não usam o login do painel e
// nenhum token de serviço (Otto) alcança. O refresh_token nunca sai daqui. Tabelas com RLS e sem acesso público.
// Duas instâncias no ar (deploy do Render sobrepõe a velha e a nova): a renovação pega uma TRAVA na linha (lease_ate) com
// UPDATE … RETURNING — só quem pegou chama a Olist, senão as duas usariam o mesmo refresh e uma derrubaria a outra.
const crypto = require('node:crypto');

const TOKEN_URL_PADRAO = 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/token';
const RENOVA_ANTES_MS = 70 * 60 * 1000;   // timer: renova quando faltam menos de 70 min de acesso
const ENTREGA_MIN_MS = 15 * 60 * 1000;    // entrega ao PC: se faltar menos de 15 min, renova antes de entregar
const TICK_MS = 10 * 60 * 1000;
const LEASE_MS = 90 * 1000;

function criarOlistCofre(db, opts = {}) {
  const env = opts.env || process.env;
  const agora = opts.agora || (() => Date.now());
  const log = opts.log || ((...a) => console.log('[olist-cofre]', ...a));
  const fetchFn = opts.fetch || ((...a) => fetch(...a));
  let pronto = null;

  // chave: OLIST_COFRE_KEY (32 bytes em base64) se existir; senão DERIVADA do JWT_SECRET do Render (mesma ideia do BUST_TOKEN do
  // api.js, que deriva do DATABASE_URL) — assim nenhuma chave nova precisa trafegar. Trocar o JWT_SECRET invalida o cofre
  // (as contas viram "morto" e pedem novo login) — anotado no README do deploy.
  const chave = () => {
    const k = Buffer.from(String(env.OLIST_COFRE_KEY || ''), 'base64'); if (k.length === 32) return k;
    const j = String(env.JWT_SECRET || ''); return j.length >= 32 ? crypto.createHash('sha256').update('olist-cofre/v1:' + j).digest() : null;
  };
  const ligado = () => !!(chave() && /^[0-9a-f]{64}$/.test(String(env.OLIST_COFRE_PC_HASH || '')));
  function cifra(txt) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chave(), iv);
    const ct = Buffer.concat([c.update(String(txt), 'utf8'), c.final()]);
    return 'v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + ct.toString('base64');
  }
  function decifra(s) {
    if (!s) return '';
    const [v, iv, tag, ct] = String(s).split(':'); if (v !== 'v1') throw new Error('formato cifrado desconhecido');
    const d = crypto.createDecipheriv('aes-256-gcm', chave(), Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  }
  function autorizado(req) {
    const h = String(req.headers['x-olist-cofre'] || '');
    if (!h || !ligado()) return false;
    const a = Buffer.from(crypto.createHash('sha256').update(h).digest('hex')), b = Buffer.from(String(env.OLIST_COFRE_PC_HASH));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const nomeConta = c => String(c || '').trim().toLowerCase();

  async function schema() {
    if (!pronto) pronto = (async () => {
      await db.exec(`CREATE TABLE IF NOT EXISTS olist_cofre (conta TEXT PRIMARY KEY, nome TEXT, token_url TEXT, client_id TEXT,
        secret_cif TEXT, refresh_cif TEXT, access_cif TEXT, access_expira_em BIGINT, refresh_expira_em BIGINT, renovado_em TEXT,
        estado TEXT, erro TEXT, falhas INTEGER DEFAULT 0, lease_ate BIGINT, lease_id TEXT, atualizado_em TEXT)`);
      if (db.IS_PG) { await db.exec('ALTER TABLE olist_cofre ENABLE ROW LEVEL SECURITY'); await db.exec('REVOKE ALL ON TABLE olist_cofre FROM PUBLIC'); }
    })().catch(e => { pronto = null; throw e; });
    return pronto;
  }

  async function chamarOlist(tokenUrl, clientId, secret, refresh) {
    const corpo = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId, client_secret: secret }).toString();
    const r = await fetchFn(tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: corpo });
    let j = null; try { j = await r.json(); } catch (e) { }
    if (!r.ok || !j || !j.access_token) {
      const erro = (j && (j.error + (j.error_description ? ' — ' + j.error_description : ''))) || ('HTTP ' + r.status);
      const e = new Error(erro); e.morto = !!(j && /invalid_grant|invalid_client|unauthorized_client/i.test(j.error || '')); throw e;
    }
    return j;
  }
  async function gravarRenovado(conta, j, refreshAntigo) {
    const t = agora();
    await db.run(`UPDATE olist_cofre SET refresh_cif=?, access_cif=?, access_expira_em=?, refresh_expira_em=?, renovado_em=?, estado='ok',
      erro=NULL, falhas=0, lease_ate=NULL, atualizado_em=? WHERE conta=?`,
      [cifra(j.refresh_token || refreshAntigo), cifra(j.access_token), t + (Number(j.expires_in) || 0) * 1000,
        t + (Number(j.refresh_expires_in) || 0) * 1000, new Date(t).toISOString(), new Date(t).toISOString(), conta]);
  }

  // renova UMA conta com trava. Devolve a linha atual (renovada por mim ou por quem tinha a trava).
  // Duas camadas: (1) no processo, pedidos simultâneos da mesma conta (timer + PC) esperam a MESMA renovação;
  // (2) entre processos (deploy do Render sobrepõe 2 instâncias), trava no banco com marca própria: grava lease_id só se a
  // linha estiver livre e depois RELÊ — só renova quem encontrar a própria marca (não depende de RETURNING/contagem de linhas).
  const emCurso = new Map();
  function renovar(conta, motivo) {
    if (emCurso.has(conta)) return emCurso.get(conta);
    const p = renovarComTrava(conta, motivo).finally(() => emCurso.delete(conta));
    emCurso.set(conta, p); return p;
  }
  async function renovarComTrava(conta, motivo) {
    await schema();
    const t = agora(), marca = crypto.randomBytes(9).toString('hex');
    await db.run('UPDATE olist_cofre SET lease_ate=?, lease_id=? WHERE conta=? AND (lease_ate IS NULL OR lease_ate<?)', [t + LEASE_MS, marca, conta, t]);
    const row = await db.get('SELECT * FROM olist_cofre WHERE conta=?', [conta]);
    if (!row) return null;
    if (row.lease_id !== marca) { await new Promise(r => setTimeout(r, opts.esperaTravaMs != null ? opts.esperaTravaMs : 3000)); return db.get('SELECT * FROM olist_cofre WHERE conta=?', [conta]); }
    let refresh = '';
    try {
      try { refresh = decifra(row.refresh_cif); } catch (e) { const x = new Error('não consegui decifrar (a chave do cofre mudou?)'); x.morto = true; throw x; }
      const j = await chamarOlist(row.token_url || TOKEN_URL_PADRAO, row.client_id, decifra(row.secret_cif), refresh);
      await gravarRenovado(conta, j, refresh);
      log('renovado', row.nome || conta, '(' + motivo + ')');
    } catch (e) {
      await db.run('UPDATE olist_cofre SET estado=?, erro=?, falhas=COALESCE(falhas,0)+1, lease_ate=NULL, atualizado_em=? WHERE conta=?',
        [e.morto ? 'morto' : 'falha', String(e.message).slice(0, 300), new Date(agora()).toISOString(), conta]);
      log('FALHOU', row.nome || conta, '(' + motivo + '):', e.message, e.morto ? '— precisa de novo login (node tiny-auth.js ' + (row.nome || conta) + ')' : '');
    }
    return db.get('SELECT * FROM olist_cofre WHERE conta=?', [conta]);
  }

  async function tick() {
    if (!ligado()) return;
    await schema();
    const rows = await db.all("SELECT conta, access_expira_em, estado FROM olist_cofre WHERE refresh_cif IS NOT NULL AND COALESCE(estado,'') <> 'morto'");
    for (const r of rows) if (!(Number(r.access_expira_em) > agora() + RENOVA_ANTES_MS)) await renovar(r.conta, 'timer');
  }
  let timer = null;
  function iniciar() {
    if (timer || !ligado()) { if (!ligado()) log('desligado (falta OLIST_COFRE_KEY ou OLIST_COFRE_PC_HASH)'); return; }
    const roda = () => tick().catch(e => log('erro no timer:', e.message));
    setTimeout(roda, 20 * 1000); timer = setInterval(roda, TICK_MS); if (timer.unref) timer.unref();
    log('ligado — confere as contas a cada', TICK_MS / 60000, 'min');
  }

  const resumo = r => ({ conta: r.nome || r.conta, estado: r.estado, erro: r.erro || null, renovado_em: r.renovado_em,
    access_vale_min: r.access_expira_em ? Math.round((Number(r.access_expira_em) - agora()) / 60000) : null,
    refresh_vale_min: r.refresh_expira_em ? Math.round((Number(r.refresh_expira_em) - agora()) / 60000) : null, falhas: r.falhas || 0 });

  // rotas /api/interno/olist-* — devolve true se tratou. J = resposta JSON do api.js; body = leitor de corpo JSON.
  async function rota(req, res, u, J, body) {
    if (!u.pathname.startsWith('/api/interno/olist-')) return false;
    res.setHeader('Cache-Control', 'no-store');
    if (!ligado()) { J(res, { ok: false, erro: 'cofre da Olist desligado neste servidor' }, 503); return true; }
    if (!autorizado(req)) { J(res, { ok: false, erro: 'não autorizado' }, 403); return true; }
    await schema();
    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();

    if (req.method === 'GET' && u.pathname === '/api/interno/olist-token') {
      const conta = nomeConta(u.searchParams.get('conta'));
      let row = await db.get('SELECT * FROM olist_cofre WHERE conta=?', [conta]);
      if (!row) { J(res, { ok: false, erro: 'conta não registrada no cofre: ' + conta }, 404); return true; }
      if (row.estado === 'morto') { J(res, { ok: false, morto: true, erro: 'autorização morta (' + row.erro + ') — rode: node tiny-auth.js ' + (row.nome || conta) }, 409); return true; }
      if (!(Number(row.access_expira_em) > agora() + ENTREGA_MIN_MS)) row = (await renovar(conta, 'pedido do PC')) || row;
      if (!(Number(row.access_expira_em) > agora() + 60 * 1000)) { J(res, { ok: false, morto: row.estado === 'morto', erro: 'sem acesso válido: ' + (row.erro || row.estado) }, 502); return true; }
      let access; try { access = decifra(row.access_cif); } catch (e) { J(res, { ok: false, morto: true, erro: 'não consegui decifrar o acesso (a chave do cofre mudou?) — rode: node tiny-auth.js ' + (row.nome || conta) }, 409); return true; }
      log('entregue', row.nome || conta, 'a', ip);
      J(res, { ok: true, conta: row.nome || conta, access_token: access, access_expira_em: Number(row.access_expira_em) }); return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/interno/olist-cofre/registrar') {
      const b = await body(req), conta = nomeConta(b.conta);
      if (!conta || !b.client_id || !b.client_secret || !b.refresh_token) { J(res, { ok: false, erro: 'faltam conta, client_id, client_secret ou refresh_token' }, 400); return true; }
      const tokenUrl = (opts.aceitaHttpTeste ? /^https?:\/\// : /^https:\/\//).test(String(b.token_url || '')) ? String(b.token_url) : TOKEN_URL_PADRAO;
      // valida na hora: renova com o refresh recebido — o cofre passa a ser o dono (o refresh enviado morre aqui)
      let j; try { j = await chamarOlist(tokenUrl, String(b.client_id), String(b.client_secret), String(b.refresh_token)); }
      catch (e) { J(res, { ok: false, erro: 'a Olist recusou o refresh_token enviado: ' + e.message }, 422); return true; }
      const t = new Date(agora()).toISOString();
      await db.run('DELETE FROM olist_cofre WHERE conta=?', [conta]);
      await db.run(`INSERT INTO olist_cofre (conta, nome, token_url, client_id, secret_cif, refresh_cif, estado, falhas, atualizado_em)
        VALUES (?,?,?,?,?,?, 'ok', 0, ?)`, [conta, String(b.conta).trim(), tokenUrl, String(b.client_id), cifra(String(b.client_secret)), cifra(String(b.refresh_token)), t]);
      await gravarRenovado(conta, j, String(b.refresh_token));
      log('registrado', String(b.conta).trim(), 'por', ip);
      J(res, { ok: true, ...resumo(await db.get('SELECT * FROM olist_cofre WHERE conta=?', [conta])) }); return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/interno/olist-status') {
      const rows = await db.all('SELECT * FROM olist_cofre ORDER BY conta');
      J(res, { ok: true, agora: new Date(agora()).toISOString(), contas: rows.map(resumo) }); return true;
    }
    J(res, { ok: false, erro: 'rota não encontrada' }, 404); return true;
  }

  async function acessoLeitura(conta) {
    if (!ligado()) throw new Error("Cofre indisponível");
    await schema();
    const row=await db.get("SELECT access_cif,access_expira_em,estado FROM olist_cofre WHERE conta=?", [nomeConta(conta)]);
    if (!row || row.estado === "morto" || Number(row.access_expira_em) <= agora()+60000) throw new Error("Acesso indisponível");
    return decifra(row.access_cif);
  }
  return { rota, iniciar, tick, renovar, ligado, schema, acessoLeitura, _cifra: cifra, _decifra: decifra };
}

module.exports = { criarOlistCofre, TOKEN_URL_PADRAO };
