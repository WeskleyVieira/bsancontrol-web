'use strict';
// Serviço do painel. A aprovação apenas grava o comando para o PC.
const {randomUUID,createHash}=require('node:crypto');
const acesso=require('./acessos'),fila=require('./estoque-fila-db'),audit=require('./estoque-lancamentos-db');
const {filas,tipos,chave}=require('./estoque-fila-regras');
const {falha,lerFonte,pedidosSemEnvio,observacaoAuditoria,skuDe}=require('./estoque-op-consultas');
const contas=['Bsan','Powerfull','Jowcase'];
const colunas='id,item_id,conta,produto_id,sku,sentido,quantidade,contagem,com_nota_nao_enviados AS "comNotaNaoEnviados",saldo_jowcase,saldo_visto,motivo,pedido_por,estado,aprovado_por,lancamento_olist,saldo_depois,criado_em,atualizado_em,aprovado_em,executado_em,espelho_em,original,versao,retorno';
const prontos=new WeakMap();
function exigir(user,recurso){
  if(!user?.id || !acesso.pode(user,recurso))throw falha(403,'Acesso restrito.');
}
function limite(){
  const n=Number(process.env.ESTOQUE_AJUSTE_LIMITE??50);
  return Number.isSafeInteger(n)&&n>=0?Math.min(50,n):0;
}
function preparar(db){
  if(!prontos.has(db))prontos.set(db,audit.preparar(db).then(()=>fila.serial(db,()=>db.withTransaction(async tx=>{
    if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_ajustes_schema'))");
    await tx.exec(`CREATE TABLE IF NOT EXISTS estoque_contagens(id TEXT PRIMARY KEY,item_id TEXT,conta TEXT NOT NULL,produto_id TEXT NOT NULL,sku TEXT NOT NULL,
      contagem INTEGER,com_nota_nao_enviados INTEGER NOT NULL,saldo_jowcase REAL,produto_jowcase_id TEXT,saldo_visto REAL NOT NULL,original TEXT,espelho_em TEXT NOT NULL,assinatura TEXT NOT NULL,
      quem TEXT NOT NULL,usuario_id TEXT NOT NULL,quando TEXT NOT NULL)`);
    await tx.exec(`CREATE TABLE IF NOT EXISTS estoque_ajustes(
      id TEXT PRIMARY KEY,contagem_id TEXT NOT NULL UNIQUE REFERENCES estoque_contagens(id),item_id TEXT REFERENCES estoque_itens(id),conta TEXT NOT NULL,produto_id TEXT NOT NULL,sku TEXT NOT NULL,
      sentido TEXT NOT NULL CHECK(sentido IN ('E','S')),quantidade INTEGER NOT NULL CHECK(quantidade BETWEEN 1 AND 50),
      contagem INTEGER,com_nota_nao_enviados INTEGER,saldo_jowcase REAL,produto_jowcase_id TEXT,saldo_visto REAL NOT NULL,motivo TEXT NOT NULL,pedido_por TEXT NOT NULL,pedido_uid TEXT NOT NULL,
      estado TEXT NOT NULL CHECK(estado IN ('proposto','aprovado','executando','executado','falhou','recusado')),
      aprovado_por TEXT,aprovado_uid TEXT,lancamento_olist TEXT,saldo_depois REAL,criado_em TEXT NOT NULL,atualizado_em TEXT NOT NULL,
      aprovado_em TEXT,executado_em TEXT,contado_em TEXT NOT NULL,espelho_em TEXT NOT NULL,original TEXT,versao INTEGER NOT NULL DEFAULT 0,
      confirmacao TEXT,comando_id TEXT,envio_em TEXT,incerto INTEGER NOT NULL DEFAULT 0,retorno TEXT NOT NULL DEFAULT '')`);
    const ocupa="estado IN ('proposto','aprovado','executando') OR incerto=1";
    await tx.exec('CREATE UNIQUE INDEX IF NOT EXISTS estoque_ajustes_produto ON estoque_ajustes(conta,produto_id) WHERE '+ocupa);
    await tx.exec("CREATE UNIQUE INDEX IF NOT EXISTS estoque_ajustes_estorno ON estoque_ajustes(conta,original) WHERE original IS NOT NULL AND ("+ocupa+" OR estado='executado')");
    await tx.exec('CREATE TABLE IF NOT EXISTS comandos(id TEXT PRIMARY KEY,criado_em TEXT,pedido_por TEXT,perfil TEXT,gestor TEXT,tipo TEXT,demanda_id TEXT,empresa TEXT,anuncio TEXT,estado TEXT,resultado TEXT,atualizado_em TEXT)');
    // A coluna E4 contava pedidos sem NF. Preserve esse histórico sem reclassificá-lo como faturado.
    for(const tabela of ['estoque_contagens','estoque_ajustes']){
      const anterior=db.IS_PG
        ? await tx.get("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? AND column_name='pendentes'",[tabela])
        : (await tx.all('PRAGMA table_info('+tabela+')')).some(c=>c.name==='pendentes');
      if(!anterior)continue;
      await tx.exec('ALTER TABLE '+tabela+' ADD COLUMN sem_nota_legado INTEGER');
      await tx.exec('ALTER TABLE '+tabela+' ADD COLUMN saldo_jowcase REAL');
      await tx.exec('ALTER TABLE '+tabela+' ADD COLUMN produto_jowcase_id TEXT');
      await tx.exec('UPDATE '+tabela+' SET sem_nota_legado=pendentes');
      await tx.exec('ALTER TABLE '+tabela+' DROP COLUMN pendentes');
      await tx.exec('ALTER TABLE '+tabela+' ADD COLUMN com_nota_nao_enviados INTEGER');
      if(tabela==='estoque_ajustes'){
        const abertos="(original IS NULL OR conta='Jowcase') AND estado IN ('proposto','aprovado','executando') AND envio_em IS NULL AND incerto=0";
        const aviso='Regra de contagem atualizada. Confira novamente todas as peças no prédio.';
        const agora=new Date().toISOString();
        await tx.run("UPDATE comandos SET estado='revisao',resultado=?,atualizado_em=? WHERE tipo='estoque_ajuste' AND id IN (SELECT comando_id FROM estoque_ajustes WHERE "+abertos+")",[aviso,agora]);
        await tx.run("UPDATE estoque_ajustes SET estado=CASE WHEN conta='Jowcase' THEN 'recusado' ELSE 'proposto' END,retorno=?,atualizado_em=?,confirmacao=NULL,aprovado_por=NULL,aprovado_uid=NULL,aprovado_em=NULL,comando_id=NULL,versao=versao+1 WHERE "+abertos,[aviso,agora]);
      }
    }
    if(db.IS_PG)for(const t of ['estoque_contagens','estoque_ajustes','comandos']){
      await tx.exec('ALTER TABLE '+t+' ENABLE ROW LEVEL SECURITY');
      await tx.exec('REVOKE ALL ON TABLE '+t+' FROM PUBLIC, anon, authenticated');
    }
  }))).catch(e=>{prontos.delete(db);throw e;}));
  return prontos.get(db);
}
function verificarEnvio(fonte,conta,origemConta,produtoId,sku){
  if(conta==='Bsan' && !fonte.espelhos?.Jowcase)throw falha(409,'Aguardando a mesma coleta de Bsan e Jowcase.');
  const espelho=fonte.espelhos?.[conta];
  const doPonto=conta==='Bsan'?[espelho,fonte.espelhos?.Jowcase]:[espelho];
  if(doPonto.some(e=>e?.criterioFaturados!==4 || !e.duvidaPorId || !e.duvidaPorSku))
    throw falha(409,'Aguardando coleta com janela de faturamento e confirmação de envio do ponto.');
  const duvidas=pedidosSemEnvio(fonte,origemConta,produtoId,sku);
  if(duvidas.length)throw falha(409,'Pedido com nota sem confirmação de envio: '+duvidas.join('; '));
  const cadastro=pedidosSemEnvio(fonte,origemConta,produtoId,sku,true);
  if(cadastro.length)throw falha(409,'Conferir a ficha ou variação do pedido com nota: '+cadastro.join('; '));
}
async function calcular(tx,b){
  let sku=skuDe(b.sku),conta=b.conta,produtoId=null,original=null,delta;
  if(b.item_id){
    const i=await tx.get('SELECT * FROM estoque_itens WHERE id=?',[b.item_id]);
    if(!i || !filas.fisica.includes(i.tipo))throw falha(403,'Selecione um item da fila física.');
    if(['resolvido','descartado'].includes(i.estado))throw falha(409,'O item já foi encerrado.');
    if(i.origem==='motor' && !(await tx.get('SELECT id FROM estoque_fila_carga WHERE lote=?',[i.lote])))throw falha(409,'Item ausente na coleta atual.');
    sku=skuDe(i.sku);conta=contas.includes(i.conta)?i.conta:i.ponto;
    produtoId=i.produto_id||null;
    if(b.estorno===true){
      const evidencia=JSON.parse(i.evidencia);
      if(evidencia.detector==='semId')throw falha(409,'Confirme o lançamento na Olist antes de propor um estorno.');
      const l=i.tipo==='lancamentoSuspeito' && await tx.get('SELECT conta_olist,sku,produto_id,sentido,quantidade,lancamento_olist FROM estoque_lancamentos WHERE id=?',[evidencia.auditoria||'']);
      if(!l?.lancamento_olist || !['E','S'].includes(l.sentido) || !l.quantidade)throw falha(409,'O item não tem movimento confirmado para estornar.');
      original=l.lancamento_olist;sku=skuDe(l.sku);conta=l.conta_olist;produtoId=l.produto_id;
      const mov=await tx.get('SELECT COALESCE(SUM(quantidade),0) AS unidades FROM estoque_lancamentos WHERE conta_olist=? AND produto_id=? AND original_olist=? AND sentido=?',
        [conta,produtoId,original,l.sentido==='E'?'S':'E']);
      const atingidas=evidencia.detector==='baixaDupla'?Math.min(i.unidades,l.quantidade):l.quantidade;
      const restante=atingidas-Number(mov.unidades);
      if(restante<=0)throw falha(409,'Este lançamento já possui estorno suficiente na auditoria.');
      delta=(l.sentido==='E'?-1:1)*restante;
    }
  }else if(b.estorno)throw falha(400,'Selecione o lançamento na fila.');
  if(!contas.includes(conta)||!sku)throw falha(400,'Selecione a conta e o SKU.');
  const {fonte}=await lerFonte(tx);
  const origemConta=conta;
  if(conta==='Jowcase'){
    if(original)throw falha(409,'Movimentos da Jowcase são tratados pelo zelador.');
    conta='Bsan';
  }
  if(conta==='Bsan' && sku.endsWith('-PW'))throw falha(409,'Este SKU pertence ao ponto Powerfull.');
  const doSku=fonte.fichas.filter(f=>skuDe(f.sku)===sku);
  const fichas=doSku.filter(f=>f.conta===conta);
  if(!doSku.some(f=>f.conta===conta || (conta==='Bsan' && f.conta==='Jowcase')))throw falha(409,'SKU sem ficha ativa no ponto.');
  function cadastro(empresa,ids){
    const erro=falha(409,'Conferência bloqueada. Fichas encaminhadas para Cadastro (Direção).');
    const repetida=doSku.filter(f=>f.conta===empresa).length>1;
    erro.cadastro={tipo:repetida?'repetida':'cadastroContagem',ponto:conta,conta:empresa,sku,fichas:[...new Set(ids.map(String))].sort()};
    return erro;
  }
  if(fichas.length!==1 || !/^[1-9]\d*$/.test(fichas[0].id) || (produtoId && origemConta===conta && String(produtoId)!==String(fichas[0].id)))throw cadastro(conta,fichas.map(f=>f.id));
  const produto_id=String(fichas[0].id),espelho=fonte.espelhos?.[conta],saldo=espelho?.fichas?.[produto_id];
  verificarEnvio(fonte,conta,origemConta,produtoId||produto_id,sku);
  if(!Number.isSafeInteger(saldo?.fisico)||!Number.isSafeInteger(saldo.comNotaNaoEnviados)||saldo.comNotaNaoEnviados<0||!espelho.em)
    throw falha(409,'Aguardando espelho do Geral com pedidos com nota ainda não enviados para esta ficha.');
  const contagem=original?null:b.contagem;
  if(!original && (!Number.isSafeInteger(contagem)||contagem<0))throw falha(400,'Informe a contagem física em unidades inteiras.');
  let comNotaNaoEnviados=saldo.comNotaNaoEnviados,saldo_jowcase=null,produto_jowcase_id=null;
  if(espelho.inativasComSaldo?.[sku]?.length)throw cadastro(conta,[produto_id,...espelho.inativasComSaldo[sku]]);
  if(!original){
    // No ponto Bsan as notas das duas contas podem baixar peças do mesmo prédio.
    if(conta==='Bsan'){
      const outro=fonte.espelhos?.Jowcase;
      if(!outro?.faturadosPorSku || !espelho.faturadosPorSku || !outro.em || outro.em.slice(0,10)!==espelho.em.slice(0,10))
        throw falha(409,'Aguardando a mesma coleta de Bsan e Jowcase para conferir o estoque físico do prédio.');
      const ids=new Set([...doSku.filter(f=>f.conta==='Jowcase').map(f=>String(f.id)),...(outro.inativasComSaldo?.[sku]||[])]);
      if(ids.size>1 || (produtoId && origemConta==='Jowcase' && !ids.has(String(produtoId))))throw cadastro('Jowcase',[...ids]);
      produto_jowcase_id=[...ids][0]??null;
      saldo_jowcase=produto_jowcase_id?outro.fichas?.[produto_jowcase_id]?.fisico:0;
      if(!Number.isSafeInteger(saldo_jowcase))throw falha(409,'Saldo do Geral da Jowcase indisponível.');
      comNotaNaoEnviados=(espelho.faturadosPorSku[sku]??comNotaNaoEnviados)+(outro.faturadosPorSku[sku]??outro.fichas?.[produto_jowcase_id]?.comNotaNaoEnviados??0);
      if(!Number.isSafeInteger(comNotaNaoEnviados)||comNotaNaoEnviados<0)
        throw falha(409,'Unidades faturadas do ponto indisponíveis.');
    }
  }
  const alvo=original?saldo.fisico+delta:contagem-comNotaNaoEnviados;
  const saldoPonto=saldo.fisico+(saldo_jowcase??0);
  delta=alvo-saldoPonto;
  const r={item_id:b.item_id||null,conta,produto_id,sku,original,contagem,comNotaNaoEnviados,saldo_visto:saldo.fisico,
    alvo,saldoPonto,saldo_jowcase,produto_jowcase_id,sentido:delta<0?'S':'E',quantidade:Math.abs(delta),espelho_em:espelho.em};
  return {...r,assinatura:createHash('sha256').update(JSON.stringify(r)).digest('hex'),limite:limite()};
}
async function revalidar(db,a){
  const r=await calcular(db,{conta:a.conta,sku:a.sku,item_id:a.item_id,contagem:a.contagem,estorno:!!a.original}).catch(e=>encaminharCadastro(db,e));
  return a.conta===r.conta && a.saldo_jowcase===r.saldo_jowcase && a.produto_jowcase_id===r.produto_jowcase_id && a.produto_id===r.produto_id && a.sentido===r.sentido && a.quantidade===r.quantidade &&
    a.saldo_visto===r.saldo_visto && (!!a.original || a.com_nota_nao_enviados===r.comNotaNaoEnviados);
}
// A ocorrência de cadastro deve persistir mesmo após a transação da proposta ser desfeita.
async function encaminharCadastro(db,erro){
  if(erro.cadastro){
    const {tipo,ponto,conta,sku,fichas}=erro.cadastro;
    const id=createHash('sha256').update(chave(tipo,ponto,conta,sku)).digest('hex');
    const agora=new Date().toISOString(),ev=JSON.stringify({fichas});
    await fila.serial(db,()=>db.run(`INSERT INTO estoque_itens(id,tipo,sku,produto_id,conta,ponto,motivo,evidencia,sugestao,unidades,criado_em,atualizado_em,origem,lote)
      VALUES(?,?,?,'',?,?,?,?,?,0,?,?,'contagem','') ON CONFLICT(id) DO UPDATE SET evidencia=excluded.evidencia,
      estado=CASE WHEN estoque_itens.estado IN ('resolvido','descartado') THEN 'aberto' ELSE estoque_itens.estado END,
      origem=CASE WHEN estoque_itens.lote=(SELECT lote FROM estoque_fila_carga WHERE id=1) THEN estoque_itens.origem ELSE 'contagem' END,
      atualizado_em=excluded.atualizado_em,versao=estoque_itens.versao+1`,
      [id,tipo,sku,conta,ponto,'Conferência do ponto bloqueada pelo cadastro da ficha.',ev,tipos[tipo][1],agora,agora]));
  }
  throw erro;
}
async function conferir(db,user,b){
  exigir(user,'estoque.operar.tratar');await preparar(db);
  return fila.serial(db,()=>db.withTransaction(async tx=>{
    const r=await calcular(tx,b||{}),id=randomUUID(),quando=new Date().toISOString(),quem=String(user.nome||user.id);
    await tx.run('INSERT INTO estoque_contagens(id,item_id,conta,produto_id,sku,contagem,com_nota_nao_enviados,saldo_jowcase,produto_jowcase_id,saldo_visto,original,espelho_em,assinatura,quem,usuario_id,quando) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,r.item_id,r.conta,r.produto_id,r.sku,r.contagem,r.comNotaNaoEnviados,r.saldo_jowcase,r.produto_jowcase_id,r.saldo_visto,r.original,r.espelho_em,r.assinatura,quem,String(user.id),quando]);
    if(r.item_id && r.contagem!==null){
      const item=await tx.get("UPDATE estoque_itens SET versao=versao+1,atualizado_em=? WHERE id=? AND estado NOT IN ('resolvido','descartado') RETURNING estado",[quando,r.item_id]);
      if(!item)throw falha(409,'O item já foi encerrado.');
      await tx.run("INSERT INTO estoque_registros(item_id,quem,usuario_id,quando,acao,contagem_fisica,obs,estado) VALUES(?,?,?,?,'contar',?,?,?)",
        [r.item_id,quem,String(user.id),quando,r.contagem,r.comNotaNaoEnviados+' un. em pedidos com nota ainda não enviados. Geral no espelho: '+r.saldo_visto+' un.',item.estado]);
    }
    return {...r,contagem_id:id};
  })).catch(e=>encaminharCadastro(db,e));
}
async function pedir(db,user,b){
  exigir(user,'estoque.ajuste.pedir');await preparar(db);
  const motivo=String(b?.motivo||'').trim();
  if(!motivo||motivo.length>500||observacaoAuditoria(motivo)!==motivo)throw falha(400,'Informe um motivo operacional de até 500 caracteres.');
  return fila.serial(db,()=>db.withTransaction(async tx=>{
    const r=await calcular(tx,b);
    const c=await tx.get('SELECT quando FROM estoque_contagens WHERE id=? AND usuario_id=? AND assinatura=?',[b.contagem_id||'',String(user.id),r.assinatura]);
    if(!c || b.assinatura!==r.assinatura)throw falha(409,'Confira novamente a conta antes de propor.');
    if(!r.quantidade||r.quantidade>limite())throw falha(400,'A diferença precisa estar entre 1 e '+limite()+' unidades.');
    const agora=new Date().toISOString(),id=randomUUID(),quem=String(user.nome||user.id);
    if(b.revisar){
      const revisado=await tx.get(`UPDATE estoque_ajustes SET contagem_id=?,sentido=?,quantidade=?,contagem=?,com_nota_nao_enviados=?,saldo_jowcase=?,produto_jowcase_id=?,saldo_visto=?,motivo=?,pedido_por=?,pedido_uid=?,contado_em=?,atualizado_em=?,espelho_em=?,
        aprovado_por=NULL,aprovado_uid=NULL,aprovado_em=NULL,confirmacao=NULL,comando_id=NULL,retorno='',versao=versao+1
        WHERE id=? AND conta=? AND produto_id=? AND COALESCE(item_id,'')=? AND COALESCE(original,'')=? AND estado='proposto' AND retorno<>'' AND envio_em IS NULL RETURNING id`,
        [b.contagem_id,r.sentido,r.quantidade,r.contagem,r.comNotaNaoEnviados,r.saldo_jowcase,r.produto_jowcase_id,r.saldo_visto,motivo,quem,String(user.id),c.quando,agora,r.espelho_em,b.revisar,r.conta,r.produto_id,r.item_id||'',r.original||'']);
      if(!revisado)throw falha(409,'A proposta já foi revisada.');
      return {id:revisado.id,estado:'proposto'};
    }
    const salvo=await tx.get(`INSERT INTO estoque_ajustes(id,contagem_id,item_id,conta,produto_id,sku,sentido,quantidade,contagem,com_nota_nao_enviados,saldo_jowcase,produto_jowcase_id,saldo_visto,motivo,pedido_por,pedido_uid,estado,criado_em,atualizado_em,contado_em,espelho_em,original)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'proposto',?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id`,
      [id,b.contagem_id,r.item_id,r.conta,r.produto_id,r.sku,r.sentido,r.quantidade,r.contagem,r.comNotaNaoEnviados,r.saldo_jowcase,r.produto_jowcase_id,r.saldo_visto,motivo,quem,String(user.id),agora,agora,c.quando,r.espelho_em,r.original]);
    if(!salvo)throw falha(409,'Já há ajuste pendente para a ficha ou estorno registrado para o lançamento.');
    if(r.item_id){
      const i=await tx.get("UPDATE estoque_itens SET atualizado_em=?,versao=versao+1 WHERE id=? AND estado NOT IN ('resolvido','descartado') RETURNING estado",[agora,r.item_id]);
      if(!i)throw falha(409,'O item já foi encerrado.');
      await tx.run('INSERT INTO estoque_registros(item_id,quem,usuario_id,quando,acao,contagem_fisica,obs,estado) VALUES(?,?,?,?,?,?,?,?)',
        [r.item_id,quem,String(user.id),agora,'observacao',null,'Proposta de ajuste #'+id+'. '+motivo,i.estado]);
    }
    return {id,estado:'proposto'};
  })).catch(e=>encaminharCadastro(db,e));
}
async function listar(db,user,q={}){
  exigir(user,'estoque.operar.ver');await preparar(db);
  const offset=Math.min(2147483647,Math.max(0,Math.floor(Number(q.inicio)||0))),itens=await db.all('SELECT '+colunas+' FROM estoque_ajustes ORDER BY criado_em DESC,id LIMIT 51 OFFSET ?',[offset]);
  return {itens:itens.slice(0,50),mais:itens.length>50,podeAprovar:user.perfil==='direcao'&&acesso.pode(user,'estoque.ajuste.aprovar')};
}
async function decidir(db,user,b){
  exigir(user,'estoque.ajuste.aprovar');
  if(user.perfil!=='direcao')throw falha(403,'A aprovação exige Direção.');
  if(!b?.id || !Number.isInteger(b.versao))throw falha(400,'Selecione uma proposta atual.');
  await preparar(db);
  return fila.serial(db,()=>db.withTransaction(async tx=>{
    const a=await tx.get('SELECT * FROM estoque_ajustes WHERE id=?'+(db.IS_PG?' FOR UPDATE':''),[b.id]);
    if(a?.estado!=='proposto'||a.versao!==b.versao)throw falha(409,'Atualize a lista de propostas.');
    const agora=new Date().toISOString(),quem=String(user.nome||user.id);
    if(b.recusar===true){
      await tx.run("UPDATE estoque_ajustes SET estado='recusado',atualizado_em=?,versao=versao+1,retorno=?,confirmacao=NULL WHERE id=?",[agora,'Recusado por '+quem,a.id]);
      return {estado:'recusado'};
    }
    const {fonte}=await lerFonte(tx);
    verificarEnvio(fonte,a.conta,a.conta,a.produto_id,a.sku);
    if(a.retorno)throw falha(409,'Refaça a conferência antes de aprovar.');
    if(a.pedido_uid===String(user.id) && (!a.confirmacao||a.confirmacao!==b.confirmacao)){
      const confirmacao=randomUUID();
      await tx.run('UPDATE estoque_ajustes SET confirmacao=? WHERE id=?',[confirmacao,a.id]);
      return {exigeConfirmacao:true,confirmacao};
    }
    const cmd=randomUUID();
    await tx.run("INSERT INTO comandos(id,criado_em,pedido_por,perfil,tipo,demanda_id,empresa,estado,resultado,atualizado_em) VALUES(?,?,?,?,'estoque_ajuste',?,?,'pendente','Aguardando executor local',?)",[cmd,agora,quem,user.perfil,a.id,a.conta,agora]);
    await tx.run("UPDATE estoque_ajustes SET estado='aprovado',aprovado_por=?,aprovado_uid=?,aprovado_em=?,atualizado_em=?,versao=versao+1,comando_id=?,confirmacao=NULL WHERE id=?",[quem,String(user.id),agora,agora,cmd,a.id]);
    return {estado:'aprovado'};
  }));
}
module.exports={preparar,conferir,pedir,decidir,listar,limite,revalidar};
