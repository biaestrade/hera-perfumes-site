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
  const r = await env.DB.prepare('SELECT mes, valor_centavos, pago_em FROM comissoes_pagas WHERE representante_id = ?1 ORDER BY mes DESC').bind(repId).all();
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
      return ok(await painel(env, request, rep, url.searchParams.get('mes')));
    }
    case 'POST /api/rep/sair': {
      const m = (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
      if (m) await env.DB.prepare('DELETE FROM rep_sessoes WHERE hash = ?1').bind(await h.hashDe(m[1])).run();
      return ok({ ok: true });
    }
    default: return h.json({ erro: 'Rota não encontrada.' }, 404, cors);
  }
}

async function login(request, env, h) {
  const corpo = await h.lerCorpo(request);
  const email = h.emailValido(corpo.email);
  const senha = String(corpo.senha || '');
  if (!email || !senha) throw new h.ErroCliente('Digite seu e-mail e sua senha.');
  const desde = new Date(Date.now() - 15 * 60e3).toISOString();
  const erros = await env.DB.prepare('SELECT COUNT(*) AS n FROM rep_tentativas WHERE email = ?1 AND em > ?2').bind(email, desde).first();
  if (erros && erros.n >= REP_MAX_TENTATIVAS) throw new h.ErroCliente('Muitas tentativas com senha errada. Espere 15 minutos ou use "Esqueci minha senha".');
  const rep = await env.DB.prepare('SELECT * FROM representantes WHERE email = ?1').bind(email).first();
  if (!rep || !rep.senha_hash || !(await h.senhaConfere(senha, rep.senha_hash))) {
    await env.DB.prepare('INSERT INTO rep_tentativas (email, em) VALUES (?1, ?2)').bind(email, new Date().toISOString()).run();
    throw new h.ErroCliente('E-mail ou senha incorretos.');
  }
  if (!rep.ativo) throw new h.ErroCliente('Seu acesso está desativado. Fale com a Hera.');
  await env.DB.prepare('DELETE FROM rep_tentativas WHERE email = ?1').bind(email).run();
  return { ok: true, sessao: await abrirSessaoRep(env, h, rep.id) };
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
  await env.DB.prepare('UPDATE representantes SET senha_hash = ?2, atualizado_em = ?3 WHERE id = ?1').bind(l.representante_id, await h.hashSenha(senha), agora).run();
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

export async function adminRepresentantesHtml(env, h, url) {
  const reps = (await env.DB.prepare('SELECT * FROM representantes ORDER BY ativo DESC, nome').all().catch(() => ({ results: null }))).results;
  if (!reps) return '<div class="reps"><h2>Representantes</h2><p>Falta atualizar o banco (migração 0018).</p></div>';
  const mes = mesBr(new Date().toISOString());
  const msg = url.searchParams.get('repmsg');
  const linkTeste = url.searchParams.get('replink');
  const avisos = (msg ? `<p class="ok">${h.escHtml(msg)}</p>` : '') +
    (linkTeste && (env.MODO || 'teste') === 'teste' ? `<p class="ok">Modo de teste, e-mail não configurado. Link de acesso: <a href="${h.escHtml(linkTeste)}">${h.escHtml(linkTeste)}</a></p>` : '');
  const linhas = [];
  for (const rep of reps) {
    const r = await resumoRep(env, rep, mes);
    const cupons = await cuponsDoRep(env, rep.id);
    const tel = String(rep.telefone || '');
    const mesesComVenda = [...new Set([mes, ...r.vendas.map(v => v.mes)])].sort().reverse();
    const sugestao = m => r.vendas.filter(v => v.mes === m).reduce((t, v) => t + v.comissao, 0);
    const opcoesMes = mesesComVenda.map(m => `<option value="${m}">${nomeMes(m)} — comissão ${reais(sugestao(m))}</option>`).join('');
    const pagos = r.pagos.map(p => `<li>${nomeMes(p.mes)}: ${reais(p.valor_centavos)} pago em ${dataBr(p.pago_em)}
      <form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="despagar"><input type="hidden" name="id" value="${rep.id}"><input type="hidden" name="mes" value="${p.mes}"><button class="mini borda">desfazer</button></form></li>`).join('');
    linhas.push(`<details class="rep${rep.ativo ? '' : ' off'}"><summary><b>${h.escHtml(rep.nome)}</b><span>${h.escHtml(cupons.join(', ') || 'sem código')}</span>
      <span>${rep.comissao_pct}%</span><span>mês: ${reais(r.mes_comissao)}</span><span>a receber: ${reais(r.total_a_receber)}</span>
      <span class="st ${rep.ativo ? (rep.senha_hash ? 'st-aprovado' : '') : 'st-off'}">${statusAcesso(rep)}</span>${rep.origem === 'painel' ? '<span class="st">pelo Painel</span>' : ''}</summary>
      ${rep.origem === 'painel' ? '<p class="info"><b>Controlado pelo Painel da Hera.</b> Nome, e-mail, WhatsApp, %, códigos, acesso e comissões pagas vêm do Painel a cada sincronização: mude por lá (o que for mudado aqui é sobrescrito).</p>' : ''}
      <form method="post" action="/api/admin/representante" class="campos">
        <input type="hidden" name="acao" value="editar"><input type="hidden" name="id" value="${rep.id}">
        <label>Nome<input name="nome" required value="${h.escHtml(rep.nome)}"></label>
        <label>E-mail<input name="email" type="email" required value="${h.escHtml(rep.email || '')}"></label>
        <label>WhatsApp<input name="telefone" value="${h.escHtml(tel)}"></label>
        <label>% de comissão<input name="comissao_pct" inputmode="decimal" value="${rep.comissao_pct}"></label>
        <label>Códigos (separados por vírgula)<input name="cupons" value="${h.escHtml(cupons.join(', '))}"></label>
        <button>Salvar</button>
      </form>
      <p class="info">Vendas pagas: ${r.total_vendas} · vendido ${reais(r.total_vendido)} · comissão total ${reais(r.total_comissao)} · paga ${reais(r.total_paga)}${rep.ultimo_acesso ? ' · último acesso ' + dataBr(rep.ultimo_acesso) : ''}</p>
      <div class="acoes">
        <form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="reenviar"><input type="hidden" name="id" value="${rep.id}"><button class="mini">Reenviar link de acesso</button></form>
        <form method="post" action="/api/admin/representante" class="inline"><input type="hidden" name="acao" value="${rep.ativo ? 'desativar' : 'ativar'}"><input type="hidden" name="id" value="${rep.id}"><button class="mini borda">${rep.ativo ? 'Desativar acesso' : 'Reativar acesso'}</button></form>
      </div>
      <form method="post" action="/api/admin/representante" class="campos pagar">
        <input type="hidden" name="acao" value="pagar"><input type="hidden" name="id" value="${rep.id}">
        <label>Marcar comissão como paga · mês<select name="mes">${opcoesMes}</select></label>
        <label>Valor pago (R$)<input name="valor" inputmode="decimal" placeholder="0,00" required></label>
        <label>Data do pagamento<input name="pago_em" type="date" value="${hojeBr()}" required></label>
        <button>Marcar como paga</button>
      </form>
      ${pagos ? `<ul class="pagos">${pagos}</ul>` : ''}
    </details>`);
  }
  return `<div class="reps"><h2>Representantes</h2>${avisos}
    <p class="info">Cadastre aqui quem vende com código. O representante recebe por e-mail um link (48 horas) para criar a senha e entra em <b>/representante</b>. Ele só vê as vendas pagas dos códigos dele, com o primeiro nome e a cidade da cliente.</p>
    ${linhas.join('') || '<p>Nenhum representante cadastrado ainda.</p>'}
    <details class="rep novo"${reps.length ? '' : ' open'}><summary><b>+ Cadastrar representante</b></summary>
      <form method="post" action="/api/admin/representante" class="campos">
        <input type="hidden" name="acao" value="criar">
        <label>Nome<input name="nome" required></label>
        <label>E-mail<input name="email" type="email" required></label>
        <label>WhatsApp<input name="telefone" placeholder="(11) 90000-0000"></label>
        <label>% de comissão<input name="comissao_pct" inputmode="decimal" placeholder="10"></label>
        <label>Códigos (os mesmos do Painel, separados por vírgula)<input name="cupons" required></label>
        <button>Cadastrar e mandar o link</button>
      </form></details></div>`;
}

export const ADMIN_REP_CSS = `.reps{background:#fff;border:1px solid #eadfd8;border-radius:14px;padding:16px;margin:0 0 16px}.reps h2{font-family:Georgia,serif;font-weight:400;font-size:20px;margin:0 0 10px}
.rep{border:1px solid #f0e6e0;border-radius:12px;padding:10px 12px;margin:0 0 10px}.rep.off{opacity:.6}.rep summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font-size:14px}
.rep form.campos{margin-top:12px}.rep .pagar{border-top:1px dashed #eadfd8;padding-top:12px}.info{font-size:13px;color:#7A4B56}.acoes{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.reps .ok{word-break:break-all}form.inline{display:inline}.mini{min-height:32px;padding:0 14px;font-size:12px}.borda{background:#fff;color:#3B0B18;border:1px solid #3B0B18}.pagos{font-size:13px;margin:10px 0 0;padding-left:18px}.pagos li{margin:4px 0}.st-off{background:#eee;color:#666}`;

export async function salvarRepresentante(request, env, h) {
  const propria = new URL(request.url).origin;
  const origem = request.headers.get('Origin');
  if (origem && origem !== propria) return new Response('Origem não permitida', { status: 403 });
  const f = await request.formData();
  const volta = (msg, link) => Response.redirect(`${propria}/admin?repmsg=${encodeURIComponent(msg)}${link ? '&replink=' + encodeURIComponent(link) : ''}#representantes`, 303);
  const acao = String(f.get('acao') || '');
  const id = Number(f.get('id')) || 0;
  const agora = new Date().toISOString();
  const rep = id ? await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(id).first() : null;
  if (acao !== 'criar' && !rep) return volta('Representante não encontrado.');

  if (acao === 'criar' || acao === 'editar') {
    const nome = String(f.get('nome') || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const email = h.emailValido(f.get('email'));
    const telefone = h.soNumeros(f.get('telefone')).slice(0, 13) || null;
    const pct = Number(String(f.get('comissao_pct') || '0').replace(',', '.'));
    const cupons = [...new Set(String(f.get('cupons') || '').split(/[,;\s]+/).map(h.normalizaCupom).filter(Boolean))];
    if (!nome) return volta('Digite o nome do representante.');
    if (!email) return volta('Confira o e-mail do representante.');
    if (!(pct >= 0 && pct <= 100)) return volta('A % de comissão precisa estar entre 0 e 100.');
    if (!cupons.length) return volta('Digite pelo menos um código promocional.');
    const marcas = cupons.map((_, i) => '?' + (i + 1)).join(',');
    const existem = ((await env.DB.prepare(`SELECT codigo FROM cupons WHERE codigo IN (${marcas})`).bind(...cupons).all()).results || []).map(c => c.codigo);
    const faltam = cupons.filter(c => !existem.includes(c));
    if (faltam.length) return volta(`Código não encontrado nos cupons do Painel: ${faltam.join(', ')}. Cadastre no Painel primeiro (ou espere a sincronização).`);
    const deOutro = ((await env.DB.prepare(`SELECT codigo FROM representante_cupons WHERE codigo IN (${marcas}) AND representante_id <> ?${cupons.length + 1}`)
      .bind(...cupons, id || -1).all()).results || []).map(c => c.codigo);
    if (deOutro.length) return volta(`O código ${deOutro.join(', ')} já é de outro representante.`);
    const mesmoEmail = await env.DB.prepare('SELECT id FROM representantes WHERE email = ?1 AND id <> ?2').bind(email, id || -1).first();
    if (mesmoEmail) return volta('Já existe um representante com esse e-mail.');

    let repId = id;
    if (acao === 'criar') {
      const r = await env.DB.prepare('INSERT INTO representantes (nome, email, telefone, comissao_pct, ativo, criado_em, atualizado_em) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)')
        .bind(nome, email, telefone, pct, agora).run();
      repId = r.meta && r.meta.last_row_id;
    } else {
      await env.DB.prepare('UPDATE representantes SET nome = ?2, email = ?3, telefone = ?4, comissao_pct = ?5, atualizado_em = ?6 WHERE id = ?1')
        .bind(id, nome, email, telefone, pct, agora).run();
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM representante_cupons WHERE representante_id = ?1').bind(repId),
      ...cupons.map(c => env.DB.prepare('INSERT INTO representante_cupons (codigo, representante_id) VALUES (?1, ?2)').bind(c, repId)),
    ]);
    if (acao === 'editar') return volta(`Dados de ${nome} salvos.`);
    const novo = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(repId).first();
    const r = await enviarLinkRep(env, h, request, novo, 'primeiro_acesso');
    if (r.enviado || r.link_teste) await env.DB.prepare('UPDATE representantes SET convite_enviado_em = ?2 WHERE id = ?1').bind(repId, agora).run();
    return volta(r.enviado ? `${nome} cadastrado. O link de primeiro acesso foi enviado para ${email}.` : `${nome} cadastrado, mas o e-mail não saiu. Use "Reenviar link de acesso".`, r.link_teste);
  }
  if (acao === 'reenviar') {
    if (!rep.ativo) return volta('Reative o acesso antes de reenviar o link.');
    if (!rep.email) return volta('Esse representante ainda não tem e-mail. Cadastre o e-mail no Painel.');
    const r = await enviarLinkRep(env, h, request, rep, 'primeiro_acesso');
    if (r.enviado || r.link_teste) await env.DB.prepare('UPDATE representantes SET convite_enviado_em = ?2 WHERE id = ?1').bind(id, agora).run();
    return volta(r.enviado ? `Novo link de acesso enviado para ${rep.email} (vale 48 horas).` : 'O e-mail não saiu. Tente de novo em instantes.', r.link_teste);
  }
  if (acao === 'desativar' || acao === 'ativar') {
    await env.DB.prepare('UPDATE representantes SET ativo = ?2, atualizado_em = ?3 WHERE id = ?1').bind(id, acao === 'ativar' ? 1 : 0, agora).run();
    if (acao === 'desativar') {
      await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(id).run();
      await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE representante_id = ?1 AND usado_em IS NULL').bind(id, agora).run();
    }
    return volta(acao === 'ativar' ? `Acesso de ${rep.nome} reativado.` : `Acesso de ${rep.nome} desativado. Ele saiu de todos os aparelhos.`);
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
  if (!rep.email) return 'sem e-mail (sem acesso)';
  return rep.senha_hash ? 'ativo' : (rep.convite_enviado_em ? 'aguardando 1º acesso' : 'convite não enviado');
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
    const g = grupos.get(k) || { chave: k, chaveNome: k, nome, email: null, telefone: null, pct: null, cupons: [], ativo: false, reenviar_em: null, pagamentos: null, semContato: true };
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
  let novos = 0, convites = 0, desativados = 0;
  for (const r of lista) {
    let rep = existentes.find(x => x.painel_id === r.chave)
      || (r.email && existentes.find(x => x.email === r.email))
      || existentes.find(x => x.origem === 'painel' && chaveNomeDe(x.nome) === r.chaveNome)
      || existentes.find(x => !x.painel_id && chaveNomeDe(x.nome) === r.chaveNome);
    // e-mail já usado por outro representante: não troca (evita juntar duas pessoas)
    const emailDeOutro = r.email && existentes.find(x => x.email === r.email && (!rep || x.id !== rep.id));
    const email = r.semContato ? (rep ? rep.email : null) : (emailDeOutro ? (rep ? rep.email : null) : r.email);
    const telefone = r.semContato ? (rep ? rep.telefone : null) : r.telefone;
    const pct = r.pct ?? (rep ? rep.comissao_pct : 0);
    if (!rep) {
      const ins = await env.DB.prepare(`INSERT INTO representantes (nome, email, telefone, comissao_pct, ativo, criado_em, atualizado_em, origem, painel_id)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 'painel', ?7)`).bind(r.nome, email, telefone, pct, r.ativo ? 1 : 0, agora, r.chave).run();
      rep = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(ins.meta.last_row_id).first();
      existentes.push(rep); novos++;
    } else {
      const trocouEmail = (rep.email || null) !== (email || null);
      await env.DB.prepare(`UPDATE representantes SET nome = ?2, email = ?3, telefone = ?4, comissao_pct = ?5, ativo = ?6, origem = 'painel', painel_id = ?7,
          atualizado_em = ?8, convite_enviado_em = CASE WHEN ?9 THEN NULL ELSE convite_enviado_em END,
          senha_hash = CASE WHEN ?9 THEN NULL ELSE senha_hash END WHERE id = ?1`)
        .bind(rep.id, r.nome, email, telefone, pct, r.ativo ? 1 : 0, r.chave, agora, trocouEmail && !!rep.email ? 1 : 0).run();
      if (rep.ativo && !r.ativo) desativados++;
      if ((rep.ativo && !r.ativo) || (trocouEmail && rep.email)) {
        await env.DB.prepare('DELETE FROM rep_sessoes WHERE representante_id = ?1').bind(rep.id).run();
        await env.DB.prepare('UPDATE rep_links SET usado_em = ?2 WHERE representante_id = ?1 AND usado_em IS NULL').bind(rep.id, agora).run();
      }
      rep = await env.DB.prepare('SELECT * FROM representantes WHERE id = ?1').bind(rep.id).first();
    }
    vistos.add(rep.id);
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
    // convite: primeiro e-mail sai sozinho; "reenviar_acesso_em" mais novo que o último envio manda de novo
    const precisaConvite = rep.ativo && rep.email && ((!rep.senha_hash && !rep.convite_enviado_em) || (r.reenviar_em && r.reenviar_em > (rep.convite_enviado_em || '')));
    if (precisaConvite) {
      const envio = await enviarLinkRep(env, h, null, rep, 'primeiro_acesso').catch(() => ({ enviado: false }));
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
  return `representantes do Painel (${fonte}): ${lista.length} na lista${novos ? ', ' + novos + ' novos' : ''}${convites ? ', ' + convites + ' convites enviados' : ''}${desativados ? ', ' + desativados + ' desativados' : ''}`;
}

export async function representantesParaPainel(env) {
  const reps = (await env.DB.prepare('SELECT * FROM representantes ORDER BY nome').all().catch(() => ({ results: [] }))).results || [];
  const mes = mesBr(new Date().toISOString());
  const out = [];
  for (const rep of reps) {
    const r = await resumoRep(env, rep, mes);
    out.push({
      id: rep.painel_id && rep.painel_id.startsWith('id:') ? rep.painel_id.slice(3) : '', nome: rep.nome, ativo: !!rep.ativo,
      acesso: statusAcesso(rep), tem_email: !!rep.email, convite_enviado_em: rep.convite_enviado_em || '', ultimo_acesso: rep.ultimo_acesso || '',
      comissao_pct: rep.comissao_pct, cupons: await cuponsDoRep(env, rep.id),
      mes, vendas_mes: r.mes_vendas, comissao_mes: r.mes_comissao / 100,
      vendas_total: r.total_vendas, comissao_total: r.total_comissao / 100,
      comissao_paga: r.total_paga / 100, comissao_a_receber: r.total_a_receber / 100,
      pagamentos: r.pagos.map(p => ({ mes: p.mes, valor: p.valor_centavos / 100, pago_em: p.pago_em })),
    });
  }
  return out;
}
