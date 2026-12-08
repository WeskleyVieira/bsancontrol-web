'use strict';
const {createHash}=require('node:crypto');
const fila=require('./estoque-fila-db');
const {falha,observacaoAuditoria}=require('./estoque-op-consultas');
const colunas=['id','em','robo','conta_olist','produto_id','sku','sentido','quantidade','lancamento_olist','referencia','obs','saldo_apos_saida'];
const esquema=new WeakMap();
async function preparar(db){
  await fila.preparar(db);
  if(!esquema.has(db))esquema.set(db,fila.serial(db,()=>db.withTransaction(async tx=>{
    if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_lancamentos_schema'))");
    await tx.exec('CREATE TABLE IF NOT EXISTS estoque_lancamentos(id TEXT PRIMARY KEY,em TEXT NOT NULL,robo TEXT NOT NULL,conta_olist TEXT NOT NULL,produto_id TEXT,sku TEXT NOT NULL,sentido TEXT,quantidade REAL,lancamento_olist TEXT,referencia TEXT NOT NULL,obs TEXT NOT NULL)');
    if(db.IS_PG)await tx.exec('ALTER TABLE estoque_lancamentos ADD COLUMN IF NOT EXISTS saldo_apos_saida REAL');
    else if(!(await tx.all('PRAGMA table_info(estoque_lancamentos)')).some(c=>c.name==='saldo_apos_saida'))
      await tx.exec('ALTER TABLE estoque_lancamentos ADD COLUMN saldo_apos_saida REAL');
    if(db.IS_PG)await tx.exec('ALTER TABLE estoque_lancamentos ADD COLUMN IF NOT EXISTS original_olist TEXT');
    else if(!(await tx.all('PRAGMA table_info(estoque_lancamentos)')).some(c=>c.name==='original_olist'))
      await tx.exec('ALTER TABLE estoque_lancamentos ADD COLUMN original_olist TEXT');
    await tx.exec('CREATE INDEX IF NOT EXISTS estoque_lancamentos_original ON estoque_lancamentos(conta_olist,original_olist)');
    await tx.exec('CREATE TABLE IF NOT EXISTS estoque_auditoria_carga(id INTEGER PRIMARY KEY,lote TEXT NOT NULL)');
    await tx.exec('CREATE INDEX IF NOT EXISTS estoque_lancamentos_em ON estoque_lancamentos(em,id)');
    await tx.exec('CREATE INDEX IF NOT EXISTS estoque_lancamentos_sku ON estoque_lancamentos(UPPER(sku),em)');
    if(db.IS_PG)for(const tabela of ['estoque_lancamentos','estoque_auditoria_carga']){
      await tx.exec('ALTER TABLE '+tabela+' ENABLE ROW LEVEL SECURITY');
      await tx.exec('REVOKE ALL ON TABLE '+tabela+' FROM PUBLIC, anon, authenticated');
    }
  })).catch(e=>{esquema.delete(db);throw e;}));
  return esquema.get(db);
}
function item(l,a,quando,origem){
  const ev={auditoria:l.id,data:l.em,lancamento:l.lancamento_olist,detector:a.detector,antes:a.antes,depois:a.depois,relacionado:a.relacionado,estorno:a.estorno};
  if(a.pedidos)ev.pedidos=a.pedidos;
  return [a.id,'lancamentoSuspeito',l.sku,l.produto_id||'',l.conta_olist,l.conta_olist==='Powerfull'?'Powerfull':'Bsan',
    a.motivo,JSON.stringify(fila.evidenciaOperacional(ev)),'Conferir o lançamento e registrar a conclusão.',a.unidades??0,quando,quando,origem,quando];
}
const insert='INSERT INTO estoque_itens(id,tipo,sku,produto_id,conta,ponto,motivo,evidencia,sugestao,unidades,criado_em,atualizado_em,origem,lote)';
async function importar(db,pacote){
  await preparar(db);
  const mapa=new Map(pacote.linhas.map(l=>[l.id,l])),quando=pacote.geradoEm;
  if(quando && new Date(quando).toISOString()!==quando)throw Error('Data da coleta de auditoria inválida.');
  await fila.serial(db,()=>db.withTransaction(async tx=>{
    if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_auditoria_carga'))");
    const anterior=await tx.get('SELECT lote FROM estoque_auditoria_carga WHERE id=1');
    if(anterior && (!quando || anterior.lote>=quando))return;
    const completa=Array.isArray(pacote.avisos) && !pacote.avisos.length;
    const gravadas=[...colunas,'original_olist'];
    const linhas=[...mapa.values()].map(l=>gravadas.map(k=>k==='obs'?observacaoAuditoria(l.obs):l[k]??null));
    await tx.bulk('INSERT INTO estoque_lancamentos('+gravadas.join(',')+')',linhas,
      'ON CONFLICT(id) DO UPDATE SET '+gravadas.slice(1).map(k=>k==='original_olist'?'original_olist=COALESCE(excluded.original_olist,estoque_lancamentos.original_olist)':k==='saldo_apos_saida' && !completa?
        'saldo_apos_saida=COALESCE(excluded.saldo_apos_saida,estoque_lancamentos.saldo_apos_saida)':k+'=excluded.'+k).join(','));
    // Um pacote da E3 pode alimentar a trilha, mas não descreve uma coleta reconciliável.
    if(!quando)return;
    const itens=pacote.alertas.map(a=>item(mapa.get(a.lancamento),a,quando,'auditoria'));
    await tx.bulk(insert,itens,'ON CONFLICT(id) DO UPDATE SET lote=excluded.lote,motivo=excluded.motivo,unidades=excluded.unidades,evidencia=excluded.evidencia,versao=estoque_itens.versao+CASE WHEN estoque_itens.evidencia<>excluded.evidencia OR estoque_itens.motivo<>excluded.motivo THEN 1 ELSE 0 END');
    for(const a of pacote.alertas){
      if(a.resolucao)await mudarPeloMotor(tx,a.id,quando,'resolvido',a.resolucao);
      else if(completa)await mudarPeloMotor(tx,a.id,quando,'aberto','A ocorrência voltou a ser identificada na coleta.');
    }
    if(completa){
      const ausentes=await tx.all("SELECT id FROM estoque_itens WHERE origem='auditoria' AND lote<>? AND estado NOT IN ('resolvido','descartado')",[quando]);
      for(const a of ausentes)await mudarPeloMotor(tx,a.id,quando,'resolvido','Ocorrência ausente na coleta completa da auditoria.');
    }
    await tx.run('INSERT INTO estoque_auditoria_carga(id,lote) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET lote=excluded.lote',[quando]);
  }));
}
async function mudarPeloMotor(tx,id,quando,estado,obs){
  const reabrir=estado==='aberto';
  const condicao=reabrir?
    "estado='resolvido' AND (SELECT r.acao FROM estoque_registros r WHERE r.item_id=estoque_itens.id AND r.acao IN ('resolverAuditoria','estado','descartar') ORDER BY r.id DESC LIMIT 1)='resolverAuditoria'":
    "estado NOT IN ('resolvido','descartado')";
  const mudou=await tx.get("UPDATE estoque_itens SET estado=?,versao=versao+1,atualizado_em=? WHERE id=? AND origem='auditoria' AND "+condicao+' RETURNING id',[estado,quando,id]);
  if(mudou)await tx.run('INSERT INTO estoque_registros(item_id,quem,quando,acao,obs,estado) VALUES(?,?,?,?,?,?)',
    [id,'Motor de auditoria',quando,reabrir?'recorrencia':'resolverAuditoria',obs,estado]);
}
async function ultimaSaidaNegativa(db,item){
  await preparar(db);
  const contas=item.ponto==='Bsan'?['Bsan','Jowcase']:[item.ponto];
  return db.get('SELECT id AS auditoria,em AS data,robo,lancamento_olist AS lancamento FROM estoque_lancamentos WHERE UPPER(sku)=UPPER(?) AND conta_olist IN ('+
    contas.map(()=>'?').join(',')+') AND saldo_apos_saida<0 ORDER BY em DESC,LENGTH(lancamento_olist) DESC,lancamento_olist DESC,id DESC LIMIT 1',[item.sku,...contas]);
}
async function listar(db,q){
  await preparar(db);
  const partes=[],args=[];
  for(const [campo,v] of [['conta_olist',q.conta],['robo',q.robo],['UPPER(sku)',q.sku?.trim().toUpperCase()],['id',q.id]])
    if(v){partes.push(campo+'=?');args.push(v);}
  if(q.de && q.ate && q.de>q.ate)throw falha(400,'O fim do período precisa ser posterior ao início.');
  for(const [campo,op] of [['de','>='],['ate','<=']])if(q[campo]){
    if(!/^\d{4}-\d\d-\d\d$/.test(q[campo]))throw falha(400,'Use uma data no formato AAAA-MM-DD.');
    partes.push('substr(em,1,10)'+op+'?');args.push(q[campo]);
  }
  const from=' FROM estoque_lancamentos'+(partes.length?' WHERE '+partes.join(' AND '):'');
  const ini=Math.min(2147483647,Math.max(0,Math.floor(Number(q.inicio)||0)));
  const linhas=await db.all('SELECT '+colunas.join(',')+from+' ORDER BY em DESC,id DESC LIMIT 50 OFFSET ?',[...args,ini]);
  return {itens:linhas.map(l=>({...l,obs:observacaoAuditoria(l.obs),link:l.produto_id?'https://erp.olist.com/estoque?buscaid='+encodeURIComponent(l.produto_id)+'&deposito=true':null})),
    quantidade:Number((await db.get('SELECT COUNT(*) AS n'+from,args)).n),
    robos:(await db.all('SELECT DISTINCT robo FROM estoque_lancamentos ORDER BY robo')).map(r=>r.robo),
    contas:(await db.all('SELECT DISTINCT conta_olist FROM estoque_lancamentos ORDER BY conta_olist')).map(r=>r.conta_olist)};
}
async function contestar(db,user,b){
  const obs=typeof b?.obs==='string'?b.obs.trim():'';
  if(!/^[a-f0-9]{64}$/.test(b?.id)||!obs||obs.length>1500||observacaoAuditoria(obs)!==obs)
    throw falha(400,'Informe o lançamento e um motivo operacional de até 1.500 caracteres.');
  await preparar(db);
  return fila.serial(db,()=>db.withTransaction(async tx=>{
    const l=await tx.get('SELECT '+colunas.join(',')+' FROM estoque_lancamentos WHERE id=?'+(db.IS_PG?' FOR UPDATE':''),[b.id]);
    if(!l)throw falha(404,'Lançamento não encontrado.');
    const id=createHash('sha256').update('contestar:'+l.id).digest('hex'),quando=new Date().toISOString();
    const a={id,motivo:'Lançamento contestado pela equipe.',unidades:l.quantidade,detector:'contestacao'};
    await tx.bulk(insert,[item(l,a,quando,'contestacao')],'ON CONFLICT(id) DO NOTHING');
    const quem=String(user.nome||user.id),uid=String(user.id);
    const ja=await tx.get('SELECT id FROM estoque_registros WHERE item_id=? AND usuario_id=? AND acao=? AND obs=?',[id,uid,'contestar',obs]);
    if(!ja){
      await tx.run("UPDATE estoque_itens SET estado=CASE WHEN estado IN ('descartado','resolvido') THEN 'aberto' ELSE estado END, versao=versao+1, atualizado_em=? WHERE id=?",[quando,id]);
      await tx.run("INSERT INTO estoque_registros(item_id,quem,usuario_id,quando,acao,obs,estado) SELECT id,?,?,?,'contestar',?,estado FROM estoque_itens WHERE id=?",[quem,uid,quando,obs,id]);
    }
    return {id,ok:true};
  }));
}
module.exports={preparar,importar,listar,contestar,ultimaSaidaNegativa};
