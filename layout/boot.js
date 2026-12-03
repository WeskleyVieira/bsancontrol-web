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
  let envio = 0, pendente = null;
  function enviar(texto, agora) {
    pendente = texto; clearTimeout(envio);
    const manda = () => {
      const corpo = pendente; pendente = null;
      if (corpo === null || typeof authFetch !== 'function') return;
      authFetch('/api/preferencias', { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ json: corpo }) }).catch(() => {});
    };
    if (agora) manda(); else envio = setTimeout(manda, 800);
  }
  window.addEventListener('pagehide', () => { if (pendente !== null) enviar(pendente, true); });
  async function sincronizar(chave) {
    if (typeof authFetch !== 'function') return;
    const parar = new AbortController(), limite = setTimeout(() => parar.abort(), 2500);
    try {
      const r = await authFetch('/api/preferencias', { cache: 'no-store', signal: parar.signal });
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
        if (k === chave) { try { const o = JSON.parse(v); o.salvoEm = Date.now(); texto = JSON.stringify(o); } catch { } }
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
    activate().catch(error => console.error('Falha ao iniciar o novo layout.', error));
  });
})();
