/* Operação › Full. A API aplica a carteira antes de entregar as linhas. */
window.bcMontarFullLogistica=function(host,request) {
  function el(tag,texto) {
    const n=document.createElement(tag);
    if(texto!=null) n.textContent=texto;
    return n;
  }
  function botao(nome,acao) {
    const b=el('button',nome);
    b.type='button';b.className='bc-u-button';b.onclick=acao;
    return b;
  }
  function select(rotulo) {
    const label=el('label'),s=el('select');
    label.className='bc-u-field';label.append(el('span',rotulo),s);filtros.append(label);
    return s;
  }
  function opcoes(s,pares) {
    const antes=s.value;
    s.replaceChildren(...pares.map(([v,t])=>new Option(t,v)));
    if(pares.some(([v])=>v===antes)) s.value=antes;
  }
  function tabela(colunas,linhas) {
    const div=el('div'),t=el('table'),h=t.createTHead().insertRow(),body=t.createTBody();
    div.className='full-log-tabela';
    for(const col of colunas){const th=el('th',col);th.scope='col';h.append(th);}
    for(const linha of linhas){
      const tr=body.insertRow();
      for(const v of linha){const td=tr.insertCell();if(v instanceof Node)td.append(v);else td.textContent=v??'—';}
    }
    div.append(t);return div;
  }
  function selo(texto,tom){
    const s=el('span',texto);s.className='full-log-selo';s.dataset.tom=tom;return s;
  }
  const diaCurto=dia=>dia?.slice(5,10).split('-').reverse().join('/');
  function identificacaoEnvio(e){
    const div=el('div');
    div.append(el('strong',e.conciliado?e.enviosReais.join(' + '):e.envio));
    if(e.provisorio)div.append(el('br'),selo(e.conciliado?e.situacao:'Provisório · pendente do envio real','pendente'));
    if(e.conciliado){
      const detalhes=el('details');
      detalhes.append(el('summary','Conciliação'),el('p','Provisório '+e.envio+' · envios reais '+e.enviosReais.join(', ')));
      if(e.divergencias.length)detalhes.append(tabela(['SKU da peça','Provisório','Real','Ajuste (un.)','Observação do registro'],
        e.divergencias.map(d=>[d.sku,d.provisorio,d.real,d.ajuste,d.ajusteTexto])));
      div.append(detalhes);
    }
    if(e.manual || e.pecaLegada)div.append(el('br'),el('small',e.manual?'Peça da Olist (baixa manual)':'Peça da Olist (carga anterior)'));
    return div;
  }
  function sugestao(l){
    const dia=diaCurto(l.diaSugestao);
    if(l.estadoReferencia==='semReferencia')return dia?'Sem referência (última relação em '+dia+')':'Sem referência';
    if(l.estadoReferencia==='fora')return 'Fora da relação de '+dia;
    return l.sugerido==null?(dia?'Sem quantidade na relação de '+dia:'—'):l.sugerido+' · sugestão de '+dia;
  }
  const painel=el('div');painel.className='full-logistica';
  const ajuda=el('details');ajuda.append(el('summary','Como funciona'),
    el('p','O gestor cria o envio no Seller Center com a quantidade da relação do dia. O estoque separa e confere. A baixa tira as peças do Geral da Olist. No Full, elas passam pelo recebimento até ficarem aptas.'),
    el('p','Envie quantidades pares. Produtos novos testam com 2 unidades. Anúncios com experiência ruim ficam fora do envio. O ponto divide o saldo entre as contas depois de reservar 15 dias da venda sem Full mais 7 dias da venda fora do Full.'));
  const abas=el('div'),filtros=el('div'),resultado=el('section');
  abas.className='full-log-abas';filtros.className='full-log-filtros';
  const ponto=select('Ponto físico'),conta=select('Conta e marketplace'),busca=el('input'),label=el('label');
  busca.type='search';label.className='bc-u-field';label.append(el('span','SKU ou produto'),busca);filtros.append(label);
  const nomes=['O que enviar','Produto compartilhado','Enviado × sugerido'];
  let dados,aba=0,pagina=0,ordem=0,carregado=false;
  const botoes=nomes.map((nome,i)=>botao(nome,()=>{aba=i;pagina=0;desenhar();}));
  abas.append(...botoes);painel.append(ajuda,abas,filtros,resultado);host.append(painel);
  const mostrarConta=id=>id.replace('|',' · ');
  function desenhar(){
    if(!dados)return;
    resultado.replaceChildren();botoes.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===aba)));
    const procura=busca.value.trim().toLocaleUpperCase('pt-BR');
    const corresponde=(...palavras)=>!procura||palavras.join(' ').toLocaleUpperCase('pt-BR').includes(procura);
    const nestaConta=id=>!conta.value||id===conta.value;
    let colunas,linhas=[];
    if(aba===0){
      if(dados.dia)resultado.append(el('p','Relação do galpão de '+dados.dia.split('-').reverse().join('/')));
      colunas=['Conta','MLB / anúncio','Código ML','SKU','Produto','Qtd. a enviar','Prioridade','Aptas','A caminho','Em processamento'];
      for(const c of dados.contas.filter(c=>nestaConta(c.id)))for(const l of c.linhas)
        if(!l.corte && l.aloc.regra>0 && corresponde(l.sku,l.prod,l.mlb,l.inv))
          linhas.push([mostrarConta(c.id),l.mlb,l.inv,l.sku,l.prod,l.aloc.regra,l.classe,l.aptas,l.cam,l.proc]);
    }else if(aba===1){
      colunas=['Ponto','SKU','Geral Olist','Reserva do galpão','Saldo para rateio','Conta','Recebe','Precisava'];
      for(const g of dados.compartilhados)if(corresponde(g.sku) && g.contas.some(c=>nestaConta(c.conta)))
        for(const c of g.contas) linhas.push([g.ponto,g.sku,g.olist,g.legado?g.reserva+' (10% · rodada antiga)':g.reserva,c.olistAloc,mostrarConta(c.conta),c.recebe,c.pedia]);
    }else{
      const detalhe=el('details'),sinais=dados.desequilibrios.filter(g=>corresponde(g.sku) && [...g.acima,...g.abaixo].some(c=>nestaConta(c.conta)));
      detalhe.append(el('summary','Divisão entre contas · '+sinais.length+' alertas'));
      detalhe.ontoggle=()=>{if(!detalhe.open||detalhe.children.length>1)return;
        detalhe.append(el('p','Unidades registradas no mesmo dia e ponto em relação à parte de cada conta.'),
          tabela(['Dia','Ponto','SKU','Conta','Gestor','Registrado','Sugerido','Situação'],sinais.flatMap(g=>
            [['Acima',g.acima],['Abaixo',g.abaixo]].flatMap(([estado,partes])=>partes.map(c=>[g.data,g.ponto,g.sku,mostrarConta(c.conta),c.gestor,c.qtd,c.sugerido,estado])))));
      };resultado.append(detalhe);
      colunas=['Envio','Dia','Conta','Marketplace','Gestor','SKU','Enviado','Sugerido','Leitura da relação'];
      for(const e of dados.envios){
        if(!nestaConta(e.conta+'|'+e.marketplace))continue;
        for(const l of e.itens.length?e.itens:[{}]){
          if(!corresponde(l.sku,l.inv,e.envio,...e.enviosReais,...e.divergencias.map(d=>d.sku)))continue;
          const nota=el('div');
          if(!l.sku && !l.inv)nota.append('Sem itens registrados');
          else if(l.estadoReferencia==='pendencia'){
            nota.append(el('div',l.motivo?'Enviado com pendência: '+l.motivo:'Enviado com pendência'));
            if(l.semSaldoOlist)nota.append(selo('Olist dizia sem saldo e o galpão enviou · '+l.qtd+' un.','pendente'));
          }else{
            if(l.sugerido===0)nota.append('Enviado sem sugestão');
            else if(l.sugerido!=null && !l.excesso)nota.append('Comparado');
            if(l.motivo)nota.append(el('div',l.motivo));
            if(l.excesso)nota.append(selo('Acima da sugestão','excesso'));
          }
          linhas.push([identificacaoEnvio(e),e.data,e.conta||'Conta não identificada',e.marketplace||'Não identificado',e.gestor||'—',l.sku||(l.inv?'Código ML '+l.inv:'—'),l.qtd,sugestao(l),nota]);
        }
      }
    }
    if(!linhas.length){resultado.append(el('p','Nenhum registro para esta seleção.'));return;}
    const tamanho=40;
    resultado.append(tabela(colunas,linhas.slice(pagina*tamanho,(pagina+1)*tamanho)));
    if(linhas.length>tamanho){
      const rodape=el('div'),ant=botao('Anterior',()=>{pagina--;desenhar();}),prox=botao('Próxima',()=>{pagina++;desenhar();});
      rodape.className='full-log-abas';ant.disabled=pagina===0;prox.disabled=(pagina+1)*tamanho>=linhas.length;
      rodape.append(ant,el('span','Página '+(pagina+1)+' de '+Math.ceil(linhas.length/tamanho)),prox);resultado.append(rodape);
    }
  }
  async function carregar() {
    const seq=++ordem;dados=null;resultado.replaceChildren(el('p','Consultando logística do Full…'));
    try {
      const d=await request('/api/estoque/full?ponto='+encodeURIComponent(ponto.value));if(seq!==ordem)return;
      dados=d;opcoes(ponto,[...(!d.carteira?[['','Todos os pontos']]:[]),...d.pontos.map(p=>[p,p])]);
      opcoes(conta,[['','Todas as contas'],...d.contas.map(c=>[c.id,mostrarConta(c.id)]),
        ...(d.envios.some(e=>!e.conta)?[...new Set(d.envios.filter(e=>!e.conta).map(e=>e.marketplace))].map(m=>['|'+m,'Conta não identificada · '+m]):[])]);
      pagina=0;desenhar();
    }catch{if(seq===ordem)resultado.replaceChildren(el('p','Não foi possível consultar a logística do Full.'),botao('Tentar novamente',carregar));}
  }
  conta.onchange=busca.oninput=()=>{pagina=0;desenhar();};ponto.onchange=()=>{conta.value='';carregar();};
  function abrir(){
    const visivel=host.classList.contains('on');
    if(visivel && !carregado)carregar();
    carregado=visivel;
  }
  new MutationObserver(abrir).observe(host,{attributes:true,attributeFilter:['class']});abrir();
};
