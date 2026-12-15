'use strict';
// servico-tokens.js — TOKENS DE SERVIÇO SÓ DE LEITURA (24/11/2026, pedido do Otto — IA de operação do Weskley, roda no Grok).
//
// Por quê: o Otto lia o BsanControl pela tela (lento, trava o Render). Um token de serviço deixa ele chamar a API direto.
// Regras (decididas com o Weskley):
//   • o token pertence a um USUÁRIO do painel (ex.: "Otto – Direção") e herda o perfil e as RESTRIÇÕES dele (DRE, custos…);
//   • SÓ LEITURA: qualquer método que não seja GET é recusado na entrada, e as rotas de administração, Financeiro da Direção,
//     Pós-venda (dados de cliente) e Produtos ficam fora, mesmo em GET;
//   • revogável a qualquer momento (revogado_em) e morre junto se o usuário for desativado/revogado (revogacao do usuário);
//   • o banco guarda só o HASH (sha256) — o token em texto aparece UMA vez, na criação;
//   • cada uso fica registrado (tokens_servico_uso: rota, consulta, horário), guardado 90 dias.
const crypto = require('node:crypto');

const PREFIXO = 'bsk_';
const RETENCAO_DIAS = 90;
const ROTA_REGISTRO = '/api/servico/registrar-acao';   // a única rota de um token com escopo (servico-registro.js)
const ESCRITA_DIAS_MAX = 30;                            // token de escrita vive no máximo 30 dias (renova-se, não se estica)
// rotas que um token de serviço nunca alcança, nem em GET
const BLOQUEADAS = [/^\/api\/admin\//, /^\/api\/gestao\//, /^\/api\/pos-venda(\/|$)/, /^\/api\/produtos(\/|$)/, /^\/api\/trocar-senha$/, /^\/api\/login$/, /^\/api\/cache\//];

const hash = t => crypto.createHash('sha256').update(String(t)).digest('hex');

// ESCOPO de escrita (02/12, ampliado 16/12/2026 p/ o Otto preencher as tarefas do TikTok):
//   antigo  {"acao":"registrar","empresa":"Bsan Home"}                                  → todas as demandas da Bsan Home
//   novo    {"acao":"registrar","empresas":["Bsan Shop","Powerfull Imports"],"canal":"TikTok Shop"}
//           → só demandas cuja empresa está na lista E cujo canal é exatamente o informado (o canal é opcional).
// Devolve o escopo normalizado { acao, empresas:[…], canal|null, empresa:"texto p/ mensagem" } ou null se for ilegível
// (quem chama trata null como token RECUSADO — falha fechada, nunca vira token de leitura).
function normEscopo(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e) || e.acao !== 'registrar') return null;
  let empresas;
  if (e.empresas !== undefined) {
    if (!Array.isArray(e.empresas) || !e.empresas.length || e.empresas.length > 20) return null;
    if (e.empresas.some(x => typeof x !== 'string' || !x.trim() || x !== x.trim())) return null;
    if (e.empresa !== undefined) return null;   // os dois juntos = ambíguo → recusa
    empresas = [...new Set(e.empresas)];
  } else {
    if (typeof e.empresa !== 'string' || !e.empresa || e.empresa !== e.empresa.trim()) return null;
    empresas = [e.empresa];
  }
  let canal = null;
  if (e.canal !== undefined && e.canal !== null) {
    if (typeof e.canal !== 'string' || !e.canal.trim() || e.canal !== e.canal.trim()) return null;
    canal = e.canal;
  }
  return { acao: 'registrar', empresas, canal, empresa: empresas.join(' / ') + (canal ? ' · só ' + canal : '') };
}
const ehTokenServico = t => typeof t === 'string' && t.startsWith(PREFIXO);

function criarServicoTokens(db) {
  let pronto = null, ultimaLimpeza = 0;
  const marcados = new Map();   // token_id → último "ultimo_uso" gravado (não grava a cada chamada)

  async function schema() {
    if (!pronto) pronto = (async () => {
      await db.exec(`CREATE TABLE IF NOT EXISTS tokens_servico (id TEXT PRIMARY KEY, usuario_id BIGINT NOT NULL, nome TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE, final TEXT, revogacao INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL, criado_por TEXT,
        expira_em TEXT, revogado_em TEXT, revogado_por TEXT, ultimo_uso TEXT)`);
      await db.exec(`CREATE TABLE IF NOT EXISTS tokens_servico_uso (id TEXT PRIMARY KEY, token_id TEXT NOT NULL, metodo TEXT, rota TEXT,
        consulta TEXT, permitido INTEGER, em TEXT NOT NULL)`);
      await db.exec('CREATE INDEX IF NOT EXISTS idx_tokens_servico_uso ON tokens_servico_uso(token_id, em)');
      // ESCOPO (02/12/2026): NULL = token de LEITURA (o de sempre). Preenchido = token de ESCRITA restrita, ex.
      // {"acao":"registrar","empresa":"Bsan Home"} — só alcança a rota de registro, e só naquela empresa (servico-registro.js).
      try { await db.exec(db.IS_PG ? 'ALTER TABLE tokens_servico ADD COLUMN IF NOT EXISTS escopo TEXT' : 'ALTER TABLE tokens_servico ADD COLUMN escopo TEXT'); } catch (e) { }
      if (db.IS_PG) for (const t of ['tokens_servico', 'tokens_servico_uso']) {
        await db.exec('ALTER TABLE ' + t + ' ENABLE ROW LEVEL SECURITY');
        await db.exec('REVOKE ALL ON TABLE ' + t + ' FROM PUBLIC');
      }
    })().catch(e => { pronto = null; throw e; });
    return pronto;
  }

  // cria um token p/ o usuário (pelo e-mail/login). Devolve o texto do token UMA vez.
  // registrar = nome EXATO da empresa (ex.: "Bsan Home") → token de ESCRITA só da rota de registro, nas demandas dela.
  // registrar pode ser "Bsan Shop,Powerfull Imports" (várias, separadas por vírgula); canal = nome EXATO do marketplace
  // (ex.: "TikTok Shop") e só vale com registrar. Cada par empresa×canal precisa existir em Operações.
  async function criar({ email, nome, dias = 90, criadoPor = 'linha de comando', registrar = null, canal = null }) {
    await schema();
    const u = await db.get('SELECT id, nome, perfil, ativo FROM usuarios WHERE LOWER(email)=?', [String(email || '').trim().toLowerCase()]);
    if (!u) throw new Error('usuário não encontrado: ' + email);
    if (!+u.ativo) throw new Error('usuário inativo: ' + email);
    let escopo = null;
    if (canal != null && registrar == null) throw new Error('canal só vale junto com --registrar');
    if (registrar != null) {
      const empresas = [...new Set(String(registrar).split(',').map(s => s.trim()).filter(Boolean))];
      if (!empresas.length) throw new Error('empresa não cadastrada em Operações (nome exato): ' + registrar);
      const cn = canal != null ? String(canal).trim() : null;
      if (canal != null && !cn) throw new Error('canal vazio');
      for (const empresa of empresas) {
        if (!(await db.get('SELECT 1 AS ok FROM operacoes WHERE empresa=? LIMIT 1', [empresa]))) throw new Error('empresa não cadastrada em Operações (nome exato): ' + empresa);
        if (cn && !(await db.get('SELECT 1 AS ok FROM operacoes WHERE empresa=? AND marketplace=? LIMIT 1', [empresa, cn]))) throw new Error('a ' + empresa + ' não tem a operação ' + cn + ' em Operações (nome exato)');
      }
      if (!(dias > 0 && dias <= ESCRITA_DIAS_MAX)) throw new Error('token de escrita precisa de validade entre 1 e ' + ESCRITA_DIAS_MAX + ' dias');
      // formato antigo quando é 1 empresa sem canal (igual ao da Michele); senão o formato novo
      escopo = JSON.stringify(empresas.length === 1 && !cn ? { acao: 'registrar', empresa: empresas[0] } : { acao: 'registrar', empresas, ...(cn ? { canal: cn } : {}) });
    }
    // revogação vigente do usuário: o token morre se ela mudar (desativação/troca de perfil). Base nova ainda sem a tabela → 0.
    const m = await db.get('SELECT revogacao FROM usuario_acesso WHERE usuario_id=?', [u.id]).catch(() => null);
    const token = PREFIXO + crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID(), agora = new Date();
    const expira = dias > 0 ? new Date(agora.getTime() + dias * 864e5).toISOString() : null;
    await db.run('INSERT INTO tokens_servico(id,usuario_id,nome,hash,final,revogacao,criado_em,criado_por,expira_em,escopo) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [id, u.id, String(nome || u.nome).slice(0, 80), hash(token), token.slice(-4), m ? +m.revogacao : 0, agora.toISOString(), criadoPor, expira, escopo]);
    return { id, token, usuario: u.nome, perfil: u.perfil, expira_em: expira, escopo: escopo ? normEscopo(JSON.parse(escopo)) : null };
  }

  async function listar() {
    await schema();
    return db.all(`SELECT t.id, t.nome, u.email, u.perfil, t.final, t.escopo, t.criado_em, t.expira_em, t.revogado_em, t.ultimo_uso,
      (SELECT COUNT(*) FROM tokens_servico_uso s WHERE s.token_id=t.id) AS usos FROM tokens_servico t LEFT JOIN usuarios u ON u.id=t.usuario_id ORDER BY t.criado_em DESC`);
  }

  async function revogar(id, por = 'linha de comando') {
    await schema();
    const r = await db.get('SELECT id, revogado_em FROM tokens_servico WHERE id=?', [String(id)]);
    if (!r) throw new Error('token não encontrado: ' + id);
    if (r.revogado_em) return { id, ja_revogado: r.revogado_em };
    await db.run('UPDATE tokens_servico SET revogado_em=?, revogado_por=? WHERE id=?', [new Date().toISOString(), por, String(id)]);
    return { id, revogado: true };
  }

  async function usos(id, limite = 50) {
    await schema();
    return db.all('SELECT metodo, rota, consulta, permitido, em FROM tokens_servico_uso WHERE token_id=? ORDER BY em DESC LIMIT ?', [String(id), limite]);
  }

  // token em texto → { tokenId, usuarioId, revogacao } se válido; null se não existe/revogado/vencido
  async function resolver(token) {
    if (!ehTokenServico(token)) return null;
    await schema();
    const r = await db.get('SELECT id, usuario_id, revogacao, expira_em, revogado_em, escopo FROM tokens_servico WHERE hash=?', [hash(token)]);
    if (!r || r.revogado_em) return null;
    if (r.expira_em && r.expira_em < new Date().toISOString()) return null;
    // escopo ilegível NÃO vira token de leitura: o token é recusado inteiro (falha fechada)
    let escopo = null;
    if (r.escopo != null && r.escopo !== '') {
      try { escopo = normEscopo(JSON.parse(r.escopo)); } catch (e) { return null; }
      if (!escopo) return null;
    }
    return { tokenId: r.id, usuarioId: +r.usuario_id, revogacao: +r.revogacao, escopo };
  }

  // token de LEITURA: só GET, fora das rotas bloqueadas. Token COM escopo: só o POST da rota de registro — nada mais, nem GET.
  function permitido(metodo, rota, escopo = null) {
    const m = String(metodo).toUpperCase();
    if (escopo) return escopo.acao === 'registrar' && m === 'POST' && rota === ROTA_REGISTRO;
    if (m !== 'GET') return false;
    if (rota === ROTA_REGISTRO) return false;
    return !BLOQUEADAS.some(re => re.test(rota));
  }

  // registra o uso (não segura a resposta; falha de log não derruba a consulta)
  function registrar(tokenId, metodo, rota, consulta, ok) {
    const agora = new Date().toISOString();
    (async () => {
      await schema();
      await db.run('INSERT INTO tokens_servico_uso(id,token_id,metodo,rota,consulta,permitido,em) VALUES(?,?,?,?,?,?,?)',
        [crypto.randomUUID(), tokenId, metodo, rota, String(consulta || '').slice(0, 500), ok ? 1 : 0, agora]);
      const ult = marcados.get(tokenId) || 0;
      if (Date.now() - ult > 5 * 60e3) { marcados.set(tokenId, Date.now()); await db.run('UPDATE tokens_servico SET ultimo_uso=? WHERE id=?', [agora, tokenId]); }
      if (Date.now() - ultimaLimpeza > 24 * 36e5) {
        ultimaLimpeza = Date.now();
        await db.run('DELETE FROM tokens_servico_uso WHERE em < ?', [new Date(Date.now() - RETENCAO_DIAS * 864e5).toISOString()]);
      }
    })().catch(e => console.error('[tokens-servico] ' + e.message));
  }

  return { schema, criar, listar, revogar, usos, resolver, permitido, registrar };
}

module.exports = { criarServicoTokens, ehTokenServico, normEscopo, PREFIXO, BLOQUEADAS, ROTA_REGISTRO, ESCRITA_DIAS_MAX };
