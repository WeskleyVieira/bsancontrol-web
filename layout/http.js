'use strict';

const fs = require('node:fs');
const path = require('node:path');
const enabled = process.env.AUTH_REQUIRED === '1' && (process.env.BSAN_LAYOUT_STUDIO ?? '1') === '1';
const assets = new Map();
for (const file of [
  'boot.js', 'integral.js', 'integral.css', 'integral-products.js', 'integral-products.css',
  'integral-preferences.js', 'integral-charts.js', 'studio-catalogue.js', 'studio-composition.js',
  'studio-experience.js', 'studio-experience.css', 'studio-snapshot.js', 'studio.css', 'typography.css', 'inter-latin-wght-normal.woff2'
]) assets.set('/layout/' + file, () => path.join(__dirname, file));
assets.set('/layout/vendor/html-to-image.js', () => require.resolve('html-to-image/dist/html-to-image.js'));
assets.set('/layout/vendor/html2canvas.js', () => require.resolve('html2canvas/dist/html2canvas.min.js'));

// TRAVA DO 1º FRAME (07/12/2026): o layout novo só é montado depois que a sessão é validada (boot.js busca CSS, preferências e
// 5 scripts). Até lá o navegador pintava o painel clássico — o "layout antigo" que piscava a cada atualização da página.
// Com sessão salva, a capa "Carregando…" (#bc-dataload) fica forçada até o boot.js avisar que terminou. Ela se solta sozinha
// sem sessão (tela de login), na troca de senha obrigatória e, por segurança, depois de 20 s.
const GUARDA = '<style id="bc-layout-guarda">html[data-layout-pendente] #bc-dataload{display:flex!important}</style>'
  + '<script id="bc-layout-guarda-js">(function(){var d=document.documentElement,a="data-layout-pendente",t0=Date.now();'
  + 'function solta(){d.removeAttribute(a);}'
  + 'try{if(!localStorage.getItem("bc_token"))return;}catch(e){return;}d.setAttribute(a,"");'
  + 'var i=setInterval(function(){var u=null;try{u=JSON.parse(localStorage.getItem("bc_user")||"null");}catch(e){}'
  + 'var sem=true;try{sem=!localStorage.getItem("bc_token");}catch(e){}'
  + 'if(!d.hasAttribute(a)||sem||(u&&u.trocar)||Date.now()-t0>20000){clearInterval(i);solta();}},150);})();</script>';

function main(html) {
  html = html.replace(/<head(?:\s[^>]*)?>/i, m => m + GUARDA);
  const sheet = '<link rel="stylesheet" href="/layout/typography.css">';
  // O painel clássico já traz Inter do Google. No novo layout a origem é o próprio serviço.
  const googleInter = /<link\b[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Inter:[^"]*"[^>]*>/i;
  html = googleInter.test(html) ? html.replace(googleInter, sheet) : html.replace('</head>', sheet + '</head>');
  return html.replace('</head>', '<script defer src="/layout/boot.js"></script></head>');
}

function product(html) {
  const styles = ['typography.css', 'integral-products.css', 'studio.css', 'studio-experience.css'];
  const scripts = ['integral-preferences.js', 'studio-catalogue.js', 'studio-composition.js', 'integral-products.js'];
  const tags = styles.map(file => '<link rel="stylesheet" href="/layout/' + file + '">')
    .concat(scripts.map(file => '<script defer src="/layout/' + file + '"></script>'));
  return html.replace('</head>', tags.join('\n') + '\n</head>');
}

function serve(req, res, pathname) {
  const resolve = assets.get(pathname);
  if (!resolve) return false;
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return true;
  }
  const contentTypes = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };
  const file = resolve();
  fs.readFile(file, (err, bytes) => {
    if (err) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentTypes[path.extname(pathname)],
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache'
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  return true;
}

module.exports = { enabled, main, product, serve };
