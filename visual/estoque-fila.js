/* Operação › Estoque. A consulta e as ações ficam no mesmo diálogo para os perfis autorizados. */
window.bcMontarFilaEstoque=function(host,request,podeTratar,podePedir=()=>false){
 if(host.querySelector('[data-abrir-fila-estoque]'))return;
 window.bcInstalarAjustes(host,request,podePedir);
 const el=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
 const button=(nome,fn)=>{const b=el('button',nome);b.type='button';b.className='bc-u-button';b.onclick=fn;return b;};
 const select=op=>{const s=el('select');for(const [v,t] of op)s.add(new Option(t,v));return s;};
 const field=(txt,n)=>{const l=el('label');l.className='bc-u-field';l.append(el('span',txt),n);return l;};
 const states=[['aberto','Aberto'],['conferindo','Conferindo'],['aguardando_aprovacao','Aguardando aprovação'],['resolvido','Resolvido'],['descartado','Descartado']];
 const nomes={...Object.fromEntries(states),resolverAuditoria:'Resolução automática',contestar:'Contestou o lançamento',assumir:'Assumiu o item',contar:'Contagem física',observacao:'Observação',estado:'Mudança de estado',descartar:'Descarte',recorrencia:'Recorrência'};
 const format=v=>v==null?'—':Number(v).toLocaleString('pt-BR');
 function tabela(colunas,linhas){
   const w=el('div'),t=el('table');w.className='fila-tabela';w.append(t);
   const head=t.createTHead().insertRow();for(const c of colunas){const h=el('th',c);h.scope='col';head.append(h);}
   const tb=t.createTBody();for(const linha of linhas){const r=tb.insertRow();for(const v of linha)r.insertCell().append(v instanceof Node?v:String(v??'—'));}
   return w;
 }
 const auditoria=selecionado=>window.bcAbrirAuditoriaEstoque(request,podeTratar,selecionado);
 window.bcHistoricoSkuEstoque=sku=>auditoria({sku});
 const lancamentos=button('Lançamentos dos robôs',()=>auditoria({host}));
 lancamentos.classList.add('bc-entry-toolbar');lancamentos.dataset.abrirAuditoriaEstoque='1';host.prepend(lancamentos);
 const abrir=button('Fila de tratativas',()=>{
   const d=el('dialog');d.className='estoque-fila-dialog';d.setAttribute('aria-label','Fila de tratativas');
   const head=el('header'),titulo=el('h2','Fila de tratativas'),msg=el('p'),corpo=el('section'),filtros=el('div');
   const close=button('Fechar',()=>d.close());head.append(titulo,close);msg.setAttribute('role','status');
   const tipo=select([['','Todos os tipos']]),estado=select([['','Todos os estados'],...states]),ponto=select([['','Todos os pontos'],['Bsan','Bsan'],['Powerfull','Powerfull']]),sku=el('input');
   const arquivo=select([['','Coleta atual'],['1','Incluir histórico']]);
   filtros.className='fila-filtros';filtros.append(field('Ponto',ponto),field('Tipo',tipo),field('Estado',estado),field('Buscar SKU',sku),field('Exibir',arquivo));
   const indicador=el('p'),escolha=el('div');escolha.className='fila-escolha';indicador.className='fila-indicador';indicador.hidden=true;
   let fila='fisica';
   const mudar=alvo=>{if(fila===alvo)return;clearTimeout(timer);fila=alvo;tipo.length=1;tipo.value='';inicio=0;lista();};
   const fisica=button('Estoque (físico)',()=>mudar('fisica')),cadastro=button('Cadastro (Direção)',()=>mudar('cadastro'));
   cadastro.hidden=true;escolha.append(fisica,cadastro);escolha.setAttribute('role','group');escolha.setAttribute('aria-label','Fila de trabalho');
   d.append(head,indicador,escolha,filtros,msg,corpo);document.body.append(d);d.showModal();
   let inicio=0,seq=0,timer,tipos={};
   d.onclose=()=>{seq++;clearTimeout(timer);d.remove();abrir.focus();};
   const get=q=>request('/api/estoque/fila?'+new URLSearchParams({...q,fila}));
   async function lista(){
     const ordem=++seq;escolha.hidden=false;filtros.hidden=false;
     fisica.setAttribute('aria-pressed',String(fila==='fisica'));cadastro.setAttribute('aria-pressed',String(fila==='cadastro'));titulo.textContent='Fila de tratativas';msg.textContent='Consultando fila…';corpo.replaceChildren();
     try{
       const r=await get({ponto:ponto.value,tipo:tipo.value,estado:estado.value,sku:sku.value,inicio,arquivo:arquivo.value});
       if(ordem!==seq)return;tipos=r.tipos;cadastro.hidden=!r.permiteCadastro;
       indicador.hidden=r.vendasPendentes==null;
       indicador.textContent=r.vendasPendentes===1?'1 venda aguardando a baixa automática':format(r.vendasPendentes)+' vendas aguardando a baixa automática';
       if(r.botSemFicha>0)corpo.append(el('p','Bot SKU · '+format(r.botSemFicha)+' ficha(s) sem SKU ou fora da Posição, omitidas da fila.'));
       if(tipo.length===1)for(const [v,t] of Object.entries(tipos))tipo.add(new Option(t,v));
       msg.textContent=r.lote?r.quantidade+' itens · '+(tipo.value==='saldoNaoContado'?'Prioridade de contagem e unidades vendidas em 30 dias':fila==='fisica'?'Pedidos sem produto primeiro, depois tratativas e contagens do Bot SKU':'Maior quantidade em risco primeiro')+' · Coleta de '+new Date(r.lote).toLocaleString('pt-BR'):'Aguardando a primeira coleta da fila.';
       if(fila==='cadastro'){
         const grupos=r.statusPresos||[];
         corpo.append(el('h3','Pedidos com status preso na Olist'));
         const contas=ponto.value==='Powerfull'?['Powerfull']:ponto.value==='Bsan'?['Bsan','Jowcase']:['Bsan','Jowcase','Powerfull'];
         for(const conta of contas){
           const g=grupos.find(v=>v.conta===conta);
           if(!g){corpo.append(el('p',conta+' · aguardando coleta'));continue;}
           const det=el('details');
           det.append(el('summary',g.conta+' · '+g.pedidos.length+(g.pedidos.length===1?' pedido':' pedidos')+' há mais de '+g.janelaDias+(g.janelaDias===1?' dia':' dias')));
           if(g.pedidos.length)det.append(tabela(['Pedido Olist','Pedido do marketplace','Criação','Situação na Olist'],
             g.pedidos.map(p=>[p.olist||'—',p.marketplace||'—',p.criacao.split('-').reverse().join('/'),p.situacao===1?'Faturado (1)':'Pronto para envio (7)'])));
           corpo.append(det);
         }
       }
       if(!r.itens.length){corpo.append(el('p','Nenhum item para esta seleção.'));return;}
       corpo.append(tabela(['Tipo','Ponto / conta','SKU ou ficha','Unidades em risco','Estado','Responsável',''],r.itens.map(i=>[
         i.tipo==='saldoNaoContado'?tipos[i.tipo]+' · P'+i.prioridade+' · '+format(i.vendidas30d)+' un. vendidas em 30 dias':tipos[i.tipo],i.ponto+' · '+i.conta,i.sku||(i.produto_id?'#'+i.produto_id:'Consolidado da conta'),format(i.unidades),i.aguardandoEnvio?.length?nomes[i.estado]+' · Aguardando confirmação de envio':nomes[i.estado],i.responsavel,button('Abrir',()=>detalhe(i.id))])));
       const ant=button('Anterior',()=>{inicio-=50;lista();}),prox=button('Próxima',()=>{inicio+=50;lista();});
       ant.disabled=!inicio;prox.disabled=inicio+50>=r.quantidade;corpo.append(ant,el('span',' Página '+(1+inicio/50)+' '),prox);
     }catch(e){if(ordem===seq)msg.textContent=e.message;}
   }
   async function detalhe(id){
     clearTimeout(timer);const ordem=++seq;escolha.hidden=true;filtros.hidden=true;corpo.replaceChildren(button('Voltar à fila',lista));msg.textContent='Consultando item…';
     try{
       const {item:i,historico}=await get({id});if(ordem!==seq)return;
       titulo.textContent=tipos[i.tipo];msg.textContent=[i.ponto,i.conta,i.sku||(i.produto_id?'Ficha '+i.produto_id:'Consolidado da conta')].join(' · ');
       corpo.append(el('p','Última ocorrência na coleta de '+new Date(i.visto_em).toLocaleString('pt-BR')),el('p',i.motivo),el('p',i.sugestao),el('p',format(i.unidades)+' un. em risco · '+nomes[i.estado]+' · '+(i.responsavel||'Sem responsável')));
       if(i.aguardandoEnvio?.length)corpo.append(el('p','Aguardando confirmação de envio · '+i.aguardandoEnvio.join('; ')));
       if(i.conferirFichaPedido?.length)corpo.append(el('p','Conferir a ficha ou variação do pedido · '+i.conferirFichaPedido.join('; ')));
       const ev=i.evidencia,labels={prioridade:'Prioridade de contagem',vendidas30d:'Unidades vendidas no ponto em 30 dias',saldoLido:'Saldo no levantamento',saldoBot:'Saldo do balanço do Bot SKU',fisico:'Físico no Geral',total:'Disponível no ponto',reservado:'Reservado',saldoFull:'Saldo Full ML',data:'Data da evidência',lancamento:'Lançamento',nota:'Nota fiscal',antes:'Saldo anterior',depois:'Saldo após a saída',estorno:'ID do estorno'};
       for(const [k,t] of Object.entries(labels))if(ev[k]!=null)corpo.append(el('p',t+' · '+ev[k]));
       corpo.append(button(i.sku?'Linha do tempo do SKU':'Lançamentos dos robôs',()=>auditoria({sku:i.sku})));
       if(ev.ultimaSaidaNegativa){
         const s=ev.ultimaSaidaNegativa;
         corpo.append(el('h3','Última saída de robô que negativou'),el('p',s.robo+' · '+s.data.slice(0,10).split('-').reverse().join('/')),
           button('Lançamento '+s.lancamento,()=>auditoria({id:s.auditoria})));
       }
       if(fila==='fisica' && podePedir() && !['descartado','resolvido'].includes(i.estado)){
         const params={sku:i.sku,conta:i.conta,ponto:i.ponto,item_id:i.id,contagem:historico.find(h=>h.acao==='contar')?.contagem_fisica};
         corpo.append(button('Contagem assistida',()=>window.bcContarEstoque(params)));
         if(i.tipo==='lancamentoSuspeito' && i.conta!=='Jowcase' && ev.lancamento)corpo.append(button('Propor estorno',()=>window.bcContarEstoque({...params,estorno:true})));
       }
       if(ev.auditoria)corpo.append(button('Ver lançamento e contestar',()=>auditoria({id:ev.auditoria})));
       if(ev.relacionado)corpo.append(button('Ver lançamento relacionado',()=>auditoria({id:ev.relacionado})));
       if(ev.vendas)corpo.append(el('h3','Vendas sem de-para · '+ev.vendas.length),
         tabela(['SKU vendido','Pedido marketplace','Unidades','Dia da venda'],ev.vendas.map(v=>[v.sku,v.marketplace,format(v.unidades),v.data])));
       if(ev.produtos)corpo.append(el('h3','Produtos da conta · '+ev.produtos.length),
         tabela(['ID Olist','SKU','Produto',i.tipo==='full'?'Saldo Full ML':'Físico no Geral'],ev.produtos.map(p=>[p.id,p.sku||'Sem SKU',p.produto||'—',format(p.saldo)])));
       if(ev.fichas)corpo.append(el('p','IDs Olist · '+ev.fichas.join(', ')));
       if(ev.pedidos)corpo.append(ev.pedidos.length?tabela(['Pedido Olist','Pedido marketplace','Canal','Situação na Olist','Unidades'],ev.pedidos.map(p=>[p.olist,p.marketplace,p.canal,({0:'Aberto',3:'Aprovado',4:'Preparando envio',7:'Pronto para envio',8:'Dados incompletos'})[p.situacao],format(p.unidades)])):el('p','Sem pedido vinculado na janela consultada.'));
       if(ev.variacoes)corpo.append(tabela(['SKU','Descrição','ID pai','Saldo'],ev.variacoes.map(f=>[f.sku,f.produto,f.pai,format(f.fisico)])));
       if(podeTratar()){
         const acao=select([['assumir','Assumir'],['contar','Registrar contagem física'],['observacao','Adicionar observação'],['estado','Mudar estado'],['descartar','Descartar com motivo']]);
         const cnt=el('input'),obs=el('textarea'),st=select(states.filter(([k])=>k!=='descartado'));cnt.type='number';cnt.min=0;cnt.step='any';obs.maxLength=1500;
         const l1=field('Contagem física (un.)',cnt),l2=field('Novo estado',st),l3=field('Observação ou motivo',obs);
         const ajustar=()=>{l1.hidden=acao.value!=='contar';l2.hidden=acao.value!=='estado';l3.hidden=acao.value==='assumir';};
         acao.onchange=ajustar;ajustar();
         const salvar=button('Registrar',async()=>{
           salvar.disabled=true;try{await request('/api/estoque/fila',{method:'POST',headers:{'Content-Type':'application/json'},
             body:JSON.stringify({id,versao:i.versao,acao:acao.value,obs:obs.value,estado:st.value,contagem:cnt.value===''?null:cnt.valueAsNumber})});
             if(ordem===seq)await detalhe(id);
           }catch(e){if(ordem===seq){msg.textContent=e.message;salvar.disabled=false;}}
         });
         const form=el('div');form.className='fila-filtros';form.append(field('Ação',acao),l1,l2,l3,salvar);corpo.append(form);
       }
       if(historico.length)corpo.append(el('h3','Histórico da tratativa'),tabela(['Quando','Quem','Ação','Estado','Contagem','Observação','Ficha Olist'],historico.map(h=>[new Date(h.quando).toLocaleString('pt-BR'),h.quem,nomes[h.acao],nomes[h.estado],format(h.contagem_fisica),h.obs,h.produto_id||'—'])));
     }catch(e){if(ordem===seq)msg.textContent=e.message;}
   }
   for(const s of [tipo,estado,ponto,arquivo])s.onchange=()=>{inicio=0;lista();};
   sku.oninput=()=>{clearTimeout(timer);inicio=0;timer=setTimeout(lista,180);};lista();
 });
 abrir.classList.add('bc-entry-toolbar');abrir.dataset.abrirFilaEstoque='1';host.prepend(abrir);
};
