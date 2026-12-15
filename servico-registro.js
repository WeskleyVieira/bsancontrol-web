'use strict';
// servico-registro.js — ROTA DE ESCRITA de um token de serviço COM ESCOPO (02/12/2026, Weskley: "para a Michele registrar a ação nas
// demandas da Bsan Home sem depender da Josy" — a própria IA registra, sem alguém copiar o texto dela p/ o painel).
//
// O token de LEITURA (Otto, Michele) continua só GET. Este é OUTRO token, criado com
//   node token-servico.js criar <email> --registrar="Bsan Home" --dias=30
// e a ÚNICA coisa que ele alcança é:
//   POST /api/servico/registrar-acao   { "demanda_id": "...", "data": "AAAA-MM-DD", "texto": "o que foi feito" }
// só em demanda daquela empresa (comparação EXATA do nome — "Bsan Home" ≠ "Bsan Shop"; nunca /bsan/ solto).
//
// O que grava — só ACRESCENTA, nunca edita nem apaga: uma tratativa comum (a tabela do botão "registrar" do painel), com
//   • acao "Ação registrada" · obs "Feita em DD/MM/AAAA. <texto>" · feito_em = a data informada · via_token = id do token;
//   • registrado_em = hora do SERVIDOR (mede a reação, como no painel) · gestor = o gestor da carteira da demanda;
//   • origem fica VAZIA, igual ao botão do painel: o db-sync APAGA a cada carga toda tratativa com outra origem (só NULL e
//     'planilha' sobrevivem — db-sync.js, regra de 06/10). Quem veio pelo token se sabe pela coluna via_token.
// Travas: texto de 15 a 4000 caracteres · data no formato AAAA-MM-DD, não no futuro (dia de Brasília) e não antes do dia em
// que a demanda nasceu · no máximo LIMITE_DIA registros por token por dia (um token vazado não inunda o banco).
// formato NORMALIZADO (servico-tokens.normEscopo): { acao:'registrar', empresas:[…≥1 texto], canal: texto|null }
const escopoOk = e => !!e && e.acao === 'registrar' && Array.isArray(e.empresas) && e.empresas.length > 0 &&
  e.empresas.every(x => typeof x === 'string' && x.length > 0) && (e.canal === null || (typeof e.canal === 'string' && e.canal.length > 0));
const ROTA = '/api/servico/registrar-acao';
const ACAO = 'Ação registrada';
const LIMITE_DIA = 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const hojeBR = (agora = Date.now()) => new Date(agora - 3 * 36e5).toISOString().slice(0, 10);
const br = d => d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4);

function dataValida(s) {
  const t = String(s == null ? '' : s).trim(), dt = new Date(t + 'T12:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(t) && Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === t ? t : null;
}

function validar(input, criadoEm, hoje = hojeBR()) {
  const bruto = input && input.texto;
  if (typeof bruto !== 'string') throw fail(400, 'Informe "texto" (o que foi feito).');
  const texto = bruto.trim();
  if (texto.length < 15 || texto.length > 4000) throw fail(400, 'Descreva a ação em "texto" (entre 15 e 4000 caracteres).');
  const data = dataValida(input.data);
  if (!data) throw fail(400, 'Informe "data" no formato AAAA-MM-DD (o dia em que a ação foi feita).');
  if (data > hoje) throw fail(400, 'A data da ação não pode estar no futuro.');
  const nasceu = String(criadoEm || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(nasceu) && data < nasceu) throw fail(400, 'A data da ação é anterior à criação da demanda (' + br(nasceu) + ').');
  return { texto, data };
}

const colunasProntas = new WeakSet();   // tratativas.feito_em / via_token garantidas uma vez por banco
async function garanteColunas(db) {
  if (colunasProntas.has(db)) return;
  for (const c of ['feito_em TEXT', 'via_token TEXT'])
    try { await db.exec('ALTER TABLE tratativas ADD COLUMN ' + (db.IS_PG ? 'IF NOT EXISTS ' : '') + c); } catch (e) { }
  colunasProntas.add(db);
}

const filas = new WeakMap();
async function registrar(db, user, input, clock = () => new Date().toISOString()) {
  // escopo já normalizado por servico-tokens.normEscopo (empresas[] + canal opcional); confere o formato de novo — falha fechada
  const esc = user && user.escopoServico;
  if (!escopoOk(esc) || !user.servico) throw fail(403, 'Esta rota é só para o token de registro com escopo.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'Corpo inválido.');
  const id = typeof input.demanda_id === 'string' ? input.demanda_id : '';
  if (!id || id.length > 1000) throw fail(400, 'Informe "demanda_id".');
  await garanteColunas(db);
  const work = () => db.withTransaction(async tx => {
    const d = await tx.get('SELECT id, criado_em, gestor, empresa, canal FROM demandas WHERE id=?', [id]);
    if (!d) throw fail(404, 'Demanda não encontrada.');
    // comparação EXATA (nunca /bsan/ solto): empresa na lista do escopo e, se o escopo tem canal, o canal da demanda igual
    if (!esc.empresas.includes(d.empresa) || (esc.canal && d.canal !== esc.canal))
      throw fail(403, 'Fora do escopo deste token: ele só registra nas demandas de ' + esc.empresa + '.');
    const agora = clock(), v = validar(input, d.criado_em, hojeBR(Date.parse(agora)));
    const desde = hojeBR(Date.parse(agora)) + 'T03:00:00.000Z';   // 00:00 de Brasília
    const q = await tx.get('SELECT COUNT(*) AS n FROM tratativas WHERE via_token=? AND registrado_em>=?', [user.servico, desde]);
    if (+((q || {}).n || 0) >= LIMITE_DIA) throw fail(429, 'Limite de ' + LIMITE_DIA + ' registros por dia deste token atingido.');
    const criado = Date.parse(d.criado_em), reacaoH = Number.isFinite(criado) ? (Date.parse(agora) - criado) / 36e5 : null;
    await tx.run('INSERT INTO tratativas(demanda_id,gestor,acao,causa,obs,estado,registrado_em,reacao_h,feito_em,via_token) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [d.id, d.gestor || '', ACAO, '', 'Feita em ' + br(v.data) + '. ' + v.texto, 'trat', agora, reacaoH, v.data, user.servico]);
    await tx.run('UPDATE demandas SET estado=? WHERE id=?', ['trat', d.id]);
    return { ok: true, demanda_id: d.id, empresa: d.empresa, canal: d.canal, feito_em: v.data, registrado_em: agora, reacaoH };
  });
  const job = (filas.get(db) || Promise.resolve()).then(work);
  filas.set(db, job.catch(() => {}));
  return job;
}

module.exports = { ROTA, ACAO, LIMITE_DIA, registrar, validar, hojeBR };
