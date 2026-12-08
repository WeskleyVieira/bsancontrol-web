/* Contagens, propostas e decisões dentro de Operação › Estoque. */
window.bcInstalarAjustes=function(host,request,podePedir){
  const el=(tag,txt)=>{const n=document.createElement(tag);if(txt!=null)n.textContent=txt;return n;};
  const botao=(texto,fn)=>{const b=el('button',texto);b.type='button';b.className='bc-u-button';b.onclick=fn;return b;};
  const campo=(texto,controle)=>{const l=el('label');l.className='bc-u-field';l.append(el('span',texto),controle);return l;};
  const enviar=(rota,b)=>request('/api/estoque/'+rota,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  function dialogo(titulo){
    const d=el('dialog'),cab=el('header'),msg=el('p');d.className='estoque-fila-dialog estoque-ajustes-dialog';d.setAttribute('aria-label',titulo);
    cab.append(el('h2',titulo),botao('Fechar',()=>d.close()));d.append(cab);msg.setAttribute('role','status');
    document.body.append(d);d.onclose=()=>d.remove();d.showModal();return {d,msg};
  }
  function contar(origem){
    const {d,msg}=dialogo(origem.estorno?'Propor estorno':'Contagem assistida do Geral');
    const form=el('form'),conta=el('select'),contagem=el('input'),motivo=el('textarea'),calcular=el('button',origem.estorno?'Conferir estorno':'Registrar contagem e conferir');
    const fixo=!!(origem.item_id||origem.revisar);
    for(const c of origem.ponto==='Powerfull'||origem.conta==='Powerfull'?['Powerfull']:['Bsan'])conta.add(new Option(c,c));
    if(Array.from(conta.options).some(o=>o.value===origem.conta))conta.value=origem.conta;
    conta.disabled=fixo; form.className='fila-filtros';
    contagem.type='number';contagem.min=0;contagem.step=1;contagem.required=!origem.estorno;
    if(origem.contagem!=null)contagem.value=origem.contagem;
    motivo.maxLength=500;motivo.value=origem.motivo||'';calcular.className='bc-u-button';
    form.append(campo('Ponto físico',conta));if(!origem.estorno)form.append(campo('Unidades contadas no Geral',contagem));
    const resultado=el('div');form.append(campo('Motivo da proposta',motivo),calcular);
    d.append(el('p',origem.sku));
    if(!origem.estorno)d.append(el('p','Conte tudo o que está no prédio, inclusive o que está separado para envio.'));
    d.append(form,resultado,msg);
    let versao=0;
    form.oninput=e=>{if(e.target===motivo)return;versao++;resultado.replaceChildren();msg.textContent='';};
    form.onsubmit=async e=>{
      e.preventDefault();if(calcular.disabled)return;calcular.disabled=true;const atual=++versao;resultado.replaceChildren();msg.textContent='';
      const b={sku:origem.sku,conta:conta.value,item_id:origem.item_id,estorno:origem.estorno,revisar:origem.revisar,contagem:origem.estorno?null:contagem.valueAsNumber};
      try{
        const r=await enviar('conferencias',b);if(atual!==versao)return;
        const assinado=(r.sentido==='S'?'−':'+')+r.quantidade;
        resultado.append(el('p',origem.estorno?'Estorno do lançamento '+r.original+' · '+assinado+' un.':
          'Contado '+r.contagem+' − '+r.comNotaNaoEnviados+' já faturados e ainda na prateleira = '+r.alvo+' un.'),
          el('p',r.saldo_jowcase==null?'Geral da '+r.conta+' · '+r.saldo_visto+' un.':'Bsan tem '+r.saldo_visto+' un. · Jowcase tem '+r.saldo_jowcase+' un. (o zelador transfere)'),
          el('p','Total no espelho de '+r.espelho_em.slice(0,10).split('-').reverse().join('/')+' · '+r.saldoPonto+' un. · Ajuste na '+r.conta+': '+r.alvo+' − ('+r.saldoPonto+') = '+assinado+' un.'));
        if(!r.quantidade||r.quantidade>r.limite){msg.textContent=r.quantidade?'Conferência registrada. O ajuste excede o limite de '+r.limite+' unidades.':'Contagem registrada. O total confere com o Geral.';return;}
        const propor=botao('Enviar à Direção',async()=>{
          if(!motivo.value.trim()){msg.textContent='Informe o motivo e confira o ajuste.';motivo.focus();return;}
          propor.disabled=true;try{const a=await enviar('ajustes',{...b,motivo:motivo.value,assinatura:r.assinatura,contagem_id:r.contagem_id});form.hidden=true;resultado.replaceChildren();
            msg.textContent='Proposta #'+a.id+' enviada à Direção.';}catch(e){msg.textContent=e.message;propor.disabled=false;}
        });resultado.append(propor);
      }catch(e){if(atual===versao)msg.textContent=e.message;}finally{calcular.disabled=false;}
    };
  }
  window.bcContarEstoque=contar;
  async function abrir(){
    const {d,msg}=dialogo('Ajustes de estoque'),lista=el('section');d.append(msg,lista);let inicio=0;
    async function ler(){
      try{
        const r=await request('/api/estoque/ajustes?inicio='+inicio);lista.replaceChildren();
        msg.textContent=r.itens.length?'':'Nenhuma proposta registrada.';
        for(const a of r.itens){
          const card=el('article');card.append(el('h3',a.sku+' · '+a.conta),el('p','#'+a.id+' · '+a.estado+' · '+a.pedido_por),
            el('p',(a.original?'Estorno de '+a.original:a.comNotaNaoEnviados==null?'Contagem pela regra anterior':'Contado '+a.contagem+' − '+a.comNotaNaoEnviados+' já faturados e ainda na prateleira = '+(a.contagem-a.comNotaNaoEnviados))+
            (a.saldo_jowcase==null?'':' · Jowcase tem '+a.saldo_jowcase+' un. (o zelador transfere)')+' · Geral da '+a.conta+' '+a.saldo_visto+' · '+(a.sentido==='E'?'Entrada':'Saída')+' de '+a.quantidade+' un.'),el('p',a.motivo));
          if(a.aprovado_por)card.append(el('p','Aprovação · '+a.aprovado_por));
          if(a.retorno)card.append(el('p',a.retorno));
          if(a.lancamento_olist)card.append(el('p','Lançamento '+a.lancamento_olist+' · saldo após '+(a.saldo_depois??'aguardando leitura')));
          if(a.estado==='proposto'){
            if(a.retorno && podePedir())card.append(botao('Revisar contagem',()=>contar({...a,revisar:a.id,estorno:!!a.original})));
            if(r.podeAprovar){
              const decidir=async(recusa,confirmacao)=>{
                try{const v=await enviar('ajustes/aprovar',{id:a.id,versao:a.versao,recusar:recusa,confirmacao});
                  if(v.exigeConfirmacao){aprovar.remove();card.append(el('p','Você solicitou este ajuste.'),botao('Confirmar minha própria aprovação',()=>decidir(false,v.confirmacao)));}
                  else await ler();
                }catch(e){msg.textContent=e.message;}
              };
              const aprovar=botao('Aprovar',()=>decidir(false));
              if(!a.retorno)card.append(aprovar);card.append(botao('Recusar',()=>decidir(true)));
            }
          }
          lista.append(card);
        }
        if(inicio)lista.append(botao('Anterior',()=>{inicio-=50;ler();}));
        if(r.mais)lista.append(botao('Próxima',()=>{inicio+=50;ler();}));
      }catch(e){msg.textContent=e.message;}
    }
    d.append(botao('Atualizar propostas',ler));await ler();
  }
  const btn=botao('Ajustes de estoque',abrir);btn.classList.add('bc-entry-toolbar');btn.dataset.abrirAjustesEstoque='1';host.prepend(btn);
};
