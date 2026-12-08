/* Trilha operacional, acessível pela Posição e pelos itens da fila. */
window.bcAbrirAuditoriaEstoque=function(request,podeTratar,selecao={}){
  const el=(tag,txt)=>{const n=document.createElement(tag);if(txt!=null)n.textContent=txt;return n;};
  const botao=(txt,fn)=>{const b=el('button',txt);b.type='button';b.className='bc-u-button';b.onclick=fn;return b;};
  const host=selecao.host,dlg=el(host?'section':'dialog'),titulo=el('h2'),cab=el('header'),form=el('form'),msg=el('p'),lista=el('section'),nav=el('footer');
  dlg.className='estoque-fila-dialog';dlg.setAttribute('aria-label','Lançamentos dos robôs');
  function fechar(){if(!host){dlg.close();return;}vez++;dlg.remove();host.classList.remove('estoque-em-auditoria');host.querySelector('[data-abrir-auditoria-estoque]')?.focus();}
  cab.append(titulo,botao(host?'Voltar à posição':'Fechar',fechar));form.className='fila-filtros';msg.setAttribute('role','status');
  function campo(nome,tag,tipo){
    const label=el('label'),campo=el(tag);label.className='bc-u-field';
    if(tipo)campo.type=tipo;label.append(el('span',nome),campo);form.append(label);return campo;
  }
  const sku=campo('SKU exato','input','search'),robo=campo('Robô','select'),conta=campo('Conta Olist','select');
  const de=campo('De','input','date'),ate=campo('Até','input','date');
  const aplicar=el('button','Filtrar');aplicar.className='bc-u-button';form.append(aplicar);
  sku.value=selecao.sku||'';let id=selecao.id||'',inicio=0,vez=0;
  function opcoes(select,opcoes,todos){
    const valor=select.value;select.replaceChildren(new Option(todos,''),...opcoes.map(x=>new Option(x,x)));select.value=valor;
  }
  function contestacao(l){
    const sub=el('dialog'),f=el('form'),label=el('label'),obs=el('textarea'),res=el('p'),enviar=el('button','Registrar contestação');
    sub.className='estoque-fila-dialog';sub.setAttribute('aria-label','Contestar lançamento');res.setAttribute('role','status');enviar.className='bc-u-button';
    obs.required=true;obs.maxLength=1500;label.className='bc-u-field';label.append(el('span','Motivo da contestação'),obs);
    f.append(label,enviar,botao('Cancelar',()=>sub.close()),res);sub.append(el('h2','Contestar lançamento'),el('p',[l.sku,l.robo,l.em.slice(0,10)].filter(Boolean).join(' · ')),f);
    f.onsubmit=async e=>{e.preventDefault();enviar.disabled=true;try{
      await request('/api/estoque/lancamentos/contestar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:l.id,obs:obs.value})});
      sub.close();msg.textContent='Contestação registrada na fila Estoque (físico).';
    }catch(err){res.textContent=err.message;enviar.disabled=false;}};
    document.body.append(sub);sub.onclose=()=>sub.remove();sub.showModal();obs.focus();
  }
  async function carregar(){
    const seq=++vez;titulo.textContent=sku.value.trim()?'Linha do tempo · '+sku.value.trim():'Lançamentos dos robôs';
    msg.textContent='Consultando lançamentos…';lista.replaceChildren();nav.replaceChildren();
    try{
      const q=new URLSearchParams({sku:sku.value,robo:robo.value,conta:conta.value,de:de.value,ate:ate.value,inicio,id});
      const r=await request('/api/estoque/lancamentos?'+q);if(seq!==vez)return;
      opcoes(robo,r.robos,'Todos os robôs');opcoes(conta,r.contas,'Todas as contas');
      msg.textContent=r.quantidade?r.quantidade+(r.quantidade===1?' registro':' registros')+' · mais recentes primeiro':'Nenhum registro para esta seleção.';
      if(!r.itens.length)return;
      const wrap=el('div'),t=el('table');wrap.className='fila-tabela';wrap.append(t);lista.append(wrap);
      const h=t.createTHead().insertRow(),tb=t.createTBody();
      for(const txt of ['Quando (Brasília)','Robô / conta','SKU','Movimento','Unidades','ID Olist','Referência / observação','Ações']){
        const th=el('th',txt);th.scope='col';h.append(th);
      }
      for(const l of r.itens){
        const tr=tb.insertRow(),quando=l.em.slice(0,10).split('-').reverse().join('/')+(l.em.length>10?' '+l.em.slice(11,19):'');
        const abrirSku=botao(l.sku,()=>{sku.value=l.sku;id='';inicio=0;carregar();});
        for(const v of [quando,l.robo+' · '+l.conta_olist,l.sku?abrirSku:'—',({E:'Entrada',S:'Saída',B:'Balanço'})[l.sentido]||'Alerta',
          l.quantidade??'—',l.lancamento_olist||'—',[l.referencia,l.obs,l.saldo_apos_saida<0?'Saída deixou o Geral com '+l.saldo_apos_saida+' un.':''].filter(Boolean).join(' · ')||'—'])tr.insertCell().append(v instanceof Node?v:String(v));
        const acoes=tr.insertCell();if(l.link){const link=el('a','Abrir na Olist');link.href=l.link;link.target='_blank';link.rel='noopener noreferrer';acoes.append(link,' ');}
        if(podeTratar())acoes.append(botao('Contestar',()=>contestacao(l)));
      }
      const ant=botao('Anterior',()=>{inicio-=50;carregar();}),prox=botao('Próxima',()=>{inicio+=50;carregar();});
      ant.disabled=!inicio;prox.disabled=inicio+50>=r.quantidade;nav.append(ant,el('span',' Página '+(inicio/50+1)+' '),prox);
    }catch(e){if(seq===vez)msg.textContent=e.message;}
  }
  form.onsubmit=e=>{e.preventDefault();inicio=0;id='';carregar();};
  dlg.append(cab,form,msg,lista,nav);
  if(host){
    dlg.classList.add('estoque-auditoria-inline','review-ui');dlg.setAttribute('role','region');host.append(dlg);
    host.classList.add('estoque-em-auditoria');cab.querySelector('button').focus();
  }else{document.body.append(dlg);dlg.onclose=()=>{vez++;dlg.remove();};dlg.showModal();}
  carregar();
};
