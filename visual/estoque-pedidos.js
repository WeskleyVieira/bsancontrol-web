/* Operação › Pedidos. A consulta traz apenas quantidades e identificadores operacionais. */
window.bcMontarPedidos=function(host,request){
  const el=(tag,texto)=>{const n=document.createElement(tag);if(texto!=null)n.textContent=texto;return n;};
  const painel=el('div'),filtros=el('div'),rotulo=el('label'),conta=el('select'),resultado=el('div');
  conta.setAttribute('aria-label','Conta');
  painel.className='full-logistica';filtros.className='full-log-filtros';rotulo.className='bc-u-field';
  rotulo.append(el('span','Conta'),conta);filtros.append(rotulo);painel.append(filtros,resultado);host.append(painel);
  let dados,visivel=false,versao=0;
  const data=d=>d?d.slice(0,10).split('-').reverse().join('/'):'—';
  function bloco(titulo,colunas,linhas,vazio){
    const sec=el('section'),t=el('table'),cab=t.createTHead().insertRow(),corpo=t.createTBody(),div=el('div');
    sec.append(el('h3',titulo));resultado.append(sec);
    if(titulo==='Volume de hoje e ontem')sec.append(el('p','Vendas finalizadas pela data da venda, em Brasília. Cada pedido identificado conta uma vez por conta e forma de entrega.'));
    if(titulo==='Devoluções a triar')sec.append(el('p','A planilha registra a chegada. As claims abertas indicam possível retorno. As notas dos últimos 30 dias aguardam confirmação do galpão.'));
    if(!linhas.length){sec.append(el('p',vazio));return;}
    div.className='full-log-tabela';
    for(const c of colunas){const th=el('th',c);th.scope='col';cab.append(th);}
    let exibidas=0;const mais=el('button');mais.type='button';mais.className='bc-u-button';
    function mostrar(){
      const ate=Math.min(exibidas+40,linhas.length);
      for(const vals of linhas.slice(exibidas,ate)){
        const tr=corpo.insertRow();for(const v of vals){const td=tr.insertCell();if(v instanceof Node)td.append(v);else td.textContent=v==null||v===''?'—':v;}
      }
      exibidas=ate;mais.hidden=ate===linhas.length;mais.textContent='Mostrar mais ('+(linhas.length-ate)+')';
    }
    mais.onclick=mostrar;mostrar();div.append(t);sec.append(div,mais);
  }
  const filtrar=r=>!conta.value || r.conta===conta.value;
  function render(){
    if(!dados)return;
    resultado.replaceChildren();
    if(dados.leitura)resultado.append(el('p','Fila atualizada em '+new Date(dados.leitura).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo'})));
    bloco('Pedidos com risco',['Conta','Canal','Nº Olist','Nº marketplace','SKU','Peça do kit','Unidades','Motivo','Prazo de envio','Ação sugerida'],
      dados.riscos.filter(filtrar).map(r=>[r.conta,r.canal,r.olist,r.pedido,r.sku,r.peca,r.unidades,r.motivo,data(r.prazo),r.acao]),
      dados.leitura?'Nenhum pedido com risco identificado nesta leitura.':'Aguardando a primeira leitura da fila de pedidos.');
    bloco('Volume de hoje e ontem',['Dia','Conta','Canal','Forma de entrega','Pedidos','Unidades'],
      dados.volume.filter(filtrar).map(r=>[(r.dia===dados.hoje?'Hoje · ':'Ontem · ')+data(r.dia),r.conta,r.canal,r.forma,r.pedidos,r.unidades]),
      'Nenhum volume registrado em '+data(dados.ontem)+' e '+data(dados.hoje)+' para esta seleção.');
    function situacao(r){
      if(!r.notaOperacao)return r.situacao;
      const celula=el('div',r.situacao);
      celula.append(el('br'),el('small',r.notaOperacao));
      return celula;
    }
    bloco('Devoluções a triar',['Conta','Canal','Pedido','SKU','Unidades','Situação','Origem'],
      dados.devolucoes.filter(filtrar).map(r=>[r.conta,r.canal,r.pedido,r.sku,r.unidades,situacao(r),r.origem]),
      dados.triagemDisponivel?'Nenhuma devolução aguardando chegada ou triagem nesta leitura.':'Fonte de triagem indisponível nesta leitura.');
    if(dados.linhasSemOperacao!=null){
      const n=dados.linhasSemOperacao;
      resultado.append(el('small',n+(n===1?' linha sem operação na planilha':' linhas sem operação na planilha')));
    }
  }
  async function carregar(){
    const atual=++versao;
    resultado.replaceChildren(el('p','Consultando pedidos…'));
    try{
      const proximo=await request('/api/estoque/pedidos');if(atual!==versao)return;
      dados=proximo;const anterior=conta.value;
      const contas=[...new Set([...dados.riscos,...dados.volume,...dados.devolucoes].map(r=>r.conta).filter(Boolean))].sort();
      conta.replaceChildren(new Option('Todas as contas',''),...contas.map(c=>new Option(c,c)));
      if(contas.includes(anterior))conta.value=anterior;render();
    }catch{
      if(atual!==versao)return;
      dados=null;const retry=el('button','Tentar novamente');retry.type='button';retry.onclick=carregar;
      resultado.replaceChildren(el('p','Não foi possível consultar os pedidos.'),retry);
    }
  }
  conta.onchange=render;
  function abrir(){const ativa=host.classList.contains('on');if(ativa && !visivel)carregar();visivel=ativa;}
  new MutationObserver(abrir).observe(host,{attributes:true,attributeFilter:['class']});abrir();
};
