'use strict';
const consultas = require('./estoque-op-consultas');
const escopo = require('./escopo-ponto');
const {n}=require('./operacao-dados');

function criar({db,cofre,body,fetchFn=fetch,agora=Date.now}) {
  const cache=new Map();
  async function saldoDaFicha(conta,id) {
    const key=conta+'|'+id, t=agora();
    for(const [k,v] of cache)if(v.ate<=t)cache.delete(k);
    if(cache.has(key))return cache.get(key).promessa;
    const promessa=(async()=>{
      const token=await cofre.acessoLeitura(conta);
      const resposta=await fetchFn('https://api.tiny.com.br/public-api/v3/estoque/'+id,{
        method:'GET',headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!resposta.ok)throw Error('Consulta indisponível');
      const dados=await resposta.json(), deps=(dados.depositos||[]).filter(d=>!d.desconsiderar);
      function quantidade(campo) {
        if(!deps.length)return n(dados[campo]);
        const valores=deps.map(d=>n(d[campo]));
        return valores.includes(null)?null:valores.reduce((a,b)=>a+b,0);
      }
      return {conta,geral:quantidade('saldo'),disponivel:quantidade('disponivel'),reservado:n(dados.reservado)};
    })();
    cache.set(key,{ate:t+60000,promessa});
    try{return await promessa;}catch{cache.delete(key);throw consultas.falha(503,'Leitura da Olist indisponível. Tente novamente.');}
  }
  const leituras=new Map();
  function reservar(user,quantidade) {
    const t=agora(), chave=String(user.id??user.email??user.nome??'');
    for(const [id,fila] of leituras)if(fila[fila.length-1]<=t-60000)leituras.delete(id);
    const fila=(leituras.get(chave)||[]).filter(inicio=>inicio>t-60000);
    if(fila.length+quantidade>20){
      const erro=consultas.falha(429,'Limite de leituras atingido. Aguarde um minuto.');
      erro.espera=Math.max(1,Math.ceil((fila[fila.length+quantidade-21]+60000-t)/1000));
      throw erro;
    }
    leituras.set(chave,[...fila,...Array(quantidade).fill(t)]);
  }
  async function conferir(q,user) {
    if(!q.ponto || !q.sku)throw consultas.falha(400,'Selecione um SKU e ponto.');
    const {fonte}=await consultas.lerFonte(db);
    const contas=q.ponto==='Bsan'?['Bsan','Jowcase']:q.ponto==='Powerfull'?['Powerfull']:[];
    const fichas=fonte.fichas.filter(r=>r.ponto===q.ponto && consultas.skuDe(r.sku)===consultas.skuDe(q.sku) && contas.includes(r.conta));
    if(!fichas.length)throw consultas.falha(404,'Ficha ativa não localizada neste ponto.');
    if(fichas.some(r=>!/^\d+$/.test(r.id))||new Set(fichas.map(r=>r.conta)).size!==fichas.length)
      throw consultas.falha(409,'Vínculo de ficha ambíguo. Confira o cadastro.');
    reservar(user,fichas.length);
    return {itens:await Promise.all(fichas.map(r=>saldoDaFicha(r.conta,r.id)))};
  }
  return async function responder(req,res,user,enviar,url) {
    const json=(resposta,dados,status)=>enviar(resposta,consultas.filtrarObservacoes(dados),status);
    res.setHeader('Cache-Control','no-store');
    if(!user)return json(res,{erro:'Entre para acessar a operação.'},401);
    const q=Object.fromEntries(url.searchParams);
    try {
      if(url.pathname==='/api/estoque/full' && req.method==='GET')
        return json(res,await require('./full-logistica').ler(db,user,q.ponto));
      if(escopo.ehGestor(user))throw consultas.falha(403,'Acesso restrito.');
      if(url.pathname==='/api/estoque/pedidos' && req.method==='GET')
        return json(res,await require('./estoque-pedidos').ler(db));
      if(['/api/estoque/ajustes','/api/estoque/conferencias','/api/estoque/ajustes/aprovar'].includes(url.pathname)){
        const ajustes=require('./estoque-ajustes');
        if(req.method==='GET')return json(res,await ajustes.listar(db,user,q));
        const b=await body(req);
        if(url.pathname.endsWith('/conferencias'))return json(res,await ajustes.conferir(db,user,b));
        if(url.pathname.endsWith('/aprovar'))return json(res,await ajustes.decidir(db,user,b));
        return json(res,await ajustes.pedir(db,user,b));
      }
      if(url.pathname==='/api/estoque/lancamentos' && req.method==='GET')return json(res,await require('./estoque-lancamentos-db').listar(db,q));
      if(url.pathname==='/api/estoque/lancamentos/contestar' && req.method==='POST')return json(res,await require('./estoque-lancamentos-db').contestar(db,user,await body(req)));
      if(url.pathname==='/api/estoque/fila'){
        const fila=require('./estoque-fila-db');
        if(req.method==='GET')return json(res,await fila.consultar(db,q,user));
        if(req.method==='POST')return json(res,await fila.tratar(db,user,await body(req)));
      }
      if(url.pathname==='/api/estoque/posicao')return json(res,await consultas.posicao(db,user,q));
      if(url.pathname==='/api/estoque/saldo')return json(res,await conferir(q,user));
      if(url.pathname==='/api/estoque/reposicao')return json(res,await consultas.marcar(db,user,q,(await body(req)).ativo));
      if(req.method==='GET')return json(res,{itens:[]});
      return json(res,{erro:'Em construção.'},501);
    } catch(e) {
      if(e.espera)res.setHeader('Retry-After',String(e.espera));
      return json(res,{erro:e.status && e.status<500 ? e.message : 'Consulta indisponível. Tente novamente.'},e.status||503);
    }
  };
}
module.exports={criar};
