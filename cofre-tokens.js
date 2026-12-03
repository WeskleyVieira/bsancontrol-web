'use strict';
// cofre-tokens.js — COFRE DE TOKENS DOS MARKETPLACES NA NUVEM (03/12/2026, fase 2 da "coleta no banco + servidor").
//
// Mesmo desenho do olist-cofre.js (que continua separado e intocado): a NUVEM (Render, sempre ligado) vira a ÚNICA dona do
// refresh_token de cada conta migrada; renova sozinha antes de vencer; o PC (e, na fase 5, o servidor de coleta) pede só o
// access_token pronto. Resolve dois problemas medidos:
//   • Mercado Livre: o refresh ROTACIONA a cada uso e ~18 scripts renovavam cada um por si e regravavam o ml_config.json —
//     dois scripts ao mesmo tempo derrubavam a conta ("nada de API do ML em paralelo"). Com a conta no cofre, todos recebem o
//     MESMO access (6 h) e só o cofre renova;
//   • servidor de coleta (fase 5): os tokens não podem morar num arquivo do PC.
// Segurança (igual à da Olist): refresh, access e segredos do app ficam CIFRADOS (AES-256-GCM); chave própria derivada
// (rótulo diferente do cofre da Olist) de OLIST_COFRE_KEY ou, sem ela, do JWT_SECRET. Rotas /api/interno/cofre/* exigem o
// cabeçalho do PC (x-olist-cofre, conferido pelo hash OLIST_COFRE_PC_HASH) — não usam o login do painel e nenhum token de
// serviço (Otto) alcança. O refresh_token e os segredos nunca saem daqui. Tabela com RLS e sem acesso público.
// Renovação com trava no banco (lease) para as duas instâncias que o deploy do Render sobrepõe não usarem o mesmo refresh.
//
// Cada marketplace é um ADAPTADOR { renovar({ extra, segredos, refresh }) → { access, refresh, expiraEmS, refreshExpiraEmS, extra } }.
// Hoje: 'ml'. Shopee, Magalu, TikTok e Amazon entram como novos adaptadores (mesma tabela, mesmas rotas).
const crypto = require('node:crypto');

const RENOVA_ANTES_MS = 70 * 60 * 1000;   // timer: renova quando faltam menos de 70 min de acesso
const ENTREGA_MIN_MS = 20 * 60 * 1000;    // entrega: se faltar menos de 20 min, renova antes de entregar (coletas longas)
const TICK_MS = 10 * 60 * 1000;
const LEASE_MS = 90 * 1000;
const SEIS_MESES_S = 180 * 24 * 3600;     // ML não informa a validade do refresh (documentada: 6 meses, renovada a cada uso)

function erroToken(j, status) {
  const erro = (j && ((j.error || j.message || '') + (j.error_description ? ' — ' + j.error_description : ''))) || ('HTTP ' + status);
  const e = new Error(erro || ('HTTP ' + status));
  e.morto = !!(j && /invalid_grant|invalid_client|unauthorized_client|invalid_token/i.test(String(j.error || j.message || '')));
  return e;
}

// ── adaptadores ──
function adaptadores(fetchFn) {
  const form = async (url, campos) => {
    const r = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(campos).toString() });
    let j = null; try { j = await r.json(); } catch (e) { }
    if (!r.ok || !j || !j.access_token) throw erroToken(j, r.status);
    return j;
  };
  return {
    // Mercado Livre: POST /oauth/token (form). Refresh rotaciona; access 6 h; a resposta traz o user_id.
    ml: {
      tokenUrlPadrao: 'https://api.mercadolibre.com/oauth/token',
      hostsPermitidos: /^https:\/\/api\.mercadoli(?:bre|vre)\.com(?:\.br)?\//,
      async renovar({ extra, segredos, refresh, tokenUrl }) {
        const j = await form(tokenUrl, { grant_type: 'refresh_token', client_id: extra.client_id, client_secret: segredos.client_secret, refresh_token: refresh });
        return { access: j.access_token, refresh: j.refresh_token || refresh, expiraEmS: Number(j.expires_in) || 21600,
          refreshExpiraEmS: Number(j.refresh_expires_in) || SEIS_MESES_S, extra: j.user_id ? { user_id: j.user_id } : {} };
      },
    },
  };
}

function criarCofreTokens(db, opts = {}) {
  const env = opts.env || process.env;
  const agora = opts.agora || (() => Date.now());
  const log = opts.log || ((...a) => console.log('[cofre-tokens]', ...a));
  const fetchFn = opts.fetch || ((...a) => fetch(...a));
  const ADAPT = opts.adaptadores || adaptadores(fetchFn);
  let pronto = null;

  const chave = () => {
    const k = Buffer.from(String(env.OLIST_COFRE_KEY || ''), 'base64');
    const base = k.length === 32 ? k.toString('base64') : (String(env.JWT_SECRET || '').length >= 32 ? String(env.JWT_SECRET) : '');
    return base ? crypto.createHash('sha256').update('cofre-tokens/v1:' + base).digest() : null;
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
  const norm = c => String(c || '').trim().toLowerCase();
  const idDe = (provedor, conta) => norm(provedor) + ':' + norm(conta);

  async function schema() {
    if (!pronto) pronto = (async () => {
      await db.exec(`CREATE TABLE IF NOT EXISTS cofre_tokens (id TEXT PRIMARY KEY, provedor TEXT NOT NULL, conta TEXT NOT NULL, nome TEXT,
        token_url TEXT, extra_json TEXT, segredos_cif TEXT, refresh_cif TEXT, access_cif TEXT, access_expira_em BIGINT, refresh_expira_em BIGINT,
        renovado_em TEXT, estado TEXT, erro TEXT, falhas INTEGER DEFAULT 0, lease_ate BIGINT, lease_id TEXT, atualizado_em TEXT)`);
      if (db.IS_PG) {
        await db.exec('ALTER TABLE cofre_tokens ENABLE ROW LEVEL SECURITY');
        await db.exec('REVOKE ALL ON TABLE cofre_tokens FROM PUBLIC');
        for (const role of ['anon', 'authenticated'])
          if (await db.get('SELECT 1 AS ok FROM pg_roles WHERE rolname=?', [role])) await db.exec('REVOKE ALL ON TABLE cofre_tokens FROM ' + role);
      }
    })().catch(e => { pronto = null; throw e; });
    return pronto;
  }
  const extraDe = row => { try { return JSON.parse(row.extra_json || '{}') || {}; } catch (e) { return {}; } };

  async function gravarRenovado(row, r) {
    const t = agora(), extra = { ...extraDe(row), ...(r.extra || {}) };
    await db.run(`UPDATE cofre_tokens SET refresh_cif=?, access_cif=?, access_expira_em=?, refresh_expira_em=?, renovado_em=?, extra_json=?,
      estado='ok', erro=NULL, falhas=0, lease_ate=NULL, atualizado_em=? WHERE id=?`,
      [cifra(r.refresh), cifra(r.access), t + r.expiraEmS * 1000, t + r.refreshExpiraEmS * 1000, new Date(t).toISOString(), JSON.stringify(extra),
        new Date(t).toISOString(), row.id]);
  }

  // renova UMA conta com trava (no processo: pedidos simultâneos esperam a mesma renovação; entre processos: lease no banco)
  const emCurso = new Map();
  function renovar(id, motivo) {
    if (emCurso.has(id)) return emCurso.get(id);
    const p = renovarComTrava(id, motivo).finally(() => emCurso.delete(id));
    emCurso.set(id, p); return p;
  }
  async function renovarComTrava(id, motivo) {
    await schema();
    const t = agora(), marca = crypto.randomBytes(9).toString('hex');
    await db.run('UPDATE cofre_tokens SET lease_ate=?, lease_id=? WHERE id=? AND (lease_ate IS NULL OR lease_ate<?)', [t + LEASE_MS, marca, id, t]);
    const row = await db.get('SELECT * FROM cofre_tokens WHERE id=?', [id]);
    if (!row) return null;
    if (row.lease_id !== marca) { await new Promise(r => setTimeout(r, opts.esperaTravaMs != null ? opts.esperaTravaMs : 3000)); return db.get('SELECT * FROM cofre_tokens WHERE id=?', [id]); }
    const ad = ADAPT[row.provedor];
    try {
      if (!ad) { const x = new Error('marketplace sem adaptador: ' + row.provedor); x.morto = true; throw x; }
      let refresh, segredos;
      try { refresh = decifra(row.refresh_cif); segredos = JSON.parse(decifra(row.segredos_cif) || '{}'); }
      catch (e) { const x = new Error('não consegui decifrar (a chave do cofre mudou?)'); x.morto = true; throw x; }
      const r = await ad.renovar({ extra: extraDe(row), segredos, refresh, tokenUrl: row.token_url || ad.tokenUrlPadrao });
      await gravarRenovado(row, r);
      log('renovado', row.provedor, row.nome || row.conta, '(' + motivo + ')');
    } catch (e) {
      await db.run('UPDATE cofre_tokens SET estado=?, erro=?, falhas=COALESCE(falhas,0)+1, lease_ate=NULL, atualizado_em=? WHERE id=?',
        [e.morto ? 'morto' : 'falha', String(e.message).slice(0, 300), new Date(agora()).toISOString(), id]);
      log('FALHOU', row.provedor, row.nome || row.conta, '(' + motivo + '):', e.message, e.morto ? '— precisa de nova autorização' : '');
    }
    return db.get('SELECT * FROM cofre_tokens WHERE id=?', [id]);
  }

  async function tick() {
    if (!ligado()) return;
    await schema();
    const rows = await db.all("SELECT id, access_expira_em FROM cofre_tokens WHERE refresh_cif IS NOT NULL AND COALESCE(estado,'') <> 'morto'");
    for (const r of rows) if (!(Number(r.access_expira_em) > agora() + RENOVA_ANTES_MS)) await renovar(r.id, 'timer');
  }
  let timer = null;
  function iniciar() {
    if (timer || !ligado()) { if (!ligado()) log('desligado (falta a chave ou OLIST_COFRE_PC_HASH)'); return; }
    const roda = () => tick().catch(e => log('erro no timer:', e.message));
    setTimeout(roda, 30 * 1000); timer = setInterval(roda, TICK_MS); if (timer.unref) timer.unref();
    log('ligado — confere as contas a cada', TICK_MS / 60000, 'min');
  }

  const resumo = r => ({ provedor: r.provedor, conta: r.conta, nome: r.nome || r.conta, estado: r.estado, erro: r.erro || null, renovado_em: r.renovado_em,
    access_vale_min: r.access_expira_em ? Math.round((Number(r.access_expira_em) - agora()) / 60000) : null,
    refresh_vale_dias: r.refresh_expira_em ? Math.round((Number(r.refresh_expira_em) - agora()) / 864e5) : null, falhas: r.falhas || 0 });

  // rotas /api/interno/cofre/* — devolve true se tratou. J = resposta JSON do api.js; body = leitor de corpo JSON.
  async function rota(req, res, u, J, body) {
    if (!u.pathname.startsWith('/api/interno/cofre/')) return false;
    res.setHeader('Cache-Control', 'no-store');
    if (!ligado()) { J(res, { ok: false, erro: 'cofre de tokens desligado neste servidor' }, 503); return true; }
    if (!autorizado(req)) { J(res, { ok: false, erro: 'não autorizado' }, 403); return true; }
    await schema();
    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();

    if (req.method === 'GET' && u.pathname === '/api/interno/cofre/token') {
      const id = idDe(u.searchParams.get('provedor'), u.searchParams.get('conta'));
      let row = await db.get('SELECT * FROM cofre_tokens WHERE id=?', [id]);
      if (!row) { J(res, { ok: false, erro: 'conta não registrada no cofre: ' + id }, 404); return true; }
      if (row.estado === 'morto') { J(res, { ok: false, morto: true, erro: 'autorização morta (' + row.erro + ') — autorize a conta de novo' }, 409); return true; }
      if (!(Number(row.access_expira_em) > agora() + ENTREGA_MIN_MS)) row = (await renovar(id, 'pedido')) || row;
      if (!(Number(row.access_expira_em) > agora() + 60 * 1000)) { J(res, { ok: false, morto: row.estado === 'morto', erro: 'sem acesso válido: ' + (row.erro || row.estado) }, 502); return true; }
      let access; try { access = decifra(row.access_cif); } catch (e) { J(res, { ok: false, morto: true, erro: 'não consegui decifrar o acesso (a chave do cofre mudou?)' }, 409); return true; }
      log('entregue', row.provedor, row.nome || row.conta, 'a', ip);
      J(res, { ok: true, provedor: row.provedor, conta: row.conta, access_token: access, access_expira_em: Number(row.access_expira_em), ...extraPublico(row) }); return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/interno/cofre/registrar') {
      const b = await body(req), provedor = norm(b.provedor), conta = norm(b.conta), ad = ADAPT[provedor];
      if (!ad) { J(res, { ok: false, erro: 'marketplace sem adaptador no cofre: ' + (b.provedor || '') }, 400); return true; }
      if (!conta || !b.refresh_token || !b.client_id || !b.segredos || typeof b.segredos !== 'object') { J(res, { ok: false, erro: 'faltam conta, client_id, segredos ou refresh_token' }, 400); return true; }
      const tokenUrl = String(b.token_url || '');
      const urlOk = opts.aceitaHttpTeste ? /^https?:\/\//.test(tokenUrl) : ad.hostsPermitidos.test(tokenUrl);
      const url = tokenUrl && urlOk ? tokenUrl : ad.tokenUrlPadrao;   // nunca manda o segredo para um endereço qualquer
      const extra = { client_id: String(b.client_id), ...(b.extra && typeof b.extra === 'object' ? Object.fromEntries(Object.entries(b.extra).filter(([, v]) => ['string', 'number'].includes(typeof v))) : {}) };
      const segredos = Object.fromEntries(Object.entries(b.segredos).filter(([, v]) => typeof v === 'string'));
      // valida na hora: renova com o refresh recebido — o cofre passa a ser o dono (o refresh enviado morre aqui)
      let r; try { r = await ad.renovar({ extra, segredos, refresh: String(b.refresh_token), tokenUrl: url }); }
      catch (e) { J(res, { ok: false, erro: 'o marketplace recusou o refresh_token enviado: ' + e.message }, 422); return true; }
      const id = idDe(provedor, conta), t = new Date(agora()).toISOString();
      await db.run('DELETE FROM cofre_tokens WHERE id=?', [id]);
      await db.run(`INSERT INTO cofre_tokens (id, provedor, conta, nome, token_url, extra_json, segredos_cif, refresh_cif, estado, falhas, atualizado_em)
        VALUES (?,?,?,?,?,?,?,?, 'ok', 0, ?)`, [id, provedor, conta, String(b.nome || b.conta).trim(), url, JSON.stringify(extra), cifra(JSON.stringify(segredos)), cifra(String(b.refresh_token)), t]);
      await gravarRenovado(await db.get('SELECT * FROM cofre_tokens WHERE id=?', [id]), r);
      log('registrado', provedor, String(b.nome || b.conta).trim(), 'por', ip);
      J(res, { ok: true, ...resumo(await db.get('SELECT * FROM cofre_tokens WHERE id=?', [id])) }); return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/interno/cofre/status') {
      const rows = await db.all('SELECT * FROM cofre_tokens ORDER BY provedor, conta');
      J(res, { ok: true, agora: new Date(agora()).toISOString(), contas: rows.map(resumo) }); return true;
    }
    J(res, { ok: false, erro: 'rota não encontrada' }, 404); return true;
  }
  // o que pode sair junto com o access (nada secreto): o user_id do ML, por exemplo
  const extraPublico = row => { const e = extraDe(row); return e.user_id ? { user_id: e.user_id } : {}; };

  return { rota, iniciar, tick, renovar, ligado, schema, _cifra: cifra, _decifra: decifra };
}

module.exports = { criarCofreTokens, adaptadores };
