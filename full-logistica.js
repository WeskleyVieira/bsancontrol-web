'use strict';
const escopo = require('./escopo-ponto');
const {filtrarObservacoes,observacaoAuditoria} = require('./estoque-op-consultas');

const classes = ['Não pode faltar','Estrela','Ruptura','Sazonal','Novo trator','Em alta','Levar ao Full','Novo com tração','Teste','Reposição'];
const prioridade = new Map(classes.map((c,i)=>[c,i]));
const texto = v => typeof v === 'string' ? filtrarObservacoes(v.trim(),true) : '';
const numero = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
const chave = (empresa,canal) => empresa+'|'+canal;

function divergencia(d) {
  const provisorio=d.provisorio>=0?numero(d.provisorio):null,real=d.real>=0?numero(d.real):null;
  const ajuste=provisorio!==null && real!==null ? real-provisorio : null;
  const detalhe=observacaoAuditoria(typeof d.ajuste==='string'?d.ajuste:d.ajusteTexto);
  return {sku:texto(d.sku),provisorio,real,ajuste,...(detalhe?{ajusteTexto:detalhe}:{})};
}
function linha(r) {
  const l={};
  for(const k of ['sku','prod','mlb','inv','classe','corte','exp','motivo','obs']) l[k]=texto(r[k]);
  for(const k of ['aptas','proc','cam','un31','un16','un8','vel','dias','olist','olistAloc','reserva']) l[k]=numero(r[k]);
  for(const k of ['aloc','needH']) l[k]={regra:numero(r[k]?.regra)};
  l.semPosicao=r.semPosicao===true;
  return l;
}
function ordenar(a,b) {
  return (prioridade.get(a.classe)??99)-(prioridade.get(b.classe)??99) || (a.dias??Infinity)-(b.dias??Infinity);
}
function rateios(contas) {
  const grupos=new Map();
  for(const c of contas) for(const l of c.linhas) {
    if(!l.sku) continue;
    const id=JSON.stringify([c.ponto,l.sku]), g=grupos.get(id) ?? {ponto:c.ponto,sku:l.sku,olist:null,reserva:null,contas:new Map()};
    g.olist??=l.olist;
    g.reserva??=l.reserva;
    const parte=g.contas.get(c.id) ?? {conta:c.id,gestor:c.gestor,olistAloc:null,recebe:0,pedia:0};
    parte.olistAloc??=l.olistAloc;
    parte.recebe+=l.aloc.regra??0;
    parte.pedia+=l.needH.regra??0;
    g.contas.set(c.id,parte);
    grupos.set(id,g);
  }
  return [...grupos.values()].filter(g=>g.contas.size>1).map(g=>{
    const legado=g.reserva===null && g.olist!==null;
    return {...g,legado,reserva:legado?Math.ceil(Math.max(0,g.olist)/10):g.reserva,contas:[...g.contas.values()]};
  });
}
function referenciaSku(retrato,data,sku) {
  const diaSugestao=retrato?.dia??null;
  const idade=diaSugestao?(Date.parse(data)-Date.parse(diaSugestao))/86400000:Infinity;
  if(!(idade>=0 && idade<=7))return {estadoReferencia:'semReferencia',diaSugestao,sugerido:null};
  const item=retrato.porSku.get(sku);
  if(!item)return {estadoReferencia:'fora',diaSugestao,sugerido:null};
  return {estadoReferencia:item.estado,diaSugestao,sugerido:item.qtd,motivo:item.motivo};
}
function comparar(envios,historico,contas) {
  const referencias=new Map();
  for(const h of historico) {
    if(!contas.has(h.conta)) continue;
    if(!referencias.has(h.conta)) referencias.set(h.conta,[]);
    referencias.get(h.conta).push({dia:h.dia,porSku:new Map(h.itens.map(i=>[texto(i.sku),{
      qtd:numero(i.qtdEnviar),estado:['pendencia','retirar'].includes(i.estado)?i.estado:i.corte?'corte':'envio',motivo:texto(i.motivo)
    }]))});
  }
  for(const lista of referencias.values()) lista.sort((a,b)=>b.dia.localeCompare(a.dia));
  const ref=(id,data)=>referencias.get(id)?.find(r=>r.dia<=data);
  const porDia=new Map(), comparados=[];
  for(const envio of envios) {
    const id=chave(envio.conta,envio.marketplace), c=contas.get(id);
    const retrato=ref(id,envio.data);
    const quantidades=new Map();
    for(const item of envio.itens){
      const chaveItem=item.sku || (item.inv && 'inv:'+item.inv);
      if(!chaveItem || numero(item.qtd)===null)continue;
      const soma=quantidades.get(chaveItem)??{sku:item.sku,inv:item.inv??'',qtd:0};
      soma.qtd+=item.qtd;quantidades.set(chaveItem,soma);
    }
    const itens=[];
    for(const {sku,inv,qtd} of quantidades.values()) {
      const referencia=referenciaSku(retrato,envio.data,sku),sugerido=referencia.sugerido;
      const comparaQuantidade=['envio','corte','retirar'].includes(referencia.estadoReferencia) && sugerido!==null;
      const excesso=comparaQuantidade && qtd>sugerido+2 && qtd*100>sugerido*120;
      const semSaldoOlist=referencia.estadoReferencia==='pendencia' && qtd>0 &&
        referencia.motivo.split(' · ')[0].trim().toLowerCase()==='sem saldo na olist';
      itens.push({sku,inv,qtd,...referencia,excesso,semSaldoOlist});
      if(c?.ponto && comparaQuantidade) {
        const k=JSON.stringify([envio.data,c.ponto,sku]);
        if(!porDia.has(k)) porDia.set(k,new Map());
        const partes=porDia.get(k);
        partes.set(id,{conta:id,gestor:c.gestor,sugerido,qtd:(partes.get(id)?.qtd??0)+qtd});
      }
    }
    comparados.push({envio:envio.envio,conta:envio.conta,marketplace:envio.marketplace,data:envio.data,
      provisorio:envio.provisorio,conciliado:envio.conciliado===true,situacao:envio.situacao??'',enviosReais:envio.enviosReais??[],
      divergencias:envio.divergencias??[],manual:envio.manual===true,pecaLegada:envio.pecaLegada===true,gestor:c?.gestor??'',itens});
  }
  const desequilibrios=[];
  for(const [k,partes] of porDia) {
    const [data,ponto,sku]=JSON.parse(k);
    const acima=[...partes.values()].filter(p=>p.qtd>p.sugerido);
    if(!acima.length) continue;
    const abaixo=[];
    for(const c of contas.values()) {
      if(c.ponto!==ponto) continue;
      const {sugerido}=referenciaSku(ref(c.id,data),data,sku);
      if(sugerido==null) continue;
      const p=partes.get(c.id)??{conta:c.id,gestor:c.gestor,sugerido,qtd:0};
      if(p.qtd<sugerido) abaixo.push(p);
    }
    if(abaixo.length) desequilibrios.push({data,ponto,sku,acima,abaixo});
  }
  return {envios:comparados.sort((a,b)=>b.data.localeCompare(a.data)),desequilibrios};
}
async function ler(db,user,ponto) {
  const rows=await db.all("SELECT nome,json FROM datasets WHERE nome IN ('fullRel','fullEnvios','fullSugestoes')");
  const fontes=Object.fromEntries(rows.map(r=>[r.nome,JSON.parse(r.json)]));
  const gestores=await db.all('SELECT empresa,marketplace,gestor FROM operacoes');
  const porConta=new Map(gestores.map(o=>[chave(o.empresa,o.marketplace),texto(o.gestor)]));
  const todas=new Map();
  for(const rel of Object.values(fontes.fullRel?.contas??{})) {
    const empresa=texto(rel.emp),canal=texto(rel.mkt),id=chave(empresa,canal);
    todas.set(id,{id,empresa,canal,ponto:texto(rel.ponto),gestor:porConta.get(id)??'',linhas:rel.linhas.map(linha).sort(ordenar)});
  }
  const envios=(fontes.fullEnvios??[]).map(e=>({
    envio:texto(e.envio),conta:texto(e.conta),marketplace:texto(e.marketplace),data:texto(e.data),provisorio:e.provisorio===true,
    manual:e.manual===true,pecaLegada:e.manual==null && e.itens.some(i=>i.produtoId),conciliado:e.conciliado===true,
    situacao:['finalizado com retificação','finalizado sem divergência'].includes(e.situacao)?e.situacao:'',
    enviosReais:(e.enviosReais??[]).map(texto).filter(Boolean),
    divergencias:(e.divergencias??[]).map(divergencia),
    itens:e.itens.map(i=>({sku:texto(i.sku),inv:texto(i.inv),qtd:numero(i.qtd)}))
  }));
  // Um envio pode pertencer a uma operação que já não consta na relação atual.
  for(const e of envios) {
    const id=chave(e.conta,e.marketplace);
    if(!e.conta || todas.has(id)) continue;
    const pontos=(await escopo.mapa(db)).porOp.get(id);
    todas.set(id,{id,empresa:e.conta,canal:e.marketplace,ponto:pontos?.size===1?[...pontos][0]:'',gestor:porConta.get(id)??'',linhas:[]});
  }
  const gestor=escopo.ehGestor(user);
  const visiveis=await escopo.filtrarCarteiraEstoque(db,user,[...todas.values()],ponto);
  const contas=visiveis.filter(c=>gestor || !ponto || c.ponto===ponto);
  const mapa=new Map(contas.map(c=>[c.id,c]));
  const autorizados=envios.filter(e=>mapa.has(chave(e.conta,e.marketplace)) || (!gestor && !ponto && !e.conta));
  const pontos=gestor?await escopo.pontos(db,user):[...new Set([...todas.values()].map(c=>c.ponto).filter(Boolean))].sort();
  return {dia:texto(fontes.fullRel?.dia)||null,pontos,carteira:gestor,contas,compartilhados:rateios(contas),...comparar(autorizados,fontes.fullSugestoes??[],mapa)};
}
module.exports={ler,linha,texto,divergencia,comparar,rateios,ordenar};
