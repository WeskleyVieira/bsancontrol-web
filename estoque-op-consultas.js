'use strict';
const {n} = require('./operacao-dados');
const escopo = require('./escopo-ponto');
const financeiro = /R\s*\$|%|marg(?:em|ens)|(?:^|[^\p{L}\p{N}])(?:mc|acos|tacos)(?![\p{L}\p{N}])/iu;
const notaFinanceira = /(?:pre[çc]o|custos?|reais|comiss[aã]o|receita|lucro|faturamento|taxas?|tarifas?|publicidade)\b/iu;
const texto = v => typeof v === 'string' ? v.trim() : '';
function filtrarObservacoes(dados, nota=false) {
  if(typeof dados==='string')return nota && financeiro.test(dados)?'':dados;
  if(dados && typeof dados==='object')for(const [k,v] of Object.entries(dados)){
    dados[k]=filtrarObservacoes(v,nota || /^(?:motivo|obs|observa[cç][aã]o|observa[cç][oõ]es)$/iu.test(k));
  }
  return dados;
}
function observacaoAuditoria(v){
  const obs=texto(v);
  return notaFinanceira.test(obs)?'':filtrarObservacoes({obs}).obs;
}
const skuDe = v => texto(v).toUpperCase();
const chave = (p,s) => JSON.stringify([p,skuDe(s)]);
const canais = ['Mercado Livre','Shopee','Shein','Amazon','Magazine Luiza'];
const falha = (status,message) => Object.assign(new Error(message),{status});
const erros = { ausente:()=>falha(404,'SKU não encontrado neste ponto.') };
function somar(valores) {
  return valores.length && valores.every(v=>n(v)!==null) ? valores.reduce((a,v)=>a+n(v),0) : null;
}
async function lerFonte(db) {
  const row = await db.get('SELECT json,atualizado FROM datasets WHERE nome=?',['estoqueEquipe']);
  if (row) return {fonte:JSON.parse(row.json), data:row.atualizado};
  const antigo=await db.get('SELECT json,atualizado FROM datasets WHERE nome=?',['estoque']);
  const estoque=JSON.parse(antigo?.json || '[]').filter(r=>r.aba!=='Por_Produto' || n(r.variacoes)===1)
    .map(r=>({ponto:r.ponto,conta:r.conta,sku:r.aba==='Por_Produto' ? (r.SKUs || r.sku) : r.sku,produto:r.produto,
      geral:n(r.saldoGeral),disponivel:n(r.dispGeral),reservado:n(r.reservado),giro90:n(r.un90d)}));
  return {fonte:{estoque,fichas:[],kits:[],anuncios:[],saldos:[]}, data:antigo?.atualizado, parcial:true};
}
async function existe(db, tabela) {
  if(db.IS_PG)return !!(await db.get('SELECT to_regclass(?) AS tabela',[tabela]))?.tabela;
  return !!await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?",[tabela]);
}
async function marcas(db,q) {
  if(!await existe(db,'estoque_reposicao_historico')){
    if(!await existe(db,'estoque_sem_reposicao'))return [];
    const linhas=await db.all('SELECT ponto,sku,quem,quando FROM estoque_sem_reposicao');
    return linhas.map(r=>({...r,ativo:1,historico:[{ativo:true,quem:r.quem,quando:r.quando}]}));
  }
  if(!q.sku)return db.all('SELECT ponto,sku,ativo,quem,quando FROM (SELECT h.*,ROW_NUMBER() OVER(PARTITION BY ponto,sku ORDER BY id DESC) AS ordem FROM estoque_reposicao_historico h) AS ultimas WHERE ordem=1 AND ativo=1');
  const linhas=await db.all('SELECT ponto,sku,ativo,quem,quando FROM estoque_reposicao_historico WHERE sku=? ORDER BY id DESC',[skuDe(q.sku)]);
  const grupos=new Map();
  for(const r of linhas){
    if(!grupos.has(r.ponto))grupos.set(r.ponto,{...r,historico:[]});
    grupos.get(r.ponto).historico.push({ativo:!!r.ativo,quem:r.quem,quando:r.quando});
  }
  return [...grupos.values()];
}
async function volumes(db,dia) {
  if (!dia) return [];
  function inicio(dias) {
    const d=new Date(dia+'T12:00:00Z');d.setUTCDate(d.getUTCDate()-dias+1);return d.toISOString().slice(0,10);
  }
  return db.all("SELECT ponto, UPPER(TRIM(sku)) AS sku, SUM(CASE WHEN data>=? THEN qtd ELSE 0 END) AS un7, SUM(CASE WHEN data>=? THEN qtd ELSE 0 END) AS un30, SUM(qtd) AS un90 FROM vendas WHERE data>=? AND data<=? AND status IN ('venda','venda_com_troca') GROUP BY ponto,UPPER(TRIM(sku))",[inicio(7),inicio(30),inicio(90),dia]);
}
function montar(fonte,vendas,marcacoes,consulta,parcial) {
  const porSKU=new Map();
  const contasConhecidas=new Set(fonte.contasComCadastro || fonte.fichas.map(f=>f.conta));
  function grupo(r) {
    const sku=skuDe(r.sku), ponto=texto(r.ponto);
    if (!sku || !ponto || (consulta.ponto && consulta.ponto!==ponto) || (consulta.sku && sku!==skuDe(consulta.sku))) return;
    const k=chave(ponto,sku);
    if (!porSKU.has(k)) porSKU.set(k,{ponto,sku,produto:'',linhas:[],fichas:[],anuncios:[],kits:[],saldos:[],contas:new Set()});
    return porSKU.get(k);
  }
  for(const r of fonte.estoque) {
    const g=grupo(r);if (!g) continue;
    g.produto ||= texto(r.produto);g.linhas.push(r);if(texto(r.conta))g.contas.add(texto(r.conta));
  }
  for(const r of fonte.fichas) {
    const g=grupo(r);if (!g) continue;
    g.produto ||= texto(r.produto);g.fichas.push(r);if(texto(r.conta))g.contas.add(texto(r.conta));
  }
  for (const r of fonte.anuncios) {
    const g=grupo(r); if(!g || !texto(r.empresa) || !canais.includes(r.canal))continue;
    g.contas.add(r.empresa);
    g.anuncios.push({conta:r.empresa,canal:r.canal,id:texto(String(r.id??'')),situacao:texto(r.situacao)});
  }
  for (const r of fonte.kits) {
    const g=porSKU.get(chave(r.ponto,r.sku));if(g && texto(r.kit))g.kits.push({sku:skuDe(r.kit),conta:texto(r.conta),unidades:n(r.unidades)});
  }
  for (const r of fonte.saldos) {
    const g=grupo(r);if(g && canais.includes(r.canal)){g.saldos.push(r);if(texto(r.empresa))g.contas.add(r.empresa);}
  }
  const giro=new Map(vendas.map(r=>[chave(r.ponto,r.sku),r]));
  const flags=new Map(marcacoes.map(r=>[chave(r.ponto,r.sku),r]));
  const itens=[], contas=new Set();
  for (const g of porSKU.values()) {
    for(const c of g.contas)contas.add(c);
    if(consulta.conta && !g.contas.has(consulta.conta))continue;
    if(consulta.prefixo && !g.sku.startsWith(skuDe(consulta.prefixo)))continue;
    const empresa=({Bsan:'Bsan Shop',Powerfull:'Powerfull Imports'})[consulta.conta] || consulta.conta;
    if(consulta.ativos==='1' && !g.anuncios.some(a=>a.situacao==='Ativo' && (!empresa || a.conta===empresa)))continue;
    const contaDona=g.ponto==='Powerfull'?'Powerfull':'Bsan';
    const dona=g.linhas.filter(r=>r.conta===contaDona),jow=g.linhas.filter(r=>r.conta==='Jowcase');
    const faltaFicha=g.fichas.some(f=>!g.linhas.some(r=>r.conta===f.conta && (r.id ? r.id===f.id : g.fichas.filter(x=>x.conta===f.conta).length===1)));
    const apenasJow=!parcial && !dona.length && jow.length && g.fichas.length && g.fichas.every(f=>f.conta==='Jowcase');
    const ambiguo=dona.length>1 || jow.length>1 || new Set(g.fichas.map(f=>f.conta)).size!==g.fichas.length;
    const faltaDona=(!dona.length && !apenasJow) || (parcial && g.ponto==='Bsan' && !jow.length);
    const jowGeral=jow.length>1 ? null : somar(jow.map(r=>r.geral));
    const total=ambiguo || faltaFicha || faltaDona ? null : somar([...dona.map(r=>r.disponivel),...jow.map(r=>r.geral)]);
    const k=chave(g.ponto,g.sku), v=giro.get(k), un7=Number(v?.un7||0), un30=Number(v?.un30||0), un90=Number(v?.un90||0);
    // O motor repete o giro do ponto em cada cadastro e inclui as peças consumidas em kits.
    const giros=g.linhas.map(r=>n(r.giro90)).filter(v=>v!==null);
    const giro90=giros.length?Math.max(...giros):un90;
    const cobertura=total!==null && giro90>0 ? Math.round(Math.max(0,total)*90/giro90) : null;
    const registro=flags.get(k), marca=registro?.ativo===0 ? null : registro;
    const contasDoPonto=g.ponto==='Bsan'?['Bsan','Jowcase']:['Powerfull'];
    const cadastroConferido=contasDoPonto.every(c=>contasConhecidas.has(c));
    const semFicha=cadastroConferido && !parcial && !g.fichas.length && !g.linhas.length && (g.anuncios.length || g.saldos.length);
    const situacao=semFicha?'Anúncio sem ficha na Olist':total===null?'Sem leitura':total<0?'Negativo':total===0?(marca?'Ruptura sem reposição':'Zerado'):
      giro90===0?'Parado':total*90/giro90<15?'Baixo':'Regular';
    if(consulta.situacao && consulta.situacao!==situacao)continue;
    const item={ponto:g.ponto,sku:g.sku,produto:g.produto,geral:dona.length>1 ? null : somar(dona.map(r=>r.geral)),jowGeral,total,
      reservado:ambiguo || faltaFicha?null:somar(g.linhas.map(r=>r.reservado)),full:canais.map(c=>somar(g.saldos.filter(r=>r.canal===c).map(r=>r.unidades))),
      un7,un30,un90,cobertura,situacao};
    if(consulta.sku)Object.assign(item,{motivo:ambiguo?'Mais de uma ficha ativa para o SKU na mesma conta.':'',anuncios:g.anuncios,kits:g.kits,historicoReposicao:registro?.historico || [],semReposicao:marca?{quem:texto(marca.quem),quando:texto(marca.quando)}:null});
    itens.push(item);
  }
  itens.sort((a,b)=>a.sku.localeCompare(b.sku,'pt-BR')||a.ponto.localeCompare(b.ponto));
  const inicio=Math.max(0,Math.floor(Number(consulta.inicio)||0));
  return {itens:itens.slice(inicio,inicio+50),quantidade:itens.length,contas:[...contas].sort(),parcial:!!parcial};
}
const ultimaConsulta=new WeakMap();
function volumesDaCarga(db,data,dia) {
  const anterior=ultimaConsulta.get(db);
  if(anterior?.data===data && anterior.ate>Date.now())return anterior.resultado;
  const resultado=volumes(db,dia).catch(e=>{ultimaConsulta.delete(db);throw e;});
  ultimaConsulta.set(db,{data,resultado,ate:Date.now()+60000});
  return resultado;
}
async function posicao(db,user,q) {
  // O saldo físico soma empresas do ponto. Não é atribuível a uma carteira individual.
  if(escopo.ehGestor(user))throw falha(403,'Posição compartilhada restrita à equipe.');
  const {fonte,data,parcial}=await lerFonte(db);
  const dia=data ? new Date(data).toISOString().slice(0,10) : null;
  const [v,m]=await Promise.all([volumesDaCarga(db,data,dia),marcas(db,q)]);
  return {...montar(fonte,v,m,q,parcial),dia};
}
const filas=new WeakMap();
async function marcar(db,user,q,ativo) {
  if(!q.sku || !q.ponto || ![true,false].includes(ativo))throw falha(400,'Informe o SKU, o ponto e a marcação.');
  if(!(await posicao(db,user,{ponto:q.ponto,sku:q.sku})).quantidade)throw erros.ausente();
  const legado=await existe(db,'estoque_sem_reposicao');
  const params=[q.ponto,skuDe(q.sku)];
  const salvar=()=>db.withTransaction(async tx=>{
    // Serializa a criação/migração e as transições entre processos do servidor.
    if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_reposicao_historico'))");
    const tabela=db.IS_PG ? (await tx.get("SELECT to_regclass('estoque_reposicao_historico') AS nome")).nome :
      await tx.get("SELECT name FROM sqlite_master WHERE type='table' AND name='estoque_reposicao_historico'");
    if(!tabela){
      const id=db.IS_PG?'BIGSERIAL PRIMARY KEY':'INTEGER PRIMARY KEY';
      await tx.exec('CREATE TABLE estoque_reposicao_historico (id '+id+',usuario_id TEXT,ponto TEXT NOT NULL,sku TEXT NOT NULL,ativo INTEGER NOT NULL,quem TEXT NOT NULL,quando TEXT NOT NULL)');
      await tx.exec('CREATE INDEX estoque_reposicao_por_sku ON estoque_reposicao_historico(ponto,sku,id)');
      if(db.IS_PG){
        await tx.exec('ALTER TABLE estoque_reposicao_historico ENABLE ROW LEVEL SECURITY');
        await tx.exec('REVOKE ALL ON TABLE estoque_reposicao_historico FROM PUBLIC, anon, authenticated');
      }
      if(legado)await tx.exec('INSERT INTO estoque_reposicao_historico(ponto,sku,ativo,quem,quando) SELECT ponto,sku,1,quem,quando FROM estoque_sem_reposicao');
    }
    const ultima=await tx.get('SELECT ativo FROM estoque_reposicao_historico WHERE ponto=? AND sku=? ORDER BY id DESC LIMIT 1',params);
    if(!!ultima?.ativo!==ativo)await tx.run('INSERT INTO estoque_reposicao_historico(ponto,sku,ativo,quem,quando,usuario_id) VALUES(?,?,?,?,?,?)',[...params,Number(ativo),texto(user.nome)||String(user.id),new Date().toISOString(),user.id==null?null:String(user.id)]);
  });
  const escrita=(filas.get(db)||Promise.resolve()).then(salvar);
  filas.set(db,escrita.catch(()=>{}));
  await escrita;
  return {ok:true};
}
// IDs de fichas são locais à conta. No prédio Bsan, o SKU vincula a reserva da outra conta.
function pedidosSemEnvio(fonte,conta,produtoId,sku,cadastro=false){
  const nomes=conta==='Bsan'||conta==='Jowcase'?['Bsan','Jowcase']:[conta];
  const refs=new Set();
  sku=skuDe(sku);
  for(const nome of nomes){
    const e=fonte.espelhos?.[nome];
    if(!e?.duvidaPorId||!e.duvidaPorSku)continue;
    const ids=new Set();
    for(const f of fonte.fichas||[]){
      if(sku && f.conta===nome && e.duvidaPorId[f.id] && skuDe(f.sku)===sku)ids.add(String(f.id));
    }
    if(conta===nome&&produtoId)ids.add(String(produtoId));
    const pedidos=[...(e.semFicha||[]),...(e.duvidaPorSku?.[sku]||[])];
    for(const id of ids)pedidos.push(...(e.duvidaPorId?.[id]||[]));
    for(const p of pedidos){
      if(!!p.cadastro!==cadastro)continue;
      const numero=v=>/^[A-Za-z0-9._/-]{1,100}$/.test(v||'')?v:'indisponível';
      refs.add(nome+' · Olist '+numero(p.olist)+' / marketplace '+numero(p.marketplace));
    }
  }
  return [...refs];
}
module.exports={pedidosSemEnvio,posicao,existe,marcar,lerFonte,skuDe,texto,filtrarObservacoes,observacaoAuditoria,falha,montar};
