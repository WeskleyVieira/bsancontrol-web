'use strict';
// detalhe-colunar.js — FORMATO COMPACTO do /api/detalhe (03/12/2026, fase 1 "painel rápido por período").
// Medido no ar: abrir a Gerencial com 2 dias de período baixava o detalhe de 6 meses — 33 MB de JSON (4,4 MB gzip) e 6,9 s.
// O mesmo conteúdo em colunas, com os textos repetidos (título, SKU, anúncio, empresa…) num dicionário: 34 → 7,8 MB de JSON,
// 4,4 → 2,0 MB gzip, e o navegador remonta os MESMOS objetos de antes (mesmas chaves, mesma ordem, mesmos valores) —
// as 93 leituras de DETALHE no painel não mudam. O decodificador do navegador está no build-online.js (bcDetalheDeColunas)
// e o teste tests/detalhe-colunar.test.js confere que os dois lados batem.
// Só o painel pede ?formato=col; sem o parâmetro a rota responde como sempre.
const r2 = n => Math.round((+n || 0) * 100) / 100;
// A linha do detalhe — a MESMA que o api.js montava (ordem das chaves incluída). mccom é sempre igual a mc.
const linha = v => ({ date: v.data, emp: v.empresa, mkt: v.canal, sku: v.sku, tit: v.titulo, ped: v.pedido,
  anuncio: v.anuncio_id, qtd: r2(v.qtd), fat: r2(v.receita), liq: r2(v.liquido), ctp: r2(v.ctp), imp: r2(v.imposto),
  mc: r2(v.mc_comissao), mccom: r2(v.mc_comissao), mcReal: r2(v.mc_real), mcRealInformada: v.mc_real != null && v.mc_real !== '', fonte: v.fonte_liquido, stat: v.status, ponto: v.ponto });
const TEXTOS = ['date', 'emp', 'mkt', 'sku', 'tit', 'anuncio', 'fonte', 'stat', 'ponto'];
const NUMEROS = ['qtd', 'fat', 'liq', 'ctp', 'imp', 'mc', 'mcReal'];
function codificar(linhas) {
  const n = linhas.length, c = { v: 1, n, dic: {}, idx: {}, num: {}, ped: new Array(n), inf: new Array(n) };
  for (const f of TEXTOS) {
    const mapa = new Map(), lista = [], idx = new Array(n);   // Map separa null, '' e número de texto sem conversão
    for (let i = 0; i < n; i++) { const v = linhas[i][f] === undefined ? null : linhas[i][f]; let k = mapa.get(v); if (k === undefined) { k = lista.length; mapa.set(v, k); lista.push(v); } idx[i] = k; }
    c.dic[f] = lista; c.idx[f] = idx;
  }
  for (const f of NUMEROS) { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = linhas[i][f]; c.num[f] = a; }
  for (let i = 0; i < n; i++) {
    const l = linhas[i];
    if (l.mccom !== l.mc) throw new Error('detalhe-colunar: mccom difere de mc — o formato compacto supõe que são iguais');
    c.ped[i] = l.ped === undefined ? null : l.ped; c.inf[i] = l.mcRealInformada ? 1 : 0;
  }
  return c;
}
module.exports = { linha, codificar, TEXTOS, NUMEROS };
