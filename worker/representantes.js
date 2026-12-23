/*
 * Área do Representante — heraevodiaperfumes.com.br/representante
 *
 * - Cadastro só pela Hera, no /admin (seção "Representantes"). Ao cadastrar, o representante recebe por e-mail
 *   um link de primeiro acesso (48 horas, uso único) para criar a própria senha.
 * - Login com e-mail e senha (hash PBKDF2), "esqueci minha senha" por link (1 hora), sessão de 7 dias e
 *   bloqueio depois de várias senhas erradas. Conta e sessões separadas das contas de cliente.
 * - O representante vê só as vendas pagas com os códigos dele (conferido aqui no servidor), com o primeiro nome
 *   e a cidade da cliente (sem e-mail, telefone ou endereço — LGPD).
 * - Venda cancelada, recusada ou estornada não entra (só status "aprovado"), e pedidos de teste ficam de fora.
 *
 * Os helpers (e-mail, hash de senha etc.) vêm do index.js pelo objeto `h`, para não duplicar código.
 */

import { midiasDoRep } from './midias.js';

const REP_PRIMEIRO_ACESSO_HORAS = 48;
const REP_SENHA_MINUTOS = 60;
const REP_SESSAO_DIAS = 7;
const REP_MAX_TENTATIVAS = 8;          // senhas erradas em 15 minutos

const ENTREGA_REP = { aguardando: 'Pago', separando: 'Em separação', enviado: 'Enviado', entregue: 'Entregue' };

export function mesBr(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? new Date(t - 3 * 3600e3).toISOString().slice(0, 7) : '';
}
function hojeBr() { return new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); }
function siteDe(env, request) { return (env.SITE_URL || (request ? new URL(request.url).origin : '')).replace(/\/+$/, ''); }

/* ---------------------------------------------------------------- vendas */

// Comissão de uma venda: a % gravada no pedido na hora da compra; se o pedido não tiver %, a % do representante.
// Base: produtos já com desconto, sem o frete.
export function comissaoDaVenda(p, pctRep) {
  if (Number(p.comissao_pct) > 0 && p.comissao_centavos != null) return Math.max(0, Math.round(p.comissao_centavos));
  const base = Math.max(0, (p.valor_pago_centavos ?? p.total_centavos ?? 0) - (p.frete_centavos || 0));
  return Math.round(base * (Number(pctRep) || 0) / 100);
}

export async function cuponsDoRep(env, repId) {
  const r = await env.DB.prepare('SELECT codigo FROM representante_cupons WHERE representante_id = ?1 ORDER BY codigo').bind(repId).all();
  return (r.results || []).map(x => x.codigo);
}

// Todas as vendas pagas com os códigos deste representante (o filtro é feito AQUI, nunca na tela)
export async function vendasDoRep(env, rep) {
  const codigos = await cuponsDoRep(env, rep.id);
  if (!codigos.length) return [];
  const marcas = codigos.map((_, i) => '?' + (i + 1)).join(',');
  const { results } = await env.DB.prepare(
    `SELECT id, cupom, itens, entrega, status, status_envio, pago_em, criado_em, total_centavos, valor_pago_centavos,
            frete_centavos, desconto_centavos, comissao_pct, comissao_centavos
       FROM pedidos
      WHERE cupom IN (${marcas}) AND status LIKE 'aprovado%'
        AND COALESCE(modo, '') <> 'teste' AND itens NOT LIKE '%"id":"teste-%'
      ORDER BY COALESCE(pago_em, criado_em) DESC LIMIT 3000`
  ).bind(...codigos).all();
  return (results || []).map(p => ({ ...p, quando: p.pago_em || p.criado_em, mes: mesBr(p.pago_em || p.criado_em), comissao: comissaoDaVenda(p, rep.comissao_pct) }));
}

async function pagamentosDoRep(env, repId) {
  const r = await env.DB.prepare('SELECT mes, valor_centavos, pago_em, origem FROM comissoes_pagas WHERE representante_id = ?1 ORDER BY mes DESC').bind(repId).all();
  return r.results || [];
}

// Resumo usado no /admin e no arquivo do Painel
export async function resumoRep(env, rep, mes = mesBr(new Date().toISOString())) {
  const vendas = await vendasDoRep(env, rep);
  const pagos = await pagamentosDoRep(env, rep.id);
  const soma = l => l.reduce((t, v) => t + v.comissao, 0);
  const doMes = vendas.filter(v => v.mes === mes);
  const pagoMes = pagos.find(p => p.mes === mes);
  const total = soma(vendas), paga = pagos.reduce((t, p) => t + p.valor_centavos, 0);
  return {
    vendas, pagos, mes,
    mes_vendas: doMes.length, mes_vendido: doMes.reduce((t, v) => t + (v.valor_pago_centavos ?? v.total_centavos ?? 0), 0),
    mes_comissao: soma(doMes), mes_paga: pagoMes ? pagoMes.valor_centavos : 0, mes_pago_em: pagoMes ? pagoMes.pago_em : null,
    total_vendas: vendas.length, total_vendido: vendas.reduce((t, v) => t + (v.valor_pago_centavos ?? v.total_centavos ?? 0), 0),
    total_comissao: total, total_paga: paga, total_a_receber: Math.max(0, total - paga),
  };
}

/* ------------------------------------------------------------- sessões */

async function repDaSessao(request, env, h) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
  if (!m) return null;
  const s = await env.DB.prepare(
    `SELECT r.* , s.expira_em AS sessao_expira FROM rep_sessoes s JOIN representantes r ON r.id = s.representante_id WHERE s.hash = ?1`
  ).bind(await h.hashDe(m[1])).first();
  if (!s || s.sessao_expira < new Date().toISOString() || !s.ativo) return null;
  return s;
}

async function abrirSessaoRep(env, h, repId) {
  const token = h.tokenNovo();
  const agora = new Date();
  await env.DB.prepare('INSERT INTO rep_sessoes (hash, representante_id, criado_em, expira_em) VALUES (?1, ?2, ?3, ?4)')
    .bind(await h.hashDe(token), repId, agora.toISOString(), new Date(+agora + REP_SESSAO_DIAS * 864e5).toISOString()).run();
  await env.DB.prepare('UPDATE representantes SET ultimo_acesso = ?2 WHERE id = ?1').bind(repId, agora.toISOString()).run();
  // limpeza: sessões vencidas
  await env.DB.prepare('DELETE FROM rep_sessoes WHERE expira_em < ?1').bind(agora.toISOString()).run().catch(() => {});
  return token;
}

// Cria um link (primeiro acesso ou nova senha) e manda por e-mail. Links antigos não usados deixam de valer.
export async function enviarLinkRep(env, h, request, rep, tipo) {
  const agora = new Date();
  const token = h.tokenNovo();
  const validade = tipo === 'primeiro_acesso' ? REP_PRIMEIRO_ACESSO_HORAS * 3600e3 : REP_SENHA_MINUTOS * 60e3;
  await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE representante_id = ?1 AND usado_em IS NULL').bind(rep.id, agora.toISOString()).run();
  await env.DB.prepare('INSERT INTO rep_links (hash, representante_id, tipo, criado_em, expira_em) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(await h.hashDe(token), rep.id, tipo, agora.toISOString(), new Date(+agora + validade).toISOString()).run();
  const link = `${siteDe(env, request)}/representante/#senha/${token}`;
  const primeiro = String(rep.nome || '').split(' ')[0];
  const html = tipo === 'primeiro_acesso'
    ? h.moldeEmail('Sua Área do Representante', `${primeiro ? h.escHtml(primeiro) + ', a' : 'A'} Hera Perfumes criou o seu acesso à Área do Representante. Lá você acompanha as vendas com o seu código, a sua comissão e o link pronto para divulgar.<br><br>Toque no botão para criar a sua senha. O link vale por ${REP_PRIMEIRO_ACESSO_HORAS} horas e só funciona uma vez.`, 'Criar minha senha', link)
    : h.moldeEmail('Criar uma nova senha', `Recebemos um pedido para trocar a senha da sua Área do Representante. Toque no botão para criar a nova senha. O link vale por ${REP_SENHA_MINUTOS} minutos e só funciona uma vez.`, 'Criar nova senha', link);
  const assunto = tipo === 'primeiro_acesso' ? 'Seu acesso à Área do Representante Hera' : 'Nova senha da Área do Representante Hera';
  let enviado = false;
  try { enviado = await h.mandarEmail(env, rep.email, assunto, html); } catch (e) { enviado = false; }
  // sem serviço de e-mail, só no modo de teste o link aparece para quem cadastrou (para testar)
  return { enviado, link_teste: !enviado && (env.MODO || 'teste') === 'teste' ? link : null };
}

/* ------------------------------------------------------------ rotas da API */

export async function rotaRep(request, env, url, cors, h) {
  const rota = `${request.method} ${url.pathname}`;
  if (!rota.includes('/api/rep/')) return null;
  if (!cors) return h.json({ erro: 'Origem não permitida.' }, 403);
  const ok = d => h.json(d, 200, cors);
  switch (rota) {
    case 'POST /api/rep/login': return ok(await login(request, env, h));
    case 'POST /api/rep/esqueci': return ok(await esqueci(request, env, h));
    case 'POST /api/rep/definir-senha': return ok(await definirSenha(request, env, h));
    case 'GET /api/rep/link': return ok(await infoLink(url, env, h));
    case 'GET /api/rep/painel': {
      const rep = await repDaSessao(request, env, h);
      if (!rep) return h.json({ erro: 'sessao', mensagem: 'Entre de novo na sua conta.' }, 401, cors);
      // 1º acesso: nada de dados de venda antes de cadastrar CPF, e-mail, telefone e trocar a senha (conferido aqui no servidor)
      if (rep.precisa_cadastro) return h.json({ erro: 'cadastro', nome: String(rep.nome || '').split(' ')[0], email: rep.email || '', telefone: rep.telefone || '' }, 403, cors);
      return ok(await painel(env, request, rep, url.searchParams.get('mes')));
    }
    case 'POST /api/rep/cadastro': {
      const rep = await repDaSessao(request, env, h);
      if (!rep) return h.json({ erro: 'sessao', mensagem: 'Entre de novo na sua conta.' }, 401, cors);
      return ok(await cadastroPrimeiroAcesso(request, env, h, rep));
    }
    case 'POST /api/rep/sair': {
      const m = (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
      if (m) await env.DB.prepare('DELETE FROM rep_sessoes WHERE hash = ?1').bind(await h.hashDe(m[1])).run();
      return ok({ ok: true });
    }
    default: return h.json({ erro: 'Rota não encontrada.' }, 404, cors);
  }
}

export function normalizaLogin(v) {
  const l = String(v || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._@-]{2,63}$/.test(l) ? l : null;
}

async function login(request, env, h) {
  const corpo = await h.lerCorpo(request);
  const usuario = normalizaLogin(corpo.login ?? corpo.email);   // login dado pela Hera ou o e-mail cadastrado
  const senha = String(corpo.senha || '');
  if (!usuario || !senha) throw new h.ErroCliente('Digite seu login e sua senha.');
  const desde = new Date(Date.now() - 15 * 60e3).toISOString();
  const erros = await env.DB.prepare('SELECT COUNT(*) AS n FROM rep_tentativas WHERE email = ?1 AND em > ?2').bind(usuario, desde).first();
  if (erros && erros.n >= REP_MAX_TENTATIVAS) throw new h.ErroCliente('Muitas tentativas com senha errada. Espere 15 minutos ou fale com a Hera.');
  const rep = await env.DB.prepare('SELECT * FROM representantes WHERE login = ?1 OR email = ?1').bind(usuario).first();
  if (!rep || !rep.senha_hash || !(await h.senhaConfere(senha, rep.senha_hash))) {
    await env.DB.prepare('INSERT INTO rep_tentativas (email, em) VALUES (?1, ?2)').bind(usuario, new Date().toISOString()).run();
    throw new h.ErroCliente('Login ou senha incorretos.');
  }
  if (!rep.ativo) throw new h.ErroCliente('Seu acesso está desativado. Fale com a Hera.');
  await env.DB.prepare('DELETE FROM rep_tentativas WHERE email = ?1').bind(usuario).run();
  return { ok: true, sessao: await abrirSessaoRep(env, h, rep.id), precisa_cadastro: !!rep.precisa_cadastro };
}

// 1º acesso: CPF, e-mail e telefone obrigatórios + senha nova (a senha dada pela Hera deixa de valer)
async function cadastroPrimeiroAcesso(request, env, h, rep) {
  const corpo = await h.lerCorpo(request);
  const cpf = h.soNumeros(corpo.cpf);
  if (!h.cpfValido(cpf)) throw new h.ErroCliente('Confira o CPF.');
  const email = h.emailValido(corpo.email);
  if (!email) throw new h.ErroCliente('Confira o e-mail.');
  const telefone = h.soNumeros(corpo.telefone);
  if (telefone.length < 10 || telefone.length > 11) throw new h.ErroCliente('Confira o WhatsApp com DDD.');
  const senha = h.senhaValida(corpo.senha);
  if (await h.senhaConfere(senha, rep.senha_hash)) throw new h.ErroCliente('Crie uma senha diferente da que a Hera passou para você.');
  const outro = await env.DB.prepare('SELECT id FROM representantes WHERE (email = ?1 OR login = ?1) AND id <> ?2').bind(email, rep.id).first();
  if (outro) throw new h.ErroCliente('Esse e-mail já está em uso. Use outro ou fale com a Hera.');
  const agora = new Date().toISOString();
  await env.DB.prepare(`UPDATE representantes SET cpf = ?2, email = ?3, telefone = ?4, senha_hash = ?5, precisa_cadastro = 0,
      cadastro_em = COALESCE(cadastro_em, ?6), atualizado_em = ?6 WHERE id = ?1`)
    .bind(rep.id, cpf, email, telefone, await h.hashSenha(senha), agora).run();
  // fica só a sessão deste aparelho
  const m = (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
  await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1 AND hash <> ?2').bind(rep.id, await h.hashDe(m[1])).run();
  return { ok: true };
}

async function esqueci(request, env, h) {
  const corpo = await h.lerCorpo(request);
  const email = h.emailValido(corpo.email);
  if (!email) throw new h.ErroCliente('Confira o e-mail digitado.');
  const resposta = { ok: true, mensagem: `Se ${email} for de um representante ativo, enviamos um link para criar uma nova senha. Confira também o spam.` };
  const rep = await env.DB.prepare('SELECT * FROM representantes WHERE email = ?1 AND ativo = 1').bind(email).first();
  if (!rep) return resposta;   // não revela quem é ou não representante
  const rec = await env.DB.prepare('SELECT COUNT(*) AS n FROM rep_links WHERE representante_id = ?1 AND criado_em > ?2')
    .bind(rep.id, new Date(Date.now() - 15 * 60e3).toISOString()).first();
  if (rec && rec.n >= 3) return resposta;
  const r = await enviarLinkRep(env, h, request, rep, 'senha');
  return r.link_teste ? { ...resposta, link_teste: r.link_teste } : resposta;
}

async function linkValido(env, h, token) {
  if (!/^[0-9a-f]{64}$/.test(String(token || ''))) return null;
  const l = await env.DB.prepare(
    'SELECT l.*, r.nome, r.email, r.ativo FROM rep_links l JOIN representantes r ON r.id = l.representante_id WHERE l.hash = ?1'
  ).bind(await h.hashDe(token)).first();
  if (!l || l.usado_em || l.expira_em < new Date().toISOString() || !l.ativo) return null;
  return l;
}

async function infoLink(url, env, h) {
  const l = await linkValido(env, h, url.searchParams.get('token'));
  if (!l) return { valido: false };
  return { valido: true, tipo: l.tipo, nome: String(l.nome || '').split(' ')[0] };
}

async function definirSenha(request, env, h) {
  const corpo = await h.lerCorpo(request);
  const l = await linkValido(env, h, corpo.token);
  if (!l) throw new h.ErroCliente('Esse link já foi usado ou expirou. Peça um novo em "Esqueci minha senha" ou fale com a Hera.');
  const senha = h.senhaValida(corpo.senha);
  const agora = new Date().toISOString();
  const usado = await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE hash = ?1 AND usado_em IS NULL').bind(l.hash, agora).run();
  if (!usado.meta || usado.meta.changes !== 1) throw new h.ErroCliente('Esse link já foi usado. Peça um novo.');
  await env.DB.prepare('UPDATE representantes SET senha_hash = ?2, atualizado_em = ?3, precisa_cadastro = CASE WHEN cpf IS NULL OR email IS NULL OR telefone IS NULL THEN 1 ELSE 0 END WHERE id = ?1')
    .bind(l.representante_id, await h.hashSenha(senha), agora).run();
  await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(l.representante_id).run();   // sai dos outros aparelhos
  await env.DB.prepare('DELETE FROM rep_tentativas WHERE email = ?1').bind(l.email).run();   // senha nova zera o bloqueio
  return { ok: true, sessao: await abrirSessaoRep(env, h, l.representante_id) };
}

async function painel(env, request, rep, mesPedido) {
  const atual = mesBr(new Date().toISOString());
  const mes = /^\d{4}-\d{2}$/.test(String(mesPedido || '')) ? mesPedido : atual;
  const r = await resumoRep(env, rep, mes);
  const site = siteDe(env, request);
  const codigos = await cuponsDoRep(env, rep.id);
  const status = codigos.length ? (await env.DB.prepare(
    `SELECT codigo, ativo, valido_ate FROM cupons WHERE codigo IN (${codigos.map((_, i) => '?' + (i + 1)).join(',')})`
  ).bind(...codigos).all()).results || [] : [];
  const hoje = hojeBr();
  const cupons = codigos.map(c => {
    const s = status.find(x => x.codigo === c);
    const ativo = !!(s && s.ativo && !(s.valido_ate && String(s.valido_ate).slice(0, 10) < hoje));
    return { codigo: c, ativo, link: `${site}/?cupom=${encodeURIComponent(c)}` };
  });
  const meses = [...new Set([atual, mes, ...r.vendas.map(v => v.mes), ...r.pagos.map(p => p.mes)])].filter(Boolean).sort().reverse();
  const vendas = r.vendas.filter(v => v.mes === mes).map(v => {
    let itens = []; try { itens = JSON.parse(v.itens || '[]'); } catch (e) {}
    let ent = null; try { ent = JSON.parse(v.entrega || 'null'); } catch (e) {}
    return {
      data: v.quando,
      cliente: ent && ent.nome ? String(ent.nome).trim().split(/\s+/)[0] : '',   // só o primeiro nome (LGPD)
      cidade: ent && ent.cidade ? `${ent.cidade}${ent.uf ? '/' + ent.uf : ''}` : '',
      itens: itens.map(i => `${i.quantidade || 1}× ${i.titulo || i.id}`),
      valor: v.valor_pago_centavos ?? v.total_centavos ?? 0,
      comissao: v.comissao,
      entrega: ENTREGA_REP[v.status_envio] || 'Pago',
      cupom: v.cupom,
    };
  });
  return {
    representante: { nome: rep.nome, primeiro_nome: String(rep.nome || '').split(' ')[0], comissao_pct: rep.comissao_pct },
    cupons, meses, mes,
    midias: await midiasDoRep(env, new URL(request.url).origin, rep.id).catch(e => { console.error('midias', e && e.message); return []; }),
    resumo_mes: { vendas: r.mes_vendas, vendido: r.mes_vendido, comissao: r.mes_comissao, paga: r.mes_paga, pago_em: r.mes_pago_em, a_receber: Math.max(0, r.mes_comissao - r.mes_paga) },
    resumo_total: { vendas: r.total_vendas, vendido: r.total_vendido, comissao: r.total_comissao, paga: r.total_paga, a_receber: r.total_a_receber },
    pagamentos: r.pagos.map(p => ({ mes: p.mes, valor: p.valor_centavos, pago_em: p.pago_em })),
    vendas,
  };
}

// "Ver como representante" (só com a senha do painel): a mesma página e os mesmos dados que ele vê, só para olhar.
// Não abre sessão nem conta como acesso dele. Os dados vêm de /api/admin/ver-representante.
export async function paginaVerComo(request, env, h) {
  const url = new URL(request.url);
  const rep = await env.DB.prepare('SELECT id, nome FROM representantes WHERE id = ?1').bind(Number(url.searchParams.get('id')) || 0).first();
  if (!rep) return new Response('Representante não encontrado.', { status: 404 });
  const pagina = await env.ASSETS.fetch(new Request(url.origin + '/representante/'));
  if (!pagina.ok) return new Response('A página do representante não abriu. Tente de novo.', { status: 502 });
  const dados = JSON.stringify({ id: rep.id, nome: rep.nome }).replace(/</g, '\\u003c');
  const html = (await pagina.text()).replace('</head>', () => `<script>window.HERA_VER_COMO=${dados}</script></head>`);
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
export async function dadosVerComo(request, env, url, h) {
  const rep = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(Number(url.searchParams.get('id')) || 0).first();
  if (!rep) return h.json({ erro: 'Representante não encontrado.' }, 404);
  return h.json(await painel(env, request, rep, url.searchParams.get('mes')));
}

/* ------------------------------------------------------------------ /admin */

const reais = c => 'R$ ' + ((c || 0) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const dataBr = d => String(d || '').slice(0, 10).split('-').reverse().join('/');
const nomeMes = m => { const [a, n] = String(m).split('-'); return ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][Number(n) - 1] + '/' + a; };

const cpfFmt = c => String(c || '').replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
const telFmt = t => String(t || '').replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3');

async function fichas(env) {
  const reps = (await env.DB.prepare('SELECT * FROM representantes ORDER BY ativo DESC, nome').all()).results || [];
  const mes = mesBr(new Date().toISOString());
  const out = [];
  for (const rep of reps) out.push({ rep, r: await resumoRep(env, rep, mes), cupons: await cuponsDoRep(env, rep.id) });
  return { mes, lista: out };
}

// Cartão curto no /admin com o link para a página dos representantes
export async function adminRepresentantesHtml(env, h) {
  const reps = (await env.DB.prepare('SELECT ativo, precisa_cadastro, senha_hash FROM representantes').all().catch(() => ({ results: null }))).results;
  if (!reps) return '';
  const ativos = reps.filter(r => r.ativo).length, primeiro = reps.filter(r => r.ativo && r.precisa_cadastro).length;
  return `<h2>Representantes</h2><p class="info">${reps.length} cadastrados · ${ativos} ativos${primeiro ? ' · ' + primeiro + ' aguardando o 1º acesso' : ''}</p>
    <a class="btn" href="/admin/representantes">Ver representantes</a>`;
}

// Página /admin/representantes: ficha de cada representante + controles
export async function paginaAdminRepresentantes(request, env, h) {
  const url = new URL(request.url);
  const { mes, lista } = await fichas(env).catch(() => ({ mes: '', lista: null }));
  if (!lista) return new Response('Falta atualizar o banco (migrações 0018 e 0019).', { status: 503 });
  const msg = url.searchParams.get('repmsg');
  const linkTeste = url.searchParams.get('replink');
  const avisos = (msg ? `<p class="ok">${h.escHtml(msg)}</p>` : '') +
    (linkTeste && (env.MODO || 'teste') === 'teste' ? `<p class="ok">Modo de teste, e-mail não configurado. Link: <a href="${h.escHtml(linkTeste)}">${h.escHtml(linkTeste)}</a></p>` : '');
  const e = v => h.escHtml(v == null || v === '' ? '—' : v);

  const cor = s2 => s2 === 'ativo' ? 'st-ok' : s2 === 'desativado' ? 'st-off' : 'st-aguarda';
  const linhas = lista.map(({ rep, r, cupons }) => {
    const st = statusAcesso(rep);
    const doPainel = rep.origem === 'painel';
    const mesesComVenda = [...new Set([mes, ...r.vendas.map(v => v.mes)])].sort().reverse();
    const sugestao = m => r.vendas.filter(v => v.mes === m).reduce((t, v) => t + v.comissao, 0);
    const opcoesMes = mesesComVenda.map(m => `<option value="${m}">${nomeMes(m)} — comissão ${reais(sugestao(m))}</option>`).join('');
    const pagos = r.pagos.map(p => `<li><span>${nomeMes(p.mes)}</span><b>${reais(p.valor_centavos)}</b><small>pago em ${dataBr(p.pago_em)}${p.origem === 'painel' ? ' · Painel' : ''}</small>${p.origem === 'painel' ? '' : `
      <form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="despagar"><input type="hidden" name="id" value="${rep.id}"><input type="hidden" name="mes" value="${p.mes}"><button class="mini borda">desfazer</button></form>`}</li>`).join('');
    const aberto = msg && msg.includes(rep.nome);
    return `<details class="rp${rep.ativo ? '' : ' off'}"${aberto ? ' open' : ''}>
      <summary>
        <span class="rp-nome"><b>${h.escHtml(rep.nome)}</b><small>${e(rep.login)}${doPainel ? ' · vem do Painel' : ''}</small></span>
        <span class="rp-cod">${cupons.length ? cupons.map(c => `<span class="tag">${h.escHtml(c)}</span>`).join('') : '<small>sem código</small>'}</span>
        <span class="rp-num"><small class="so-cel">${nomeMes(mes)}</small><b>${reais(r.mes_vendido)}</b><small>${r.mes_vendas} venda${r.mes_vendas === 1 ? '' : 's'}</small></span>
        <span class="rp-num rp-rec"><small class="so-cel">A receber</small><b class="${r.total_a_receber > 0 ? 'receber' : ''}">${reais(r.total_a_receber)}</b></span>
        <span class="rp-st"><span class="st ${cor(st)}">${st}</span></span>
        <span class="p-seta" aria-hidden="true"></span>
      </summary>
      <div class="rp-corpo">
        <div class="rp-dados">
          <div><h4>Contato</h4><dl>
            <dt>CPF</dt><dd>${e(cpfFmt(rep.cpf))}</dd>
            <dt>E-mail</dt><dd>${rep.email ? `<a href="mailto:${h.escHtml(rep.email)}">${h.escHtml(rep.email)}</a>` : '—'}</dd>
            <dt>WhatsApp</dt><dd>${rep.telefone ? `<a href="https://wa.me/55${h.escHtml(rep.telefone)}" target="_blank" rel="noopener">${h.escHtml(telFmt(rep.telefone))}</a>` : '—'}</dd>
            <dt>1º acesso</dt><dd>${rep.cadastro_em ? dataBr(rep.cadastro_em) : '—'}</dd>
            <dt>Último acesso</dt><dd>${rep.ultimo_acesso ? dataBr(rep.ultimo_acesso) : '—'}</dd></dl></div>
          <div><h4>Vendas</h4><dl>
            <dt>Comissão</dt><dd>${rep.comissao_pct}%</dd>
            <dt>${nomeMes(mes)}</dt><dd>${r.mes_vendas} venda${r.mes_vendas === 1 ? '' : 's'} · ${reais(r.mes_vendido)} · comissão <b>${reais(r.mes_comissao)}</b></dd>
            <dt>Desde o início</dt><dd>${r.total_vendas} venda${r.total_vendas === 1 ? '' : 's'} · ${reais(r.total_vendido)}</dd>
            <dt>Comissão total</dt><dd>${reais(r.total_comissao)}</dd>
            <dt>Já paga</dt><dd>${reais(r.total_paga)}</dd>
            <dt>A receber</dt><dd><b>${reais(r.total_a_receber)}</b></dd></dl></div>
          <div><h4>Comissões pagas</h4>${pagos ? `<ul class="pagos">${pagos}</ul>` : '<p class="info">Nenhuma ainda.</p>'}</div>
        </div>
        <form method="post" action="/api/admin/representante" class="bloco">
          <h4>Marcar comissão como paga</h4>
          <input type="hidden" name="acao" value="pagar"><input type="hidden" name="id" value="${rep.id}">
          <div class="campos">
            <label>Mês<select name="mes">${opcoesMes}</select></label>
            <label>Valor pago (R$)<input name="valor" inputmode="decimal" placeholder="0,00" required></label>
            <label>Data do pagamento<input name="pago_em" type="date" value="${hojeBr()}" required></label>
            <button>Marcar como paga</button>
          </div>
          ${doPainel ? '<p class="info">Se o Painel mandar a lista de pagamentos deste representante, ela substitui as marcações feitas aqui.</p>' : ''}
        </form>
        ${doPainel ? '<p class="info aviso-painel"><b>Controlado pelo Painel da Hera.</b> Nome, login, senha inicial, %, códigos, acesso e comissões pagas vêm do Painel a cada sincronização: mude por lá.</p>' : `
        <form method="post" action="/api/admin/representante" class="bloco">
          <h4>Editar cadastro</h4>
          <input type="hidden" name="acao" value="editar"><input type="hidden" name="id" value="${rep.id}">
          <div class="campos">
            <label>Nome<input name="nome" required value="${h.escHtml(rep.nome)}"></label>
            <label>Login<input name="login" required value="${h.escHtml(rep.login || '')}" autocapitalize="none"></label>
            <label>Nova senha inicial<input name="senha_inicial" type="text" minlength="8" autocomplete="off" placeholder="vazio = manter"></label>
            <label>% de comissão<input name="comissao_pct" inputmode="decimal" value="${rep.comissao_pct}"></label>
            <label>Códigos (vírgula)<input name="cupons" value="${h.escHtml(cupons.join(', '))}"></label>
            <button>Salvar</button>
          </div>
        </form>`}
        <div class="rp-acoes">
          <a class="btn mini" href="/admin/representantes/ver?id=${rep.id}" target="_blank" rel="noopener">Ver como representante</a>
          ${rep.email ? `<form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="reenviar"><input type="hidden" name="id" value="${rep.id}"><button class="mini borda">Mandar link de nova senha</button></form>` : ''}
          <form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="${rep.ativo ? 'desativar' : 'ativar'}"><input type="hidden" name="id" value="${rep.id}"><button class="mini ${rep.ativo ? 'perigo' : ''}">${rep.ativo ? 'Desativar acesso' : 'Reativar acesso'}</button></form>
        </div>
      </div>
    </details>`;
  }).join('') || '<p class="vazio">Nenhum representante ainda. Os representantes do Painel aparecem aqui na próxima sincronização.</p>';

  const soma = f => lista.reduce((t, x) => t + (f(x) || 0), 0);
  const kpis = `<div class="kpis">
    <div class="kpi"><span>Representantes</span><b>${lista.filter(x => x.rep.ativo).length}</b><small>ativos de ${lista.length} cadastrados</small></div>
    <div class="kpi"><span>Vendido em ${nomeMes(mes)}</span><b>${reais(soma(x => x.r.mes_vendido))}</b><small>${soma(x => x.r.mes_vendas)} vendas com código</small></div>
    <div class="kpi"><span>Comissão de ${nomeMes(mes)}</span><b>${reais(soma(x => x.r.mes_comissao))}</b><small>só vendas pagas</small></div>
    <div class="kpi${soma(x => x.r.total_a_receber) ? ' alerta' : ''}"><span>A pagar</span><b>${reais(soma(x => x.r.total_a_receber))}</b><small>comissões ainda não pagas</small></div>
  </div>`;

  const conteudo = `<header class="cabeca"><div><h1>Representantes</h1><p>Toque num representante para ver contato, vendas, comissões e os controles.</p></div></header>
${avisos}${kpis}
<section class="cartao"><h2>Lista de representantes</h2>
  <div class="rp-cab" aria-hidden="true"><span>Nome e login</span><span>Códigos</span><span>${nomeMes(mes)}</span><span>A receber</span><span>Acesso</span><span></span></div>
  <div class="lista">${linhas}</div>
  <details class="rp novo"><summary><span class="rp-nome"><b>+ Cadastrar representante aqui (sem o Painel)</b></span></summary>
    <div class="rp-corpo"><form method="post" action="/api/admin/representante" class="bloco">
      <input type="hidden" name="acao" value="criar">
      <div class="campos">
        <label>Nome<input name="nome" required></label>
        <label>Login<input name="login" required autocapitalize="none" placeholder="ex.: nome.sobrenome"></label>
        <label>Senha inicial<input name="senha_inicial" type="text" minlength="8" required autocomplete="off"></label>
        <label>% de comissão<input name="comissao_pct" inputmode="decimal" placeholder="5"></label>
        <label>Códigos (vírgula)<input name="cupons" required></label>
        <button>Cadastrar</button>
      </div>
    </form></div></details>
  <p class="info ajuda">Login e senha inicial vêm do Painel da Hera. No 1º acesso em <b>heraevodiaperfumes.com.br/representante</b>, o representante cadastra CPF, e-mail e WhatsApp e troca a senha. Comissão e totais contam só vendas pagas (estorno e recusa não entram).</p>
</section>`;
  const html = molduraAdmin({ titulo: 'Representantes', ativo: 'representantes', conteudo, css: ADMIN_REP_CSS + ADMIN_REP_PAG_CSS });
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const ADMIN_REP_PAG_CSS = `
.lista{display:flex;flex-direction:column;gap:8px}
.rp-cab,.rp summary{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1.2fr) 150px 120px 150px 20px;gap:14px;align-items:center}
.rp-cab{padding:0 16px 8px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#88072B;font-weight:600}
.rp{border:1px solid #EADFD8;border-radius:14px;background:#fff;overflow:hidden;margin:0;padding:0}.rp.off{opacity:.65}.rp[open]{border-color:#C9A9B1;box-shadow:0 6px 20px rgba(59,11,24,.06)}
.rp summary{list-style:none;cursor:pointer;padding:13px 16px}.rp summary::-webkit-details-marker{display:none}.rp summary:hover{background:#FCF8F5}
.rp summary small{display:block;color:#7A4B56;font-size:12px;font-weight:400;margin-top:2px}
.rp-nome b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rp-cod{display:flex;gap:5px;flex-wrap:wrap}.tag{background:#F3E6E9;border-radius:6px;padding:2px 8px;font-size:12px;font-weight:600}
.rp-num .so-cel{display:none}.rp-num b{white-space:nowrap}.receber{color:#88072B}
.p-seta{display:block;width:10px;height:10px;justify-self:center;border-right:2px solid #88072B;border-bottom:2px solid #88072B;transform:translateY(-3px) rotate(45deg);transition:transform .2s}
.rp[open] .p-seta{transform:translateY(3px) rotate(225deg)}
.rp-corpo{border-top:1px solid #F0E6E0;padding:16px;background:#FDFBF9;display:flex;flex-direction:column;gap:14px}
.rp-dados{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
.rp h4,.bloco h4{margin:0 0 8px;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#88072B}
.rp dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 12px;margin:0}.rp dt{color:#7A4B56;font-size:12px;padding-top:1px}.rp dd{margin:0;word-break:break-word}
.pagos{list-style:none;margin:0;padding:0}.pagos li{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;padding:6px 0;border-bottom:1px solid #F0E6E0}.pagos li small{color:#7A4B56;flex:1 1 auto}
.bloco{background:#fff;border:1px solid #EADFD8;border-radius:12px;padding:14px}
.campos{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));align-items:end}
.rp-acoes{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.perigo{background:#fff;color:#9a1c1c;border:1px solid #e3b3b3}.perigo:hover{background:#fdf0f0}
.aviso-painel{background:#FFFBEF;border:1px solid #F0DFA8;border-radius:10px;padding:10px 12px;margin:0}
.rp.novo{margin-top:10px;border-style:dashed}.rp.novo summary{grid-template-columns:1fr}
.vazio{padding:24px;text-align:center;color:#7A4B56;background:#FCF8F5;border-radius:12px;margin:0}.ajuda{margin:16px 0 0}
@media (max-width:900px){
  .rp-cab{display:none}
  .rp summary{grid-template-columns:minmax(0,1fr) auto;gap:8px 12px}
  .rp-nome{grid-column:1}.rp-st{grid-column:2;grid-row:1}.rp-cod{grid-column:1/3}.rp-num{grid-column:auto}.p-seta{display:none}
  .rp-num .so-cel{display:block}.rp-rec{text-align:right;align-self:end}
  .rp-acoes{justify-content:stretch}.rp-acoes form,.rp-acoes button,.rp-acoes .btn{width:100%}
}`;
export const ADMIN_REP_CSS = `.reps h2{font-family:Marcellus,Georgia,serif;font-weight:400;font-size:21px;margin:0 0 10px}
.rep{border:1px solid #EADFD8;border-radius:14px;padding:14px 16px;margin:0 0 10px;background:#fff}.rep[open]{background:#FDFBF9}.rep.off{opacity:.6}.rep summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font-size:14px}
.rep form.campos{margin-top:12px}.rep .pagar{border-top:1px dashed #eadfd8;padding-top:12px}.info{font-size:13px;color:#7A4B56}.acoes{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.reps .ok{word-break:break-all}form.inline{display:inline}.mini{min-height:32px;padding:0 14px;font-size:12px}.borda{background:#fff;color:#3B0B18;border:1px solid #3B0B18}.pagos{font-size:13px;margin:10px 0 0;padding-left:18px}.pagos li{margin:4px 0}.st-off{background:#eee;color:#666}
`;

export async function salvarRepresentante(request, env, h) {
  const propria = new URL(request.url).origin;
  const origem = request.headers.get('Origin');
  if (origem && origem !== propria) return new Response('Origem não permitida', { status: 403 });
  const f = await request.formData();
  const volta = (msg, link) => Response.redirect(`${propria}/admin/representantes?repmsg=${encodeURIComponent(msg)}${link ? '&replink=' + encodeURIComponent(link) : ''}`, 303);
  const acao = String(f.get('acao') || '');
  const id = Number(f.get('id')) || 0;
  const agora = new Date().toISOString();
  const rep = id ? await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(id).first() : null;
  if (acao !== 'criar' && !rep) return volta('Representante não encontrado.');

  if (acao === 'criar' || acao === 'editar') {
    if (rep && rep.origem === 'painel') return volta('Esse representante é controlado pelo Painel: mude por lá.');
    const nome = String(f.get('nome') || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const login = normalizaLogin(f.get('login'));
    const senhaInicial = String(f.get('senha_inicial') || '');
    const pct = Number(String(f.get('comissao_pct') || '0').replace(',', '.'));
    const cupons = [...new Set(String(f.get('cupons') || '').split(/[,;\s]+/).map(h.normalizaCupom).filter(Boolean))];
    if (!nome) return volta('Digite o nome do representante.');
    if (!login) return volta('O login precisa ter de 3 a 64 caracteres: letras, números, ponto, hífen ou _.');
    if ((acao === 'criar' || senhaInicial) && (senhaInicial.length < 8 || senhaInicial.length > 128)) return volta('A senha inicial precisa ter pelo menos 8 caracteres.');
    if (!(pct >= 0 && pct <= 100)) return volta('A % de comissão precisa estar entre 0 e 100.');
    if (!cupons.length) return volta('Digite pelo menos um código promocional.');
    const marcas = cupons.map((_, i) => '?' + (i + 1)).join(',');
    const existem = ((await env.DB.prepare(`SELECT codigo FROM cupons WHERE codigo IN (${marcas})`).bind(...cupons).all()).results || []).map(c => c.codigo);
    const faltam = cupons.filter(c => !existem.includes(c));
    if (faltam.length) return volta(`Código não encontrado nos cupons do Painel: ${faltam.join(', ')}. Cadastre no Painel primeiro (ou espere a sincronização).`);
    const deOutro = ((await env.DB.prepare(`SELECT codigo FROM representante_cupons WHERE codigo IN (${marcas}) AND representante_id <> ?${cupons.length + 1}`)
      .bind(...cupons, id || -1).all()).results || []).map(c => c.codigo);
    if (deOutro.length) return volta(`O código ${deOutro.join(', ')} já é de outro representante.`);
    const mesmoLogin = await env.DB.prepare('SELECT id FROM representantes WHERE (login = ?1 OR email = ?1) AND id <> ?2').bind(login, id || -1).first();
    if (mesmoLogin) return volta('Esse login já está em uso.');

    let repId = id;
    if (acao === 'criar') {
      const r = await env.DB.prepare(`INSERT INTO representantes (nome, login, comissao_pct, ativo, senha_hash, precisa_cadastro, criado_em, atualizado_em)
        VALUES (?1, ?2, ?3, 1, ?4, 1, ?5, ?5)`).bind(nome, login, pct, await h.hashSenha(senhaInicial), agora).run();
      repId = r.meta && r.meta.last_row_id;
    } else {
      await env.DB.prepare('UPDATE representantes SET nome = ?2, login = ?3, comissao_pct = ?4, atualizado_em = ?5 WHERE id = ?1').bind(id, nome, login, pct, agora).run();
      if (senhaInicial) {
        await env.DB.prepare('UPDATE representantes SET senha_hash = ?2, precisa_cadastro = 1 WHERE id = ?1').bind(id, await h.hashSenha(senhaInicial)).run();
        await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(id).run();
      }
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM representante_cupons WHERE representante_id = ?1').bind(repId),
      ...cupons.map(c => env.DB.prepare('INSERT INTO representante_cupons (codigo, representante_id) VALUES (?1, ?2)').bind(c, repId)),
    ]);
    return volta(acao === 'criar' ? `${nome} cadastrado. Passe o login "${login}" e a senha inicial para ele entrar em /representante.` : `Dados de ${nome} salvos${senhaInicial ? ' (nova senha inicial: ele vai refazer o 1º acesso)' : ''}.`);
  }
  if (acao === 'reenviar') {
    if (!rep.ativo) return volta('Reative o acesso antes.');
    if (!rep.email) return volta('Esse representante ainda não cadastrou e-mail.');
    const r = await enviarLinkRep(env, h, request, rep, 'senha');
    if (r.enviado || r.link_teste) await env.DB.prepare('UPDATE representantes SET convite_enviado_em = ?2 WHERE id = ?1').bind(id, agora).run();
    return volta(r.enviado ? `Link de nova senha enviado para ${rep.email} (vale 1 hora).` : 'O e-mail não saiu. Tente de novo em instantes.', r.link_teste);
  }
  if (acao === 'desativar' || acao === 'ativar') {
    await env.DB.prepare('UPDATE representantes SET ativo = ?2, atualizado_em = ?3 WHERE id = ?1').bind(id, acao === 'ativar' ? 1 : 0, agora).run();
    if (acao === 'desativar') {
      await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(id).run();
      await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE representante_id = ?1 AND usado_em IS NULL').bind(id, agora).run();
    }
    return volta(acao === 'ativar' ? `Acesso de ${rep.nome} reativado.` : `Acesso de ${rep.nome} desativado. Ele saiu de todos os aparelhos.${rep.origem === 'painel' ? ' Atenção: se no Painel ele continuar ativo, a próxima sincronização reativa.' : ''}`);
  }
  if (acao === 'pagar') {
    const mes = String(f.get('mes') || '');
    const valor = Math.round(Number(String(f.get('valor') || '').replace(/\./g, '').replace(',', '.')) * 100);
    const pagoEm = String(f.get('pago_em') || '');
    if (!/^\d{4}-\d{2}$/.test(mes) || !/^\d{4}-\d{2}-\d{2}$/.test(pagoEm) || !(valor >= 0)) return volta('Confira o mês, o valor e a data do pagamento.');
    await env.DB.prepare(`INSERT INTO comissoes_pagas (representante_id, mes, valor_centavos, pago_em, criado_em) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(representante_id, mes) DO UPDATE SET valor_centavos = ?3, pago_em = ?4`).bind(id, mes, valor, pagoEm, agora).run();
    return volta(`Comissão de ${nomeMes(mes)} de ${rep.nome} marcada como paga (${reais(valor)} em ${dataBr(pagoEm)}).`);
  }
  if (acao === 'despagar') {
    const mes = String(f.get('mes') || '');
    await env.DB.prepare('DELETE FROM comissoes_pagas WHERE representante_id = ?1 AND mes = ?2').bind(id, mes).run();
    return volta(`Pagamento de ${nomeMes(mes)} desfeito.`);
  }
  return volta('Ação desconhecida.');
}

/* --------------------------------------------------------- arquivo do Painel */

export function statusAcesso(rep) {
  if (!rep.ativo) return 'desativado';
  if (!rep.senha_hash || !(rep.login || rep.email)) return 'sem login';
  return rep.precisa_cadastro ? 'aguardando 1º acesso' : 'ativo';
}

// Lista que o Painel manda. Preferência: hera-representantes.json (com e-mail, WhatsApp, acesso e pagamentos).
// Sem esse arquivo, monta a partir do campo "representante" de cada cupom do hera-cupons.json (sem e-mail = sem acesso ainda).
export function representantesDoPainel(listaReps, listaCupons, h) {
  const num = v => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
  const chaveNome = n => 'nome:' + String(n || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
  if (Array.isArray(listaReps)) {
    const out = [];
    for (const r of listaReps) {
      if (!r || typeof r !== 'object') continue;
      const nome = String(r.nome || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!nome) continue;
      const pct = num(r.comissao);
      const pagamentos = Array.isArray(r.pagamentos) ? r.pagamentos.map(p => ({
        mes: String(p && p.mes || ''), valor: Math.round(num(p && p.valor) * 100), pago_em: String(p && (p.pago_em || p.pagoEm) || '').slice(0, 10),
      })).filter(p => /^\d{4}-\d{2}$/.test(p.mes) && p.valor >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(p.pago_em)) : null;
      out.push({
        chave: r.id ? 'id:' + String(r.id).slice(0, 80) : chaveNome(nome), chaveNome: chaveNome(nome), nome,
        email: h.emailValido(r.email), telefone: h.soNumeros(r.whatsapp || r.telefone).slice(0, 13) || null,
        login: normalizaLogin(r.login), senha_inicial: typeof r.senha_inicial === 'string' && r.senha_inicial.length >= 8 && r.senha_inicial.length <= 128 ? r.senha_inicial : null,
        pct: pct >= 0 && pct <= 100 ? pct : null,
        cupons: [...new Set((Array.isArray(r.cupons) ? r.cupons : String(r.cupons || '').split(/[,;\s]+/)).map(h.normalizaCupom).filter(Boolean))],
        ativo: !(r.ativo === false || r.ativo === 0 || r.ativo === 'nao'),
        reenviar_em: Number.isFinite(Date.parse(r.reenviar_acesso_em || '')) ? new Date(Date.parse(r.reenviar_acesso_em)).toISOString() : null,
        pagamentos,
      });
    }
    return { fonte: 'hera-representantes.json', lista: out };
  }
  const grupos = new Map();
  for (const c of Array.isArray(listaCupons) ? listaCupons : []) {
    const nome = String(c && c.representante || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const codigo = h.normalizaCupom(c && c.codigo);
    if (!nome || !codigo || /^hera( perfumes)?$/i.test(nome)) continue;
    const k = chaveNome(nome);
    const g = grupos.get(k) || { chave: k, chaveNome: k, nome, email: null, telefone: null, login: null, senha_inicial: null, pct: null, cupons: [], ativo: false, reenviar_em: null, pagamentos: null, semContato: true };
    g.cupons.push(codigo);
    const pct = num(c.comissao); if (pct >= 0 && pct <= 100) g.pct = Math.max(g.pct ?? 0, pct);
    if (!(c.ativo === false || c.ativo === 0 || c.ativo === 'nao')) g.ativo = true;
    grupos.set(k, g);
  }
  return { fonte: 'hera-cupons.json', lista: [...grupos.values()] };
}

// Grava no site o que o Painel mandou. Nunca mexe em nada se a lista vier vazia.
// Representante do Painel que sumiu da lista: acesso desativado (não apaga, as vendas continuam no histórico).
export async function aplicarRepresentantesDoPainel(env, h, listaReps, listaCupons) {
  const { fonte, lista } = representantesDoPainel(listaReps, listaCupons, h);
  if (!lista.length) return `representantes do Painel: nenhum na lista (${fonte}), nada mudou`;
  const agora = new Date().toISOString();
  const existentes = (await env.DB.prepare('SELECT * FROM representantes').all()).results || [];
  const chaveNomeDe = n => 'nome:' + String(n || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
  const codigosNoSite = new Set(((await env.DB.prepare('SELECT codigo FROM cupons').all()).results || []).map(c => c.codigo));
  const vistos = new Set();
  let novos = 0, convites = 0, desativados = 0, senhas = 0, pendentes = 0;
  for (const r of lista) {
    let rep = existentes.find(x => x.painel_id === r.chave)
      || (r.email && existentes.find(x => x.email === r.email))
      || existentes.find(x => x.origem === 'painel' && chaveNomeDe(x.nome) === r.chaveNome)
      || existentes.find(x => !x.painel_id && chaveNomeDe(x.nome) === r.chaveNome);
    // e-mail/login já usados por outro representante: não troca (evita juntar duas pessoas)
    const emailDeOutro = r.email && existentes.find(x => (x.email === r.email || x.login === r.email) && (!rep || x.id !== rep.id));
    const loginDeOutro = r.login && existentes.find(x => (x.login === r.login || x.email === r.login) && (!rep || x.id !== rep.id));
    // depois que o representante fez o 1º acesso, o e-mail e o telefone que ELE cadastrou valem mais que os do Painel
    const fezCadastro = rep && rep.cadastro_em;
    const email = (r.semContato || fezCadastro || !r.email) ? (rep ? rep.email : null) : (emailDeOutro ? (rep ? rep.email : null) : r.email);
    const telefone = (r.semContato || fezCadastro || !r.telefone) ? (rep ? rep.telefone : null) : r.telefone;
    const login = r.login && !loginDeOutro ? r.login : (rep ? rep.login : null);
    const pct = r.pct ?? (rep ? rep.comissao_pct : 0);
    if (!rep) {
      const ins = await env.DB.prepare(`INSERT INTO representantes (nome, email, telefone, comissao_pct, ativo, criado_em, atualizado_em, origem, painel_id, login)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 'painel', ?7, ?8)`).bind(r.nome, email, telefone, pct, r.ativo ? 1 : 0, agora, r.chave, login).run();
      rep = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(ins.meta.last_row_id).first();
      existentes.push(rep); novos++;
    } else {
      const trocouLogin = !!rep.login && (rep.login || null) !== (login || null);
      await env.DB.prepare(`UPDATE representantes SET nome = ?2, email = ?3, telefone = ?4, comissao_pct = ?5, ativo = ?6, origem = 'painel', painel_id = ?7,
          atualizado_em = ?8, login = ?9 WHERE id = ?1`)
        .bind(rep.id, r.nome, email, telefone, pct, r.ativo ? 1 : 0, r.chave, agora, login).run();
      if (rep.ativo && !r.ativo) desativados++;
      if ((rep.ativo && !r.ativo) || trocouLogin) {
        await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(rep.id).run();
        await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE representante_id = ?1 AND usado_em IS NULL').bind(rep.id, agora).run();
      }
      rep = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(rep.id).first();
    }
    vistos.add(rep.id);
    // senha_inicial só vale para quem ainda não tem senha no site (representante novo ou com acesso pendente).
    // Quem já tem senha mantém a dela: o Painel manda os antigos sem senha_inicial, e isso nunca reseta nem desativa.
    // Novo sem senha_inicial (ou com menos de 8 caracteres): o cadastro é criado e o acesso fica pendente até a senha chegar.
    if (!rep.senha_hash && !(r.senha_inicial && rep.login)) pendentes++;
    if (r.senha_inicial && rep.login && !rep.senha_hash) {
      const marca = await h.hashDe('hera-rep:' + r.chave + ':' + r.senha_inicial);
      if (marca !== rep.senha_inicial_marca) {
        await env.DB.prepare('UPDATE representantes SET senha_hash = ?2, precisa_cadastro = 1, senha_inicial_marca = ?3, atualizado_em = ?4 WHERE id = ?1')
          .bind(rep.id, await h.hashSenha(r.senha_inicial), marca, agora).run();
        await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(rep.id).run();
        await env.DB.prepare('DELETE FROM rep_tentativas WHERE email = ?1').bind(rep.login).run();
        senhas++;
      }
    }
    // códigos: só os que existem no site e não são de outro representante
    const meus = r.cupons.filter(c => codigosNoSite.has(c));
    const deOutros = meus.length ? ((await env.DB.prepare(`SELECT codigo FROM representante_cupons WHERE codigo IN (${meus.map((_, i) => '?' + (i + 1)).join(',')}) AND representante_id <> ?${meus.length + 1}`)
      .bind(...meus, rep.id).all()).results || []).map(x => x.codigo) : [];
    const ficam = meus.filter(c => !deOutros.includes(c));
    if (ficam.length || r.cupons.length === 0) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM representante_cupons WHERE representante_id = ?1').bind(rep.id),
        ...ficam.map(c => env.DB.prepare('INSERT INTO representante_cupons (codigo, representante_id) VALUES (?1, ?2)').bind(c, rep.id)),
      ]);
    }
    // comissões pagas: a lista do Painel substitui a anterior
    if (r.pagamentos) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM comissoes_pagas WHERE representante_id = ?1').bind(rep.id),
        ...r.pagamentos.map(p => env.DB.prepare(`INSERT INTO comissoes_pagas (representante_id, mes, valor_centavos, pago_em, criado_em, origem) VALUES (?1, ?2, ?3, ?4, ?5, 'painel')
          ON CONFLICT(representante_id, mes) DO UPDATE SET valor_centavos = ?3, pago_em = ?4, origem = 'painel'`).bind(rep.id, p.mes, p.valor, p.pago_em, agora)),
      ]);
    }
    // "reenviar_acesso_em" do Painel: manda por e-mail um link para criar nova senha (só se o representante tiver e-mail)
    const precisaConvite = rep.ativo && rep.email && r.reenviar_em && r.reenviar_em > (rep.convite_enviado_em || '');
    if (precisaConvite) {
      const envio = await enviarLinkRep(env, h, null, rep, 'senha').catch(() => ({ enviado: false }));
      if (envio.enviado || envio.link_teste) {
        // guarda o maior entre "agora" e o pedido de reenvio, para o mesmo pedido não disparar outro e-mail
        const marca = [new Date().toISOString(), r.reenviar_em || ''].sort().pop();
        await env.DB.prepare('UPDATE representantes SET convite_enviado_em = ?2 WHERE id = ?1').bind(rep.id, marca).run();
        convites++;
      }
    }
  }
  // do Painel e sumiu da lista: desativa
  for (const x of existentes) {
    if (x.origem === 'painel' && x.ativo && !vistos.has(x.id)) {
      await env.DB.prepare('UPDATE representantes SET ativo = 0, atualizado_em = ?2 WHERE id = ?1').bind(x.id, agora).run();
      await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(x.id).run();
      desativados++;
    }
  }
  return `representantes do Painel (${fonte}): ${lista.length} na lista${novos ? ', ' + novos + ' novos' : ''}${senhas ? ', ' + senhas + ' senhas iniciais aplicadas' : ''}${pendentes ? ', ' + pendentes + ' aguardando senha inicial' : ''}${convites ? ', ' + convites + ' links de senha enviados' : ''}${desativados ? ', ' + desativados + ' desativados' : ''}`;
}

export async function representantesParaPainel(env) {
  const reps = (await env.DB.prepare('SELECT * FROM representantes ORDER BY nome').all().catch(() => ({ results: [] }))).results || [];
  const mes = mesBr(new Date().toISOString());
  const out = [];
  for (const rep of reps) {
    const r = await resumoRep(env, rep, mes);
    out.push({
      id: rep.painel_id && rep.painel_id.startsWith('id:') ? rep.painel_id.slice(3) : '', nome: rep.nome, ativo: !!rep.ativo,
      login: rep.login || '', acesso: statusAcesso(rep), primeiro_acesso_feito: !!rep.cadastro_em && !rep.precisa_cadastro, cadastro_em: rep.cadastro_em || '',
      cpf: rep.cpf || '', email: rep.email || '', whatsapp: rep.telefone || '', ultimo_acesso: rep.ultimo_acesso || '',
      comissao_pct: rep.comissao_pct, cupons: await cuponsDoRep(env, rep.id),
      mes, vendas_mes: r.mes_vendas, comissao_mes: r.mes_comissao / 100,
      vendas_total: r.total_vendas, comissao_total: r.total_comissao / 100,
      comissao_paga: r.total_paga / 100, comissao_a_receber: r.total_a_receber / 100,
      pagamentos: r.pagos.map(p => ({ mes: p.mes, valor: p.valor_centavos / 100, pago_em: p.pago_em })),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ moldura do painel (/admin) */
// Menu lateral + topo, igual em todas as páginas do painel. "ativo": pedidos | vendas | representantes | integracoes
export const ADMIN_BASE_CSS = `
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{font-family:Montserrat,Arial,sans-serif;background:#F6F3EF;color:#3B0B18;margin:0;font-size:14px}
a{color:#88072B}h1,h2,h3{font-family:Marcellus,Georgia,serif;font-weight:400;margin:0}
.app{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh}
.lado{background:#3B0B18;color:#F6EDE6;padding:22px 14px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:4px}
.marca{font-family:Marcellus,Georgia,serif;font-size:24px;letter-spacing:.12em;padding:0 10px 2px;color:#fff}
.marca small{display:block;font-family:Montserrat,Arial,sans-serif;font-size:10px;letter-spacing:.3em;color:#D9B98A;margin-top:2px}
.lado nav{display:flex;flex-direction:column;gap:2px;margin-top:22px}
.lado nav a{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;color:#F6EDE6;text-decoration:none;font-weight:500}
.lado nav a:hover{background:rgba(255,255,255,.08)}.lado nav a.ativo{background:#F6EDE6;color:#3B0B18;font-weight:600}
.lado nav svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;flex:none}
.lado .pe{margin-top:auto;font-size:12px;color:#D9B98A;padding:0 10px}.lado .pe a{color:#F6EDE6}
.conteudo{padding:28px 32px 56px;max-width:1240px;width:100%}
.cabeca{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:flex-end;justify-content:space-between;margin-bottom:20px}
.cabeca h1{font-size:32px}.cabeca p{margin:4px 0 0;color:#7A4B56}
.cartao{background:#fff;border:1px solid #EADFD8;border-radius:16px;padding:18px 20px;margin:0 0 18px}
.cartao>h2{font-size:21px;margin:0 0 12px}.cartao>h2 small{font-family:Montserrat,Arial,sans-serif;font-size:12px;color:#7A4B56;margin-left:8px}
.kpis{display:grid;gap:14px;grid-template-columns:repeat(4,minmax(0,1fr));margin:0 0 18px}@media (max-width:1100px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
.kpi{background:#fff;border:1px solid #EADFD8;border-radius:16px;padding:16px 18px}
.kpi span{display:block;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#7A4B56;font-weight:600}
.kpi b{display:block;font-family:Marcellus,Georgia,serif;font-weight:400;font-size:28px;margin-top:6px;color:#3B0B18}
.kpi small{color:#7A4B56}.kpi.alerta{border-color:#E9C46A;background:#FFFBEF}
.st{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;background:#f3e6e9;font-size:12px;font-weight:600;white-space:nowrap}
.st-aprovado,.st-entregue,.st-ok{background:#dff2e5;color:#1f6b3a}.st-pendente,.st-aguardando,.st-aguarda{background:#F5EBCA;color:#5b4300}
.st-separando{background:#E5ECFA;color:#23438f}.st-enviado{background:#E3F1F7;color:#14596e}.st-off{background:#eee;color:#666}
.ok{background:#dff2e5;color:#1f6b3a;padding:12px 16px;border-radius:12px;margin:0 0 16px;word-break:break-word}
label{display:grid;gap:5px;font-size:12px;font-weight:600;color:#7A4B56}
input,select{min-height:40px;border:1px solid #D9CBC4;border-radius:10px;padding:0 12px;font:500 14px Montserrat,Arial,sans-serif;color:#3B0B18;background:#fff;width:100%}
input:focus,select:focus{outline:2px solid #88072B33;border-color:#88072B}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;border:0;border-radius:999px;background:#3B0B18;color:#fff;font:600 13px Montserrat,Arial,sans-serif;cursor:pointer;padding:0 20px;text-decoration:none;white-space:nowrap}
button:hover,.btn:hover{background:#5a1428}
.mini{min-height:32px;padding:0 14px;font-size:12px}.borda{background:#fff;color:#3B0B18;border:1px solid #3B0B18}.borda:hover{background:#F6EDE6}
.tabela{width:100%;border-collapse:collapse}.tabela th,.tabela td{text-align:left;padding:11px 12px;border-bottom:1px solid #F0E6E0}
.tabela th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#88072B;font-weight:600}
.tabela tr:hover td{background:#FCF8F5}.rolar{overflow-x:auto}
.info{font-size:13px;color:#7A4B56}
@media (max-width:860px){
  .app{grid-template-columns:1fr}
  .lado{position:sticky;top:0;z-index:5;height:auto;padding:10px 12px;flex-direction:row;align-items:center;gap:10px;overflow-x:auto}
  .marca{font-size:18px;padding:0 4px}.marca small{display:none}
  .lado nav{flex-direction:row;margin:0;gap:4px}.lado nav a{padding:8px 12px;white-space:nowrap;font-size:13px}.lado nav svg{display:none}.lado .pe{display:none}
  .conteudo{padding:18px 14px 40px}.cabeca h1{font-size:26px}.kpi{padding:14px}.kpi b{font-size:22px}.kpis{gap:10px}.cartao{padding:16px 14px}
}`;

const ICONES = {
  pedidos: '<path d="M4 7h16l-1.5 12h-13z"/><path d="M9 7a3 3 0 0 1 6 0"/>',
  vendas: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  representantes: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c1.9.7 3.1 2.4 3.5 5.2"/>',
  midias: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M4 17l5-4 3 2.5 4-4.5 4 4"/>',
  integracoes: '<path d="M8 12h8M10 7H7a5 5 0 0 0 0 10h3M14 7h3a5 5 0 0 1 0 10h-3"/>',
};
// favicon do painel: a mesma pena do site (copiada do <link rel="icon"> do index.html)
const FAVICON_HERA = 'data:image/svg+xml;base64,PHN2ZyBpZD0iQ2FtYWRhXzEiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgdmVyc2lvbj0iMS4xIiB4bWxuczp4bGluaz0iaHR0cDovL3d3dy53My5vcmcvMTk5OS94bGluayIgdmlld0JveD0iODQgNDggNjgxIDExNjkiPgogIAogIDxkZWZzPgogICAgCiAgICA8bGluZWFyR3JhZGllbnQgaWQ9IkdyYWRpZW50ZV9zZW1fbm9tZSIgZGF0YS1uYW1lPSJHcmFkaWVudGUgc2VtIG5vbWUiIHgxPSIyOTkuNCIgeTE9IjQ3Mi41IiB4Mj0iNTQ5IiB5Mj0iNDczLjUiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjYjg4ZjNmIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iLjIiIHN0b3AtY29sb3I9IiNmM2RmODYiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIuNSIgc3RvcC1jb2xvcj0iI2I1OGIzYSIvPgogICAgICA8c3RvcCBvZmZzZXQ9Ii43IiBzdG9wLWNvbG9yPSIjZjNkZThiIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI2UwYmI2NCIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICA8L2RlZnM+CiAgCiAgPHBhdGggZmlsbD0iIzY1MTUyYiIgZD0iTTU1MS40LDUxMy41Yy03LjcsMTYuNS0xOC40LDMxLTMyLjEsNDMuN2wtMjguMSwyNmMtMTcuMywxNi0zMS42LDM0LTQxLjQsNTUuNi0xMC4xLDIyLjMtMTUuNCw0Ni0xNi42LDcwbC0xLjcsMzQuOC0uMyw0NS4xYy0uNS42LDAsMS4xLDAsMS42bC0uMyw0Mi42YzAsMS4yLjEsMS44LDEuMywybC0xLDcuNi0uMiwzNy4zYzAsMi41LjIsNC43LDEuMyw3LjMtLjgsMy0xLjEsNi42LTEuMSw5LjhsLjMsMzcuNWMuNy45LDIsLjcsMi44LjVsLTIuOSw5LjdjLS41LDEuNiwwLDIuOC4xLDQuNmwuMywzM2MxLjMtLjgsMi0xLjMsMy0xLjItMS4xLDMuNS0yLjgsNi41LTIuNiwxMS43LDI3LjgtNTguNCw3Ni41LTk4LjEsMTM0LjktMTI4LjZsNDQuNy0yMy4zYzIxLTExLDQwLjUtMjMuMiw1OC43LTM4LjMsMTguNC0xNS4yLDMzLjUtMzMuMSw0Ni4yLTUyLjcuNS4yLDEuNC0uMiwxLjcsMCwxLjEuMy40LDEsMCwxLjNsLTIsMS4zYy43LjcsMS41LjgsMi41LjktMTEuMSwyNC4yLTI4LDQ1LjEtNDguMyw2My41LTE4LjIsMTYuNS0zOC4yLDI5LjYtNTkuOSw0MS4xbC00Ny43LDI1LjRjLTYyLjUsMzMuMy0xMTIuMiw4NC0xMzAuOCwxNTIuMSwxMy43LTI1LjUsMzAtNDcsNTEuNC02NS41LDIwLjctMTcuOCw0My4yLTMxLjksNjcuOS00My4xbDM4LjUtMTcuNGMzOS4xLTE3LjcsNzQuNC00NS43LDk4LjMtODIuOC03LjksMTkuOC0yMC41LDM2LjctMzUuNiw1Mi41LTE5LjgsMjAuOC00My4zLDM1LjYtNjguNyw0OC4zbC01MCwyNC45Yy0xNS41LDguOC0yOS41LDE4LjUtNDIuOCwzMC4zLTI3LjIsMjQuMy01Mi40LDYzLjEtNTguOCw5OC45LDE3LjYtMzMsNDIuMi01OC43LDc0LjItNzYuNmwzNi45LTE4LjJjMjIuNS0xMS4xLDQzLjYtMjMuNSw2Mi40LTQwLjRsMTYuMy0xNi4zYy0xNC42LDI1LTM1LjUsNDQuNC01OS41LDU5LjlsLTM5LjEsMjJjLTM3LjgsMjEuMi02NC42LDQ1LjItODEuOSw4Ni02LjEsMTQuMy04LjYsMjguNy04LjIsNDQuMWwxLDQzYy4yLDgtNS44LDE1LjEtMTAuMywyMS4zLTUuMS02LTEwLjktMTIuOC0xMC43LTIwLjRsLjktNDEuOGMuMy0xNC44LTEuMy0yOC4yLTYuNy00Mi4xLTEyLjItMzEuMy0zMy41LTU3LjUtNjEuMS03Ni42LTEzLjUtOS4zLTI3LjMtMTYuNi00MS45LTI0LjEtMzAuOC0xNi4xLTU5LTM5LjItNzcuOS02OS4zLDMuMS4xLDQsMyw2LjIsNS4yLDIyLjIsMjIuOSw0OC42LDM5LjYsNzcuNiw1Mi4zLDQ3LjEsMjAuNSw3OS4xLDQ0LjcsMTA0LjYsOTEuNC0yLjYtMTYuNi05LjItMzEuMi0xNy4zLTQ1LjgtMTQuOC0yNy4xLTM1LjMtNDkuNi02MC40LTY3LjYtMTkuMS0xMy43LTM5LjYtMjMuMi02MC4zLTMzLjhsLTM1LjctMTguM2MtMzYuNy0yMS4zLTY2LjQtNTIuNC04My43LTkxLjUsMTQuNSwyMi41LDMxLjYsNDIsNTMuMyw1Ny45LDEzLjksMTAuMSwyNy45LDE4LjksNDMuOCwyNi4ybDQ4LjcsMjIuNGMxNiw3LjQsMjkuOSwxNi4zLDQ0LjMsMjYuNywyNy44LDIwLjIsNDksNDQuOSw2Ni42LDc1LjYtOC45LTM0LjQtMjcuOC02NS4xLTUyLjItOTEuMS0yNC4zLTI1LjgtNTMuNS00NS43LTg0LjUtNjIuMmwtMTMuOC03LjRjLTE3LjMtOS4yLTM0LjItMTcuNi01MC45LTI4LjEtMjYuNy0xNi43LTQ5LjgtMzcuNC02Ny43LTYzLjMtMTEuOC0xNy4xLTIxLjYtMzQuOS0yOC40LTU0LjksMzIuMiw2MC4xLDY5LjgsOTAuMSwxMjkuNywxMjAuNiw0NS45LDIzLjQsOTIuOCw0OC4xLDEyOC4yLDg2LjgsMTYuNiwxOC4xLDMwLjQsMzcuMyw0MC42LDU5LjIuNS0zLjctLjctNi42LTEuNi05LjRoM3MtLjYtMzkuNi0uNi0zOS42bC0yLjUtOC4zYy45LjIsMi4xLjUsMi41LDAsLjYtLjYuNi0xLjkuNi0yLjl2LTM0LjljMCwwLS4zLTcuMS0uMy03LjFsLTEtNGMuOSwwLDEuNS0uMiwxLjUtMXYtNDIuMWMtLjEsMC0uMy00LjgtLjMtNC44bC4yLTQ0LjJ2LTNjMCwwLS40LTQ5LjktLjQtNDkuOWwtMi4xLTM1LjJjLTEuMi0yMC43LTYtNDEtMTMuNi02MC44LTktMjMuNC0yMy45LTQyLjgtNDIuMi01OS43bC0yOS42LTI3LjVjLTE0LjYtMTMuNS0yNi0yOS4zLTMzLjctNDctMjQuNC01Ni42LDUuMS0xMzIuOCw0Ni44LTE3NS4zbDQ0LjYtNDUuNGMxNC40LTE0LjcsMjUuMi0zMS4xLDMzLjMtNDkuNy44LTEuOSwzLjUtMi45LDUuMS0yLjQsNSwxLjUsMTAuOSwyNS43LDI5LjYsNDVsMjYuMSwyNi45YzEyLjQsMTIuNywyNC42LDI0LjIsMzUuOCwzOC4yLDM2LDQ0LjksNTkuMiwxMTIuMywzNC40LDE2NS40Wk00MjUuMSw2ODEuM2M3LjctMzguMSwxNy45LTY0LDQ0LjgtOTMuMywxOS45LTIxLjYsNDEuNi0zNS42LDU5LjQtNTkuNywxNC41LTE5LjYsMjEtNDIuNiwxOS41LTY3LjQtMi42LTQzLjEtMjMuNy04NS44LTUzLjItMTE2LjVsLTMxLjktMzMuMWMtMTQuNy0xNS4yLTMwLjYtMzIuNS0zOS41LTUyLjgtNy43LDE1LjUtMTcuMiwyOS41LTI5LjYsNDIuMWwtMzUuNCwzNi4xLTMuMSwzLjNjLTE3LjEsMTguMi0zMS45LDM4LjQtNDEuOSw2MS45LTE4LjUsNDMuNS0yMy40LDkwLDYuNywxMjksOS4zLDEyLjEsMTkuOSwyMS45LDMwLjgsMzEuNywyLjgsMy4zLDUuNCw3LjIsOS42LDguOSwyOS43LDI1LjcsNDkuMiw1NC40LDU4LDkzbDMuNywxNi4xIi8+CiAgPHBhdGggZmlsbD0iI2VhOTlhMiIgZD0iTTQ0Ni43LDY4Mi44bC0zLjQsNy42Yy0xLjEsMC0xLjgsMS43LjEsMS43LS4yLjYtLjIsMS44LS44LDIuNC01LjksNS45LTQuOCwxNC4xLTkuMywxNC40LDEuMS0yNC4xLDYuNC00Ny43LDE2LjYtNzAsOS44LTIxLjYsMjQuMS0zOS42LDQxLjQtNTUuNmwyOC4xLTI2YzEzLjctMTIuNywyNC40LTI3LjIsMzIuMS00My43LDEuMi43LDEuNy4yLDIuMy0uOSwyMS45LTQwLjQsMTYuNC04NS41LS41LTEyNi43LDYuNC02LjQsNi4zLTE0LjIsMTEuMy0xMS4zLDE2LjMsMzcuOCwyMi45LDczLDE0LjcsMTE1LjcsMjEtNDksNy4yLTEwOC44LTE2LTE1NS4zLTE3LjYtMzUuMy0zNy44LTU4LjgtNjQtODYuOWwtMTMuNy0xNC43LTE3LjctMjAuMS0xNy44LTIxLjRjLTEwLjYtMTIuNy0xOC44LTI2LjEtMjUuNy00Mi4xLTYuNiwxMy41LTEyLjUsMjQuOS0yMS4xLDM2LjItMTkuOCwyNS45LTQxLjcsNDguOC02NCw3Mi45LTE3LjcsMTkuMS0zMy4yLDM4LjUtNDYuMSw2MS0yMy40LDQwLjUtMzkuMyw5Mi4xLTMyLjUsMTM4LjYsMS43LDExLjgsNC4yLDIzLjEsOS40LDMzLjUtNC40LTIwLjUtNi4yLTQwLjUtMi43LTYwLjgsNC42LTMuMSw3LTQuNCwxMS42LTEuNi0yLjEtMy40LTUuNi02LjktNC4yLTEwLjQsMi4xLTMuMSw4LjIuNiw4LjEsMCwuMS41LDAsMS4zLDEuMiwxLjUtNi44LDMxLjQtNS4xLDU5LjksOS4zLDg5LC41LDEsLjcsMS40LDIuMy44LDcuNiwxNy43LDE5LjEsMzMuNSwzMy43LDQ3bDI5LjYsMjcuNWMxOC4zLDE3LDMzLjEsMzYuNCw0Mi4yLDU5LjcsNy43LDE5LjksMTIuNCw0MC4xLDEzLjYsNjAuOC0uNS4zLS44LDEtMS4yLDIuM2wtNS41LTEwLjJjLTEuMi0yLjItMi41LTMuNy0zLTUuOS0xLjMtNi00LjktMTEuNS03LjgtMTYuOC05LTE2LjktMjAuNS0zMi0zNC4zLTQ1LjktOC4xLTguMS0xNS45LTE1LjMtMjUuMS0yMmwtMzAuMS0yMS45Yy0xOS4xLTEzLjktMzYuOC0yOC42LTUxLjctNDcuMy0yMC4yLTI1LjQtMzIuNC01NC40LTM1LjMtODYuOC03LjItNzguNywyNS43LTE1MS42LDc0LjQtMjExLjNsNDcuMi01NC43LDI3LjgtMzIuM2MyMi4zLTI2LDQ2LjQtNjAuNSw1NC4xLTk0LjUsNywzMS45LDI5LjgsNjUuOSw1MSw5MC41bDUyLjEsNjAuNywxMy42LDE1LjYsMjAuMiwyNC44YzM0LjQsNDIuMSw2MSwxMDEuOSw2Ni41LDE1Ni45LDUuNyw1Ni43LTguNiwxMDUuOC00OC42LDE0NS45LTEwLjMsMTAuNC0yMC41LDE5LjQtMzIuMiwyNy45bC0yOSwyMWMtMTguMSwxMy4xLTM0LjYsMjcuNi00OC42LDQ1LjItOS4xLDExLjUtMTYuOCwyMy0yMi41LDM1LjhaTTU2Ni41LDU0MC43bC0xMywxNGMtLjcuNy0zLjQuOS0yLjIsMy40bDE3LTE1LjdjNy4xLTYuNiwxMi42LTE0LjMsMTguNi0yMi43LDE2LTIyLjUsMjQuOC00OC42LDI2LjUtNzYuNSwyLjktNDkuNS0xMS4zLTk3LjYtMzQuOC0xNDAuNS0xMC44LTE5LjctMjIuNy0zNy43LTM3LjUtNTQuNmwtMjguNS0zMi42LTkuNi0xMC41Yy0xOS4xLTIwLjktMzcuNi00MS41LTUzLjgtNjQuOS0xMC45LTE1LjYtMTguNy0zMS41LTI0LjktNDkuNi0xMywzOS4zLTM2LjYsNjYuNi02Myw5Ni41bC0yMi4xLDI1LTEwLjEsMTEtMTUuOSwxOC4xYy0yNC40LDI3LjctNDQuOCw2MC01OC45LDk0LjItMTkuNSw0Ny41LTI4LjUsMTA3LjEtOC42LDE1NS40LDkuOCwyMy44LDI0LjgsNDUuNCw0NC45LDYxLjEtMTIuNC0xNS42LTIzLjktMjkuMS0zMS43LTQ2LjYtMTMuNC0zMC4yLTE4LjQtNjIuMi0xMy4zLTk1LjEsMTAuMS02NSw0MS4zLTExNi42LDg1LjQtMTY0bDM5LjEtNDJjMjMuNC0yNi4yLDQyLjQtNTEuMiw1NC4xLTg1LjksNy4yLDIwLjIsMTYuMiwzNy43LDI4LjUsNTQuNCwxNy43LDI0LjEsMzguMiw0NS4xLDU4LjgsNjYuOSw0Mi42LDQ1LjIsNzMuNyw5MSw4Ny44LDE1Mi40LDEyLjQsNTQsMi41LDEwNy42LTMyLjcsMTQ4LjlaTTI3Mi42LDUwMWMuOC0zLS42LTMuOS0xLjMtNS4xLS45LDIuMi4zLDMuNywxLjMsNS4xWiIvPgogIDxwYXRoIGZpbGw9IiNjNzg0OGMiIGQ9Ik0zOTMuNSw2NzUuMmwxMS40LDE2LjhjLjUsMi4yLDEuOCwzLjcsMyw1LjlsNS41LDEwLjJjLjQtMS4zLjctMiwxLjItMi4zbDIuMSwzNS4yYy0uNS40LS45LjYtMS45LDEuMWwtMi4zLDEuMWMtMS40LjctMS41LS42LTIuMS0xLjgsMSwwLDEuNS0uNywxLjEtMS43LTctMTguNS0xNS4xLTM1LjUtMjYuNy01MS44LTE5LjktMjgtNDUuMS01MC41LTczLjYtNjkuMy0yMC4zLTEzLjQtMzkuOS0yNi44LTU4LjQtNDIuNWwtMTguNS0xOC41Yy0yMy45LTI2LjctMzcuMy01OS4yLTQzLjEtOTQuMi05LjEtNTQuNi0uNS0xMDkuMiwyNS0xNTguMiwxMy45LTI2LjcsMzAuMS01Mi4xLDQ4LjgtNzUuOSwxNS41LTE5LjYsMzAuOS0zOC4yLDQ5LjQtNTQuOS0xLjEsNC41LTUuOCw1LjctNy42LDkuOC0xNS4yLDE3LjMtMjcuNywzNS41LTQwLjQsNTQuNi0xNC45LDIyLjMtMjcuMyw0NC45LTM4LjUsNjkuMy0yNC44LDUzLjctMzMsMTEzLTE4LjQsMTcxLDEyLjIsNDguNCw0MS42LDgwLjUsODIsMTA4LjFsMjkuMSwxOS45YzIxLjMsMTQuNiw0MC45LDMwLjQsNTguMyw0OS42bDE0LjQsMTguNFoiLz4KICA8cGF0aCBmaWxsPSIjYzc4MjhiIiBkPSJNNDM1LjUsNzQxLjZjLTEuNS40LTEuMSwyLjEuOSwxLjlsLTQuOC4yLDEuNy0zNC44YzQuNS0uMywzLjQtOC41LDkuMy0xNC40LjYtLjYuNi0xLjkuOC0yLjRsNC44LTcuMmMxNy43LTI2LjUsMzktNDkuOCw2NS41LTY4LjFsNDUuNS0zMS41YzE1LjgtMTAuOSwyOS45LTIyLjgsNDIuOC0zNy4yLDEzLjgtMTUuMywyMy43LTMyLjEsMzAuOC01MS4zLDIxLjEtNTcuNywxNC45LTEyNC41LTkuMS0xODAuNy0yMC43LTQ4LjUtNTQuNS0xMDAuMS04OS4xLTEzOS45LDE0LDExLDI0LjMsMjQuMywzNS44LDM3LjYsMjIuOCwyNy41LDQyLjksNTYuNCw1OS42LDg4LjIsMTUuOSwzMC4zLDI2LjQsNjEuOSwyOS4zLDk2LDIuOSwzNC0uMiw2Ni44LTEwLjgsOTguOC0xNC42LDQ0LjUtNDQuOSw3Ni40LTgzLjMsMTAyLjZsLTQxLjYsMjguNGMtNDEuNywzMC4zLTcwLjgsNjYuMS04OC4yLDExMy45WiIvPgogIDxwYXRoIGZpbGw9IiNiNjY2NzkiIGQ9Ik00MzEuMyw3ODguOGwuMy00NS4xLDQuOC0uMmMtMiwuMS0yLjQtMS41LS45LTEuOSwxLC45LDEuOS4yLDIuNC0uOCwyNS4yLTQ1LjMsNjUuMi04MC4xLDEwOC40LTEwOC41LDU0LjgtMzYsMTAwLjgtNjUsMTI1LjQtMTI5LjYsMjIuOC02MCwxNi41LTEyMi0yLjMtMTgxLjEsMTMuMSwyNS45LDIwLjgsNTIuNywyNS4xLDgwLjgsNS4yLDMzLjUsMi44LDY3LjMtNy40LDk5LjYtMTEuMSwzNS4yLTMxLjgsNjQuNi01OC44LDg5LjMtMzEuNSwyOC44LTcwLjMsNDguOC0xMDQsNzUtNDEuNSwzMi4yLTc0LjUsNzAuNy05MS4xLDEyMC44LjMsMS4yLS4zLDIuMi0xLjksMS44WiIvPgogIDxwYXRoIGZpbGw9IiNiMzVmNzYiIGQ9Ik00MDkuNSw3NzlsNS42LDExLjljLS4yLjUuMSwxLjMuOSwxLjEsMCwuNi0uMSwxLjEsMCwxLjUuMS40LjcuNywxLjEuNWwtLjIsNDQuMmMtOS45LTM1LjctMjUuNC02Ny42LTUwLjQtOTYuN2wtMjYtMjUuOWMtMTUuMy0xMy40LTMxLjctMjQuNS00OS4zLTM0LjhsLTQwLjUtMjMuNmMtMzIuNi0xOS02My4zLTQxLjUtODYuOC03Mi4yLTE2LjItMjEuNi0yNy43LTQ0LjktMzMuNi03MS40LTcuMy0zMi40LTguNi02Ni43LS43LTk5LjMtMS44LDQ4LjgsNi4yLDk0LjYsMjguNiwxMzYuNSwxOC45LDM1LjIsNDguMyw2Myw4Mi41LDgzLjRsMzguMiwyMi44LDMxLjIsMTguOGMzNy45LDIyLjgsODAuOCw2My45LDk5LjMsMTAzLjJaIi8+CiAgPHBhdGggZmlsbD0iI2IxNWQ3NCIgZD0iTTQzMi4yLDgzNWMtMS4yLS4yLTEuMy0uOC0xLjMtMmwuMy00Mi42Yy4zLjMuNS45LDEuNCwxLjYsMTYuMS0zNi45LDQwLjgtNjcsNzMuMi05My4zLDYyLjQtNTAuNiwxMzguNi02Ny44LDE4MS4zLTE0Mi43LDI0LjgtNDMuNCwzNC40LTkyLjksMzAuOC0xNDMtLjItMi45LTIuMi01LjEtLjMtOC4yLDE0LjIsNjYuNiw1LjUsMTM2LjEtNDAuNywxODkuMS0yMy4yLDI2LjctNDkuNSw0NS45LTc5LjUsNjMuNS0yMC4zLDExLjktNDAuNSwyMi42LTYwLjIsMzUuOC0yNC40LDE2LjMtNDYuMiwzNS4zLTY0LjEsNTguOC0xNy45LDIzLjYtMzAuOSw0OS0zOC43LDc3LjJsLTIuMiw1LjhaIi8+CiAgPHBhdGggZmlsbD0iI2FiM2Y2NyIgZD0iTTQxNCw4OTEuMWMuOSwyLDEuNCw0LjYsMy4xLDYuMXYzNC45YzAsMS0uMSwyLjMtLjcsMi45LS40LjQtMS42LjEtMi41LDAtMTEuMy00MC44LTMxLjItNzcuOC02MC0xMDkuOC0xNy0xOC45LTM1LjgtMzQuMy01Ni43LTQ4LjMtNDMtMjguNy04Ni41LTQyLjMtMTI4LjktNzgtMjAuNS0xNy4zLTM3LjYtMzctNTAuMi02MC44LTEyLjEtMjIuOS0yMC40LTQ2LjQtMjMuOC03Mi4zLDI0LDgxLjYsNzQuNCwxMjUuMywxNDguNiwxNjMuNWwyNS4yLDEzYzY0LjcsMzMuNCwxMTYuOCw4Mi4zLDE0NiwxNDguOVoiLz4KICA8cGF0aCBmaWxsPSIjYTkzYzY0IiBkPSJNNDM0LjIsOTM0LjljLS44LjItMi4xLjUtMi44LS41bC0uMy0zNy41YzEuNi0uMiwxLjItMS42LDEuOC0zLjEsMTEuMi0yNywyNi42LTUxLjMsNDUuNi03My40bDI4LjktMjljMjAuMi0xOC4yLDQyLjItMzMuMiw2Ni4zLTQ1LjdsMzMuMS0xN2M0Ny43LTI0LjYsOTQuNi01Ny45LDEyMi0xMDQuOCwxMC43LTE4LjMsMTktMzYuNiwyNC41LTU3LTEuNC0xLjgsMS4zLTIuNC45LS4yLTcuOCw0Ni40LTI3LjIsODcuMi02MC43LDExOS45LTE5LjYsMTkuMS00MS42LDM0LjQtNjUuNyw0Ny4ybC00NS43LDI0LjNjLTc1LjgsNDAuMy0xMjMuNSw5NS40LTE0Ny45LDE3Ni44WiIvPgogIDxwYXRoIGZpbGw9IiNhZTRjNmQiIGQ9Ik03NDUuMiw1MTcuOWMtNyw1NS4zLTM3LjMsMTAwLjctODEsMTM1LjMtMzkuNCwzMS4yLTgzLDQ5LjktMTIyLjMsNzguNi01NS44LDQwLjctOTAuMyw4Ni4zLTEwOC41LDE1MS41LDAtMS43LS45LTMtMi40LTMuNGwuMi0zNy4zYzEuNywwLDEuMi0xLjMsMS44LTIuNywxNy42LTQwLDQ0LTc0LjQsNzcuNy0xMDIuMiwyMy42LTE5LjUsNDktMzUuMSw3NS01MC45bDE2LjQtOS45YzIwLjUtMTIuNCw0MC44LTI0LjQsNTkuNS0zOS4zLDQyLjgtMzQsNjYtNjkuNyw4MC41LTEyMS4yLjItLjMsMS44LS41LDEuOCwwLDAsLjUtLjMsMS42LDEuMiwxLjVaIi8+CiAgPHBhdGggZmlsbD0iI2IwNGY2ZiIgZD0iTTEwNSw1MTJjNywyNi43LDE3LjIsNTIuNiwzMy41LDc1LjYsMjAuOCwyOS40LDQ3LjgsNTIuNiw3OC4yLDcxLjZsMjEuNiwxMy41LDM0LDIwLjFjNjQuOCwzOC4yLDExNC41LDgxLDE0NC43LDE1MC4zdjQyLjFjLjEuOC0uNS45LTEuNCwxLTE2LjgtNjUuNS01NC44LTExNC43LTExMC4xLTE1NC43LTQ0LjItMzItODcuNS00OC41LTEzMS45LTg3LTQwLjUtMzUuMi02NS4yLTc4LjktNzEuMy0xMzEuMy45LS45LDEuNy0xLjIsMi42LTFaIi8+CiAgPHBhdGggZmlsbD0iIzg3MjU0NyIgZD0iTTQxNi40LDk0My4ybC42LDM5LjZoLTNjLTEyLjctMzkuNy0zNC42LTc1LjMtNjQuNy0xMDUuMS0xOS43LTE5LjUtNDEuMy0zNS45LTY1LjEtNDkuOWwtMzQuNi0yMC40Yy0yMy43LTE0LTQ3LjMtMjcuMS02OS4zLTQzLjctMzcuNS0yOC4zLTY0LjYtNjYuNS03OC40LTExMC45LDEuOS0uNy42LTIuNCwxLjQtMy40LDI2LjEsNTcuMiw3MCw5Ny4xLDEyNC45LDEyOC40bDQ0LjcsMjUuNGMyMS4xLDEyLDQwLjgsMjUsNTkuOSw0MCwzNS40LDI3LjcsNjIuNiw1OS44LDgxLjgsMTAwLjMuNSwxLjEsMS41LjksMS44LS4zWiIvPgogIDxwYXRoIGZpbGw9IiM4MzIxNDMiIGQ9Ik03NDQsNjYwLjJjLTcuOCwyMS45LTE4LjQsNDIuOC0zMy4yLDYxLjYtMjkuNywzNy43LTYyLjUsNTctMTAyLjcsODAuNGwtNDIuMywyNC43Yy02MS41LDM1LjgtMTA5LjEsODYuNy0xMzEsMTU0LjMtMSwwLTEuOC40LTMsMS4ybC0uMy0zM2MwLTEuOC0uNi0zLS4xLTQuNi4xLjgsMS4xLDEuMiwxLjUuMywxOS4yLTQwLjUsNDcuNy03NC43LDgyLjktMTAyLjEsMTYuMi0xMi42LDMyLjMtMjMuNyw1MC4xLTMzLjlsNTUuOS0zMi4xYzQ3LjYtMjcuMyw5NS44LTY4LjQsMTE4LjYtMTE4LjEuOC0uNiwyLjQtLjIsMi42LjYuMS40LDAsLjcsMSwuOVoiLz4KICA8cGF0aCBmaWxsPSIjNGMxOTI1IiBkPSJNNzE5LjEsNzUzLjJjLTEsMC0xLjgtLjItMi41LS45bDItMS4zYy4zLS4yLDEtLjksMC0xLjMtLjMtLjEtMS4yLjMtMS43LDBsMTEuOS0yMC40Yy45LTEuNS42LTQuNiw0LTQuMS0yLjIsMi40LTIuNiwzLjgtMy41LDUuN2wtMTAuMSwyMi4xWiIvPgogIDxwYXRoIGZpbGw9IiM1YTFjMmUiIGQ9Ik03NDQsNjYwLjJjLS45LS4yLS45LS41LTEtLjktLjItLjgtMS44LTEuMS0yLjYtLjZsMTAuNS0yMi44Yy0xLDguOC00LjEsMTYuNS02LjksMjQuM1oiLz4KICA8cGF0aCBmaWxsPSIjOTQ0OTVmIiBkPSJNNzQ1LjIsNTE3LjljLTEuNS4yLTEuMS0xLTEuMi0xLjUsMC0uNS0xLjYtLjMtMS44LDAsMi42LTkuMSwzLjktMTguMiw1LjItMjcuNiwxLjMsMy45LjUsNy40LDAsMTEuM2wtMi4yLDE3LjhaIi8+CiAgPHBhdGggZmlsbD0iI2ZlZWJlYSIgZD0iTTM5Ny4xLDY3NS4yYzIuOSw1LjMsNi40LDEwLjksNy44LDE2LjhsLTExLjQtMTYuOGMuNy0uNiwxLjctLjIsMS42LjMsMCwuNC0uNCwxLC41LDEuNi4yLTEuMi41LTEuOCwxLjUtMS45WiIvPgogIDxwYXRoIGZpbGw9IiM5NjRiNjIiIGQ9Ik0xMDUsNTEyYy0uOS0uMi0xLjcsMC0yLjYsMS0uNy02LjItMi0xMi42LTEtMTkuMSwxLjMsNi41LDIuMSwxMi4zLDMuNiwxOC4xWiIvPgogIDxwYXRoIGZpbGw9IiM1NjI0MzAiIGQ9Ik0xMDMuMyw2NDkuNGMtLjgsMSwuNSwyLjctMS40LDMuNGwtNS44LTE4LjhjLjQtLjIsMSwuMSwxLjEuNGw2LjEsMTQuOVoiLz4KICA8cGF0aCBmaWxsPSIjZmNlM2U3IiBkPSJNNDQ4LjIsNjg0LjhsLTQuOCw3LjJjLTEuOSwwLTEuMi0xLjYtLjEtMS43bDMuNC03LjZjLjMuMy4yLDEuNC40LDEuNy4xLjMuNy4zLDEuMi40WiIvPgogIDxwYXRoIGZpbGw9IiNmZmUwZWEiIGQ9Ik00MTcuMSw4OTcuMmMtMS44LTEuNS0yLjMtNC4xLTMuMS02LjEuNy4zLDEuOC40LDIuMi0uNC4xLS4zLDAtLjMuNi0uNmwuNCw3LjFaIi8+CiAgPHBhdGggZmlsbD0iI2E2OGM5MSIgZD0iTTEzMC45LDQxNC4xYy0zLjgtMi0uNy00LjUtLjktOC42LjItLjQuNi0uNS43LS41LjYsMi45LjQsNS42LjIsOS4xWiIvPgogIDxwYXRoIGZpbGw9IiM5NjQxNWQiIGQ9Ik00MzMuMyw4ODMuM2wtMS4xLDMuOWMtMS4xLTIuNi0xLjMtNC43LTEuMy03LjMsMS41LjQsMi40LDEuNywyLjQsMy40WiIvPgogIDxwYXRoIGZpbGw9IiM5MzY2NzMiIGQ9Ik0xMDEsNDkxYy44LDEuOS0xLjYsMi41LTEuMi4yLS4zLTEuMSwxLjEtMS41LDEuMi0uMloiLz4KICA8cGF0aCBmaWxsPSJ1cmwoI0dyYWRpZW50ZV9zZW1fbm9tZSkiIGQ9Ik01NDguOCw0NjAuOWMtMi42LTQzLjEtMjMuNy04NS44LTUzLjItMTE2LjVsLTMxLjktMzMuMWMtMTQuNy0xNS4yLTMwLjYtMzIuNS0zOS41LTUyLjgtNy43LDE1LjUtMTcuMiwyOS41LTI5LjYsNDIuMWwtMzUuNCwzNi4xYy0uNywxLjUtMiwyLjctMy4xLDMuMy0xNy4xLDE4LjItMzEuOSwzOC40LTQxLjksNjEuOS0xOC41LDQzLjUtMjMuNCw4OS45LDYuNywxMjksOS4zLDEyLjEsMTkuOSwyMS45LDMwLjgsMzEuN2w5LjYsOC45YzI5LjcsMjUuNyw0OS4yLDU0LjQsNTgsOTNsMy43LDE2LjEsMSw2LjcsMS4xLTYuMmM3LjctMzguMSwxNy44LTY0LDQ0LjgtOTMuMywxOS45LTIxLjYsNDEuNi0zNS42LDU5LjQtNTkuNywxNC41LTE5LjYsMjEtNDIuNiwxOS41LTY3LjRaTTQ4OC43LDUxMS43Yy0xMS42LDE5LjMtMzIuMywyOS43LTUzLjgsMzIuNiwzLjcsMzIsMy4yLDY2LjEtMTAuNSw5NS4yLTEzLjctMjguNy0xNS40LTY1LTEwLjktOTUuNC0yOC45LTMuMy01NC45LTIxLjQtNjEuMi01MC40LTguMi0zOC4zLDE0LTY2LDQwLjQtOTEsMTIuNS0xMS44LDIzLjMtMjMuNywzMS40LTQwLDcuNSwxNC4xLDE2LjQsMjQuNiwyNywzNS4ybDE4LjEsMThjMTAuNSwxMS44LDE5LjgsMjQsMjQuNiwzOS4yLDYsMTksNS4yLDM5LjYtNS4xLDU2LjdaIi8+CiAgPHBhdGggZmlsbD0iI2Y4ZjZmMiIgZD0iTTU1My4xLDM4NS45YzE2LjksNDEuMSwyMi40LDg2LjMuNSwxMjYuNy0uNiwxLjEtMS4xLDEuNi0yLjMuOSwyNC44LTUzLjEsMS42LTEyMC41LTM0LjQtMTY1LjQtMTEuMi0xNC0yMy41LTI1LjQtMzUuOC0zOC4ybC0yNi4xLTI2LjljLTE4LjgtMTkuMy0yNC43LTQzLjUtMjkuNi00NS0xLjYtLjUtNC4zLjQtNS4xLDIuNC04LDE4LjYtMTguOCwzNS0zMy4zLDQ5LjdsLTQ0LjYsNDUuNGMtNDEuNyw0Mi41LTcxLjMsMTE4LjgtNDYuOCwxNzUuMy0xLjcuNi0xLjkuMi0yLjMtLjgtMTQuMy0yOS4xLTE2LjEtNTcuNi05LjMtODksOS40LTQzLjIsMzUuMi04Ny4zLDY1LjEtMTIwLjlsNDEtNDZjMTMtMTQuNiwyNC4xLTI5LjMsMzQuMi00Ni4xbDQuOCw4LjFjMTEuMywxNi40LDIzLjEsMzEuNywzNi42LDQ2LjQsMzcsNDAuNCw2Ni42LDcyLjQsODcuNiwxMjMuNFoiLz4KICA8cGF0aCBmaWxsPSIjZmVjNmQ2IiBkPSJNNDE3LjEsNzk0Yy0uNS4yLTEsMC0xLjEtLjUsMC0uNCwwLS45LDAtMS41LS4yLS43LjQtMS4yLDEtMXYzWiIvPgogIDxwYXRoIGZpbGw9IiM1ODFkMTEiIGQ9Ik0zNTYuMSwzNDAuMWwzLjEtMy4zYy0uNywxLjUtMiwyLjctMy4xLDMuM1oiLz4KICA8cGF0aCBmaWxsPSIjNTYxYzBmIiBkPSJNMzYxLjQsNTcxLjdjLTQuMy0xLjgtNi44LTUuNi05LjYtOC45bDkuNiw4LjlaIi8+CiAgPHBhdGggZmlsbD0iI2Y4ZjdmMiIgZD0iTTU2OC4yLDU0Mi40Yy0uOS0uMS0xLjUtLjctMS43LTEuNywzNS4yLTQxLjMsNDUuMS05NC45LDMyLjctMTQ4LjktMTQuMS02MS40LTQ1LjItMTA3LjItODcuOC0xNTIuNC0yMC42LTIxLjgtNDEuMS00Mi44LTU4LjgtNjYuOS0xMi4zLTE2LjctMjEuMy0zNC4yLTI4LjUtNTQuNC0xMS42LDM0LjctMzAuNiw1OS42LTU0LjEsODUuOWwtMzkuMSw0MmMtNDQuMiw0Ny40LTc1LjMsOTktODUuNCwxNjQtNS4xLDMyLjktLjEsNjQuOSwxMy4zLDk1LjEsNy44LDE3LjUsMTkuMywzMSwzMS43LDQ2LjYtMjAtMTUuOC0zNS0zNy4zLTQ0LjktNjEuMS0xOS45LTQ4LjItMTAuOS0xMDcuOSw4LjYtMTU1LjQsMTQuMS0zNC4yLDM0LjUtNjYuNSw1OC45LTk0LjJsMTUuOS0xOC4xLDEwLjEtMTEsMjIuMS0yNWMyNi40LTMwLDUwLTU3LjMsNjMtOTYuNSw2LjIsMTguMSwxNCwzNCwyNC45LDQ5LjYsMTYuMiwyMy4zLDM0LjcsNDQsNTMuOCw2NC45bDkuNiwxMC41LDI4LjUsMzIuNmMxNC44LDE3LDI2LjcsMzQuOSwzNy41LDU0LjYsMjMuNSw0Mi45LDM3LjgsOTEsMzQuOCwxNDAuNS0xLjcsMjgtMTAuNSw1NC0yNi41LDc2LjUtNS45LDguNC0xMS41LDE2LjEtMTguNiwyMi43WiIvPgogIDxwYXRoIGZpbGw9IiNmOGY3ZjIiIGQ9Ik01NjQuNCwzNzQuNmMtMTIuOS0zMC4xLTMwLjktNTgtNTIuOS04My4xbC0xNC4xLTE2LjFjLTI2LjUtMzAuMi01OC44LTU5LjMtNzMuMi05OS45LTEzLjksMzkuNi00NC45LDY3LjItNzEuNiw5Ny44bC03LjYsOC43Yy0xMi4yLDE0LTIzLjUsMjcuNS0zNCw0My0xOC43LDI3LjgtMzIuOSw1Ny40LTQwLjksODkuOWwtMi45LDE2LjRjLTMuNSwyMC4zLTEuOCw0MC40LDIuNyw2MC44LTUuMi0xMC40LTcuNy0yMS43LTkuNC0zMy41LTYuOC00Ni42LDkuMS05OC4xLDMyLjUtMTM4LjYsMTMtMjIuNSwyOC40LTQxLjksNDYuMS02MSwyMi4zLTI0LjEsNDQuMi00Nyw2NC03Mi45LDguNy0xMS4zLDE0LjUtMjIuNywyMS4xLTM2LjIsNi45LDE1LjksMTUuMSwyOS4zLDI1LjcsNDIuMWwxNy44LDIxLjQsMTcuNywyMC4xLDEzLjcsMTQuN2MyNi4yLDI4LjEsNDYuNCw1MS43LDY0LDg2LjksMjMuMiw0Ni40LDM2LjksMTA2LjMsMTYsMTU1LjMsOC4zLTQyLjcsMS42LTc3LjktMTQuNy0xMTUuN1oiLz4KICA8cGF0aCBmaWxsPSIjZmZlZGVlIiBkPSJNNTY4LjIsNTQyLjRsLTE3LDE1LjdjLTEuMi0yLjYsMS41LTIuNywyLjItMy40bDEzLTE0Yy4yLDEsLjgsMS41LDEuNywxLjdaIi8+CiAgPHBhdGggZmlsbD0iI2Y5YWZiNiIgZD0iTTI3Mi42LDUwMWMtMS0xLjQtMi4yLTIuOS0xLjMtNS4xLjcsMS4yLDIuMSwyLjIsMS4zLDUuMVoiLz4KICA8cGF0aCBmaWxsPSIjZDI4YTkyIiBkPSJNNTY0LjQsMzc0LjZjLTQuOS0yLjgtNC45LDQuOS0xMS4zLDExLjMtMjAuOS01MS01MC42LTgzLjEtODcuNi0xMjMuNC0xMy40LTE0LjctMjUuMy0yOS45LTM2LjYtNDYuNGwtNC44LTguMWMtMTAuMSwxNi43LTIxLjIsMzEuNS0zNC4yLDQ2LjFsLTQxLDQ2Yy0yOS45LDMzLjYtNTUuNyw3Ny43LTY1LjEsMTIwLjktMS4yLS4yLTEuMS0xLTEuMi0xLjUuMS42LTYtMy4xLTguMSwwLTEuNCwzLjUsMiw3LDQuMiwxMC40LTQuNi0yLjktNy4xLTEuNS0xMS42LDEuNmwyLjktMTYuNGM4LTMyLjUsMjIuMy02Mi4xLDQwLjktODkuOSwxMC40LTE1LjYsMjEuOC0yOSwzNC00M2w3LjYtOC43YzI2LjctMzAuNyw1Ny44LTU4LjMsNzEuNi05Ny44LDE0LjQsNDAuNiw0Ni43LDY5LjcsNzMuMiw5OS45bDE0LjEsMTYuMWMyMiwyNS4xLDQwLDUzLDUyLjksODMuMVoiLz4KICA8cGF0aCBmaWxsPSIjZmVlZGYyIiBkPSJNNDE1LjEsNzkwLjlsLTUuNi0xMS45Yy4yLTEsLjktMS40LDEuOS0xLjNsNC4xLDExLjdjLjguNS41LDEuNy0uNSwxLjVaIi8+CiAgPHBhdGggZmlsbD0iI2I3Njk3YiIgZD0iTTQxMC40LDc0MS41Yy42LDEuMS43LDIuNCwyLjEsMS44bDIuMy0xLjFjMS0uNSwxLjQtLjcsMS45LTEuMWwuMyw0OS45Yy0uNy0uMi0xLjIuMy0xLDEtLjguMi0xLjEtLjUtLjktMS4xLDEsLjIsMS4yLTEsLjUtMS41bC00LjEtMTEuN2MtNS4zLTE1LTEyLjctMjguNy0yMS44LTQyLjUtMzEuOS00OC41LTczLjctNzYtMTIwLjgtMTA3LTE4LTExLjgtMzQuOC0yMy43LTUwLjYtMzguNS0yMy42LTIyLTQyLjQtNDgtNTMuNy03OC4yLTEzLjEtMzUtMTYuNi03Mi41LTEwLjktMTA5LjcsNC41LTI5LDEyLjktNTYuNiwyNi4xLTgyLjQtMTcuNyw1Mi45LTI0LjQsMTA3LTEwLjEsMTYxLjcsMTEsNDEuOSwzNC41LDc4LjMsNjguMSwxMDUuOSwxOS44LDE2LjMsNDEuMSwyOS4xLDYyLjEsNDMuN2wyMS4zLDE0LjljMzMuNiwyMy41LDcwLjUsNjAsODkuMSw5NS43WiIvPgogIDxwYXRoIGZpbGw9IiM4ODA3MmIiIGQ9Ik00MzQuOCw1NDQuNGMtMi4yLTExLjgtNC4zLTIzLjMtMTAuMi0zNC40LTEuMy44LTIuNywyLjQtMy40LDQuMy0zLjgsOS43LTYuMywxOS43LTcuOCwyOS44LTI4LjktMy4zLTU0LjktMjEuMy02MS4yLTUwLjQtOC4zLTM4LjMsMTQtNjYsNDAuNC05MSwxMi41LTExLjgsMjMuMy0yMy43LDMxLjMtNDAsNy41LDE0LjEsMTYuNCwyNC42LDI3LDM1LjFsMTguMSwxOGMxMC41LDExLjgsMTkuOCwyNCwyNC42LDM5LjIsNiwxOSw1LjIsMzkuNi01LjEsNTYuNy0xMS42LDE5LjMtMzIuMywyOS43LTUzLjgsMzIuNloiLz4KICA8cGF0aCBmaWxsPSIjZjVlYmNhIiBkPSJNNDM0LjgsNTQ0LjRjMy43LDMyLDMuMiw2Ni4xLTEwLjUsOTUuMS0xMy43LTI4LjctMTUuMy02NS0xMC45LTk1LjQsMS41LTEwLjEsNC0yMC4xLDcuOC0yOS44LjctMS44LDItMy41LDMuNC00LjMsNS45LDExLDgsMjIuNiwxMC4yLDM0LjRaIi8+Cjwvc3ZnPg==';
export function molduraAdmin({ titulo, ativo, conteudo, css = '' }) {
  const item = (id, href, nome) => `<a href="${href}"${ativo === id ? ' class="ativo" aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONES[id]}</svg>${nome}</a>`;
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${titulo} · Painel Hera</title><link rel="icon" href="${FAVICON_HERA}">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Marcellus&family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${ADMIN_BASE_CSS}${css}</style></head><body><div class="app">
<aside class="lado"><div class="marca">HERA<small>PAINEL DA LOJA</small></div>
<nav aria-label="Painel">${item('pedidos', '/admin', 'Pedidos')}${item('vendas', '/admin#vendas', 'Vendas por código')}${item('representantes', '/admin/representantes', 'Representantes')}${item('midias', '/admin/midias', 'Mídias')}${item('integracoes', '/admin#integracoes', 'Integrações')}</nav>
<div class="pe"><a href="https://heraevodiaperfumes.com.br" target="_blank" rel="noopener">Abrir o site ↗</a></div></aside>
<main class="conteudo">${conteudo}</main></div></body></html>`;
}
