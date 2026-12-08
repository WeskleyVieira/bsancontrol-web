'use strict';
const {tipos,filas,organizar}=require('./estoque-fila-regras');
const acesso=require('./acessos');
const {falha,filtrarObservacoes,existe,lerFonte,pedidosSemEnvio}=require('./estoque-op-consultas');
function evidenciaOperacional(ev){
 const dados={};
 for(const k of ['fisico','total','reservado','saldoFull','antes','depois','prioridade','vendidas30d','saldoLido','saldoBot'])if(Number.isFinite(ev[k]))dados[k]=ev[k];
 for(const k of ['data','lancamento','nota','pedido','auditoria','relacionado','estorno','detector'])if(ev[k]!=null)dados[k]=String(ev[k]);
 if(['ml','amazon','magalu','shopee','shein','kwai','temu','tiktok'].includes(ev.canal))dados.canal=ev.canal;
 if(typeof ev.dataNota==='string' && /^\d{4}-\d\d-\d\d(?:[ T][\d:+.Z-]+)?$/.test(ev.dataNota))dados.dataNota=ev.dataNota;
 if(Array.isArray(ev.vendas))dados.vendas=ev.vendas.map(v=>({sku:v.sku,marketplace:v.marketplace,unidades:v.unidades,data:v.data}));
 if(Array.isArray(ev.produtos))dados.produtos=ev.produtos.map(p=>({id:p.id,sku:p.sku,produto:p.produto,saldo:p.saldo}));
 if(Array.isArray(ev.fichas))dados.fichas=ev.fichas.map(String);
 if(Array.isArray(ev.pedidos))dados.pedidos=ev.pedidos.map(p=>({olist:p.olist||null,marketplace:p.marketplace||null,canal:p.canal||null,situacao:Number.isInteger(p.situacao)?p.situacao:null,unidades:p.unidades}));
 if(Array.isArray(ev.variacoes))dados.variacoes=ev.variacoes.map(v=>({id:v.id,sku:v.sku,pai:v.pai,produto:v.produto,fisico:v.fisico}));
 return dados;
}
const estados=['aberto','conferindo','aguardando_aprovacao','resolvido','descartado'];
const esquemas=new WeakMap(),transacoes=new WeakMap();
function serial(db,fn){
 const promessa=(transacoes.get(db)||Promise.resolve()).then(fn);
 transacoes.set(db,promessa.catch(()=>{}));return promessa;
}
function preparar(db){
 if(esquemas.has(db))return esquemas.get(db);
 const criado=serial(db,()=>db.withTransaction(async tx=>{
   if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_fila_schema'))");
   await tx.exec("CREATE TABLE IF NOT EXISTS estoque_itens(id TEXT PRIMARY KEY,tipo TEXT NOT NULL,sku TEXT NOT NULL,produto_id TEXT NOT NULL,conta TEXT NOT NULL,ponto TEXT NOT NULL,motivo TEXT NOT NULL,evidencia TEXT NOT NULL,sugestao TEXT NOT NULL,unidades REAL NOT NULL,estado TEXT NOT NULL DEFAULT 'aberto',responsavel TEXT,prazo TEXT,criado_em TEXT NOT NULL,atualizado_em TEXT NOT NULL,origem TEXT NOT NULL,lote TEXT NOT NULL,versao INTEGER NOT NULL DEFAULT 0)");
   await tx.exec('CREATE INDEX IF NOT EXISTS estoque_itens_lote ON estoque_itens(lote,tipo,estado,unidades)');
   await tx.exec('CREATE TABLE IF NOT EXISTS estoque_registros(id '+(db.IS_PG?'BIGSERIAL':'INTEGER')+' PRIMARY KEY,item_id TEXT NOT NULL REFERENCES estoque_itens(id),quem TEXT NOT NULL,usuario_id TEXT,quando TEXT NOT NULL,acao TEXT NOT NULL,contagem_fisica REAL,obs TEXT NOT NULL,estado TEXT NOT NULL)');
   await tx.exec('CREATE INDEX IF NOT EXISTS estoque_registros_item ON estoque_registros(item_id,id)');
   await tx.exec('CREATE TABLE IF NOT EXISTS estoque_fila_carga(id INTEGER PRIMARY KEY,lote TEXT NOT NULL)');
   await tx.exec('CREATE TABLE IF NOT EXISTS estoque_fila_resumo(id INTEGER PRIMARY KEY,vendas_pendentes INTEGER NOT NULL)');
   await tx.exec('CREATE TABLE IF NOT EXISTS estoque_fila_status_presos(conta TEXT PRIMARY KEY,janela_dias INTEGER NOT NULL,pedidos TEXT NOT NULL)');
   const anterior=await tx.get('SELECT lote FROM estoque_fila_carga WHERE id=1');
   const colunasResumo=db.IS_PG?[]:await tx.all('PRAGMA table_info(estoque_fila_resumo)');
   for(const [nome,definicao] of [['bot_sem_ficha','INTEGER NOT NULL DEFAULT 0'],['bot_desde','TEXT']]){
     if(!colunasResumo.some(c=>c.name===nome))
       await tx.exec('ALTER TABLE estoque_fila_resumo ADD COLUMN '+(db.IS_PG?'IF NOT EXISTS ':'')+nome+' '+definicao);
   }
   if(anterior && !await tx.get('SELECT id FROM estoque_fila_resumo WHERE id=1')){
     const legados=await tx.all('SELECT * FROM estoque_itens WHERE lote=?',[anterior.lote]);
     const dados=organizar(legados.map(i=>({...i,evidencia:JSON.parse(i.evidencia)})),anterior.lote);
     await gravar(tx,anterior.lote,dados,null);
   }
   if(db.IS_PG)for(const tabela of ['estoque_itens','estoque_registros','estoque_fila_carga','estoque_fila_resumo','estoque_fila_status_presos']){
     await tx.exec('ALTER TABLE '+tabela+' ENABLE ROW LEVEL SECURITY');
     await tx.exec('REVOKE ALL ON TABLE '+tabela+' FROM PUBLIC, anon, authenticated');
   }
 })).catch(e=>{esquemas.delete(db);throw e;});
 esquemas.set(db,criado);return criado;
}
async function importar(db,pacote){
 const {geradoEm,itens}=pacote;
 if(!Array.isArray(itens)||!geradoEm||new Date(geradoEm).toISOString()!==geradoEm)throw Error('Lote da fila inválido');
 await preparar(db);
 return serial(db,()=>db.withTransaction(async tx=>{
   if(db.IS_PG)await tx.get("SELECT pg_advisory_xact_lock(hashtext('estoque_fila_carga'))");
   const anterior=await tx.get('SELECT lote FROM estoque_fila_carga WHERE id=1');
   if(anterior && anterior.lote>=geradoEm)return;
   const dados=pacote.vendasPendentes==null?{...pacote,...organizar(itens,geradoEm)}:pacote;
   await gravar(tx,geradoEm,dados,anterior);
   if(pacote.pedidosOperacao)await tx.run(
     "INSERT INTO datasets(nome,json,atualizado) VALUES('pedidosOperacao',?,?) ON CONFLICT(nome) DO UPDATE SET json=excluded.json,atualizado=excluded.atualizado",
     [JSON.stringify(pacote.pedidosOperacao),geradoEm]);
   await tx.exec('DELETE FROM estoque_fila_status_presos');
   for(const grupo of pacote.statusPresos||[]){
     if(!['Bsan','Jowcase','Powerfull'].includes(grupo.conta)||!Number.isSafeInteger(grupo.janelaDias)||grupo.janelaDias<1)throw Error('Resumo de pedidos inválido.');
     const pedidos=grupo.pedidos.map(({olist,marketplace,criacao,situacao})=>({olist,marketplace,criacao,situacao}));
     await tx.run('INSERT INTO estoque_fila_status_presos(conta,janela_dias,pedidos) VALUES(?,?,?)',[grupo.conta,grupo.janelaDias,JSON.stringify(pedidos)]);
   }
 }));
}
async function gravar(tx,geradoEm,{itens,vendasPendentes,botSemFicha=0,botDesde=null},anterior){
   if(botDesde!==null && new Date(botDesde).toISOString()!==botDesde)throw Error('Instante do levantamento do Bot SKU inválido.');
   if(!Number.isSafeInteger(botSemFicha)||botSemFicha<0)throw Error('Contador de fichas do Bot SKU inválido.');
   if(!Number.isSafeInteger(vendasPendentes)||vendasPendentes<0)throw Error('Indicador de vendas pendentes inválido');
   const linhas=itens.map(i=>{
     if(!Object.hasOwn(tipos,i.tipo)||!Number.isFinite(i.unidades)||i.unidades<0||!/^[a-f0-9]{64}$/.test(i.id))throw Error('Item da fila inválido');
     return [i.id,i.tipo,i.sku,i.produto_id,i.conta,i.ponto,i.motivo,JSON.stringify(evidenciaOperacional(i.evidencia)),i.sugestao,i.unidades,geradoEm,geradoEm,'motor',geradoEm];
   });
   if(anterior){
     const ausentes=await tx.all("SELECT id FROM estoque_itens WHERE lote<>? AND estado IN ('descartado','resolvido')",[anterior.lote]);
     const noLote=new Set(itens.map(i=>i.id));
     for(const a of ausentes.filter(a=>noLote.has(a.id))){
       await tx.run("UPDATE estoque_itens SET estado='aberto',responsavel=NULL,atualizado_em=?,versao=versao+1 WHERE id=?",[geradoEm,a.id]);
       await tx.run("INSERT INTO estoque_registros(item_id,quem,quando,acao,obs,estado) VALUES(?,?,?,'recorrencia',?,'aberto')",[a.id,'Coleta',geradoEm,'A divergência retornou após uma coleta sem ocorrência.']);
     }
   }
   await tx.bulk('INSERT INTO estoque_itens(id,tipo,sku,produto_id,conta,ponto,motivo,evidencia,sugestao,unidades,criado_em,atualizado_em,origem,lote)',linhas,
     'ON CONFLICT(id) DO UPDATE SET origem=excluded.origem,tipo=excluded.tipo,sku=excluded.sku,produto_id=excluded.produto_id,motivo=excluded.motivo,evidencia=excluded.evidencia,sugestao=excluded.sugestao,unidades=excluded.unidades,versao=estoque_itens.versao+CASE WHEN estoque_itens.unidades<>excluded.unidades OR estoque_itens.evidencia<>excluded.evidencia THEN 1 ELSE 0 END,lote=excluded.lote');
   await tx.run('INSERT INTO estoque_fila_carga(id,lote) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET lote=excluded.lote',[geradoEm]);
   await tx.run('INSERT INTO estoque_fila_resumo(id,vendas_pendentes,bot_sem_ficha,bot_desde) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET vendas_pendentes=excluded.vendas_pendentes,bot_sem_ficha=excluded.bot_sem_ficha,bot_desde=excluded.bot_desde',[vendasPendentes,botSemFicha,botDesde]);
}
// A conferência pela Posição pode não ter item_id. A aprovação continua com seu próprio estado.
async function fonteDaFila(db){
 const posicao=await existe(db,'estoque_contagens');
 return `WITH fichas_contadas AS (
   SELECT i.produto_id FROM estoque_registros r JOIN estoque_itens i ON i.id=r.item_id
     WHERE i.conta='Bsan' AND i.ponto='Bsan' AND i.produto_id<>'' AND r.acao='contar'
       AND r.contagem_fisica IS NOT NULL AND r.quando>=(SELECT bot_desde FROM estoque_fila_resumo WHERE id=1)
   ${posicao?`UNION ALL SELECT produto_id FROM estoque_contagens WHERE conta='Bsan' AND contagem IS NOT NULL
       AND original IS NULL AND quando>=(SELECT bot_desde FROM estoque_fila_resumo WHERE id=1)`:''}
 ), fila AS (
   SELECT i.*,CASE WHEN tipo='saldoNaoContado' AND produto_id IN (SELECT produto_id FROM fichas_contadas)
     THEN 1 ELSE 0 END AS contado_bot FROM estoque_itens i
 ), ocorrencias AS (
   SELECT fila.*,CASE WHEN contado_bot=1 THEN 'resolvido' ELSE estado END AS estado_fila FROM fila
 ) `;
}
const colunas='id,tipo,sku,produto_id,conta,ponto,motivo,sugestao,unidades,estado_fila AS estado,responsavel,prazo,criado_em,atualizado_em,lote AS visto_em,versao';
function podeCadastro(user){return acesso.pode(user,'estoque.cadastro.ver');}
function verificarItem(user,tipo){
 if(filas.fisica.includes(tipo) || filas.cadastro.includes(tipo)&&podeCadastro(user))return;
 throw falha(403,'Acesso restrito a esta ocorrência.');
}
async function marcarDuvidas(db,itens){
 if(!itens.length||!await existe(db,'datasets'))return;
 const {fonte}=await lerFonte(db);
 for(const i of itens){
   const refs=pedidosSemEnvio(fonte,['Bsan','Jowcase','Powerfull'].includes(i.conta)?i.conta:i.ponto,i.produto_id,i.sku);
   if(refs.length)i.aguardandoEnvio=refs;
   const cad=pedidosSemEnvio(fonte,['Bsan','Jowcase','Powerfull'].includes(i.conta)?i.conta:i.ponto,i.produto_id,i.sku,true);
   if(cad.length)i.conferirFichaPedido=cad;
 }
}
async function consultar(db,q,user){
 await preparar(db);
 const fila=q.fila||'fisica';
 if(!Object.hasOwn(filas,fila))throw falha(400,'Fila desconhecida.');
 if(fila==='cadastro'&&!podeCadastro(user))throw falha(403,'Acesso restrito à fila de cadastro.');
 const fonte=await fonteDaFila(db);
 if(q.id){
   const item=await db.get(fonte+'SELECT '+colunas+',evidencia FROM ocorrencias WHERE id=?',[q.id]);
   if(!item)throw falha(404,'Item não encontrado.');
   verificarItem(user,item.tipo);
   let origem='r.item_id=?';
   const params=[item.id];
   if(!item.produto_id && ['semSku','full'].includes(item.tipo)){
     origem+=" OR (i.ponto=? AND i.conta=? AND i.tipo=? AND i.produto_id<>''"+(item.tipo==='semSku'?" AND i.sku=''":"")+")";
     params.push(item.ponto,item.conta,item.tipo==='semSku'?'repetida':'full');
   }
   const historico=await db.all('SELECT r.quem,r.quando,r.acao,r.contagem_fisica,r.obs,r.estado,i.produto_id FROM estoque_registros r JOIN estoque_itens i ON i.id=r.item_id WHERE '+origem+' ORDER BY r.id DESC',params);
   item.evidencia=evidenciaOperacional(JSON.parse(item.evidencia));
   if(item.tipo==='negativo')item.evidencia.ultimaSaidaNegativa=await require('./estoque-lancamentos-db').ultimaSaidaNegativa(db,item);
   await marcarDuvidas(db,[item]);
   return {item,historico};
 }
 const tiposFila=filas[fila];
 const where=['tipo IN ('+tiposFila.map(()=>'?').join(',')+')'],params=[...tiposFila];
 // O histórico individual anterior à consolidação é lido pelo detalhe da conta.
 if(fila==='cadastro')where.push("(tipo<>'full' OR produto_id='') AND (tipo<>'repetida' OR sku<>'')");
 if(q.arquivo!=='1')where.push("((origem='motor' AND lote=(SELECT lote FROM estoque_fila_carga WHERE id=1)) OR (origem IN ('auditoria','contestacao','contagem') AND estado NOT IN ('resolvido','descartado')))");
 for(const k of ['ponto','tipo','estado'])if(q[k]){where.push((k==='estado'?'estado_fila':k)+'=?');params.push(q[k]);}
 if(q.sku){where.push('UPPER(sku) LIKE ?');params.push('%'+String(q.sku).toUpperCase()+'%');}
 if(q.arquivo!=='1'){
   where.push('contado_bot=0');
   if(await existe(db,'estoque_reposicao_historico'))where.push("(tipo<>'ruptura' OR COALESCE((SELECT h.ativo FROM estoque_reposicao_historico h WHERE h.ponto=estoque_itens.ponto AND h.sku=estoque_itens.sku ORDER BY h.id DESC LIMIT 1),0)=0)");
   else if(await existe(db,'estoque_sem_reposicao'))where.push("(tipo<>'ruptura' OR NOT EXISTS (SELECT 1 FROM estoque_sem_reposicao h WHERE h.ponto=estoque_itens.ponto AND h.sku=estoque_itens.sku))");
 }
 const from=' FROM ocorrencias AS estoque_itens'+(where.length?' WHERE '+where.join(' AND '):'');
 const ini=Math.min(2147483647,Math.max(0,Math.floor(Number(q.inicio)||0)));
 const json=db.IS_PG?'CAST(evidencia AS jsonb)':'evidencia';
 const ordem=fila==='fisica'?`CASE WHEN tipo='semSaldo' THEN 0 WHEN tipo='saldoNaoContado' THEN 2 ELSE 1 END,
   CASE WHEN tipo='saldoNaoContado' THEN CAST(${json}->>'prioridade' AS INTEGER) END,
   CASE WHEN tipo='saldoNaoContado' THEN CAST(${json}->>'vendidas30d' AS REAL) END DESC,`:'';
 const linhas=await db.all(fonte+"SELECT "+colunas+",CASE WHEN tipo='saldoNaoContado' THEN evidencia END AS evidencia_bot"+from+' ORDER BY '+ordem+' unidades DESC,sku,id LIMIT 50 OFFSET ?',[...params,ini]);
 for(const i of linhas){
   if(i.evidencia_bot){
     const {prioridade,vendidas30d}=JSON.parse(i.evidencia_bot);
     i.prioridade=prioridade;i.vendidas30d=vendidas30d;
   }
   delete i.evidencia_bot;
 }
 if(fila==='fisica')await marcarDuvidas(db,linhas);
 const qt=await db.get(fonte+'SELECT COUNT(*) AS n'+from,params);
 const indicadores=await db.get('SELECT vendas_pendentes,bot_sem_ficha FROM estoque_fila_resumo WHERE id=1');
 const resumo={};
 if(fila==='fisica' && (!q.ponto||q.ponto==='Bsan'))resumo.botSemFicha=indicadores?.bot_sem_ficha??0;
 if(fila==='cadastro'){
   const grupos=await db.all('SELECT conta,janela_dias,pedidos FROM estoque_fila_status_presos ORDER BY conta');
   resumo.statusPresos=grupos.filter(g=>!q.ponto||(g.conta==='Jowcase'?'Bsan':g.conta)===q.ponto)
     .map(g=>({conta:g.conta,janelaDias:g.janela_dias,pedidos:JSON.parse(g.pedidos)}));
 }
 return {...resumo,itens:linhas,quantidade:Number(qt.n),vendasPendentes:indicadores?.vendas_pendentes??null,permiteCadastro:podeCadastro(user),tipos:Object.fromEntries(tiposFila.map(k=>[k,tipos[k][0]])),lote:(await db.get('SELECT lote FROM estoque_fila_carga WHERE id=1'))?.lote||null};
}
async function tratar(db,user,b){
 if(!b?.id || !Number.isInteger(b.versao)||!['assumir','contar','observacao','estado','descartar'].includes(b.acao))throw falha(400,'Informe o item e a ação.');
 const obs=typeof b.obs==='string'?b.obs.trim():'';
 if(obs.length>1500 || /(?:faturamento|receita|lucro|preço|custo|comissão|tarifa|imposto|reais|publicidade)/iu.test(obs) || filtrarObservacoes({obs}).obs!==obs)throw falha(400,'Use uma observação operacional de até 1.500 caracteres.');
 if(['observacao','descartar'].includes(b.acao)&&!obs)throw falha(400,'Informe o motivo ou observação.');
 if(b.acao==='estado'&&(!estados.includes(b.estado)||b.estado==='descartado'))throw falha(400,'Selecione um estado válido.');
 if(b.acao==='contar' && (!Number.isFinite(b.contagem)||b.contagem<0))throw falha(400,'Informe a contagem física em unidades.');
 await preparar(db);
 return serial(db,()=>db.withTransaction(async tx=>{
   const item=await tx.get('SELECT tipo,versao,estado,responsavel FROM estoque_itens WHERE id=?'+(db.IS_PG?' FOR UPDATE':''),[b.id]);
   if(!item)throw falha(404,'Item não encontrado.');
   verificarItem(user,item.tipo);
   if(item.versao!==b.versao)throw falha(409,'O item mudou. Abra-o novamente antes de registrar.');
   const quem=String(user.nome||user.id),quando=new Date().toISOString();
   const estado=b.acao==='descartar'?'descartado':b.acao==='estado'?b.estado:b.acao==='assumir'&&item.estado==='aberto'?'conferindo':item.estado;
   await tx.run('UPDATE estoque_itens SET versao=versao+1,estado=?,responsavel=?,atualizado_em=? WHERE id=?',[estado,b.acao==='assumir'?quem:item.responsavel,quando,b.id]);
   await tx.run('INSERT INTO estoque_registros(item_id,quem,usuario_id,quando,acao,contagem_fisica,obs,estado) VALUES(?,?,?,?,?,?,?,?)',
     [b.id,quem,String(user.id),quando,b.acao,b.acao==='contar'?b.contagem:null,obs,estado]);
   return {ok:true};
 }));
}
module.exports={importar,consultar,tratar,preparar,serial,evidenciaOperacional};
