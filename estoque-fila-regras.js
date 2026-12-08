'use strict';
const {createHash}=require('node:crypto');
const {n}=require('./operacao-dados');
const u=v=>String(v??'').trim().toUpperCase();
const tipos={
 lancamentoSuspeito:['Lançamento suspeito','Conferir o lançamento na trilha dos robôs.'],
 saldoNaoContado:['Saldo nunca contado (Bot SKU)','Contar a prateleira e registrar a contagem; o saldo veio de um balanço automático de out/nov.'],
 negativo:['Negativo','Conferir o saldo do Geral e as últimas movimentações.'],
 entrada:['Entrada suspeita','Conferir a origem do lançamento e contar as peças recebidas.'],
 devolucao:['Devolução a triar','Localizar a devolução e conferir o depósito e a condição física da peça.'],
 semSaldo:['Vendeu sem saldo / pedido sem produto','Conferir a prateleira e os pedidos antes de separar.'],
 reserva:['Reserva presa','Conferir o encerramento do pedido e a liberação da reserva.'],
 excluida:['Ficha excluída com saldo','Conferir a ficha excluída e o saldo físico.'],
 vinculo:['Venda em ficha excluída','Conferir o vínculo do anúncio na Jowcase.'],
 ruptura:['Ruptura','Conferir o abastecimento e a publicação nas contas do ponto.'],
 full:['Full contábil','Conferir o depósito Full ML e os documentos dos envios.'],
 semSku:['Ficha ativa sem SKU','Conferir a lista de fichas e atribuir os códigos na conta.'],
 sateliteSemDePara:['Venda satélite sem de-para','Conferir os SKUs dos pedidos e vincular as peças no ponto Bsan.'],
 satelite48:['Venda satélite sem baixa há mais de 48 h','Conciliar o pedido com o registro de baixas da Bsan.'],
 cadastroContagem:['Ficha a conferir para contagem','Identificar a ficha correta do ponto e conferir o saldo antes da contagem.'],
 repetida:['Ficha repetida','Conferir IDs e corrigir o cadastro pelo processo da equipe.'],
 cor:['Cor gêmea','Conferir os dois pais, a cor e as peças na prateleira.']
};
const chave=(...x)=>JSON.stringify(x);
function agrupar(itens,fn){
 const grupos=new Map();
 for(const r of itens){const k=fn(r);if(!grupos.has(k))grupos.set(k,[]);grupos.get(k).push(r);}
 return grupos;
}
const filas={
 fisica:['lancamentoSuspeito','semSaldo','negativo','entrada','devolucao','ruptura','reserva','satelite48','saldoNaoContado'],
 cadastro:['cadastroContagem','sateliteSemDePara','repetida','semSku','excluida','vinculo','cor','full']
};
function organizar(itens,corte){
 const saida=[],porConta=new Map(),pendentes=new Set();
 for(const item of itens){
   if(item.tipo==='satelite'){
     const ev=item.evidencia;
     pendentes.add(chave(item.conta,ev.pedidos[0].marketplace));
     // Sem hora no fato legado, o fim do dia local é o limite seguro para confirmar o atraso.
     const hora=String(ev.vendidoEm||'');
     const precisa=/T\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/i.test(hora) && Number.isFinite(Date.parse(hora));
     const instante=Date.parse(precisa?hora:ev.data+'T23:59:59.999-03:00');
     if(Date.parse(corte)-instante>48*3600000)saida.push({...item,tipo:'satelite48',sugestao:tipos.satelite48[1],
       motivo:'Pedido há mais de 48 horas sem baixa automática identificada.'});
     continue;
   }
   const semSku=item.tipo==='repetida' && !item.sku;
   if(!semSku && !(item.tipo==='full' && item.produto_id)){saida.push(item);continue;}
   const tipo=semSku?'semSku':'full',k=chave(tipo,item.ponto,item.conta);
   if(!porConta.has(k))porConta.set(k,{...item,id:createHash('sha256').update(k).digest('hex'),tipo,sku:'',produto_id:'',
     motivo:semSku?'Fichas ativas sem SKU nesta conta.':'Balanço do depósito Full ML: produtos com saldo negativo nesta conta.',
     sugestao:tipos[tipo][1],unidades:0,evidencia:{produtos:[]}});
   const grupo=porConta.get(k),ev=item.evidencia;
   grupo.unidades+=item.unidades;
   grupo.evidencia.produtos.push({id:item.produto_id,sku:item.sku,produto:ev.produto||'',saldo:semSku?ev.fisico??null:ev.saldoFull});
 }
 for(const grupo of porConta.values()){
   grupo.evidencia.produtos.sort((a,b)=>a.sku.localeCompare(b.sku)||a.id.localeCompare(b.id));
   if(grupo.tipo==='full')grupo.evidencia.saldoFull=-grupo.unidades;
   saida.push(grupo);
 }
 const grupo=i=>i.tipo==='semSaldo'?0:i.tipo==='saldoNaoContado'?2:1;
 saida.sort((a,b)=>grupo(a)-grupo(b) || (a.tipo==='saldoNaoContado'
   ? a.evidencia.prioridade-b.evidencia.prioridade || b.evidencia.vendidas30d-a.evidencia.vendidas30d || b.unidades-a.unidades || a.sku.localeCompare(b.sku)
   : b.unidades-a.unidades) || a.id.localeCompare(b.id));
 return {itens:saida,vendasPendentes:pendentes.size};
}
function gerar(d,corte=new Date().toISOString()){
 const itens=new Map();
 function incluir(tipo,r,ref,unidades,motivo,evidencia={}){
   const id=createHash('sha256').update(chave(tipo,r.ponto,r.conta,ref)).digest('hex');
   itens.set(id,{id,tipo,ponto:r.ponto,conta:r.conta,sku:r.sku,produto_id:r.id||'',unidades:Math.max(0,unidades),motivo,evidencia,sugestao:(tipo==='satelite'?tipos.satelite48:tipos[tipo])[1]});
 }
 const ativas=d.fichas.filter(r=>r.ativa),porPonto=agrupar(ativas.filter(r=>r.sku),r=>chave(r.ponto,r.sku));
 const porId=new Map(d.fichas.map(r=>[chave(r.conta,r.id),r]));
 const pedidos=agrupar(d.pedidos,p=>chave(p.conta,p.id));
 for(const r of d.fichas){
   if(!r.ativa){
     if(r.excluida && r.fisico!=null && r.fisico!==0)incluir('excluida',r,r.id,Math.abs(r.fisico),'Ficha excluída com saldo no Geral.',{fisico:r.fisico});
     if(r.excluida && r.conta==='Jowcase' && r.fisico<0)incluir('vinculo',r,r.id,-r.fisico,'Ficha excluída da Jowcase com saldo negativo. Conferir a origem da baixa.',{fisico:r.fisico});
     continue;
   }
   if(!r.sku)incluir('repetida',r,r.id,Math.abs(r.fisico||0),'Ficha ativa sem SKU.',{fichas:[r.id],fisico:r.fisico,produto:r.produto});
   if(r.full<0)incluir('full',r,r.id,-r.full,'Saldo negativo no depósito Full ML.',{saldoFull:r.full,produto:r.produto});
   const lista=pedidos.get(chave(r.conta,r.id))||[];
   if(r.fisico!=null && r.reservado>0 && r.reservado>r.fisico){
     incluir('semSaldo',r,r.id,r.reservado-Math.max(0,r.fisico),'A reserva supera as peças registradas no Geral.',{fisico:r.fisico,reservado:r.reservado,pedidos:lista});
   }
   for(const p of lista.filter(p=>p.encerrado)){
     incluir('reserva',r,[r.id,p.olist],Math.min(p.unidades,r.reservado),'Pedido em aberto no ERP com reserva do SKU e encerramento no canal. Conferir o vínculo.',{pedidos:[p],reservado:r.reservado});
   }
 }
 for(const rows of agrupar(ativas.filter(r=>r.sku),r=>chave(r.conta,r.sku)).values()){
   if(rows.length>1)incluir('repetida',{...rows[0],id:''},rows[0].sku,Math.max(...rows.map(r=>Math.abs(r.fisico||0))),'Mais de uma ficha ativa com o mesmo SKU na conta.',{fichas:rows.map(r=>r.id).sort()});
 }
 const vendas=agrupar(d.vendas,r=>chave(r.ponto,r.sku));
 const fichasBot=new Map((d.posicaoBot||[]).filter(f=>f.conta==='Bsan' && f.ponto==='Bsan').map(f=>[String(f.id),f]));
 const vistosBot=new Set();
 let botSemFicha=0;
 for(const r of d.levantamentoBot||[]){
   const id=String(r.produtoId??'');
   if(r.conta!=='Bsan'||vistosBot.has(id))continue;
   vistosBot.add(id);
   const ficha=fichasBot.get(id);
   if(!u(r.sku)||!ficha?.sku){botSemFicha++;continue;}
   if(![1,2,3].includes(r.prioridade)||!Number.isFinite(r.saldoLido)||!Number.isFinite(r.saldoBot))throw Error('Prioridade ou saldo inválido no levantamento do Bot SKU.');
   const sku=u(ficha.sku),vendidas30d=(vendas.get(chave('Bsan',sku))||[]).reduce((s,v)=>s+v.unidades,0);
   incluir('saldoNaoContado',{...ficha,id,sku},id,r.saldoLido,'Saldo transferido da Jowcase por balanço do Bot SKU, sem contagem física identificada.',
     {prioridade:r.prioridade,vendidas30d,saldoLido:r.saldoLido,saldoBot:r.saldoBot,data:/^\d{2}\/\d{2}\/\d{4}$/.test(r.botEm)?r.botEm:null});
 }
 for(const [k,rows] of porPonto){
   const r=rows[0],base={...r,id:'',conta:r.ponto};
   const dona=rows.find(f=>f.conta===r.ponto);
   const unica=new Set(rows.map(f=>f.conta)).size===rows.length;
   const total=unica && rows.every(f=>n(f.conta==='Jowcase'?f.fisico:f.disponivel)!==null)
     ? rows.reduce((a,f)=>a+(f.conta==='Jowcase'?f.fisico:f.disponivel),0):null;
   if(dona?.fisico<0 || total<0)incluir('negativo',base,r.sku,Math.max(-(dona?.fisico||0),-(total||0)),'Saldo negativo no Geral do ponto ou no total publicado.',{fisico:dona?.fisico??null,total});
   const vs=vendas.get(k)||[];
   if(total===0 && vs.length && rows.every(f=>f.disponivel===0))incluir('ruptura',base,r.sku,vs.reduce((a,v)=>a+v.unidades,0),'Saldo zerado nas contas do ponto com venda nos últimos 30 dias.',{total});
   for(const v of vs.filter(v=>v.dia===d.dia && !v.full && total!==null && v.unidades>Math.max(0,total))){
     // A reserva confirmada da mesma venda já aparece no item da ficha.
     if(rows.some(f=>f.reservado>f.fisico && (pedidos.get(chave(f.conta,f.id))||[]).some(p=>[v.pedido,v.pack].includes(p.marketplace))))continue;
     incluir('semSaldo',{...base,conta:v.empresa},[v.pedido,r.sku],v.unidades-Math.max(0,total),'Pedido do dia acima do disponível observado na coleta. Conferir o saldo na hora da venda.',{total,pedidos:[{marketplace:v.pedido,unidades:v.unidades}]});
   }
 }
 for(const [op,vendas] of agrupar(d.semDePara||[],v=>v.op)){
   const linhas=vendas.map(v=>({sku:v.sku,marketplace:v.pedido,unidades:v.unidades,data:v.dia}))
     .sort((a,b)=>a.sku.localeCompare(b.sku)||a.marketplace.localeCompare(b.marketplace));
   incluir('sateliteSemDePara',{...vendas[0],sku:''},op,linhas.reduce((s,v)=>s+v.unidades,0),
     'Vendas satélite sem correspondência única com produto ou kit no ponto Bsan.',{vendas:linhas});
 }
 for(const v of d.satelites)incluir('satelite',v,[v.op,v.pedido,v.sku],v.unidades,'Venda da operação satélite sem chave correspondente no registro de baixas.',{data:v.dia,vendidoEm:v.vendidoEm,pedidos:[{marketplace:v.pedido,unidades:v.unidades}]});
 for(const e of d.entradas)incluir('entrada',e,e.lancamento,e.unidades,e.motivo||'Entrada na Bsan vinculada pelo relatório do zelador a ficha excluída da Jowcase.',{data:e.dia,lancamento:e.lancamento});
 for(const e of d.negativos){
   const f=porId.get(chave('Jowcase',e.id));
   if(f?.excluida)incluir('vinculo',f,f.id,Math.max(e.unidades,Math.abs(f.fisico||0)),'O zelador registrou uma baixa negativa vinculada a ficha excluída da Jowcase.',{data:e.dia,lancamento:e.lancamento});
 }
 for(const nota of d.notas){
   const f=porId.get(chave(nota.conta,nota.id));
   if(f)incluir('devolucao',f,[nota.numero,f.id],nota.unidades,'NF de entrada de devolução nas últimas 48 horas. Confirmar entrada no Geral e retorno físico.',{nota:nota.numero,data:nota.data,...(nota.dataNota?{dataNota:nota.dataNota}:{}),...(nota.canal?{canal:nota.canal}:{}),...(nota.pedido?{pedido:nota.pedido}:{})});
 }
 // Duas pistas independentes: descrição normalizada + cor, ou família do SKU + cor
 // corroboradas pelas descrições. Conflitos de medida/tamanho não são duplicatas.
 const cores='VINHO|VERMELH[OA]|AZUL|VERDE|ROSA|ROX[OA]|PRET[OA]|BRANC[OA]|AMAREL[OA]|BEGE|CINZA|MARROM|LILAS|DOURAD[OA]|PRATA';
 const fimSku=new RegExp('^(.*?)[- ]('+cores+')(?:[- ]?[0-9]+)?$');
 const corDescr=new RegExp('\\b('+cores+')\\b','g');
 const normal=v=>u(v).normalize('NFD').replace(/[\u0300-\u036f]/g,'');
 const candidatos=new Map();
 for(const f of ativas.filter(f=>f.tipo==='S' && f.pai && f.sku && f.fisico!=null)){
   const m=normal(f.sku).match(fimSku),desc=normal(f.produto);
   const tom=desc.match(corDescr)?.at(-1)||m?.[2];
   const palavras=new Set(desc.replace(corDescr,' ').split(/[^A-Z0-9]+/).filter(w=>w.length>2 && !['PARA','COM','KIT','DAS','DOS'].includes(w)).map(w=>w.replace(/S$/,'')));
   const dimensoes=(desc.match(/\d+(?:[.,]\d+)?\s*(?:MM|CM|ML|KG|LITROS)\b/g)||[]).map(v=>v.replace(/\s/g,'')).sort().join('|');
   const chaves=[];
   if(tom && palavras.size)chaves.push(chave(f.conta,'descricao',[...palavras].sort(),tom));
   if(m)chaves.push(chave(f.conta,'sku',m[1],m[2]));
   for(const k of chaves){
     if(!candidatos.has(k))candidatos.set(k,[]);
     for(const a of candidatos.get(k)){
       if(a.f.pai===f.pai || a.f.sku===f.sku || a.f.fisico===f.fisico || a.dimensoes!==dimensoes)continue;
       if(![...palavras].some(w=>a.palavras.has(w)))continue;
       const dupla=[a.f,f].sort((a,b)=>a.id.localeCompare(b.id));
       incluir('cor',dupla[0],dupla.map(r=>r.id),Math.max(...dupla.map(r=>Math.abs(r.fisico))),
         'Possível cor gêmea pela descrição, família e cor. O casamento pode estar errado; confirmar os dois cadastros.',
         {variacoes:dupla.map(r=>({id:r.id,sku:r.sku,pai:r.pai,produto:r.produto,fisico:r.fisico}))});
     }
     candidatos.get(k).push({f,dimensoes,palavras});
   }
 }
 return {...organizar(itens.values(),corte),botSemFicha,botDesde:d.botDesde??null};
}
function detectar(d,corte){return gerar(d,corte).itens;}
module.exports={detectar,gerar,organizar,filas,tipos,u,chave};
