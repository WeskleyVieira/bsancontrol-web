/* O painel emite este evento após validar a sessão e aplicar o catálogo de acessos. */
(() => {
  function load(file) {
    const url = '/layout/' + file;
    return new Promise((resolve, reject) => {
      const style = file.endsWith('.css');
      const element = document.createElement(style ? 'link' : 'script');
      element.onload = resolve;
      element.onerror = () => reject(new Error('Falha ao carregar ' + file));
      if (style) {
        element.rel = 'stylesheet';
        element.href = url;
      } else {
        element.src = url;
      }
      document.head.append(element);
    });
  }

  // PREFERÊNCIAS NO SERVIDOR (03/12/2026, fase 1-B): antes ficavam só no localStorage deste navegador. Agora a cópia do
  // servidor (/api/preferencias) é lida antes de montar o layout e vale a mais recente (carimbo salvoEm); cada alteração
  // continua gravada na hora aqui e vai ao servidor logo depois. Sem servidor (arquivo local, rede fora) segue como antes.
  const carimbo = texto => { try { return +JSON.parse(texto).salvoEm || 0; } catch { return 0; } };
  // Um envio por vez (03/12/2026): vários PUTs simultâneos chegavam fora de ordem e um antigo podia ficar por último no servidor.
  // O que mudar durante um envio sai logo que ele termina (só a versão mais nova). Ao fechar a página, sai na hora.
  let envio = 0, pendente = null, emVoo = false;
  function manda(saindo) {
    if (pendente === null || typeof authFetch !== 'function') return;
    if (emVoo && !saindo) return;   // o envio em andamento manda o pendente quando terminar
    const corpo = pendente; pendente = null; emVoo = true;
    const corpoHttp = JSON.stringify({ json: corpo });
    authFetch('/api/preferencias', { method: 'PUT', keepalive: corpoHttp.length < 60000, headers: { 'Content-Type': 'application/json' }, body: corpoHttp })
      .catch(() => {}).finally(() => { emVoo = false; if (pendente !== null) manda(false); });
  }
  function enviar(texto, agora) {
    pendente = texto; clearTimeout(envio);
    if (agora) manda(true); else envio = setTimeout(() => manda(false), 800);
  }
  window.addEventListener('pagehide', () => { if (pendente !== null) enviar(pendente, true); });
  async function sincronizar(chave) {
    if (typeof authFetch !== 'function') return;
    const parar = new AbortController(), limite = setTimeout(() => parar.abort(), 2500);
    try {
      let r = await authFetch('/api/preferencias', { cache: 'no-store', signal: parar.signal });
      if (r.status >= 500) r = await authFetch('/api/preferencias', { cache: 'no-store', signal: parar.signal });   // 2ª chance (03/12)
      if (!r.ok) return;
      const srv = await r.json(), local = localStorage.getItem(chave);
      if (srv.json && carimbo(srv.json) > carimbo(local)) localStorage.setItem(chave, srv.json);
      else if (local && (!srv.json || carimbo(local) > carimbo(srv.json))) enviar(local, true);   // 1ª vez: leva a personalização que já existe aqui
    } catch { } finally { clearTimeout(limite); }
  }
  function armazenamento(chave) {
    return {
      getItem: k => localStorage.getItem(k),
      setItem(k, v) {
        let texto = v;
        // carimbo sempre ACIMA do último salvo (03/12/2026): um aparelho com relógio adiantado não trava as gravações dos outros
        if (k === chave) { try { const o = JSON.parse(v); o.salvoEm = Math.max(Date.now(), carimbo(localStorage.getItem(k)) + 1); texto = JSON.stringify(o); } catch { } }
        localStorage.setItem(k, texto);
        if (k === chave) enviar(texto);
      }
    };
  }

  async function activate() {
    const identity = String(BCAUTH.user.id);
    await Promise.all([
      load('integral-preferences.js'), load('studio-catalogue.js'),
      load('integral.css'), load('studio.css'), load('studio-experience.css'),
      sincronizar('preferences:v2:' + identity)
    ]);
    if (!BCAUTH.user || String(BCAUTH.user.id) !== identity) return;
    const preferences = BCReviewPreferences.create(armazenamento('preferences:v2:' + identity), identity);
    window.BCReviewPreferenceStore = preferences;
    document.documentElement.dataset.reviewTheme = preferences.theme;
    document.documentElement.dataset.reviewBrand = preferences.brand;
    for (const script of ['integral-charts.js', 'studio-composition.js', 'integral.js', 'studio-snapshot.js', 'studio-experience.js']) {
      await load(script);
    }
  }

  let identity;
  window.addEventListener('bc-sessao-validada', () => {
    const current = String(BCAUTH.user.id);
    if (identity === current) return;
    if (identity !== undefined) {
      location.reload();
      return;
    }
    identity = current;
    // A capa fica até o layout novo terminar (trava do 1º frame em layout/http.js); vale também logo após o login.
    const raiz = document.documentElement;
    raiz.setAttribute('data-layout-pendente', '');
    activate().catch(error => console.error('Falha ao iniciar o novo layout.', error))
      .finally(() => raiz.removeAttribute('data-layout-pendente'));
  });
})();
