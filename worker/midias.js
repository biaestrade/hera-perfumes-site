/*
 * Mídias para os representantes
 *
 * - A Hera sobe fotos, vídeos e PDFs em /admin/midias (senha do painel) e escolhe: todos os representantes ou um só.
 * - O representante vê e baixa na Área do Representante, depois de entrar.
 * - Os arquivos ficam num bucket R2 privado. O endereço de cada um é assinado e vence em até 24 horas:
 *   sem entrar na área (ou depois que a Hera exclui a mídia) o link não funciona.
 * - Vídeo grande sobe em partes de 20 MB (o Cloudflare gratuito aceita até 100 MB por envio).
 */
import { molduraAdmin } from './representantes.js';

const PARTE = 20 * 1024 * 1024;
// sugestões que aparecem no painel; a Hera pode digitar qualquer outra também
const TAGS_SUGERIDAS = ['Post', 'Story', 'Institucional', 'Campanha', 'Perfumes'];

const MAXIMO = 500 * 1024 * 1024;
const MINIATURA_MAX = 600 * 1024;
const MEIO_DIA = 12 * 3600e3;
// só estes formatos (nada que o navegador execute, como html ou svg)
const TIPOS = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf',
};

/* ------------------------------------------------------- endereço assinado */

async function chaveAssinatura(env) {
  const ler = () => env.DB.prepare("SELECT valor FROM ajustes WHERE nome = 'midias_chave'").first();
  let r = await ler();
  if (!r) {
    const nova = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare("INSERT OR IGNORE INTO ajustes (nome, valor, em) VALUES ('midias_chave', ?1, ?2)").bind(nova, new Date().toISOString()).run();
    r = await ler();
  }
  return crypto.subtle.importKey('raw', new TextEncoder().encode(r.valor), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
// vence no fim do próximo meio dia (12 a 24 h): o endereço fica igual por um tempo e o navegador aproveita o que já baixou
const venceEm = () => (Math.floor(Date.now() / MEIO_DIA) + 2) * MEIO_DIA;

async function comEnderecos(env, origem, lista) {
  if (!lista.length) return [];
  const chave = await chaveAssinatura(env), e = venceEm();
  return Promise.all(lista.map(async m => {
    const s = hex(await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(`${m.id}.${e}`)));
    const url = `${origem}/api/midia/${m.id}?e=${e}&s=${s}`;
    const tags = String(m.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    return { ...m, url, baixar: url + '&b=1', capa: m.miniatura ? url + '&m=1' : '', tags };
  }));
}

// GET /api/midia/<id>?e=vencimento&s=assinatura [&m=1 miniatura] [&b=1 baixar]
export async function servirMidia(request, env, url) {
  const nao = (texto, status) => new Response(texto, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  const id = (url.pathname.match(/^\/api\/midia\/([0-9a-f]{32})$/) || [])[1];
  const e = Number(url.searchParams.get('e')), s = url.searchParams.get('s') || '';
  if (!id || !env.MIDIAS || !/^[0-9a-f]{64}$/.test(s) || !Number.isFinite(e)) return nao('Mídia não encontrada.', 404);
  const assinatura = Uint8Array.from(s.match(/../g), x => parseInt(x, 16));
  const valida = await crypto.subtle.verify('HMAC', await chaveAssinatura(env), assinatura, new TextEncoder().encode(`${id}.${e}`));
  if (!valida || e < Date.now()) return nao('Esse link venceu. Abra de novo a Área do Representante.', 403);
  const m = await env.DB.prepare('SELECT * FROM midias WHERE id = ?1 AND envio_id IS NULL').bind(id).first();
  if (!m) return nao('Essa mídia não está mais disponível.', 404);

  const capa = url.searchParams.get('m') === '1';
  const faixa = !capa && /^bytes=(\d+-\d*|-\d+)$/.test(request.headers.get('Range') || '');
  if (faixa && Number((request.headers.get('Range').match(/=(\d+)/) || [])[1] || 0) >= m.tamanho) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${m.tamanho}` } });
  }
  const o = await env.MIDIAS.get(capa ? id + '/capa' : id, faixa ? { range: request.headers } : {});
  if (!o) return nao('Mídia não encontrada.', 404);
  const h = new Headers({
    'Content-Type': capa ? 'image/jpeg' : m.tipo, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=43200', 'Accept-Ranges': 'bytes', ETag: o.httpEtag, 'Referrer-Policy': 'no-referrer',
    // o link já é a proteção (assinado e com vencimento): libera para o botão "Compartilhar" buscar o arquivo em JS, de qualquer site
    'Access-Control-Allow-Origin': '*',
  });
  if (url.searchParams.get('b') === '1') {
    h.set('Content-Disposition', `attachment; filename="${m.arquivo.normalize('NFD').replace(/[^\x20-\x7e]|["\\]/g, '')}"; filename*=UTF-8''${encodeURIComponent(m.arquivo).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`);
  }
  if (faixa && o.range) { // o vídeo no iPhone só toca com resposta em partes
    const ini = o.range.suffix !== undefined ? Math.max(0, o.size - o.range.suffix) : o.range.offset || 0;
    const tam = o.range.length !== undefined ? Math.min(o.range.length, o.size - ini) : o.size - ini;
    h.set('Content-Range', `bytes ${ini}-${ini + tam - 1}/${o.size}`); h.set('Content-Length', String(tam));
    return new Response(o.body, { status: 206, headers: h });
  }
  h.set('Content-Length', String(o.size));
  return new Response(o.body, { headers: h });
}

/* ------------------------------------------------- Área do Representante */

export async function midiasDoRep(env, origem, repId) {
  if (!env.MIDIAS) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, titulo, tipo, tamanho, miniatura, tags, criado_em FROM midias
     WHERE envio_id IS NULL AND (representante_id IS NULL OR representante_id = ?1) ORDER BY criado_em DESC LIMIT 200`
  ).bind(repId).all();
  return (await comEnderecos(env, origem, results || [])).map(({ miniatura, id, ...m }) => m);
}

/* ---------------------------------------------------- envio pelo /admin */

// tags livres, separadas por vírgula: minúsculas, sem repetir, até 8
function limpaTags(v) {
  const vistas = new Set(), lista = [];
  for (let t of String(v || '').split(',')) {
    t = t.trim().toLowerCase().slice(0, 24);
    if (t && !vistas.has(t) && lista.length < 8) { vistas.add(t); lista.push(t); }
  }
  return lista.join(', ');
}
const limpaNome = v => String(v || '').replace(/[\u0000-\u001f\u007f/\\]/g, ' ').replace(/\s+/g, ' ').trim();

async function donoValido(env, v, h) {
  const n = Number(v) || 0;
  if (!n) return null;
  if (!await env.DB.prepare('SELECT id FROM representantes WHERE id = ?1').bind(n).first()) throw new h.ErroCliente('Representante não encontrado.');
  return n;
}
async function apagarMidia(env, m) {
  if (m.envio_id) await env.MIDIAS.resumeMultipartUpload(m.id, m.envio_id).abort().catch(() => {});
  await env.MIDIAS.delete([m.id, m.id + '/capa']);
  await env.DB.prepare('DELETE FROM midias WHERE id = ?1').bind(m.id).run();
}

// POST /api/admin/midia/<acao> (a senha do painel já foi conferida no index.js)
export async function rotaAdminMidia(request, env, url, h) {
  const origem = request.headers.get('Origin');
  if (origem && origem !== url.origin) return h.json({ erro: 'Origem não permitida.' }, 403);
  if (!env.MIDIAS) return h.json({ erro: 'Falta ligar o armazenamento de mídias (R2) no servidor.' }, 503);
  const acao = url.pathname.split('/').pop();
  const buscar = async id => {
    const m = await env.DB.prepare('SELECT * FROM midias WHERE id = ?1').bind(String(id || '')).first();
    if (!m) throw new h.ErroCliente('Mídia não encontrada. Atualize a página.');
    return m;
  };

  if (acao === 'parte') {
    const m = await buscar(url.searchParams.get('id')), n = Number(url.searchParams.get('n'));
    const tam = Number(request.headers.get('Content-Length')) || 0;
    if (!m.envio_id || !Number.isInteger(n) || n < 1 || n > Math.ceil(m.tamanho / PARTE) || !request.body || tam > PARTE) throw new h.ErroCliente('Parte do arquivo inválida.');
    const p = await env.MIDIAS.resumeMultipartUpload(m.id, m.envio_id).uploadPart(n, request.body);
    return h.json({ partNumber: p.partNumber, etag: p.etag });
  }
  if (acao === 'miniatura') {
    const m = await buscar(url.searchParams.get('id'));
    if ((Number(request.headers.get('Content-Length')) || Infinity) > MINIATURA_MAX) throw new h.ErroCliente('Miniatura grande demais.');
    const b = new Uint8Array(await request.arrayBuffer());
    if (b[0] !== 0xff || b[1] !== 0xd8) throw new h.ErroCliente('Miniatura inválida.');
    await env.MIDIAS.put(m.id + '/capa', b, { httpMetadata: { contentType: 'image/jpeg' } });
    await env.DB.prepare('UPDATE midias SET miniatura = 1 WHERE id = ?1').bind(m.id).run();
    return h.json({ ok: true });
  }

  const d = await request.json().catch(() => ({}));
  if (acao === 'iniciar') {
    const arquivo = limpaNome(d.nome).slice(-120), tipo = TIPOS[(arquivo.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase()];
    const tamanho = Number(d.tamanho);
    if (!tipo) throw new h.ErroCliente('Formato não aceito. Use foto (JPG, PNG, WEBP, GIF, HEIC), vídeo (MP4, MOV, WEBM) ou PDF.');
    if (!Number.isInteger(tamanho) || tamanho < 1) throw new h.ErroCliente('O arquivo está vazio.');
    if (tamanho > MAXIMO) throw new h.ErroCliente('Arquivo grande demais: o limite é 500 MB.');
    const tags = limpaTags(d.tags);
    const rep = await donoValido(env, d.para, h);
    // limpeza: envios que pararam no meio há mais de um dia
    const velhas = (await env.DB.prepare('SELECT * FROM midias WHERE envio_id IS NOT NULL AND criado_em < ?1 LIMIT 5').bind(new Date(Date.now() - 864e5).toISOString()).all()).results || [];
    for (const v of velhas) await apagarMidia(env, v).catch(() => {});
    const id = h.tokenNovo().slice(0, 32);
    const envio = await env.MIDIAS.createMultipartUpload(id, { httpMetadata: { contentType: tipo } });
    await env.DB.prepare('INSERT INTO midias (id, titulo, arquivo, tipo, tamanho, representante_id, tags, envio_id, criado_em) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)')
      .bind(id, arquivo.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim().slice(0, 100) || 'Mídia', arquivo, tipo, tamanho, rep, tags, envio.uploadId, new Date().toISOString()).run();
    return h.json({ id, parte: PARTE });
  }
  const m = await buscar(d.id);
  if (acao === 'concluir') {
    if (!m.envio_id || !Array.isArray(d.partes)) throw new h.ErroCliente('Esse envio já terminou.');
    const partes = d.partes.map(p => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }));
    const o = await env.MIDIAS.resumeMultipartUpload(m.id, m.envio_id).complete(partes);
    if (o.size !== m.tamanho) { await apagarMidia(env, { ...m, envio_id: null }); throw new h.ErroCliente('O arquivo chegou incompleto. Envie de novo.'); }
    await env.DB.prepare('UPDATE midias SET envio_id = NULL WHERE id = ?1').bind(m.id).run();
    return h.json({ ok: true });
  }
  if (acao === 'mudar') {
    const titulo = limpaNome(d.titulo).slice(0, 100);
    if (!titulo) throw new h.ErroCliente('Escreva um nome para a mídia.');
    await env.DB.prepare('UPDATE midias SET titulo = ?2, representante_id = ?3, tags = ?4 WHERE id = ?1').bind(m.id, titulo, await donoValido(env, d.para, h), limpaTags(d.tags)).run();
    return h.json({ ok: true });
  }
  if (acao === 'excluir') { await apagarMidia(env, m); return h.json({ ok: true }); }
  return h.json({ erro: 'Rota não encontrada.' }, 404);
}

/* ------------------------------------------------------ página /admin/midias */

const tamanhoBr = b => b >= 1073741824 ? (b / 1073741824).toFixed(1).replace('.', ',') + ' GB' : b >= 1048576 ? (b / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const especie = t => t.startsWith('image/') ? 'Foto' : t.startsWith('video/') ? 'Vídeo' : 'PDF';

export async function paginaAdminMidias(request, env, h) {
  const lista = await env.DB.prepare('SELECT * FROM midias WHERE envio_id IS NULL ORDER BY criado_em DESC LIMIT 500').all().then(r => r.results || [], () => null);
  if (!lista || !env.MIDIAS) return new Response('Falta preparar as mídias no servidor (migração 0026 e bucket hera-midias).', { status: 503 });
  const reps = (await env.DB.prepare('SELECT id, nome, ativo FROM representantes ORDER BY ativo DESC, nome').all()).results || [];
  const x = h.escHtml;
  const opcoes = sel => `<option value="">Todos os representantes</option>` + reps.map(r => `<option value="${r.id}"${r.id === sel ? ' selected' : ''}>Só ${x(r.nome)}${r.ativo ? '' : ' (desativado)'}</option>`).join('');
  const presetSlugs = TAGS_SUGERIDAS.map(t => t.toLowerCase());
  const chipsTags = sel => {
    const ativos = String(sel || '').split(',').map(t => t.trim().toLowerCase());
    return TAGS_SUGERIDAS.map(t => `<button type="button" class="chip${ativos.includes(t.toLowerCase()) ? ' ativo' : ''}" data-chip="${t.toLowerCase()}">${t}</button>`).join('');
  };
  const extrasDe = sel => String(sel || '').split(',').map(t => t.trim()).filter(t => t && !presetSlugs.includes(t.toLowerCase())).join(', ');
  const cartoes = (await comEnderecos(env, new URL(request.url).origin, lista)).map(m => `<article class="md" data-id="${m.id}">
      <a class="md-capa" href="${x(m.url)}" target="_blank" rel="noopener" aria-label="Abrir ${x(m.titulo)}">${m.capa ? `<img src="${x(m.capa)}" alt="" loading="lazy">` : ''}<span class="md-tipo">${especie(m.tipo)}</span></a>
      <form class="md-form">
        <label>Nome<input name="titulo" value="${x(m.titulo)}" maxlength="100" required></label>
        <label>Quem vê<select name="para">${opcoes(m.representante_id)}</select></label>
        <div class="md-tags-grupo" data-tags-grupo>
          <span class="rotulo">Tags</span>
          <div class="md-chips">${chipsTags(m.tags)}</div>
          <input class="md-tags-extra" value="${x(extrasDe(m.tags))}" placeholder="outras tags (vírgula)">
          <input type="hidden" name="tags" value="${x(m.tags)}">
        </div>
        <small>${tamanhoBr(m.tamanho)} · enviada em ${m.criado_em.slice(0, 10).split('-').reverse().join('/')}</small>
        <div class="md-acoes"><button class="mini">Salvar</button><button type="button" class="mini perigo" data-excluir>Excluir</button></div>
        <p class="md-msg" aria-live="polite"></p>
      </form></article>`).join('');
  const total = lista.reduce((t, m) => t + m.tamanho, 0);
  const conteudo = `<header class="cabeca"><div><h1>Mídias</h1><p>O que você sobe aqui aparece na Área do Representante, para ver e baixar.</p></div></header>
<section class="cartao"><h2>Enviar mídias</h2>
  <div class="md-campos-envio">
    <label class="md-para">Quem vai ver<select id="para">${opcoes(null)}</select></label>
    <div class="md-tags-grupo" data-tags-grupo>
      <span class="rotulo">Tags</span>
      <div class="md-chips">${chipsTags('')}</div>
      <input class="md-tags-extra" placeholder="outras tags (vírgula)">
      <input type="hidden" id="tags">
    </div>
  </div>
  <label class="md-solta" id="solta"><input type="file" id="arquivos" multiple accept="${Object.keys(TIPOS).map(t => '.' + t).join(',')}">
    <b>Arraste as fotos e os vídeos para cá</b><span>ou toque para escolher · fotos, vídeos e PDF de até 500 MB</span></label>
  <ul class="md-fila" id="fila" aria-live="polite"></ul>
</section>
<section class="cartao"><h2>Mídias enviadas <small>${lista.length} arquivo${lista.length === 1 ? '' : 's'} · ${tamanhoBr(total)}</small></h2>
  ${cartoes ? `<div class="md-grade">${cartoes}</div>` : '<p class="vazio">Nenhuma mídia ainda. Envie a primeira acima.</p>'}</section>
<script>${SCRIPT}</script>`;
  return new Response(molduraAdmin({ titulo: 'Mídias', ativo: 'midias', conteudo, css: CSS }), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const CSS = `
.md-campos-envio{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin-bottom:14px}
.md-tags-grupo .rotulo{display:block;font-size:13px;font-weight:600;margin-bottom:6px;color:#3B0B18}
.md-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}
.md-chips .chip{min-height:34px;border:1px solid #C9A9B1;background:#fff;color:#3B0B18;border-radius:999px;padding:0 14px;font:600 12px Montserrat,Arial,sans-serif;cursor:pointer}
.md-chips .chip.ativo{background:#88072B;border-color:#88072B;color:#fff}
.md-para{max-width:360px;margin-bottom:0}
.md-solta{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:150px;padding:20px;border:2px dashed #C9A9B1;border-radius:14px;background:#FCF8F5;text-align:center;cursor:pointer}
.md-solta b{font-size:15px;color:#3B0B18}.md-solta span{font-weight:400;font-size:13px}.md-solta.sobre,.md-solta:hover,.md-solta:focus-within{border-color:#88072B;background:#F9EFF0}
.md-solta input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
.md-fila{list-style:none;margin:0;padding:0}.md-fila li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;padding:12px 0;border-bottom:1px solid #F0E6E0}
.md-fila li:first-child{margin-top:8px}.md-fila span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.md-fila small{color:#7A4B56}.md-fila progress{grid-column:1/3;width:100%;height:6px;accent-color:#88072B}
.md-fila .erro small,.md-msg.erro{color:#9a1c1c}
.md-grade{display:grid;gap:16px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.md{border:1px solid #EADFD8;border-radius:14px;overflow:hidden;background:#fff;display:flex;flex-direction:column}
.md-capa{position:relative;display:block;aspect-ratio:1;background:#F3E6E9}.md-capa img{width:100%;height:100%;object-fit:cover;display:block}
.md-tipo{position:absolute;left:10px;top:10px;background:#3B0B18;color:#fff;border-radius:999px;padding:3px 10px;font-size:11px;font-weight:600}
.md-form{padding:14px;display:grid;gap:10px}.md-form small{color:#7A4B56}.md-acoes{display:flex;gap:8px}.md-acoes button{flex:1}.md-msg{margin:0;font-size:12px;color:#1f6b3a}.md-msg:empty{display:none}
.perigo{background:#fff;color:#9a1c1c;border:1px solid #e3b3b3}.perigo:hover{background:#fdf0f0}
.vazio{padding:24px;text-align:center;color:#7A4B56;background:#FCF8F5;border-radius:12px;margin:0}
@media (max-width:520px){.md-grade{grid-template-columns:1fr}.md-capa{aspect-ratio:4/3}}`;

// roda no navegador da Hera
const SCRIPT = `(function(){
  var fila=document.getElementById('fila'), solta=document.getElementById('solta'), campo=document.getElementById('arquivos'), para=document.getElementById('para');
  var espera=[], ocupado=false, falhas=0;
  function chama(acao,corpo){ return fetch('/api/admin/midia/'+acao,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(corpo)}).then(le); }
  function le(r){ return r.json().catch(function(){return {};}).then(function(j){ if(!r.ok||j.erro) throw new Error(j.erro||'Não foi possível agora.'); return j; }); }
  function parte(id,n,pedaco,anda){ return new Promise(function(ok,nao){ var x=new XMLHttpRequest(); x.open('POST','/api/admin/midia/parte?id='+id+'&n='+n);
    x.upload.onprogress=function(e){ anda(e.loaded); };
    x.onload=function(){ var j={}; try{ j=JSON.parse(x.responseText); }catch(e){} if(x.status===200&&j.etag) ok(j); else nao(new Error(j.erro||'Falha no envio.')); };
    x.onerror=function(){ nao(new Error('A conexão caiu.')); }; x.send(pedaco); }); }
  async function comTentativas(f){ for(var i=1;;i++){ try{ return await f(); }catch(e){ if(i>=3) throw e; await new Promise(function(r){setTimeout(r,i*1500);}); } } }
  // miniatura feita aqui no navegador (foto ou um quadro do vídeo); se o navegador não abrir o formato, fica sem
  function capa(arq){ return new Promise(function(ok){ var url=URL.createObjectURL(arq), acabou=false;
    function fim(b){ if(acabou) return; acabou=true; URL.revokeObjectURL(url); ok(b||null); }
    function desenha(el,w,h){ try{ if(!w||!h) return fim(); var k=Math.min(1,640/Math.min(w,h)), c=document.createElement('canvas'); c.width=Math.round(w*k); c.height=Math.round(h*k);
      var g=c.getContext('2d'); g.fillStyle='#fff'; g.fillRect(0,0,c.width,c.height); g.drawImage(el,0,0,c.width,c.height); c.toBlob(fim,'image/jpeg',.8); }catch(e){ fim(); } }
    setTimeout(fim,12000);
    if(/\\.pdf$/i.test(arq.name)) return fim();
    if(/\\.(mp4|m4v|mov|webm)$/i.test(arq.name)){ var v=document.createElement('video'); v.muted=true; v.playsInline=true; v.preload='auto';
      v.onloadeddata=function(){ v.currentTime=Math.min(1,(v.duration||0)/2); }; v.onseeked=function(){ desenha(v,v.videoWidth,v.videoHeight); }; v.onerror=function(){ fim(); }; v.src=url; }
    else { var i=new Image(); i.onload=function(){ desenha(i,i.naturalWidth,i.naturalHeight); }; i.onerror=function(){ fim(); }; i.src=url; } }); }
  async function envia(t){ var id=null; try{
      t.diz('Enviando…'); var ini=await chama('iniciar',{nome:t.arq.name,tamanho:t.arq.size,para:t.para,tags:t.tags}); id=ini.id; var partes=[];
      for(var de=0,n=1;de<t.arq.size;de+=ini.parte,n++){ var p=t.arq.slice(de,de+ini.parte), base=de, num=n;
        partes.push(await comTentativas(function(){ return parte(id,num,p,function(l){ var pc=Math.min(99,Math.round((base+l)/t.arq.size*100)); t.barra.value=pc; t.diz(pc+'%'); }); })); }
      var c=await capa(t.arq); if(c) await fetch('/api/admin/midia/miniatura?id='+id,{method:'POST',body:c}).catch(function(){});
      await chama('concluir',{id:id,partes:partes}); t.barra.value=100; t.diz('Pronto');
    }catch(e){ falhas++; t.li.className='erro'; t.barra.remove(); t.diz(e.message); if(id) chama('excluir',{id:id}).catch(function(){}); } }
  async function anda(){ if(ocupado) return; ocupado=true; falhas=0; while(espera.length) await envia(espera.shift()); ocupado=false; if(!falhas) location.reload(); }
  function junta(lista){ Array.prototype.forEach.call(lista,function(arq){ var li=document.createElement('li'), s=document.createElement('span'), m=document.createElement('small'), b=document.createElement('progress');
      s.textContent=arq.name; m.textContent='Na fila'; b.max=100; b.value=0; li.append(s,m,b); fila.append(li);
      espera.push({arq:arq,para:para.value,tags:document.getElementById('tags').value,li:li,barra:b,diz:function(x){ m.textContent=x; }}); }); anda(); }
  campo.addEventListener('change',function(){ var l=Array.from(campo.files); campo.value=''; if(l.length) junta(l); });
  ['dragenter','dragover'].forEach(function(t){ solta.addEventListener(t,function(e){ e.preventDefault(); solta.classList.add('sobre'); }); });
  ['dragleave','drop'].forEach(function(t){ solta.addEventListener(t,function(e){ e.preventDefault(); solta.classList.remove('sobre'); if(t==='drop'&&e.dataTransfer.files.length) junta(e.dataTransfer.files); }); });
  window.addEventListener('beforeunload',function(e){ if(ocupado) e.preventDefault(); });
  function ligaTags(raiz){ var chips=raiz.querySelectorAll('[data-chip]'), extra=raiz.querySelector('.md-tags-extra'), oculto=raiz.querySelector('input[type=hidden]');
    function atualiza(){ var ativos=Array.prototype.filter.call(chips,function(b){ return b.classList.contains('ativo'); }).map(function(b){ return b.getAttribute('data-chip'); });
      var extras=(extra.value||'').split(',').map(function(t){ return t.trim().toLowerCase(); }).filter(Boolean); oculto.value=ativos.concat(extras).join(', '); }
    Array.prototype.forEach.call(chips,function(b){ b.addEventListener('click',function(){ b.classList.toggle('ativo'); atualiza(); }); });
    extra.addEventListener('input',atualiza); atualiza(); }
  document.querySelectorAll('[data-tags-grupo]').forEach(ligaTags);
  document.querySelectorAll('.md').forEach(function(c){ var f=c.querySelector('form'), m=c.querySelector('.md-msg'), id=c.getAttribute('data-id');
    function diz(t,erro){ m.textContent=t; m.className='md-msg'+(erro?' erro':''); }
    f.addEventListener('submit',function(e){ e.preventDefault(); chama('mudar',{id:id,titulo:f.titulo.value,para:f.para.value,tags:f.tags.value}).then(function(){ diz('Salvo.'); },function(x){ diz(x.message,true); }); });
    c.querySelector('[data-excluir]').addEventListener('click',function(){ if(!confirm('Excluir esta mídia? Ela some para os representantes e não dá para desfazer.')) return;
      chama('excluir',{id:id}).then(function(){ location.reload(); },function(x){ diz(x.message,true); }); }); });
})();`;
