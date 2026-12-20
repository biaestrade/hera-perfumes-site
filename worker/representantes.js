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
    resumo_mes: { vendas: r.mes_vendas, vendido: r.mes_vendido, comissao: r.mes_comissao, paga: r.mes_paga, pago_em: r.mes_pago_em, a_receber: Math.max(0, r.mes_comissao - r.mes_paga) },
    resumo_total: { vendas: r.total_vendas, vendido: r.total_vendido, comissao: r.total_comissao, paga: r.total_paga, a_receber: r.total_a_receber },
    pagamentos: r.pagos.map(p => ({ mes: p.mes, valor: p.valor_centavos, pago_em: p.pago_em })),
    vendas,
  };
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
  .rp-acoes{justify-content:stretch}.rp-acoes form,.rp-acoes button{width:100%}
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
  integracoes: '<path d="M8 12h8M10 7H7a5 5 0 0 0 0 10h3M14 7h3a5 5 0 0 1 0 10h-3"/>',
};
export function molduraAdmin({ titulo, ativo, conteudo, css = '' }) {
  const item = (id, href, nome) => `<a href="${href}"${ativo === id ? ' class="ativo" aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONES[id]}</svg>${nome}</a>`;
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${titulo} · Painel Hera</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Marcellus&family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${ADMIN_BASE_CSS}${css}</style></head><body><div class="app">
<aside class="lado"><div class="marca">HERA<small>PAINEL DA LOJA</small></div>
<nav aria-label="Painel">${item('pedidos', '/admin', 'Pedidos')}${item('vendas', '/admin#vendas', 'Vendas por código')}${item('representantes', '/admin/representantes', 'Representantes')}${item('integracoes', '/admin#integracoes', 'Integrações')}</nav>
<div class="pe"><a href="https://heraevodiaperfumes.com.br" target="_blank" rel="noopener">Abrir o site ↗</a></div></aside>
<main class="conteudo">${conteudo}</main></div></body></html>`;
}
