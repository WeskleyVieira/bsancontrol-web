'use strict';
const {observacaoAuditoria}=require('./estoque-op-consultas');
const diaBR=ms=>new Date(Number(ms)-3*3600000).toISOString().slice(0,10);
const chave=(...partes)=>JSON.stringify(partes);
const campo=v=>observacaoAuditoria(String(v??''));
const skuDe=v=>campo(v).toUpperCase();
const motivos={
  semSaldo:['SKU sem saldo disponível no Geral','Conferir a prateleira antes de separar.'],
  peca:['Kit com peça sem saldo no Geral','Conferir a peça indicada antes de montar o kit.'],
  etiqueta:['Etiqueta impressa ou pedido pronto há mais de dois dias úteis','Conferir a etiqueta e a retirada com a expedição.'],
  excluida:['Venda em ficha excluída','Conferir a ficha usada no pedido.']
};
// Calendário operacional padrão: segunda a sexta, descontando os feriados nacionais fixos.
const feriadosFixos=new Set(['01-01','04-21','05-01','09-07','10-12','11-02','11-15','11-20','12-25']);
function diasUteis(desde,ate,feriados=new Set()){
  if(!desde || !Number.isFinite(Date.parse(desde)))return 0;
  const fim=Date.parse(ate),inicio=Date.parse(diaBR(Date.parse(desde)));
  let dias=0;
  for(let t=inicio+86400000;t<=fim;t+=86400000){
    const data=new Date(t),semana=data.getUTCDay();
    const dia=data.toISOString().slice(0,10);
    if(semana!==0 && semana!==6 && !feriadosFixos.has(dia.slice(5)) && !feriados.has(dia))dias++;
  }
  return dias;
}
function riscos(d,kits){
  const feriados=new Set(String(process.env.ESTOQUE_PEDIDOS_FERIADOS||'').split(',').map(s=>s.trim()));
  const fichas=new Map(),porSku=new Map(),componentes=new Map(),provas=new Map(),presos=new Set();
  for(const f of d.fichas){
    fichas.set(chave(f.conta,f.id),f);
    if(f.ativa && f.sku){
      const k=chave(f.conta,skuDe(f.sku));
      porSku.set(k,porSku.has(k)?null:f);
    }
  }
  for(const k of kits){
    const id=chave(k.conta,skuDe(k.kit));
    if(!componentes.has(id))componentes.set(id,[]);
    componentes.get(id).push(k);
  }
  for(const p of d.conferidos){
    provas.set(chave(p.conta,'olist',p.olist),p);
    if(p.fonte && p.marketplace)provas.set(chave(p.fonte,'marketplace',p.marketplace),p);
  }
  for(const g of d.statusPresos)for(const p of g.pedidos){
    if(p.olist)presos.add(chave(g.conta,'olist',p.olist));
    if(p.marketplace)presos.add(chave(g.conta,'marketplace',p.marketplace));
  }
  const resultado=new Map();
  function incluir(tipo,conta,canal,p,sku,peca,unidades,prazo){
    const olist=campo(p.olist),pedido=campo(p.marketplace);
    if(!(olist||pedido)||!Number.isFinite(unidades)||unidades<=0)return;
    const k=chave(tipo,conta,canal,olist,pedido,sku,peca);
    const r=resultado.get(k);
    if(r)r.unidades+=unidades;
    else resultado.set(k,{tipo,conta:campo(conta),canal:campo(canal),olist,pedido,sku,peca,unidades,prazo});
  }
  const vinculados=new Set();
  function avaliar(p,estoque,conta,canal){
    const k=chave(estoque,'olist',p.olist),prova=provas.get(k)||provas.get(chave(p.op,'marketplace',p.marketplace));
    if(p.encerrado || presos.has(k) || presos.has(chave(estoque,'marketplace',p.marketplace)) || ['full','enviado'].includes(prova?.estado) || prova?.statusFato==='cancelada')return;
    const f=fichas.get(chave(estoque,p.id))||porSku.get(chave(estoque,skuDe(p.sku)));
    const sku=skuDe(p.sku)||skuDe(f?.sku);
    const prazo=campo(prova?.prazoEnvio||p.prazo).slice(0,10);
    const incluirLinha=(tipo,peca='',un=p.unidades)=>incluir(tipo,conta,canal,p,sku,peca,un,/^\d{4}-\d\d-\d\d$/.test(prazo)?prazo:null);
    if(f?.excluida)incluirLinha('excluida');
    if(Number.isFinite(f?.disponivel) && f.disponivel<=0)incluirLinha('semSaldo');
    function pecas(kit,idKit,multiplicador,trilha){
      for(const c of componentes.get(chave(estoque,kit))||[]){
        if(c.kitId && idKit && c.kitId!==idKit)continue;
        const codigo=skuDe(c.sku);
        if(!codigo||trilha.has(codigo)||!(c.unidades>0))continue;
        const un=multiplicador*c.unidades,filha=fichas.get(chave(estoque,c.pecaId))||porSku.get(chave(estoque,codigo));
        if(Number.isFinite(filha?.disponivel) && filha.disponivel<=0)incluirLinha('peca',codigo,un);
        if(componentes.has(chave(estoque,codigo)))pecas(codigo,filha?.id,un,new Set([...trilha,codigo]));
      }
    }
    if(sku && (f || !porSku.has(chave(estoque,sku))))pecas(sku,f?.id,p.unidades,new Set([sku]));
    if(prova?.estado==='pre' && prova.status==='ready_to_ship' && ['printed','ready_for_pickup','ready_for_dropoff'].includes(prova.substatus)
        && diasUteis(prova.paradoDesde||prova.impressoEm,d.dia,feriados)>2)incluirLinha('etiqueta');
  }
  // Identifica a conta comercial pelo mesmo par operação/pedido observado na Fato.
  const operacoes=new Map(),porPedido=new Map(),aliases=new Map();
  for(const v of d.vendas){
    operacoes.set(v.op,v);
    if(v.pack)aliases.set(chave(v.op,v.pedido),v.pack);
    for(const id of [v.pedido,v.pack].filter(Boolean)){
      const k=chave(id,skuDe(v.sku)),ant=porPedido.get(k);
      porPedido.set(k,ant===undefined||ant===v.op?v.op:null);
    }
  }
  for(const p of d.operacionais){
    const op=p.op||porPedido.get(chave(p.marketplace,skuDe(p.sku)));
    if(op && p.marketplace)vinculados.add(chave(op,p.marketplace,skuDe(p.sku)));
    const operacao=operacoes.get(op);
    avaliar(p,p.conta,operacao?.conta||p.conta,operacao?.canal||p.canal);
  }
  for(const v of d.satelites){
    if(v.full || [v.pedido,aliases.get(chave(v.op,v.pedido))].some(id=>id && vinculados.has(chave(v.op,id,skuDe(v.sku)))))continue;
    avaliar({op:v.op,sku:v.sku,marketplace:v.pedido,unidades:v.unidades,encerrado:v.encerrado},'Bsan',v.conta,v.canal||v.op.split('_')[0]);
  }
  return [...resultado.values()];
}
function modalidade(v){
  const t=campo(v).toLowerCase();
  if(t==='amazon'||/\b(full|fulfillment|fba|afn)\b/.test(t))return 'Full';
  if(/flex|self_service/.test(t))return 'Flex';
  if(/ag[eê]ncia|drop.?off|ponto de postagem/.test(t))return 'Agência';
  if(/coleta|cross_docking|pickup/.test(t))return 'Coleta';
  return campo(v)||'Não informada';
}
function volumes(linhas){
  const grupos=new Map();
  for(const r of linhas){
    const conta=campo(r.empresa),canal=campo(r.canal),forma=modalidade(r.forma_entrega);
    const k=chave(r.data,conta,canal,forma);
    if(!grupos.has(k))grupos.set(k,{dia:r.data,conta,canal,forma,ids:new Set(),unidades:0});
    const g=grupos.get(k);
    if(r.pedido)g.ids.add(r.pedido);
    g.unidades+=Number(r.unidades);
  }
  return [...grupos.values()].map(({ids,...g})=>({...g,pedidos:ids.size}));
}
const contasPowerfull=new Set(['Powerfull','Powerfull Imports','Powerfull Filial']);
function semPlanilhaML(conta,canal){
  return contasPowerfull.has(conta) && /^(ml|mercado livre)$/i.test(canal);
}
function diaDaNota(valor){
  if(typeof valor!=='string')return '';
  const partes=/^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(valor.trim());
  if(!partes)return '';
  const ms=Date.parse(partes[1]);
  if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==partes[1])return '';
  if(!partes[2])return partes[1];
  const instante=Date.parse(valor.trim().replace(' ','T'));
  return Number.isFinite(instante)?diaBR(instante):'';
}
function triagem(inspecoes,claims,notas,hoje=diaBR(Date.now()),planilhaDisponivel=true){
  const inicio=new Date(Date.parse(hoje)-29*86400000).toISOString().slice(0,10);
  const linhas=[],registrados=new Set(),porNota=new Set();
  function adicionar(r,situacao,origem,notaOperacao=''){
    linhas.push({conta:campo(r.conta),canal:campo(r.canal),pedido:campo(r.pedido),sku:campo(r.sku),
      unidades:Number.isFinite(r.unidades)?r.unidades:null,situacao,origem,...(notaOperacao?{notaOperacao}:{})});
  }
  for(const r of inspecoes){
    if(semPlanilhaML(r.conta,r.canal))continue;
    if(r.pedido){
      registrados.add(chave(r.conta,r.canal,r.pedido));
      porNota.add(chave(r.olist,r.pedido,skuDe(r.sku)));
    }
    if(!r.triada)adicionar(r,'Chegou, falta triar','Planilha de devoluções');
  }
  for(const r of claims){
    if(r.situacao!=='aberto')continue;
    const semPlanilha=semPlanilhaML(r.conta,r.canal);
    if(!semPlanilha && (!planilhaDisponivel || [r.pedido,r.pack].some(id=>id && registrados.has(chave(r.conta,r.canal,id)))))continue;
    adicionar(r,'Devolução aberta no ML (pode estar a caminho)','Claim '+campo(r.claim),
      semPlanilha?'sem planilha de inspeção nesta operação':'');
  }
  for(const r of notas){
    const dia=diaDaNota(r.data);
    if(!planilhaDisponivel || !dia || dia<inicio || dia>hoje)continue;
    // O espelho legado identifica apenas a conta fiscal. Na Powerfull só a Amazon tem inspeção.
    if(contasPowerfull.has(r.conta) && !/^amazon$/i.test(r.canal||''))continue;
    if(r.pedido && porNota.has(chave(r.conta,r.pedido,skuDe(r.sku))))continue;
    adicionar(r,'A confirmar chegada (NF '+dia.slice(8)+'/'+dia.slice(5,7)+')','NF '+campo(r.nota));
  }
  return linhas;
}
async function ler(db,agora=new Date()){
  const hoje=diaBR(+agora),ontem=diaBR(+agora-86400000);
  const linhas=await db.all(`SELECT data,empresa,canal,forma_entrega,pedido,SUM(qtd) AS unidades FROM vendas
    WHERE data IN (?,?) AND qtd>0 AND status IN ('venda','venda_com_troca')
    GROUP BY data,empresa,canal,forma_entrega,pedido ORDER BY data DESC,empresa,canal,forma_entrega`,[hoje,ontem]);
  const resumo=await db.get("SELECT json FROM datasets WHERE nome='pedidosOperacao'");
  const dado=resumo?JSON.parse(resumo.json):{};
  const risco=(dado.riscos||[]).filter(r=>Object.hasOwn(motivos,r.tipo)).map(r=>({
    conta:campo(r.conta),canal:campo(r.canal),olist:campo(r.olist),pedido:campo(r.pedido),sku:campo(r.sku),peca:campo(r.peca),
    unidades:Number(r.unidades),prazo:campo(r.prazo)||null,motivo:motivos[r.tipo][0],acao:motivos[r.tipo][1]
  }));
  const notas=dado.triagemDisponivel?await db.all("SELECT conta,sku,produto_id,unidades,evidencia FROM estoque_itens WHERE tipo='devolucao'"):[];
  const porFicha=new Map();
  for(const n of dado.notas||[]){
    const k=chave(n.conta,n.nota,n.id||n.sku),anterior=porFicha.get(k);
    if(anterior)anterior.unidades+=n.unidades;else porFicha.set(k,{...n});
  }
  for(const n of notas){
    const ev=JSON.parse(n.evidencia),k=chave(n.conta,ev.nota,n.produto_id||n.sku);
    const existente=porFicha.get(k);
    if(existente){
      existente.data ||= ev.dataNota||ev.data;
      existente.canal ||= ev.canal;
      existente.pedido ||= ev.pedido;
    }else porFicha.set(k,{conta:n.conta,sku:n.sku,unidades:n.unidades,nota:ev.nota,pedido:ev.pedido,data:ev.dataNota||ev.data,canal:ev.canal});
  }
  const devolucoes=triagem(dado.inspecoes||[],dado.claims||[],[...porFicha.values()],hoje,dado.triagemDisponivel===true);
  const linhasSemOperacao=Number.isSafeInteger(dado.linhasSemOperacao)&&dado.linhasSemOperacao>=0?dado.linhasSemOperacao:null;
  return {hoje,ontem,leitura:campo(dado.leitura)||null,triagemDisponivel:dado.triagemDisponivel===true,riscos:risco,volume:volumes(linhas),devolucoes,linhasSemOperacao};
}
module.exports={ler,riscos,volumes,diasUteis,triagem};
