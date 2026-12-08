/* Operação › Estoque · Posição. O servidor entrega apenas unidades e identificadores. */
window.bcMontarPosicao = function(host,request,podeTratar,podePedir=()=>false) {
  const make=(tag,text)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;return el;};
  function botao(nome,click){const b=make('button',nome);b.type='button';b.className='bc-u-button';b.onclick=click;return b;}
  const filtros=make('div');filtros.className='estoque-filtros';
  function campo(nome,lista) {
    const l=make('label'),e=make(lista?'select':'input');l.className='bc-u-field';
    l.append(make('span',nome),e);filtros.append(l);
    if(lista)for(const [v,t] of lista)e.add(new Option(t,v));
    return e;
  }
  const ponto=campo('Ponto',[['','Todos os pontos'],['Bsan','Bsan'],['Powerfull','Powerfull']]);
  const conta=campo('Conta',[['','Todas as contas']]), prefixo=campo('Família ou prefixo do SKU');
  const situacao=campo('Situação',[['','Todas as situações'],...['Negativo','Zerado','Ruptura sem reposição','Baixo','Parado','Regular','Sem leitura','Anúncio sem ficha na Olist'].map(s=>[s,s])]);
  const flag=make('input');flag.type='checkbox';const label=make('label');label.append(flag,' Só com anúncio ativo');filtros.append(label);
  const resumo=make('p'),lista=make('div'),detalhe=make('section'),paginas=make('div');
  resumo.setAttribute('role','status');lista.style.overflowX='auto';paginas.className='estoque-paginas';detalhe.className='estoque-detalhe';detalhe.tabIndex=-1;
  host.append(make('h2','Posição de estoque'),filtros,resumo,lista,paginas,detalhe);
  let inicio=0,ordem=0,selecao=0,timer;
  const fmt=v=>v==null?'—':Number(v).toLocaleString('pt-BR');
  const servico=(rota,q,opts)=>request('/api/estoque/'+rota+'?'+new URLSearchParams(q),opts);
  function tabela(colunas,linhas) {
    const tab=make('table'),th=tab.createTHead().insertRow(),tb=tab.createTBody();
    for(const c of colunas){const cell=make('th',c);cell.scope='col';th.append(cell);}
    for(const linha of linhas){const tr=tb.insertRow();for(const v of linha){const td=tr.insertCell();td.append(v instanceof Node?v:String(v));}}
    return tab;
  }
  function canaisFull(saldos) {
    if(saldos.every(v=>v==null))return '—';
    const bloco=make('details');bloco.append(make('summary','Por canal'));
    ['ML','Shopee','Shein','Amazon','Magalu'].forEach((c,i)=>bloco.append(make('div',c+' · '+fmt(saldos[i]))));
    return bloco;
  }
  async function abrir(p,sku) {
    const seq=++selecao,q={ponto:p,sku};
    detalhe.replaceChildren(make('p','Consultando SKU…'));
    detalhe.focus();
    try{
      const dados=await servico('posicao',q);if(seq!==selecao)return;
      const r=dados.itens[0];if(!r){detalhe.textContent='SKU não encontrado.';return;}
      const fechar=botao('Fechar detalhe',()=>{++selecao;detalhe.replaceChildren();});
      detalhe.replaceChildren(make('h3',r.sku+' · '+r.ponto),fechar,make('h4','Saldo disponível no Full'));
      if(r.motivo)detalhe.insertBefore(make('p',r.motivo),detalhe.lastChild);
      detalhe.append(tabela(['Mercado Livre','Shopee','Shein','Amazon','Magalu'],[r.full.map(fmt)]));
      detalhe.append(make('h4','Kits que usam esta peça'),r.kits.length?tabela(['Kit','Conta','Peças por kit'],r.kits.map(k=>[k.sku,k.conta,fmt(k.unidades)])):make('p','Nenhuma composição informada.'));
      detalhe.append(make('h4','Anúncios por canal'),r.anuncios.length?tabela(['Conta','Canal','Anúncio','Situação'],r.anuncios.map(a=>[a.conta,a.canal,a.id,a.situacao])):make('p','Nenhum anúncio informado.'));
      const resposta=make('div');resposta.setAttribute('role','status');
      const vivo=botao('Conferir saldo agora',async()=>{
        vivo.disabled=true;resposta.textContent='Consultando a Olist…';
        try{const d=await servico('saldo',q);resposta.replaceChildren(tabela(['Conta','Geral','Disponível','Reservado'],d.itens.map(l=>[l.conta,fmt(l.geral),fmt(l.disponivel),fmt(l.reservado)])));}
        catch(e){resposta.textContent=e.message;}finally{vivo.disabled=false;}
      });
      detalhe.append(vivo,botao('Linha do tempo do SKU',()=>window.bcAbrirAuditoriaEstoque(request,podeTratar,{sku:r.sku})),resposta);
      if(podePedir())detalhe.append(botao('Contagem assistida',()=>window.bcContarEstoque({ponto:p,conta:p,sku:r.sku})));
      if(r.semReposicao)detalhe.append(make('p','Sem reposição no momento · '+r.semReposicao.quem+' · '+new Date(r.semReposicao.quando).toLocaleString('pt-BR')));
      if(r.historicoReposicao?.length){
        const historico=make('details');historico.append(make('summary','Histórico de reposição'),tabela(['Ação','Responsável','Data e hora'],
          r.historicoReposicao.map(h=>[h.ativo?'Marcou sem reposição':'Retomou a reposição',h.quem,new Date(h.quando).toLocaleString('pt-BR')])));
        detalhe.append(historico);
      }
      if(podeTratar()){
        const marca=botao(r.semReposicao?'Retomar reposição':'Marcar sem reposição no momento',async()=>{
          marca.disabled=true;try{await servico('reposicao',q,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({ativo:!r.semReposicao})});
            if(seq!==selecao)return;await carregar(false);if(seq===selecao)await abrir(p,sku);
          }catch(e){resposta.textContent=e.message;}finally{marca.disabled=false;}
        });detalhe.append(marca);
      }
    }catch(e){if(seq===selecao)detalhe.textContent=e.message;}
  }
  async function carregar(fechar=true){
    const seq=++ordem;
    if(fechar){++selecao;detalhe.replaceChildren();}
    resumo.textContent='Consultando posição…';
    try{
      const d=await servico('posicao',{ponto:ponto.value,conta:conta.value,prefixo:prefixo.value.trim(),situacao:situacao.value,ativos:flag.checked?'1':'',inicio});
      if(seq!==ordem)return;
      const antes=conta.value;conta.replaceChildren(new Option('Todas as contas',''),...d.contas.map(c=>new Option(c,c)));conta.value=antes;
      resumo.textContent=d.quantidade+' posições'+(d.dia?' · Posição sincronizada em '+d.dia.split('-').reverse().join('/'):'')+' · — indica leitura indisponível.'+(d.parcial?' Detalhes por SKU aguardam a sincronização operacional.':'');
      lista.replaceChildren(d.itens.length?tabela(['SKU','Ponto','Produto','Geral do ponto','Jowcase Geral','Total publicado','Reservado','Full (un.)','Vendas em 7 / 30 / 90 dias (un.)','Cobertura (dias)','Situação'],d.itens.map(r=>[
        botao(r.sku,()=>abrir(r.ponto,r.sku)),r.ponto,r.produto,fmt(r.geral),fmt(r.jowGeral),fmt(r.total),fmt(r.reservado),canaisFull(r.full),[r.un7,r.un30,r.un90].map(fmt).join(' / '),fmt(r.cobertura),r.situacao])):make('p','Nenhum SKU para esta seleção.'));
      paginas.replaceChildren();
      if(d.quantidade>50 || inicio){const ant=botao('Anterior',()=>{inicio=Math.max(0,inicio-50);carregar();}),prox=botao('Próxima',()=>{inicio+=50;carregar();});ant.disabled=!inicio;prox.disabled=inicio+50>=d.quantidade;paginas.append(ant,make('span',' Página '+(1+inicio/50)+' '),prox);}
    }catch(e){if(seq===ordem){resumo.textContent=e.message;lista.replaceChildren(botao('Tentar novamente',()=>carregar()));paginas.replaceChildren();}}
  }
  for(const e of [ponto,conta,situacao,flag])e.onchange=()=>{if(e===ponto)conta.value='';inicio=0;carregar();};
  prefixo.oninput=()=>{clearTimeout(timer);++ordem;timer=setTimeout(()=>{inicio=0;carregar();},220);};
  carregar();
};
