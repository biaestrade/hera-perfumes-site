/**
 * Hera Perfumes — servidor da loja (Cloudflare Worker)
 *
 * Rotas:
 *   POST /api/cotacao       calcula o total do carrinho (preços oficiais + descontos + cupom)
 *   POST /api/pagar         registra o pedido e cria o pagamento no Mercado Pago (Checkout Pro)
 *   POST /api/mp-webhook    recebe o aviso do Mercado Pago e atualiza o pedido
 *   GET  /api/relatorio.csv planilha de vendas e comissões (pede usuário e senha)
 *   POST /api/newsletter    guarda o e-mail de quem quer receber promoções
 *   GET  /api/newsletter.csv planilha de cadastros da newsletter (mesma senha da planilha de vendas)
 *   POST /api/cadastrar     cria a conta com e-mail e senha (manda link para confirmar o e-mail)
 *   POST /api/login         entra com e-mail e senha
 *   POST /api/login-google  entra com a conta Google (botão "Continuar com Google")
 *   GET  /api/config        dados públicos que o site precisa (ID do Google)
 *   GET  /api/precos        preços em tempo real do Painel (hera-precos.json na pasta "Hera › Site" do Drive), guardados 60 s
 *   GET  /api/perfil        dados da cliente (nome, CPF, WhatsApp, endereço)
 *   POST /api/perfil        salva os dados da cliente
 *   POST /api/senha         cria ou troca a senha (cliente já conectada)
 *   POST /api/entrar        envia o link de entrada para o e-mail da cliente (também serve para "esqueci a senha")
 *   POST /api/entrar/confirmar  troca o link por uma sessão (a cliente fica conectada)
 *   GET  /api/minha-conta   pedidos da cliente conectada, com situação da entrega
 *   GET  /api/pedido-status?pedido=ID  pago | aguardando | recusado (página de volta do Mercado Pago)
 *   POST /api/pedido-visitante  compra sem conta: dados de entrega no próprio pedido (mesmo cálculo e pagamento do /api/pagar)
 *   POST /api/visitante/criar-conta  convite depois da compra sem conta: escolhe a senha e confirma pelo e-mail do pedido
 *   POST /api/sair          desconecta
 *   GET  /admin             painel da Hera para pôr rastreio e situação da entrega (mesma senha do relatório)
 *   POST /api/admin/pedido  salva o que foi preenchido no painel
 *   POST /api/admin/excluir tira do painel um pedido não pago (ou de teste); um pagamento que chegar depois traz o pedido de volta
 *   GET  /api/saude         mostra se o servidor está configurado (sem revelar segredos)
 *
 * Segredos (colados no painel do Cloudflare, nunca no código):
 *   MP_ACCESS_TOKEN    Access Token do Mercado Pago (de teste primeiro)
 *   MP_WEBHOOK_SECRET  "Assinatura secreta" das notificações do Mercado Pago
 *   RELATORIO_SENHA    senha para baixar a planilha de vendas e abrir o /admin
 *   PLANILHA_URL       endereço do Apps Script da planilha Google de e-mails (newsletter e clientes)
 *   PLANILHA_SEGREDO   senha combinada com o Apps Script (a mesma escrita lá)
 *   RESEND_API_KEY     chave do Resend (resend.com), que manda os e-mails de entrada e de "pedido enviado"
 *   SUPERFRETE_TOKEN   chave da SuperFrete (cotação de PAC, SEDEX, Jadlog e Loggi)
 *   BLING_CLIENT_ID / BLING_CLIENT_SECRET   aplicativo do Bling (pedidos e nota fiscal) — ver worker/bling.js
 *
 * A cada 30 minutos (cron em wrangler.toml) o Worker manda para o Drive o arquivo hera-site-dados.json,
 * que o Painel da Hera lê: cadastros, carrinhos e checkouts abandonados e a situação de entrega dos pedidos.
 *
 * Regras ajustáveis ficam em wrangler.toml, na seção [vars].
 * Os cupons ficam na tabela "cupons" do banco D1 (não no código, porque o repositório é público).
 */

import { servirMidia, rotaAdminMidia, paginaAdminMidias } from './midias.js';
import { emailBoasVindas, ASSUNTO_BOAS_VINDAS } from './email-boas-vindas.js';
import { paginaVerComo, dadosVerComo, rotaRep, salvarRepresentante, adminRepresentantesHtml, paginaAdminRepresentantes, ADMIN_REP_CSS, molduraAdmin, representantesParaPainel, comissaoDaVenda, aplicarRepresentantesDoPainel } from './representantes.js';
import { blingConfigurado, linkConectar, retornoBling, enviarPedidoBling, rodadaBling, notasParaPainel, statusBling, nomeSituacaoNfe, testarBling } from './bling.js';

const MP_API = 'https://api.mercadopago.com';
const MAX_ITENS = 30;
const MAX_QTD = 10;

export default {
  async scheduled(event, env, ctx) {
    // de 1 em 1 minuto: só confere se o Painel pediu "Ativar no site agora"
    if (event && event.cron === CRON_PEDIDO_PAINEL) {
      ctx.waitUntil(conferePedidoPainel(env).catch(e => console.error('pedido do painel', e && e.message)));
      return;
    }
    // etiquetas e status do envio na SuperFrete primeiro, para o hera-site-dados.json já sair com o envio atualizado
    ctx.waitUntil(rodadaEtiquetas(env).catch(e => console.error('etiquetas', e && e.message))
      .then(() => rodadaRastreio(env)).catch(e => console.error('rastreio', e && e.message))
      .then(() => blingConfigurado(env) ? produtosOficiais(env).then(of => rodadaBling(env, of)) : null).catch(e => console.error('bling', e && e.message))
      .then(() => emailsNotaFiscal(env)).catch(e => console.error('e-mail da nota', e && e.message))
      .then(() => enviarDadosPainel(env)).catch(e => console.error('dados do painel', e && e.message)));
    ctx.waitUntil(lembrarCarrinhos(env).catch(e => console.error('lembrete de carrinho', e && e.message)));
    ctx.waitUntil(rodadaAvisos(env).catch(e => console.error('avisos', e && e.message)));
    ctx.waitUntil(rodadaBoasVindas(env).catch(e => console.error('boas-vindas', e && e.message)));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/admin') return await painelAdmin(request, env);
    if (url.pathname === '/admin/representantes' || url.pathname === '/admin/representantes/') {
      if (!env.RELATORIO_SENHA) return new Response('Defina o segredo RELATORIO_SENHA no Cloudflare.', { status: 503 });
      if (!senhaAdminOk(request, env)) return pedeSenha();
      return await paginaAdminRepresentantes(request, env, helpersRep());
    }
    if (url.pathname === '/admin/representantes/ver') {
      if (!senhaAdminOk(request, env)) return pedeSenha();
      return await paginaVerComo(request, env, helpersRep());
    }
    if (url.pathname === '/admin/midias' || url.pathname === '/admin/midias/') {
      if (!env.RELATORIO_SENHA) return new Response('Defina o segredo RELATORIO_SENHA no Cloudflare.', { status: 503 });
      if (!senhaAdminOk(request, env)) return pedeSenha();
      return await paginaAdminMidias(request, env, helpersRep());
    }
    if (!url.pathname.startsWith('/api/')) {
      // ambiente de teste: o próprio Worker serve as páginas do site
      if (env.ASSETS && request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || /^\/p\/[^/]+\/?$/.test(url.pathname))) {
        return await paginaComPrevia(env, url);
      }
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response('Não encontrado', { status: 404 });
    }

    const cors = cabecalhosCors(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }

    try {
      // Área do Representante (/api/rep/...): login próprio, separado da conta de cliente
      if (url.pathname.startsWith('/api/rep/')) return await rotaRep(request, env, url, cors, helpersRep());
      // mídias dos representantes: arquivo por endereço assinado e envio pelo /admin/midias
      if (request.method === 'GET' && url.pathname.startsWith('/api/midia/')) return await servirMidia(request, env, url);
      if (request.method === 'POST' && url.pathname.startsWith('/api/admin/midia/')) {
        if (!senhaAdminOk(request, env)) return pedeSenha();
        return await rotaAdminMidia(request, env, url, helpersRep());
      }
      switch (`${request.method} ${url.pathname}`) {
        case 'POST /api/cotacao':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await cotacao(request, env), 200, cors);
        case 'POST /api/pagar':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await pagar(request, env), 200, cors);
        case 'POST /api/pedido-visitante': // compra sem conta
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await pedidoVisitante(request, env, ctx), 200, cors);
        case 'POST /api/visitante/criar-conta': // convite "Crie uma senha" depois da compra sem conta
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await criarContaVisitante(request, env), 200, cors);
        case 'POST /api/mp-webhook':
          return await webhook(request, env, url, ctx);
        case 'GET /api/bling/conectar':
          if (!senhaAdminOk(request, env)) return pedeSenha();
          if (!blingConfigurado(env)) return new Response('Faltam os segredos BLING_CLIENT_ID e BLING_CLIENT_SECRET no Cloudflare.', { status: 503 });
          return Response.redirect(await linkConectar(env), 302);
        case 'GET /api/bling/retorno':
          return await retornoBling(url, env);
        case 'GET /api/bling/status':
          if (!senhaAdminOk(request, env)) return pedeSenha();
          return json(await statusBling(env));
        case 'POST /api/superfrete/criar': {
          if (!senhaAdminOk(request, env)) return pedeSenha();
          const f = await request.formData();
          const id = String(f.get('id') || '');
          await env.DB.prepare('UPDATE pedidos SET superfrete_tentativas = 0, superfrete_erro = NULL WHERE id = ?1').bind(id).run();
          let msg = 'criada';
          try { const r = await etiquetaSuperFrete(env, id, true); if (!r) msg = 'nada'; } catch (e) { msg = 'erro'; }
          return Response.redirect(new URL(`/admin?etiqueta=${encodeURIComponent(id)}&r=${msg}#p-${encodeURIComponent(id)}`, request.url).toString(), 303);
        }
        case 'POST /api/superfrete/webhook':
          return await webhookSuperFrete(request, env, ctx);
        case 'POST /api/superfrete/ligar-aviso': {
          if (!senhaAdminOk(request, env)) return pedeSenha();
          const origem = request.headers.get('Origin');
          if (origem && origem !== url.origin) return new Response('Origem não permitida', { status: 403 });
          let r = 'ligado';
          try { await ligarWebhookSuperFrete(env, url.origin); } catch (e) { console.error('aviso da SuperFrete', e && e.message); r = 'erro'; }
          await env.DB.prepare("DELETE FROM sincronia WHERE nome = 'conexoes'").run().catch(() => {});
          return Response.redirect(new URL(`/admin?aviso_sf=${r}`, request.url).toString(), 303);
        }
        case 'POST /api/bling/reenviar': {
          if (!senhaAdminOk(request, env)) return pedeSenha();
          const f = await request.formData();
          const id = String(f.get('id') || '');
          await env.DB.prepare('UPDATE pedidos SET bling_tentativas = 0, bling_erro = NULL WHERE id = ?1').bind(id).run();
          let msg = 'enviado';
          try { await enviarPedidoBling(env, id, await produtosOficiais(env)); await emailsNotaFiscal(env).catch(() => {}); } catch (e) { msg = 'erro'; }
          return Response.redirect(new URL(`/admin?bling=${encodeURIComponent(id)}&r=${msg}#p-${encodeURIComponent(id)}`, request.url).toString(), 303);
        }
        case 'POST /api/newsletter':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await newsletter(request, env, ctx), 200, cors);
        case 'GET /api/newsletter.csv':
          return await newsletterCsv(request, env);
        case 'POST /api/cadastrar':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await cadastrar(request, env), 200, cors);
        case 'POST /api/login':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await login(request, env), 200, cors);
        case 'POST /api/login-google':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await loginGoogle(request, env, ctx), 200, cors);
        case 'GET /api/precos': {
          // público e só leitura: {atualizado_em, precos: {id: {preco, preco_de, esgotado}}}. Erro: precos vazio (o site usa o produtos.json)
          const d = await precosPainel(env, ctx).catch(() => ({ atualizado_em: null, precos: {} }));
          return json({ atualizado_em: d.atualizado_em, precos: d.precos }, 200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' });
        }
        case 'GET /api/pedido-status': {
          // página de volta do Mercado Pago: só diz se o pedido já foi pago (nada de dados da cliente)
          const id = String(url.searchParams.get('pedido') || '').slice(0, 40);
          const p = /^HERA-[\w-]+$/.test(id) ? await env.DB.prepare('SELECT status FROM pedidos WHERE id = ?1').bind(id).first() : null;
          const st = !p ? 'desconhecido' : String(p.status || '').startsWith('aprovado') ? 'pago' : /^(recusado|estornado)$/.test(p.status) ? 'recusado' : 'aguardando';
          return json({ status: st }, 200, { ...(cors || {}), 'Cache-Control': 'no-store' });
        }
        case 'GET /api/config':
          return json({ google_client_id: env.GOOGLE_CLIENT_ID || '' }, 200, { ...(cors || {}), 'Cache-Control': 'public, max-age=300' });
        case 'GET /api/perfil':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await lerPerfil(request, env), 200, cors);
        case 'POST /api/perfil':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await salvarPerfil(request, env, ctx), 200, cors);
        case 'POST /api/senha':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await trocarSenha(request, env), 200, cors);
        case 'POST /api/entrar':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await entrar(request, env), 200, cors);
        case 'POST /api/entrar/confirmar':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await confirmarEntrada(request, env, ctx), 200, cors);
        case 'POST /api/carrinho':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await salvarCarrinho(request, env), 200, cors);
        case 'GET /api/newsletter/sair':
          return await sairDaNewsletter(url, env);
        case 'GET /api/lembrete/sair':
          return await sairDosLembretes(url, env);
        case 'GET /api/carrinho':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await lerCarrinho(request, env), 200, cors);
        case 'GET /api/minha-conta':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await minhaConta(request, env), 200, cors);
        case 'POST /api/sair':
          if (!cors) return json({ erro: 'Origem não permitida.' }, 403);
          return json(await sair(request, env), 200, cors);
        case 'POST /api/admin/pedido':
          return await salvarAdmin(request, env);
        case 'POST /api/admin/excluir':
          return await excluirAdmin(request, env);
        case 'GET /api/admin/ver-representante':
          if (!senhaAdminOk(request, env)) return pedeSenha();
          return await dadosVerComo(request, env, url, helpersRep());
        case 'POST /api/admin/representante':
          if (!senhaAdminOk(request, env)) return pedeSenha();
          return await salvarRepresentante(request, env, helpersRep());
        case 'GET /api/relatorio.csv':
          return await relatorio(request, env, url);
        case 'POST /api/painel/sincronizar': {
          // manda os dados para o Painel agora (no máximo 1 vez por minuto) e mostra só o resultado do envio
          const ult = await env.DB.prepare("SELECT em FROM sincronia WHERE nome = 'painel'").first().catch(() => null);
          if (!(ult && Date.now() - Date.parse(ult.em) < 60_000)) { try { await enviarDadosPainel(env); } catch (e) {} }
          const res = await env.DB.prepare("SELECT em, ok, resultado FROM sincronia WHERE nome = 'painel'").first().catch(() => null);
          return json(res || { erro: 'ainda não sincronizou' }, 200, cors || {});
        }
        case 'GET /api/saude':
          return json({
            ok: true,
            modo: env.MODO || 'teste',
            mercado_pago_configurado: !!env.MP_ACCESS_TOKEN,
            assinatura_webhook_configurada: !!env.MP_WEBHOOK_SECRET,
            relatorio_configurado: !!env.RELATORIO_SENHA,
            frete_embutido: Number(env.FRETE_EMBUTIDO) || 0,
            frete_cliente_pct: Number(env.FRETE_CLIENTE_PCT ?? 100),
            frete_configurado: !!env.SUPERFRETE_TOKEN && String(env.FRETE_CEP_ORIGEM || '').replace(/\D/g, '').length === 8,
            email_configurado: !!env.RESEND_API_KEY,
            google_configurado: !!env.GOOGLE_CLIENT_ID,
            planilha_configurada: !!(env.PLANILHA_URL && env.PLANILHA_SEGREDO),
            banco_configurado: !!env.DB,
          }, 200, cors || {});
        default:
          return json({ erro: 'Rota não encontrada.' }, 404, cors || {});
      }
    } catch (e) {
      if (e instanceof ErroCliente) return json({ erro: e.message, ...(e.esgotados ? { esgotados: e.esgotados } : {}), ...(e.precosNovos ? { precos_novos: e.precosNovos } : {}) }, 400, cors || {});
      console.error('erro inesperado', e && e.stack || e);
      return json({ erro: 'Não foi possível concluir agora. Tente de novo em instantes.' }, 500, cors || {});
    }
  },
};

class ErroCliente extends Error {}
// perfume marcado com "esgotado": true no produtos.json: o servidor recusa e diz quais saíram do carrinho
const MSG_ESGOTADO = 'Esse perfume esgotou e saiu do seu carrinho.';
function erroEsgotado(ids) { const e = new ErroCliente(MSG_ESGOTADO); e.esgotados = ids; return e; }

// o que a Área do Representante (representantes.js) usa daqui
function helpersRep() {
  return { json, lerCorpo, ErroCliente, emailValido, tokenNovo, hashDe, escHtml, mandarEmail, moldeEmail,
    hashSenha, senhaConfere, senhaValida, normalizaCupom, soNumeros, cpfValido };
}

/* ------------------------------------------------------------------ regras */

function regras(env) {
  const num = (v, padrao) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : padrao;
  };
  return {
    descontoBasePct: num(env.DESCONTO_BASE_PCT, 5),
    // "sim": os 5% também valem pagando online; "nao": só pelo WhatsApp
    descontoBaseNoOnline: String(env.DESCONTO_BASE_NO_ONLINE || 'sim').toLowerCase() !== 'nao',
    // "maior": vale o maior desconto entre os 5% e o cupom; "somar": soma os dois
    combinar: String(env.COMBINAR_DESCONTOS || 'maior').toLowerCase() === 'somar' ? 'somar' : 'maior',
    freteCentavos: Math.max(0, Math.round(num(env.FRETE_CENTAVOS, 0))),
    // desconto extra pagando com Pix pelo site (só nos perfumes, não no frete; soma com o código promocional)
    pixDescontoPct: Math.min(Math.max(num(env.PIX_DESCONTO_PCT, 5), 0), 50),
    descontoMaxPct: 90,
  };
}

/* ------------------------------------------------------------------- frete */
// Cotação pela SuperFrete (PAC e SEDEX dos Correios, sem contrato). Sem o segredo SUPERFRETE_TOKEN, vale o frete fixo FRETE_CENTAVOS.
// Caixas simuladas pelo Fernando (cm) e peso estimado já embalado (kg): frasco + caixinha do perfume + caixa de envio e proteção.
const CAIXAS = {
  P: { width: 16.5, length: 11, height: 7, weight: 0.3 },  // 30 a 50 ml
  M: { width: 19, length: 14, height: 10, weight: 0.55 },  // 70 a 125 ml
  G: { width: 27, length: 18, height: 9, weight: 0.85 },   // mais de 125 ml (até 200 ml) e kits
};
const SERVICOS_FRETE = { 1: 'PAC', 2: 'SEDEX', 17: 'Mini Envios', 3: 'Jadlog', 31: 'Loggi', 33: 'J&T Express' };
function caixaDoPerfume(p) {
  if (!p || p.tipo === 'cofre') return CAIXAS.G;
  const ml = p.ml || 100;
  return ml <= 50 ? CAIXAS.P : ml <= 125 ? CAIXAS.M : CAIXAS.G;
}
// quais formas de envio aparecem no site (códigos da SuperFrete), em FRETE_SERVICOS no wrangler.toml
function servicosFrete(env) {
  const L = String(env.FRETE_SERVICOS || '1,2').split(',').map(x => Number(x.trim())).filter(x => SERVICOS_FRETE[x]);
  return L.length ? L : [1, 2];
}
const cacheFrete = new Map(); // mesma cotação por 15 minutos, para não chamar a SuperFrete a cada clique
async function cotarFrete(env, cep, linhas, produtos, totalProdutos) {
  const destino = String(cep || '').replace(/\D/g, '');
  if (destino.length !== 8 || !env.SUPERFRETE_TOKEN) return null;
  const origem = String(env.FRETE_CEP_ORIGEM || '').replace(/\D/g, '');
  if (origem.length !== 8) throw new Error('FRETE_CEP_ORIGEM não configurado');
  const products = linhas.map(l => ({ quantity: l.quantidade, ...caixaDoPerfume(produtos.get(l.id)) }));
  const chave = destino + '|' + JSON.stringify(products);
  const guardado = cacheFrete.get(chave);
  let lista;
  if (guardado && Date.now() - guardado.quando < 15 * 60_000) lista = guardado.lista;
  else {
    const base = (env.SUPERFRETE_URL || 'https://api.superfrete.com').replace(/\/+$/, '');
    const r = await fetch(base + '/api/v0/calculator', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.SUPERFRETE_TOKEN}`,
        'User-Agent': 'HeraPerfumes/1.0 (contato@heraevodiaperfumes.com.br)',
        'Content-Type': 'application/json', accept: 'application/json',
      },
      body: JSON.stringify({
        from: { postal_code: origem }, to: { postal_code: destino }, services: servicosFrete(env).join(','),
        options: { own_hand: false, receipt: false, insurance_value: 0, use_insurance_value: false },
        products,
      }),
    });
    if (!r.ok) {
      console.error('SuperFrete recusou a cotação', r.status, (await r.text()).slice(0, 300));
      throw new ErroCliente('Não conseguimos calcular o frete agora. Tente de novo em instantes.');
    }
    const j = await r.json();
    lista = (Array.isArray(j) ? j : [])
      .filter(x => x && !x.has_error && !x.error && SERVICOS_FRETE[x.id] && Number(x.price) > 0)
      .map(x => ({ id: x.id, nome: SERVICOS_FRETE[x.id], centavos: Math.round(Number(x.price) * 100), prazo: Number(x.delivery_time) || 0 }));
    cacheFrete.set(chave, { quando: Date.now(), lista });
    if (cacheFrete.size > 500) cacheFrete.clear();
  }
  // prazo: dias da transportadora + dias para a Hera postar (perfumes 2 a 3 dias úteis, kits 1 dia útil;
  // com perfume e kit juntos, vale o prazo maior)
  const temPerfume = linhas.some(l => { const p = produtos.get(l.id); return !p || p.tipo !== 'cofre'; });
  const dias = temPerfume ? env.FRETE_POSTAGEM_PERFUME_DIAS : env.FRETE_POSTAGEM_KIT_DIAS;
  const extra = Math.max(0, Math.round(Number(dias ?? env.FRETE_PRAZO_EXTRA_DIAS ?? 1)) || 0);
  // frete grátis na opção mais barata a partir de FRETE_GRATIS_ACIMA (em reais; 0 = desligado)
  const gratisAcima = Math.round((Number(env.FRETE_GRATIS_ACIMA) || 0) * 100);
  return lista.slice().sort((a, b) => a.centavos - b.centavos).map((x, i) => {
    const gratis = gratisAcima > 0 && totalProdutos >= gratisAcima && i === 0;
    // o cliente paga só FRETE_CLIENTE_PCT % do frete (a Hera paga o resto)
    const pct = Math.min(100, Math.max(0, Number(env.FRETE_CLIENTE_PCT ?? 100)));
    return { ...x, prazo: x.prazo + extra, gratis, cobrado: gratis ? 0 : Math.round(x.centavos * pct / 100) };
  });
}

/* ---------------------------------------------------------------- produtos */

let cacheProdutos = null; // { quando, lista, painel, mapa }

// link do produto sem "#" e sem código aleatório: nome-marca-mlml (ex.: la-vie-est-belle-lancome-100ml). Mesma conta em index.html — mexeu aqui, mexe lá também.
const semAcento = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const slugProduto = p => semAcento(`${p.nome}-${p.marca}${p.vol ? '-' + p.vol.replace(/\s+/g, '') : ''}`).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/* ------------------------------------------- prévia do link (WhatsApp etc.) */
// "/" mostra a capa da Hera; "/p/<produto>" mostra a foto e o nome do perfume e abre a página dele no site
async function paginaComPrevia(env, url) {
  const resp = await env.ASSETS.fetch(new Request(url.origin + '/'));
  if (!resp.ok) return resp;
  const origem = (env.SITE_URL || url.origin).replace(/\/+$/, '');
  let meta = { titulo: 'Hera Perfumes — Perfumaria de grife', desc: null, imagem: origem + '/assets/compartilhar/hera-grife.jpg', url: origem + '/', alt: 'Hera Perfumes' };
  const m = url.pathname.match(/^\/p\/([^/]+)/);
  if (m) {
    const chave = decodeURIComponent(m[1]);
    let lista = [];
    try {
      const r = await env.ASSETS.fetch(new Request(url.origin + '/produtos.json'));
      if (r.ok) lista = await r.json();
    } catch (e) {}
    let p = lista.find(x => slugProduto(x) === chave);
    if (!p) { // link antigo (código em vez do nome): manda pro endereço novo
      p = lista.find(x => x.id === chave);
      if (p) return Response.redirect(`${origem}/p/${encodeURIComponent(slugProduto(p))}`, 301);
    }
    if (!p) return Response.redirect(url.origin + '/#catalogo', 302);
    const vp = doPainel((await precosPainel(env).catch(() => ({ precos: {} }))).precos, p); // preço do Painel, se houver
    if (vp && vp.preco > 0) p = { ...p, preco: vp.preco, preco_de: vp.preco_de };
    const preco = n => 'R$ ' + Number(n).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    const tipo = p.tipo === 'cofre' ? 'Kit para presente' : [p.conc, p.vol].filter(Boolean).join(' ');
    const por = Number(p.preco) + (Number(env.FRETE_EMBUTIDO) || 0); // mesmo preço que o site mostra
    const pixPct = Math.min(Math.max(Number(env.PIX_DESCONTO_PCT) || 0, 0), 50);
    const noPix = Math.round(por * (100 - pixPct)) / 100;
    const de = (Number(p.preco_de) > por ? `De ${preco(p.preco_de)} por ` : '') + (pixPct ? `${preco(noPix)} no Pix ou ${preco(por)} no cartão` : preco(por));
    meta = {
      titulo: `${p.marca} ${p.nome} — Hera Perfumes`,
      desc: `${tipo ? tipo + '. ' : ''}${de}. Perfume original. Em até 3x sem juros no cartão.`,
      imagem: `${origem}/assets/compartilhar/${encodeURIComponent(p.id)}.jpg`,
      url: `${origem}/p/${encodeURIComponent(slugProduto(p))}`,
      alt: `${p.marca} ${p.nome}`,
    };
  }
  const troca = (valor) => ({ element(el) { el.setAttribute('content', valor); } });
  let rw = new HTMLRewriter()
    .on('meta[property="og:title"]', troca(meta.titulo))
    .on('meta[property="og:url"]', troca(meta.url))
    .on('meta[property="og:image"]', troca(meta.imagem))
    .on('meta[property="og:image:alt"]', troca(meta.alt));
  if (meta.desc) {
    rw = rw.on('meta[property="og:description"]', troca(meta.desc)).on('meta[name="description"]', troca(meta.desc))
      .on('title', { element(el) { el.setInnerContent(meta.titulo); } });
  }
  const out = rw.transform(resp);
  const h = new Headers(out.headers);
  h.set('Cache-Control', 'public, max-age=300');
  return new Response(out.body, { status: 200, headers: h });
}

/* ---------------- Preços em tempo real do Painel (hera-precos.json no Drive) ---------------- */
// O Painel grava hera-precos.json na pasta "Hera › Site" do Drive (Bia ou Fernando). O Apps Script (aba "precos")
// acha o arquivo mais recente com esse nome dentro da pasta e devolve {atualizado_em, precos}.
// Fica guardado 60 s (na memória e no cache do Cloudflare). Com erro: precos vazio, e vale o produtos.json.
// A quantidade em estoque nunca sai daqui (o site não mostra).
let cachePrecos = null; // { quando, ok, dados }
const CHAVE_CACHE_PRECOS = 'https://hera-loja.cache/api/precos-painel';
// ctx (só no /api/precos, que é o que o site mostra): passou de 60 s, responde na hora com a última cópia boa
// e atualiza pelo Drive por trás. Sem ctx (cotação e pagamento): passou de 60 s, espera o Drive (preço sempre fresco).
async function precosPainel(env, ctx) {
  const agora = Date.now(), validade = r => (r.ok ? 60_000 : 15_000);
  if (cachePrecos && agora - cachePrecos.quando < validade(cachePrecos)) return cachePrecos.dados;
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  let guardado = null;
  if (cache) {
    const g = await cache.match(CHAVE_CACHE_PRECOS).catch(() => null);
    guardado = g ? await g.json().catch(() => null) : null;
  }
  if (guardado && guardado.dados && guardado.dados.precos) {
    if (agora - guardado.quando < validade(guardado)) { cachePrecos = guardado; return guardado.dados; }
    if (ctx && guardado.ok) {
      cachePrecos = { ...guardado, quando: agora - 45_000 }; // não pede de novo nos próximos 15 s
      ctx.waitUntil(buscarPrecosDrive(env, cache).catch(() => {}));
      return guardado.dados;
    }
  }
  return (await buscarPrecosDrive(env, cache)).dados;
}
async function buscarPrecosDrive(env, cache) {
  let dados = { atualizado_em: null, precos: {} }, ok = false;
  if (env.PLANILHA_URL && env.PLANILHA_SEGREDO) {
    try {
      const r = await fetch(env.PLANILHA_URL, {
        method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ segredo: env.PLANILHA_SEGREDO, aba: 'precos' }),
      });
      const j = JSON.parse(await r.text());
      if (j && j.ok === true && j.precos && typeof j.precos === 'object') {
        dados = { atualizado_em: j.atualizado_em || null, precos: limpaPrecosPainel(j.precos) };
        ok = true;
      } else console.error('preços do painel: ' + String(j && j.erro || 'resposta sem preços').slice(0, 160));
    } catch (e) { console.error('preços do painel: Drive sem resposta', e && e.message); }
  }
  // erro também fica guardado (15 s), para as visitas não esperarem o Drive uma a uma; o vazio faz o site usar o produtos.json
  const reg = { quando: Date.now(), ok, dados };
  cachePrecos = reg;
  if (cache) await cache.put(CHAVE_CACHE_PRECOS, new Response(JSON.stringify(reg), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=900' } })).catch(() => {});
  return reg;
}
// só o que o site usa: preço (ignora zero, negativo ou ausente), "De" e esgotado (só true/false)
function limpaPrecosPainel(bruto) {
  const out = {};
  for (const [id, v] of Object.entries(bruto || {}).slice(0, 3000)) {
    if (!id || !v || typeof v !== 'object') continue;
    const item = {};
    const preco = Number(v.preco), de = Number(v.preco_de);
    if (v.preco !== null && v.preco !== '' && Number.isFinite(preco) && preco > 0) {
      item.preco = Math.round(preco * 100) / 100;
      item.preco_de = v.preco_de !== null && v.preco_de !== '' && Number.isFinite(de) && de > 0 ? Math.round(de * 100) / 100 : null;
    }
    if (typeof v.esgotado === 'boolean') item.esgotado = v.esgotado;
    if (Object.keys(item).length) out[String(id).slice(0, 100)] = item;
  }
  return out;
}
// o preço do Painel de um produto do produtos.json (pelo id do site ou pelo painel_id)
function doPainel(precos, p) { return (precos && (precos[p.id] || (p.painel_id && precos[p.painel_id]))) || null; }

async function produtosOficiais(env) {
  // preço oficial = o do Painel (hera-precos.json, guardado 60 s); reserva: o do produtos.json
  const painel = (await precosPainel(env).catch(() => null)) || { precos: {} };
  if (cacheProdutos && Date.now() - cacheProdutos.quando < 60_000 && cacheProdutos.painel === painel) return cacheProdutos.mapa;
  let lista = cacheProdutos && Date.now() - cacheProdutos.quando < 60_000 ? cacheProdutos.lista : null;
  if (!lista) {
    let resp;
    if (env.PRODUTOS_URL) {
      resp = await fetch(env.PRODUTOS_URL, { cf: { cacheTtl: 60 } });
    } else if (env.ASSETS) {
      resp = await env.ASSETS.fetch(new Request('https://assets.local/produtos.json'));
    } else {
      throw new Error('Defina PRODUTOS_URL no wrangler.toml');
    }
    if (!resp.ok) throw new Error(`não consegui ler produtos.json (${resp.status})`);
    lista = await resp.json();
  }
  const mapa = new Map();
  for (const p of lista) {
    const v = doPainel(painel.precos, p);
    const base = Math.round(Number(v && v.preco > 0 ? v.preco : p.preco) * 100);
    if (!p.id || !Number.isInteger(base) || base <= 0) continue;
    // metade do frete por conta da Hera: FRETE_EMBUTIDO (reais) vai somado ao preço de cada perfume (o site mostra o mesmo)
    // produto de teste ("teste": true no produtos.json): preço exato, sem frete embutido
    const preco = base + (p.teste ? 0 : Math.max(0, Math.round((Number(env.FRETE_EMBUTIDO) || 0) * 100)));
    mapa.set(String(p.id), {
      id: String(p.id),
      titulo: [p.marca, p.nome, p.conc, p.vol].filter(Boolean).join(' '),
      precoCentavos: preco,
      ativo: p.ativo !== false,
      // esgotado só quando vier true (Painel; sem o campo lá, o produtos.json). Estoque zero ou vazio NÃO é esgotado: a Hera vende sob encomenda
      esgotado: v && typeof v.esgotado === 'boolean' ? v.esgotado : p.esgotado === true,
      estoque: Number.isInteger(p.estoque) ? p.estoque : null, // controle de estoque: preparado, ainda não usado
      ml: parseInt(String(p.vol || ''), 10) || null, // para escolher a caixa do frete
      tipo: p.tipo || '',
      conc: p.conc || '',
      teste: !!p.teste,
    });
  }
  cacheProdutos = { quando: cacheProdutos && cacheProdutos.lista === lista ? cacheProdutos.quando : Date.now(), lista, painel, mapa };
  return mapa;
}

/* ------------------------------------------------------------------ cupons */

function normalizaCupom(c) {
  return String(c || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 30);
}

async function buscaCupom(env, codigo) {
  if (!codigo || !env.DB) return null;
  const c = await env.DB.prepare(
    'SELECT * FROM cupons WHERE codigo = ?1 AND ativo = 1'
  ).bind(codigo).first();
  if (!c) return null;
  // código com data final: depois do dia, para de valer (horário de Brasília)
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  if (c.valido_ate && String(c.valido_ate).slice(0, 10) < hoje) return null;
  const rep = await env.DB.prepare(
    'SELECT r.nome, r.comissao_pct FROM representante_cupons rc JOIN representantes r ON r.id = rc.representante_id WHERE rc.codigo = ?1'
  ).bind(c.codigo).first().catch(() => null);
  if (rep) { c.representante = rep.nome; c.comissao_pct = rep.comissao_pct; }
  return c;
}

// Cupom de uso único: verifica se esse e-mail, CPF ou telefone já tem um pedido PAGO com esse código.
// Checkout criado, Pix não pago ou cartão recusado não contam (a pessoa pode tentar de novo).
async function cupomJaUsado(env, codigo, identidade) {
  const email = String(identidade && identidade.email || '').trim().toLowerCase();
  const cpf = soNumeros(identidade && identidade.cpf);
  const telefone = soNumeros(identidade && identidade.telefone);
  if (!email && !cpf && !telefone) return false;
  const { results } = await env.DB.prepare(
    `SELECT email_cliente, entrega FROM pedidos WHERE cupom = ?1 AND status LIKE 'aprovado%' AND excluido_em IS NULL`
  ).bind(codigo).all();
  for (const p of results || []) {
    if (email && String(p.email_cliente || '').trim().toLowerCase() === email) return true;
    let ent = {}; try { ent = JSON.parse(p.entrega || '{}'); } catch (e) {}
    if (cpf && soNumeros(ent.cpf) === cpf) return true;
    if (telefone && soNumeros(ent.telefone) === telefone) return true;
  }
  return false;
}

// Cupom de uso único NO TOTAL: já tem algum pedido PAGO com esse código (de qualquer pessoa)?
async function cupomTotalJaUsado(env, codigo) {
  const r = await env.DB.prepare(
    `SELECT 1 FROM pedidos WHERE cupom = ?1 AND status LIKE 'aprovado%' AND excluido_em IS NULL LIMIT 1`
  ).bind(codigo).first();
  return !!r;
}

// Reserva o cupom de uso único no total para este pedido, para duas pessoas não pagarem ao mesmo tempo
// com o mesmo código. Uma reserva de outro pedido só é substituída depois de expirar (pedido abandonado).
const RESERVA_CUPOM_HORAS = 24; // mesma janela usada para o Pix quando o Mercado Pago não informa o vencimento
async function reservaCupomTotal(env, codigo, pedidoId) {
  const agora = new Date().toISOString();
  const corte = new Date(Date.now() - RESERVA_CUPOM_HORAS * 3600e3).toISOString();
  const r = await env.DB.prepare(
    `UPDATE cupons SET reservado_pedido = ?2, reservado_em = ?3
     WHERE codigo = ?1 AND (reservado_pedido IS NULL OR reservado_pedido = ?2 OR reservado_em < ?4)`
  ).bind(codigo, pedidoId, agora, corte).run();
  return r.meta.changes > 0;
}

/* ----------------------------------------------------------------- cálculo */

function lerItens(corpo) {
  const itens = Array.isArray(corpo && corpo.itens) ? corpo.itens : null;
  if (!itens || !itens.length) throw new ErroCliente('O carrinho está vazio.');
  if (itens.length > MAX_ITENS) throw new ErroCliente('Carrinho com itens demais.');
  const junto = new Map();
  for (const it of itens) {
    const id = String(it && it.id || '').slice(0, 100);
    const q = Number(it && it.quantidade);
    if (!id || !Number.isInteger(q) || q < 1 || q > MAX_QTD) throw new ErroCliente('Quantidade inválida no carrinho.');
    junto.set(id, Math.min(MAX_QTD, (junto.get(id) || 0) + q));
  }
  return [...junto].map(([id, quantidade]) => ({ id, quantidade }));
}

async function calcular(env, corpo, cepEntrega, identidade) {
  const r = regras(env);
  const itens = lerItens(corpo);
  const produtos = await produtosOficiais(env);
  const codigo = normalizaCupom(corpo && corpo.cupom);
  let cupom = await buscaCupom(env, codigo);
  // cupom de uso único: se já der para identificar a cliente (sessão ou dados do checkout) e ela já tiver
  // um pedido pago com esse código, o cupom não vale mais (continua sendo pedido de verdade, sem travar à toa)
  let cupomBloqueado = false, cupomBloqueadoTotal = false;
  if (cupom && cupom.uso_unico_total && await cupomTotalJaUsado(env, cupom.codigo)) {
    cupomBloqueado = true; cupomBloqueadoTotal = true;
    cupom = null;
  } else if (cupom && cupom.uso_unico && identidade && await cupomJaUsado(env, cupom.codigo, identidade)) {
    cupomBloqueado = true;
    cupom = null;
  }

  const pctBase = r.descontoBaseNoOnline ? r.descontoBasePct : 0;
  const pctCupom = cupom ? Number(cupom.desconto_pct) || 0 : 0;
  let pct = r.combinar === 'somar' ? pctBase + pctCupom : Math.max(pctBase, pctCupom);
  pct = Math.min(Math.max(pct, 0), r.descontoMaxPct);

  const esgotados = itens.filter(({ id }) => { const p = produtos.get(id); return p && p.ativo && p.esgotado; }).map(i => i.id);
  if (esgotados.length) throw erroEsgotado(esgotados);
  const linhas = itens.map(({ id, quantidade }) => {
    const p = produtos.get(id);
    if (!p || !p.ativo) throw new ErroCliente('Um dos perfumes do carrinho não está mais disponível. Atualize a página.');
    // desconto aplicado por unidade, em centavos: o total do Mercado Pago bate exatamente com o nosso
    const unitario = Math.round(p.precoCentavos * (100 - pct) / 100);
    return { id, titulo: p.titulo, quantidade, precoCentavos: p.precoCentavos, unitarioCentavos: unitario, totalCentavos: unitario * quantidade };
  });

  // código com desconto em reais (desconto_centavos): sai dos perfumes (não do frete), dividido entre os itens,
  // por unidade, para o total do Mercado Pago bater; cada unidade fica com pelo menos R$ 1,00
  const fixoCupom = cupom ? Math.max(0, Math.round(Number(cupom.desconto_centavos) || 0)) : 0;
  let fixoAplicado = 0;
  if (fixoCupom > 0) {
    const totalAntes = linhas.reduce((s, l) => s + l.totalCentavos, 0);
    const unidades = linhas.reduce((s, l) => s + l.quantidade, 0);
    let resta = Math.min(fixoCupom, Math.max(0, totalAntes - unidades * 100));
    const alvo = resta;
    linhas.forEach((l, idx) => {
      if (resta <= 0) return;
      const parte = idx === linhas.length - 1 ? resta : Math.min(resta, Math.round(alvo * l.totalCentavos / totalAntes));
      const porUnidade = Math.min(Math.floor(parte / l.quantidade), l.unitarioCentavos - 100);
      if (porUnidade > 0) {
        l.unitarioCentavos -= porUnidade; l.totalCentavos = l.unitarioCentavos * l.quantidade;
        resta -= porUnidade * l.quantidade; fixoAplicado += porUnidade * l.quantidade;
      }
    });
    // sobra de centavos que não divide pela quantidade: vai num item com quantidade 1
    if (resta > 0) {
      const l = linhas.find(x => x.quantidade === 1 && x.unitarioCentavos - resta >= 100);
      if (l) { l.unitarioCentavos -= resta; l.totalCentavos = l.unitarioCentavos; fixoAplicado += resta; resta = 0; }
    }
  }
  const reaisTxt = c => 'R$ ' + (c / 100).toFixed(2).replace('.', ',');

  // Pix: mais X% em cima do preço já com o código, por unidade (o total do Mercado Pago bate exatamente)
  const pixPct = r.pixDescontoPct;
  const metodo = corpo && corpo.metodo === 'pix' && pixPct > 0 ? 'pix' : 'cartao';
  for (const l of linhas) {
    l.unitarioPixCentavos = Math.round(l.unitarioCentavos * (100 - pixPct) / 100);
    l.totalPixCentavos = l.unitarioPixCentavos * l.quantidade;
  }
  const subtotal = linhas.reduce((s, l) => s + l.precoCentavos * l.quantidade, 0);
  const totalCartaoProdutos = linhas.reduce((s, l) => s + l.totalCentavos, 0);
  const totalPixProdutos = linhas.reduce((s, l) => s + l.totalPixCentavos, 0);
  const descontoPix = totalCartaoProdutos - totalPixProdutos;
  if (metodo === 'pix') for (const l of linhas) { l.unitarioCentavos = l.unitarioPixCentavos; l.totalCentavos = l.totalPixCentavos; }
  const totalProdutos = metodo === 'pix' ? totalPixProdutos : totalCartaoProdutos;
  const desconto = subtotal - totalProdutos;

  // frete: com a SuperFrete ligada, depende do CEP (no pagamento, sempre o CEP do endereço da conta)
  let frete = r.freteCentavos, fretes = null, freteEscolhido = null, freteErro = '';
  const cep = cepEntrega || (corpo && corpo.cep);
  // carrinho só com produto de teste: sem frete (não sai nada pelo correio)
  const soTeste = linhas.length > 0 && linhas.every(l => (produtos.get(l.id) || {}).teste);
  if (soTeste) {
    frete = 0;
    fretes = [{ id: 0, nome: 'Sem frete (teste)', centavos: 0, cobrado: 0, prazo: 0, gratis: true }];
    freteEscolhido = fretes[0];
  } else if (env.SUPERFRETE_TOKEN) {
    frete = 0;
    if (String(cep || '').replace(/\D/g, '').length === 8) {
      try {
        fretes = await cotarFrete(env, cep, linhas, produtos, totalCartaoProdutos);
      } catch (e) {
        if (cepEntrega) throw e;
        console.error('frete', e && e.message);
        freteErro = e instanceof ErroCliente ? e.message : 'Não conseguimos calcular o frete agora.';
      }
      if (fretes && !fretes.length) freteErro = 'Não encontramos entrega para esse CEP. Confira o número.';
      if (fretes && fretes.length) {
        const pedido = Number(corpo && corpo.servico);
        freteEscolhido = fretes.find(x => x.id === pedido) || fretes[0];
        frete = freteEscolhido.cobrado;
      }
    }
  }

  let nomeDesconto = '';
  if (pct > 0) {
    if (r.combinar === 'somar' && pctBase && pctCupom) nomeDesconto = `Desconto do site (${pctBase}%) + código ${cupom.codigo} (${pctCupom}%)`;
    else if (cupom && pctCupom >= pctBase) nomeDesconto = `Código ${cupom.codigo} (${pctCupom}%)`;
    else nomeDesconto = `Desconto do site (${pctBase}%)`;
  }
  if (fixoAplicado > 0) nomeDesconto = nomeDesconto ? `${nomeDesconto} + código ${cupom.codigo} (${reaisTxt(fixoAplicado)})` : `Código ${cupom.codigo} (${reaisTxt(fixoAplicado)})`;
  if (metodo === 'pix') nomeDesconto = nomeDesconto ? `${nomeDesconto} + Pix (${pixPct}%)` : `Pix (${pixPct}%)`;
  const descontoCodigo = subtotal - totalCartaoProdutos;

  let mensagemCupom = '';
  if (cupomBloqueadoTotal) mensagemCupom = 'Este cupom já foi utilizado.';
  else if (cupomBloqueado) mensagemCupom = 'Este cupom é de uso único e já foi utilizado na sua conta.';
  else if (codigo && !cupom) mensagemCupom = 'Código não encontrado ou inativo.';
  else if (cupom && r.combinar === 'maior' && pctCupom < pctBase) mensagemCupom = `Código aplicado. O desconto do site (${pctBase}%) é maior e foi mantido.`;
  else if (cupom && fixoCupom > 0) mensagemCupom = fixoAplicado > 0 ? `Código aplicado: ${reaisTxt(fixoAplicado)} de desconto.` : 'Código aplicado, mas o valor do carrinho é baixo demais para o desconto.';
  else if (cupom) mensagemCupom = pctCupom > 0 ? `Código aplicado: ${pctCupom}% de desconto.` : 'Código aplicado.';

  const comissaoPct = cupom ? Number(cupom.comissao_pct) || 0 : 0;
  return {
    linhas, subtotal, desconto, frete, totalProdutos, fretes, freteEscolhido, freteErro,
    freteAtivo: !!env.SUPERFRETE_TOKEN,
    total: totalProdutos + frete,
    metodo, pixPct, descontoPix, descontoCodigo,
    totalPix: totalPixProdutos + frete, totalCartao: totalCartaoProdutos + frete,
    pct, nomeDesconto, mensagemCupom, codigo, cupom, cupomBloqueado, cupomBloqueadoTotal,
    comissaoPct,
    // comissão calculada sobre o valor dos produtos já com desconto (sem frete)
    comissaoCentavos: Math.round(totalProdutos * comissaoPct / 100),
  };
}

async function lerCorpo(request) {
  const texto = await request.text();
  if (texto.length > 20_000) throw new ErroCliente('Pedido grande demais.');
  try { return JSON.parse(texto || '{}'); } catch { throw new ErroCliente('Pedido inválido.'); }
}

/* ----------------------------------------------------------------- cotação */

async function cotacao(request, env) {
  // cupom de uso único: se a cliente já estiver logada, dá pra checar aqui no carrinho; sem conta, a
  // checagem que vale de verdade acontece de novo em criarPagamento, antes de criar o pagamento.
  const sessao = await sessaoAtual(request, env);
  const perfilSessao = sessao && env.DB ? await env.DB.prepare('SELECT cpf, telefone FROM clientes WHERE email = ?1').bind(sessao.email).first() : null;
  const identidade = sessao ? { email: sessao.email, cpf: perfilSessao && perfilSessao.cpf, telefone: perfilSessao && perfilSessao.telefone } : null;
  const c = await calcular(env, await lerCorpo(request), undefined, identidade);
  return {
    subtotal: c.subtotal,
    desconto: c.desconto,
    frete: c.frete,
    total: c.total,
    frete_ativo: c.freteAtivo,
    frete_calculado: !!c.freteEscolhido,
    frete_erro: c.freteErro,
    fretes: c.fretes ? c.fretes.map(x => ({ id: x.id, nome: x.nome, preco: x.cobrado, preco_cheio: x.centavos, prazo: x.prazo, gratis: x.gratis })) : null,
    servico: c.freteEscolhido ? c.freteEscolhido.id : null,
    descontos: c.desconto > 0 ? [{ nome: c.nomeDesconto, valor: c.desconto }] : [],
    // os dois jeitos de pagar no site (o carrinho mostra os dois)
    pix: c.pixPct > 0 ? { pct: c.pixPct, desconto: c.descontoPix, total: c.totalPix } : null,
    cartao: { total: c.totalCartao, desconto: c.descontoCodigo },
    cupom: c.cupom ? c.cupom.codigo : null,
    cupom_valido: !!c.cupom,
    mensagem_cupom: c.mensagemCupom,
    cupom_condicoes: c.cupom ? [c.cupom.condicoes, c.cupom.valido_ate ? `Válido até ${String(c.cupom.valido_ate).slice(0, 10).split('-').reverse().join('/')}.` : ''].filter(Boolean).join(' ') : '',
    itens: c.linhas.map(l => ({ id: l.id, quantidade: l.quantidade, unitario: l.unitarioCentavos, total: l.totalCentavos })),
  };
}

/* ----------------------------------------------------------------- pagar */

async function pagar(request, env) {
  const sessao = await sessaoAtual(request, env);
  if (!sessao) throw new ErroCliente('Entre na sua conta para finalizar a compra.');
  const emailCliente = sessao.email;
  const perfil = await env.DB.prepare('SELECT * FROM clientes WHERE email = ?1').bind(emailCliente).first();
  if (!perfilCompleto(perfil)) throw new ErroCliente('Complete seus dados de entrega em Minha conta para finalizar a compra.');
  return await criarPagamento(request, env, await lerCorpo(request), emailCliente, perfil, null);
}

// Cria o pedido no banco e o pagamento no Mercado Pago. Usado pela compra com conta (/api/pagar) e pela
// compra sem conta (/api/pedido-visitante): preço, cupom e frete são sempre recalculados aqui.
// visitante = null (com conta) ou { tokenHash, aceite_em } (sem conta).
async function criarPagamento(request, env, corpo, emailCliente, perfil, visitante) {
  if (!env.MP_ACCESS_TOKEN) throw new Error('MP_ACCESS_TOKEN não configurado');
  if (!env.DB) throw new Error('banco D1 não configurado');
  // checagem de uso único que vale de verdade: no servidor, com os dados reais do checkout (não do navegador)
  const c = await calcular(env, corpo, perfil.cep, { email: emailCliente, cpf: perfil.cpf, telefone: perfil.telefone });
  if (c.freteAtivo && !c.freteEscolhido) throw new ErroCliente(visitante
    ? 'Não conseguimos calcular o frete para esse CEP. Confira o CEP ou fale com a Hera pelo WhatsApp.'
    : 'Não conseguimos calcular o frete para o CEP da sua conta. Confira o CEP em Minha conta ou fale com a Hera pelo WhatsApp.');
  if (corpo.cupom && !c.cupom) throw new ErroCliente(c.cupomBloqueadoTotal
    ? 'Este cupom já foi utilizado.'
    : c.cupomBloqueado
    ? 'Este cupom é de uso único e já foi utilizado na sua conta.'
    : 'Esse código promocional não é válido. Corrija ou apague o código.');
  // O valor cobrado é sempre o calculado aqui (preços do Painel; reserva: produtos.json), nunca o do navegador.
  // Se o preço que a cliente viu no carrinho (preco_visto, em centavos) mudou, não abre o pagamento: devolve os
  // preços novos, o site atualiza o carrinho e avisa; no próximo clique ela paga o preço novo.
  const vistos = new Map((Array.isArray(corpo.itens) ? corpo.itens : []).map(i => [String(i && i.id || '').slice(0, 100), Number(i && i.preco_visto)]));
  const mudaram = c.linhas.filter(l => { const v = vistos.get(l.id); return Number.isInteger(v) && v > 0 && v !== l.precoCentavos; });
  if (mudaram.length) {
    const brl = x => 'R$ ' + (x / 100).toFixed(2).replace('.', ',');
    const e = new ErroCliente((mudaram.length > 1 ? 'Alguns preços mudaram' : 'O preço mudou') + ' desde que você abriu o carrinho: ' +
      mudaram.map(l => `${l.titulo}, de ${brl(vistos.get(l.id))} para ${brl(l.precoCentavos)}`).join('; ') +
      '. Já atualizamos o seu carrinho. Confira o novo total e toque em pagar de novo.');
    e.precosNovos = mudaram.map(l => ({ id: l.id, antes: vistos.get(l.id), depois: l.precoCentavos }));
    throw e;
  }

  const pedidoId = 'HERA-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomUUID().slice(0, 8).toUpperCase();
  const agora = new Date().toISOString();
  const modo = env.MODO || 'teste';

  // cupom de uso único no total: reserva pra esse pedido, pra duas pessoas não pagarem ao mesmo tempo
  // com o mesmo código (a reserva é liberada se o pagamento for recusado, ou sozinha depois de um tempo)
  if (c.cupom && c.cupom.uso_unico_total && !(await reservaCupomTotal(env, c.cupom.codigo, pedidoId)))
    throw new ErroCliente('Este cupom já foi utilizado.');

  await env.DB.prepare(
    `INSERT INTO pedidos (id, criado_em, modo, itens, subtotal_centavos, desconto_centavos, frete_centavos, total_centavos,
       cupom, representante, comissao_pct, comissao_centavos, status, atualizado_em, email_cliente, entrega, visitante, visitante_token_hash)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'criado', ?2, ?13, ?14, ?15, ?16)`
  ).bind(
    pedidoId, agora, modo,
    JSON.stringify(c.linhas.map(l => ({ id: l.id, titulo: l.titulo, quantidade: l.quantidade, unitario_centavos: l.unitarioCentavos }))),
    c.subtotal, c.desconto, c.frete, c.total,
    c.cupom ? c.cupom.codigo : null, c.cupom ? c.cupom.representante : null,
    c.comissaoPct, c.comissaoCentavos, emailCliente,
    JSON.stringify({ ...entregaDe(perfil), ...(c.freteEscolhido ? { envio: c.freteEscolhido.nome, prazo_dias: c.freteEscolhido.prazo } : {}), pagamento: c.metodo === 'pix' ? 'Pix' : 'Cartão',
      ...(visitante ? { sem_conta: true, aceite_termos_em: visitante.aceite_em } : {}) }),
    visitante ? 1 : 0, visitante ? visitante.tokenHash : null
  ).run();

  const origemApi = new URL(request.url).origin;
  const site = (env.SITE_URL || origemApi).replace(/\/+$/, '');
  const itensMp = c.linhas.map(l => ({
    id: l.id, title: l.titulo.slice(0, 250), quantity: l.quantidade,
    unit_price: l.unitarioCentavos / 100, currency_id: 'BRL',
  }));
  if (c.frete > 0) itensMp.push({ id: 'frete', title: c.freteEscolhido ? `Frete ${c.freteEscolhido.nome}` : 'Frete', quantity: 1, unit_price: c.frete / 100, currency_id: 'BRL' });

  const preferencia = {
    items: itensMp,
    external_reference: pedidoId,
    back_urls: {
      success: `${site}/?pagamento=aprovado`,
      pending: `${site}/?pagamento=pendente`,
      failure: `${site}/?pagamento=recusado`,
    },
    auto_return: 'approved',
    notification_url: `${origemApi}/api/mp-webhook?source_news=webhooks`,
    statement_descriptor: 'HERA PERFUMES',
    metadata: { pedido_id: pedidoId, cupom: c.cupom ? c.cupom.codigo : null, metodo: c.metodo },
    // Pix com desconto: o Mercado Pago só mostra Pix (o saldo em conta do Mercado Pago não pode ser tirado).
    // Cartão: só cartão (sem Pix, que tem o preço menor, e sem boleto).
    payment_methods: c.metodo === 'pix'
      ? { excluded_payment_types: [{ id: 'credit_card' }, { id: 'debit_card' }, { id: 'ticket' }, { id: 'atm' }, { id: 'prepaid_card' }], installments: 1 }
      // até 12x no cartão (2x a 3x sem juros para o cliente é configurado na conta do Mercado Pago)
      // sem desconto no Pix (PIX_DESCONTO_PCT = 0): um botão só, e a cliente escolhe Pix ou cartão no Mercado Pago
      : { excluded_payment_types: c.pixPct > 0 ? [{ id: 'bank_transfer' }, { id: 'ticket' }, { id: 'atm' }] : [{ id: 'ticket' }, { id: 'atm' }], installments: 12 },
  };
  const nomes = String(perfil.nome || '').trim().split(/\s+/);
  preferencia.payer = {
    email: emailCliente,
    first_name: nomes[0] || undefined, last_name: nomes.slice(1).join(' ') || undefined,
    identification: perfil.cpf ? { type: 'CPF', number: perfil.cpf } : undefined,
    phone: perfil.telefone ? { area_code: perfil.telefone.slice(0, 2), number: perfil.telefone.slice(2) } : undefined,
    address: { zip_code: perfil.cep, street_name: perfil.logradouro, street_number: perfil.numero },
  };

  const resp = await fetch(`${MP_API}/checkout/preferences`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': pedidoId,
    },
    body: JSON.stringify(preferencia),
  });
  const mp = await resp.json().catch(() => ({}));
  if (!resp.ok || !mp.init_point) {
    console.error('Mercado Pago recusou a preferência', resp.status, JSON.stringify(mp).slice(0, 500));
    await env.DB.prepare("UPDATE pedidos SET status = 'erro_ao_criar', atualizado_em = ?2 WHERE id = ?1").bind(pedidoId, new Date().toISOString()).run();
    throw new Error('falha ao criar preferência');
  }
  return { url: mp.init_point, pedido: pedidoId };
}

/* ------------------------------------------------------- compra sem conta */

// Limites: por IP, 12 pedidos em 1 hora; por CPF (ou e-mail, sem CPF), 6 em 1 hora (cada clique em "Pagar" conta como tentativa).
const VISITANTE_MAX_IP = 12, VISITANTE_MAX_CPF = 6;
async function pedidoVisitante(request, env, ctx) {
  const corpo = await lerCorpo(request);
  const d = corpo && typeof corpo.cliente === 'object' && corpo.cliente ? corpo.cliente : {};
  const txt = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const email = emailValido(d.email);
  const perfil = {
    nome: txt(d.nome, 120), cpf: soNumeros(d.cpf), telefone: soNumeros(d.telefone),
    cep: soNumeros(d.cep), logradouro: txt(d.logradouro, 160), numero: txt(d.numero, 20), complemento: txt(d.complemento, 80),
    bairro: txt(d.bairro, 80), cidade: txt(d.cidade, 80), uf: txt(d.uf, 2).toUpperCase(),
  };
  if (perfil.nome.split(' ').length < 2) throw new ErroCliente('Digite seu nome completo (nome e sobrenome).');
  if (!email) throw new ErroCliente('Confira o e-mail digitado.');
  if (perfil.telefone.length < 10 || perfil.telefone.length > 11) throw new ErroCliente('Confira o celular com DDD.');
  if (!cpfValido(perfil.cpf)) throw new ErroCliente('Confira o CPF: ele é obrigatório para gerar a etiqueta de envio.');
  if (perfil.cep.length !== 8) throw new ErroCliente('Confira o CEP (8 números).');
  if (!perfil.logradouro || !perfil.numero || !perfil.bairro || !perfil.cidade) throw new ErroCliente('Preencha o endereço completo: rua, número, bairro e cidade.');
  if (!UFS.includes(perfil.uf)) throw new ErroCliente('Confira o estado (UF).');
  if (d.aceite !== true) throw new ErroCliente('Para finalizar, aceite a política de compra e de privacidade.');

  // limite de tentativas (por IP e por CPF), antes de falar com o Mercado Pago
  const agora = new Date().toISOString();
  const umaHora = new Date(Date.now() - 3600e3).toISOString();
  const ip = String(request.headers.get('CF-Connecting-IP') || '').slice(0, 64) || 'sem-ip';
  const chaveIp = 'ip:' + ip, chaveCpf = perfil.cpf ? 'cpf:' + (await hashDe('hera-cpf:' + perfil.cpf)).slice(0, 32) : 'email:' + (await hashDe('hera-email:' + email)).slice(0, 32);
  const conta = async k => ((await env.DB.prepare('SELECT COUNT(*) AS n FROM tentativas_visitante WHERE chave = ?1 AND em > ?2').bind(k, umaHora).first()) || {}).n || 0;
  if (await conta(chaveIp) >= VISITANTE_MAX_IP || await conta(chaveCpf) >= VISITANTE_MAX_CPF)
    throw new ErroCliente('Muitas tentativas de pedido agora há pouco. Espere um pouco ou finalize pelo WhatsApp com a Hera.');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO tentativas_visitante (chave, em) VALUES (?1, ?2)').bind(chaveIp, agora),
    env.DB.prepare('INSERT INTO tentativas_visitante (chave, em) VALUES (?1, ?2)').bind(chaveCpf, agora),
    env.DB.prepare('DELETE FROM tentativas_visitante WHERE em < ?1').bind(new Date(Date.now() - 86400e3).toISOString()),
  ]);

  // "Quero receber novidades" (desmarcado por padrão): só entra na lista de e-mails se a cliente marcou
  if (d.promocoes === true) {
    const antes = await env.DB.prepare('SELECT ativo FROM newsletter WHERE email = ?1').bind(email).first().catch(() => null);
    await env.DB.prepare(`INSERT INTO newsletter (email, nome, origem, aceite_em, criado_em, ativo) VALUES (?1, ?2, 'compra sem conta', ?3, ?3, 1)
      ON CONFLICT(email) DO UPDATE SET ativo = 1, aceite_em = ?3`).bind(email, perfil.nome, agora).run();
    if (!(antes && antes.ativo)) paraPlanilha(env, ctx, { aba: 'newsletter', email, nome: perfil.nome, origem: 'compra sem conta' });
    await boasVindasNewsletter(env, ctx, email, perfil.nome);
  }

  // token que fica só no navegador da cliente: depois do pagamento, prova que é ela no convite "Crie uma senha"
  const token = tokenNovo();
  const r = await criarPagamento(request, env, corpo, email, perfil, { tokenHash: await hashDe(token), aceite_em: agora });
  return { ...r, token };
}

// Convite depois da compra sem conta: a cliente escolhe uma senha; mandamos o link de confirmação para o e-mail
// do pedido e, ao confirmar, a conta é criada já com nome, celular, CPF e endereço do pedido.
async function criarContaVisitante(request, env) {
  const corpo = await lerCorpo(request);
  const pedidoId = String(corpo.pedido || '').slice(0, 40), token = String(corpo.token || '');
  if (!/^HERA-\d{8}-[0-9A-F]{8}$/.test(pedidoId) || !/^[0-9a-f]{64}$/.test(token)) throw new ErroCliente('Não encontramos esse pedido. Crie sua conta em Minha conta.');
  const p = await env.DB.prepare('SELECT id, email_cliente, entrega, visitante_token_hash FROM pedidos WHERE id = ?1 AND visitante = 1').bind(pedidoId).first();
  if (!p || !p.visitante_token_hash || p.visitante_token_hash !== await hashDe(token) || !p.email_cliente) throw new ErroCliente('Não encontramos esse pedido. Crie sua conta em Minha conta.');
  const senha = senhaValida(corpo.senha);
  const email = p.email_cliente;
  const existe = await env.DB.prepare('SELECT senha_hash FROM clientes WHERE email = ?1').bind(email).first();
  if (existe && existe.senha_hash) throw new ErroCliente(`Você já tem conta com ${email}. Entre com sua senha em Minha conta para ver o pedido.`);
  if (await muitosLinks(env, email)) throw new ErroCliente('Já mandamos alguns e-mails agora há pouco. Confira sua caixa de entrada (e o spam) ou tente de novo em 15 minutos.');
  let ent = {}; try { ent = JSON.parse(p.entrega || '{}'); } catch (e) {}
  const r = await enviarLink(request, env, email, {
    assunto: 'Confirme seu e-mail para criar sua conta Hera', titulo: 'Falta só confirmar seu e-mail',
    texto: `Toque no botão para confirmar seu e-mail e ativar sua conta. Seus dados de entrega e o pedido ${p.id} já vão estar lá. O link vale por ${LINK_MINUTOS} minutos.`,
    botao: 'Confirmar e entrar', mensagem: `Quase lá! Enviamos um link para ${email}. Abra o e-mail e toque em "Confirmar e entrar" para ativar sua conta.`,
  }, { senha_hash: await hashSenha(senha), aceite_promocoes: false, nome: ent.nome || null, telefone: ent.telefone || null });
  // liga o link ao pedido (o último link criado para esse e-mail)
  await env.DB.prepare(`UPDATE login_links SET pedido_visitante = ?2 WHERE email = ?1 AND criado_em = (SELECT MAX(criado_em) FROM login_links WHERE email = ?1)`)
    .bind(email, p.id).run();
  return r;
}

/* --------------------------------------------------------------- webhook */

const STATUS = {
  approved: 'aprovado',
  authorized: 'pendente', pending: 'pendente', in_process: 'pendente', in_mediation: 'em_disputa',
  rejected: 'recusado', cancelled: 'recusado',
  refunded: 'estornado', charged_back: 'estornado',
};

// pedido acabou de ser pago: lança no Bling (e emite a nota) se o Bling estiver conectado.
// Se falhar, a rodada de 30 em 30 minutos tenta de novo.
async function blingAoPagar(env, pedidoId) {
  if (!blingConfigurado(env)) return;
  const t = await env.DB.prepare('SELECT conectado_em, erro FROM bling_tokens WHERE id = 1').first().catch(() => null);
  if (!t || t.erro) return;
  await enviarPedidoBling(env, pedidoId, await produtosOficiais(env));
}

async function webhook(request, env, url, ctx) {
  const corpo = await request.json().catch(() => ({}));
  const tipo = corpo.type || corpo.topic || url.searchParams.get('type') || url.searchParams.get('topic');
  const dataId = String(url.searchParams.get('data.id') || (corpo.data && corpo.data.id) || url.searchParams.get('id') || '');
  if (tipo !== 'payment' || !dataId) return new Response('ignorado', { status: 200 });

  if (env.MP_WEBHOOK_SECRET) {
    const ok = await assinaturaValida(request, env.MP_WEBHOOK_SECRET, dataId);
    if (!ok) return new Response('assinatura inválida', { status: 401 });
  }
  if (!env.MP_ACCESS_TOKEN || !env.DB) return new Response('não configurado', { status: 503 });

  // nunca confiar só no aviso: consulta o pagamento direto no Mercado Pago
  const resp = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(dataId)}`, {
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
  });
  if (resp.status === 404) return new Response('pagamento não encontrado', { status: 200 });
  if (!resp.ok) return new Response('erro ao consultar', { status: 502 }); // o Mercado Pago tenta de novo depois
  const pg = await resp.json();

  const pedidoId = pg.external_reference;
  if (!pedidoId) return new Response('sem pedido', { status: 200 });
  const pedido = await env.DB.prepare('SELECT id, total_centavos, status, pagamento_id FROM pedidos WHERE id = ?1').bind(pedidoId).first();
  if (!pedido) return new Response('pedido desconhecido', { status: 200 });

  let status = STATUS[pg.status] || String(pg.status || 'desconhecido');
  const valorPago = Math.round(Number(pg.transaction_amount || 0) * 100);
  if (status === 'aprovado' && valorPago !== pedido.total_centavos) status = 'aprovado_valor_divergente';

  // um pedido aprovado não volta para "recusado" por causa de uma tentativa antiga;
  // só muda se for o mesmo pagamento (ex.: estorno)
  const atualizou = await env.DB.prepare(
    `UPDATE pedidos SET status = ?2, pagamento_id = ?3, valor_pago_centavos = ?4,
       pago_em = CASE WHEN ?2 LIKE 'aprovado%' THEN COALESCE(?5, pago_em) ELSE pago_em END,
       atualizado_em = ?6, excluido_em = CASE WHEN ?2 LIKE 'aprovado%' THEN NULL ELSE excluido_em END
     WHERE id = ?1 AND (status NOT LIKE 'aprovado%' OR pagamento_id = ?3)`
  ).bind(pedidoId, status, String(pg.id), valorPago, pg.date_approved || null, new Date().toISOString()).run();
  // se o pedido ainda não tem e-mail (cliente não estava conectada), usa o e-mail informado no Mercado Pago
  const emailPagador = emailValido(pg.payer && pg.payer.email);
  if (emailPagador) await env.DB.prepare('UPDATE pedidos SET email_cliente = COALESCE(email_cliente, ?2) WHERE id = ?1').bind(pedidoId, emailPagador).run();

  // cupom de uso único no total: libera a reserva quando o pagamento é recusado (outra pessoa pode tentar);
  // quando é aprovado, também libera (o controle passa a ser só o pedido pago, não precisa mais da reserva)
  if ((status === 'recusado' || status.startsWith('aprovado')) && atualizou.meta && atualizou.meta.changes > 0)
    await env.DB.prepare('UPDATE cupons SET reservado_pedido = NULL, reservado_em = NULL WHERE reservado_pedido = ?1').bind(pedidoId).run().catch(() => {});

  // Pix gerado e ainda não pago: guarda o vencimento e manda a lista "pix_aguardando" para o Painel logo
  if (status === 'pendente' && atualizou.meta && atualizou.meta.changes > 0) {
    const vence = Date.parse(pg.date_of_expiration || '');
    if (Number.isFinite(vence)) await env.DB.prepare('UPDATE pedidos SET pix_expira_em = ?2 WHERE id = ?1').bind(pedidoId, new Date(vence).toISOString()).run().catch(() => {});
    if (pedido.status !== 'pendente') painelLogo(env, ctx);
  }

  // primeira vez que o pedido fica pago: avisa a Hera e confirma para a cliente (uma vez só)
  const virouPago = status.startsWith('aprovado') && !String(pedido.status || '').startsWith('aprovado')
    && atualizou.meta && atualizou.meta.changes > 0;
  if (virouPago) {
    const tarefa = avisarPedidoPago(env, new URL(request.url).origin, pedidoId).catch(e => console.error('aviso de pedido', e))
      .then(() => avisoNovaVenda(env, pedidoId, formaDoPagamento(pg))).catch(e => console.error('aviso de venda', e && e.message))
      .then(() => blingAoPagar(env, pedidoId)).catch(e => console.error('bling', e && e.message))
      .then(() => emailsNotaFiscal(env)).catch(e => console.error('e-mail da nota', e && e.message))
      .then(() => etiquetaSuperFrete(env, pedidoId)).catch(e => console.error('etiqueta', e && e.message))
      .then(() => enviarDadosPainel(env)).catch(e => console.error('dados do painel', e && e.message));
    if (ctx && ctx.waitUntil) ctx.waitUntil(tarefa); else await tarefa;
  }

  return new Response('ok', { status: 200 });
}

async function assinaturaValida(request, segredo, dataId) {
  const assinatura = request.headers.get('x-signature') || '';
  const requestId = request.headers.get('x-request-id') || '';
  const partes = Object.fromEntries(assinatura.split(',').map(p => p.trim().split('=').map(s => s.trim())));
  if (!partes.ts || !partes.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  let manifesto = `id:${id};`;
  if (requestId) manifesto += `request-id:${requestId};`;
  manifesto += `ts:${partes.ts};`;
  const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(manifesto));
  const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  return igualSeguro(hex, partes.v1.toLowerCase());
}

function igualSeguro(a, b) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}

/* -------------------------------------------------------------- relatório */

async function relatorio(request, env, url) {
  if (!env.RELATORIO_SENHA) return new Response('Defina o segredo RELATORIO_SENHA no Cloudflare.', { status: 503 });
  const auth = request.headers.get('Authorization') || '';
  let senha = '';
  if (auth.startsWith('Basic ')) {
    try { senha = atob(auth.slice(6)).split(':').slice(1).join(':'); } catch { senha = ''; }
  }
  if (!senha || !igualSeguro(senha, env.RELATORIO_SENHA)) {
    return new Response('Senha necessária', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Relatorio Hera", charset="UTF-8"' } });
  }

  const todos = url.searchParams.get('todos') === '1';
  const { results } = await env.DB.prepare(
    `SELECT * FROM pedidos ${todos ? '' : "WHERE status LIKE 'aprovado%'"} ORDER BY criado_em DESC`
  ).all();

  const reais = c => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
  const celula = v => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // evita fórmulas ao abrir no Excel
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const linhas = [[
    'Data do pedido', 'Pedido', 'Situação', 'Pago em', 'Pagamento MP', 'Modo', 'Itens',
    'Subtotal (R$)', 'Desconto (R$)', 'Frete (R$)', 'Total (R$)', 'Valor pago (R$)',
    'Código', 'Representante', 'Comissão (%)', 'Comissão (R$)',
  ]];
  for (const p of results) {
    let itens = '';
    try { itens = JSON.parse(p.itens).map(i => `${i.quantidade}x ${i.titulo}`).join(' | '); } catch { itens = p.itens; }
    linhas.push([
      p.criado_em, p.id, p.status, p.pago_em || '', p.pagamento_id || '', p.modo, itens,
      reais(p.subtotal_centavos), reais(p.desconto_centavos), reais(p.frete_centavos), reais(p.total_centavos), reais(p.valor_pago_centavos),
      p.cupom || '', p.representante || '', p.comissao_pct == null ? '' : String(p.comissao_pct).replace('.', ','), reais(p.comissao_centavos),
    ]);
  }
  const csv = '﻿' + linhas.map(l => l.map(celula).join(';')).join('\r\n') + '\r\n';
  const nome = `vendas-hera-${new Date().toISOString().slice(0, 10)}${todos ? '-todos' : ''}.csv`;
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${nome}"`,
      'Cache-Control': 'no-store',
    },
  });
}

/* ------------------------------------------------------------------ util */

function cabecalhosCors(request, env) {
  const origem = request.headers.get('Origin');
  const propria = new URL(request.url).origin;
  if (!origem || origem === propria) return { Vary: 'Origin' }; // mesmo endereço (ambiente de teste)
  const permitidas = String(env.ORIGENS_PERMITIDAS || '').split(',').map(s => s.trim()).filter(Boolean);
  const local = (env.MODO || 'teste') === 'teste' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origem);
  if (!permitidas.includes(origem) && !local) return null;
  return {
    'Access-Control-Allow-Origin': origem,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(dados, status = 200, extra = {}) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}


/* ---------------- Newsletter ---------------- */
async function newsletter(request, env, ctx) {
  let dados = {};
  try { dados = await request.json(); } catch { throw new Error('Dados inválidos.'); }
  const email = String(dados.email || '').trim().toLowerCase();
  const nome = String(dados.nome || '').trim().slice(0, 80);
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email) || email.length > 254) throw new Error('Confira o e-mail digitado.');
  if (dados.aceite !== true) throw new Error('Para receber as promoções, aceite a política de privacidade.');
  if (dados.site) return { ok: true }; // campo escondido preenchido = robô; finge que deu certo
  const agora = new Date().toISOString();
  // campos opcionais do cadastro rápido (só grava o que a pessoa digitou)
  const tel = String(dados.telefone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (tel && !/^\d{10,11}$/.test(tel)) throw new ErroCliente('Confira o celular com DDD (ou deixe em branco).');
  const cidade = String(dados.cidade || '').trim().slice(0, 60), interesse = String(dados.interesse || '').trim().slice(0, 160);
  await env.DB.prepare(
    `INSERT INTO newsletter (email, nome, origem, aceite_em, criado_em, ativo, telefone, cidade, interesse) VALUES (?1, ?2, ?3, ?4, ?4, 1, ?5, ?6, ?7)
     ON CONFLICT(email) DO UPDATE SET nome = COALESCE(NULLIF(?2, ''), nome), ativo = 1, aceite_em = ?4,
       telefone = COALESCE(?5, telefone), cidade = COALESCE(?6, cidade), interesse = COALESCE(?7, interesse)`
  ).bind(email, nome, String(dados.origem || 'site').slice(0, 30), agora, tel || null, cidade || null, interesse || null).run();
  painelLogo(env, ctx);
  paraPlanilha(env, ctx, { aba: 'newsletter', email, nome, origem: String(dados.origem || 'site').slice(0, 30) });
  await boasVindasNewsletter(env, ctx, email, nome);
  return { ok: true, mensagem: 'Pronto! Você vai receber nossas promoções no seu e-mail.' };
}

async function newsletterCsv(request, env) {
  if (!env.RELATORIO_SENHA) return new Response('Defina o segredo RELATORIO_SENHA no Cloudflare.', { status: 503 });
  const auth = request.headers.get('Authorization') || '';
  let senha = '';
  if (auth.startsWith('Basic ')) {
    try { senha = atob(auth.slice(6)).split(':').slice(1).join(':'); } catch { senha = ''; }
  }
  if (!senha || !igualSeguro(senha, env.RELATORIO_SENHA)) {
    return new Response('Senha necessária', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Newsletter Hera", charset="UTF-8"' } });
  }
  const { results } = await env.DB.prepare('SELECT * FROM newsletter WHERE ativo = 1 ORDER BY criado_em DESC').all();
  const celula = v => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const linhas = [['E-mail', 'Nome', 'Origem', 'Cadastrado em', 'Aceite da privacidade em']];
  for (const r of results) linhas.push([r.email, r.nome, r.origem, r.criado_em, r.aceite_em]);
  const csv = '\uFEFF' + linhas.map(l => l.map(celula).join(';')).join('\r\n');
  return new Response(csv, { headers: {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="hera-newsletter.csv"',
    'Cache-Control': 'no-store',
  } });
}


/* ---------------- Conta da cliente (login por link no e-mail) ---------------- */
const LINK_MINUTOS = 20;
const SESSAO_DIAS = 30;

function emailValido(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e) ? e : null;
}
function tokenNovo() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function hashDe(texto) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// e-mail de "pedido novo pago" para a Hera (AVISO_PEDIDO_EMAIL, padrão: contato@) e "recebemos seu pedido" para a cliente
export async function avisarPedidoPago(env, origem, pedidoId) {
  const p = await env.DB.prepare('SELECT * FROM pedidos WHERE id = ?1').bind(pedidoId).first();
  if (!p) return;
  const reais = c => 'R$ ' + ((c || 0) / 100).toFixed(2).replace('.', ',');
  let itens = []; try { itens = JSON.parse(p.itens || '[]'); } catch (e) {}
  let ent = null; try { ent = JSON.parse(p.entrega || 'null'); } catch (e) {}
  const lista = itens.map(i => `${i.quantidade}× ${escHtml(i.titulo || i.id)} — ${reais((i.unitario_centavos || 0) * i.quantidade)}`).join('<br>');
  const descLinha = p.desconto_centavos ? `<br>Desconto${p.cupom ? ' (' + escHtml(p.cupom) + ')' : ''}: −${reais(p.desconto_centavos)}` : '';
  const freteLinha = p.frete_centavos ? `<br>Frete: ${reais(p.frete_centavos)}` : '';
  const cpfFmt = c => String(c || '').replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  const site = (env.SITE_URL || origem).replace(/\/+$/, '');
  const teste = (p.modo || env.MODO || 'teste') === 'teste' ? ' [TESTE]' : '';
  const divergente = p.status === 'aprovado_valor_divergente'
    ? '<br><b style="color:#B00020">Atenção: o valor pago é diferente do total do pedido. Confira no Mercado Pago antes de enviar.</b>' : '';
  const fone = ent && ent.telefone ? String(ent.telefone).replace(/\D/g, '') : '';
  // copia a venda para a aba "Vendas do site" da planilha (o Painel da Hera lê de lá)
  await vendaParaPlanilha(env, p, itens, ent);
  const paraHera = env.AVISO_PEDIDO_EMAIL || 'contato@heraevodiaperfumes.com.br';
  const textoHera = `<b>${escHtml(p.id)}</b> · pago ${reais(p.valor_pago_centavos)}${p.cupom ? ' · cupom ' + escHtml(p.cupom) + ' (' + escHtml(p.representante || '') + ')' : ''}${divergente}<br><br>
    ${lista}${descLinha}${freteLinha}<br><br>
    ${ent && ent.envio ? `<b>Envio:</b> ${escHtml(ent.envio)}${ent.prazo_dias ? ' (até ' + ent.prazo_dias + ' dias úteis)' : ''}<br>` : ''}${ent ? `<b>Entregar para:</b> ${escHtml(ent.nome)}${ent.cpf ? ' · CPF ' + escHtml(cpfFmt(ent.cpf)) : ''}<br>${escHtml(ent.endereco)}<br>
    WhatsApp: ${fone ? `<a href="https://wa.me/55${fone}">${escHtml(ent.telefone)}</a>` : '-'}` : ''}${p.email_cliente ? '<br>E-mail: ' + escHtml(p.email_cliente) : ''}`;
  if (teste || !listaAvisoVenda(env).length) await mandarEmail(env, paraHera, `Pedido pago${teste}: ${p.id} · ${reais(p.valor_pago_centavos)}`,
    moldeEmail('Pedido novo pago', textoHera, 'Abrir o painel de pedidos', site + '/admin', true));
  if (p.email_cliente) {
    const nome = ent && ent.nome ? escHtml(String(ent.nome).split(' ')[0]) + ', r' : 'R';
    await mandarEmail(env, p.email_cliente, `Recebemos seu pedido ${p.id}`,
      moldeEmail('Pedido confirmado', `${nome}ecebemos o pagamento do seu pedido <b>${escHtml(p.id)}</b>. Agora vamos separar seus perfumes com todo o cuidado.<br><br>${lista}${descLinha}${freteLinha}<br><br>Total pago: <b>${reais(p.valor_pago_centavos)}</b>${ent ? `<br>Entrega: ${escHtml(ent.endereco)}` : ''}<br><br>Você acompanha o envio e o rastreio em Minha conta.`,
        'Ver meu pedido', site + '/#minha-conta', true));
  }
}

// ---- Aviso interno "Nova venda no site" (para quem está em AVISO_VENDA_EMAILS, separados por vírgula) ----
function listaAvisoVenda(env) {
  return String(env.AVISO_VENDA_EMAILS || '').split(/[,;\s]+/).map(e => emailValido(e)).filter(Boolean);
}
export function formaDoPagamento(pg) {
  const t = pg && pg.payment_type_id, n = Number(pg && pg.installments) || 1;
  const bandeira = pg && pg.payment_method_id ? ' ' + String(pg.payment_method_id).toUpperCase() : '';
  if (t === 'bank_transfer' || (pg && pg.payment_method_id === 'pix')) return 'Pix';
  if (t === 'credit_card') return `Cartão de crédito${bandeira} · ${n}x`;
  if (t === 'debit_card') return `Cartão de débito${bandeira}`;
  if (t === 'account_money') return 'Saldo do Mercado Pago';
  return t ? String(t) : '';
}
// Só pagamento aprovado, só uma vez por pedido (trava no banco), nunca em modo teste.
// Se o envio falhar, só registra o erro no pedido; a venda segue normal.
export async function avisoNovaVenda(env, pedidoId, forma) {
  const para = listaAvisoVenda(env);
  if (!para.length || !env.RESEND_API_KEY) return 'sem destinatários';
  const p = await env.DB.prepare('SELECT * FROM pedidos WHERE id = ?1').bind(pedidoId).first();
  if (!p || !String(p.status || '').startsWith('aprovado')) return 'não aprovado';
  if ((p.modo || env.MODO || 'teste') === 'teste') return 'modo teste';
  const trava = await env.DB.prepare('UPDATE pedidos SET aviso_venda_em = ?2 WHERE id = ?1 AND aviso_venda_em IS NULL')
    .bind(pedidoId, new Date().toISOString()).run();
  if (!trava.meta || trava.meta.changes !== 1) return 'já avisado';

  const brl = c => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((c || 0) / 100);
  let itens = []; try { itens = JSON.parse(p.itens || '[]'); } catch (e) {}
  let ent = null; try { ent = JSON.parse(p.entrega || 'null'); } catch (e) {}
  const cli = p.email_cliente ? await env.DB.prepare('SELECT nome, telefone FROM clientes WHERE email = ?1').bind(p.email_cliente).first().catch(() => null) : null;
  const nome = (ent && ent.nome) || (cli && cli.nome) || '-';
  const tel = String((ent && ent.telefone) || (cli && cli.telefone) || '').replace(/\D/g, '');
  const telFmt = tel ? tel.replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3') : '';
  const quando = new Date(p.pago_em || p.atualizado_em || p.criado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
  const total = p.valor_pago_centavos || p.total_centavos;
  const linha = (rot, val) => `<tr><td style="padding:6px 12px 6px 0;color:#8a7a7f;white-space:nowrap;vertical-align:top">${rot}</td><td style="padding:6px 0">${val}</td></tr>`;
  const listaItens = itens.map(i => `${i.quantidade}× ${escHtml(i.titulo || i.id)} — R$ ${brl(i.unitario_centavos)}${i.quantidade > 1 ? ` cada (R$ ${brl((i.unitario_centavos || 0) * i.quantidade)})` : ''}`).join('<br>') || '-';
  const valorFrete = p.frete_centavos ? 'R$ ' + brl(p.frete_centavos) : 'grátis';
  const frete = ent && ent.envio ? `${escHtml(ent.envio)}${ent.prazo_dias ? ' · até ' + ent.prazo_dias + ' dias úteis' : ''} · ${valorFrete}` : valorFrete;
  const divergente = p.status === 'aprovado_valor_divergente'
    ? '<p style="color:#B00020;font-weight:700">Atenção: o valor pago é diferente do total do pedido. Confira no Mercado Pago antes de enviar.</p>' : '';
  const corpo = `${divergente}<table style="border-collapse:collapse;font-size:14px;width:100%">
    ${linha('Pedido', '<b>' + escHtml(p.id) + '</b>')}
    ${linha('Data e hora', escHtml(quando))}
    ${linha('Cliente', escHtml(nome))}
    ${linha('E-mail', p.email_cliente ? escHtml(p.email_cliente) : '-')}
    ${linha('WhatsApp', tel ? `<a href="https://wa.me/55${tel}">${escHtml(telFmt)}</a>` : '-')}
    ${linha('Itens', listaItens)}
    ${linha('Cupom', p.cupom ? escHtml(p.cupom) + (p.desconto_centavos ? ' · −R$ ' + brl(p.desconto_centavos) : '') + (p.representante ? ' · ' + escHtml(p.representante) : '') : 'nenhum')}
    ${linha('Frete', frete)}
    ${linha('Total pago', '<b>R$ ' + brl(total) + '</b>')}
    ${linha('Pagamento', escHtml(forma || (ent && ent.pagamento) || 'Mercado Pago'))}
    ${linha('Entrega', ent && ent.endereco ? escHtml(ent.endereco) : '-')}
  </table>`;
  const site = (env.SITE_URL || '').replace(/\/+$/, '');
  try {
    await mandarEmail(env, para, `💰 Nova venda no site · ${p.id} · R$ ${brl(total)}`,
      moldeEmail('Nova venda no site', corpo, site ? 'Abrir o painel de pedidos' : '', site + '/admin', true));
    return 'enviado';
  } catch (e) {
    console.error('aviso de venda falhou', pedidoId, e && e.message);
    await env.DB.prepare('UPDATE pedidos SET aviso_venda_erro = ?2 WHERE id = ?1').bind(pedidoId, String(e && e.message || e).slice(0, 300)).run().catch(() => {});
    return 'erro';
  }
}

// ---- E-mail da Hera com a nota fiscal (além do e-mail do próprio Bling) ----
// Quando a SEFAZ autoriza a nota (situação 5, 6 ou 7 no Bling) e o link do PDF já veio, manda uma vez só para a cliente.
// Pedidos de teste nunca recebem. Se o envio falhar, tenta de novo na próxima rodada (a marca só fica se saiu).
export async function emailsNotaFiscal(env) {
  if (!env.RESEND_API_KEY || !env.DB) return 0;
  const { results } = await env.DB.prepare(
    `SELECT * FROM pedidos WHERE nfe_situacao IN (5, 6, 7) AND COALESCE(nfe_link, nota_fiscal_url) IS NOT NULL
       AND nfe_email_em IS NULL AND email_cliente IS NOT NULL AND COALESCE(modo, '') <> 'teste' LIMIT 20`
  ).all();
  const site = (env.SITE_URL || '').replace(/\/+$/, '');
  let enviados = 0;
  for (const p of results || []) {
    const trava = await env.DB.prepare("UPDATE pedidos SET nfe_email_em = 'enviando' WHERE id = ?1 AND nfe_email_em IS NULL").bind(p.id).run();
    if (!trava.meta || trava.meta.changes !== 1) continue;
    let ent = null; try { ent = JSON.parse(p.entrega || 'null'); } catch (e) {}
    const nome = ent && ent.nome ? escHtml(String(ent.nome).trim().split(/\s+/)[0]) + ', a' : 'A';
    const link = p.nfe_link || p.nota_fiscal_url;
    try {
      await mandarEmail(env, p.email_cliente, `Sua nota fiscal · pedido ${p.id}`,
        moldeEmail('Sua nota fiscal', `${nome} nota fiscal do seu pedido <b>${escHtml(p.id)}</b> foi emitida${p.nfe_numero ? ' (nota nº ' + escHtml(String(p.nfe_numero).replace(/^0+/, '')) + ')' : ''}.<br><br>` +
          `Toque no botão para ver e baixar. Ela também fica guardada em Minha conta${site ? ', no site da Hera' : ''}.`, 'Baixar a nota fiscal', link, true));
      await env.DB.prepare('UPDATE pedidos SET nfe_email_em = ?2 WHERE id = ?1').bind(p.id, new Date().toISOString()).run();
      enviados++;
    } catch (e) {
      console.error('e-mail da nota falhou', p.id, e && e.message);
      await env.DB.prepare('UPDATE pedidos SET nfe_email_em = NULL WHERE id = ?1').bind(p.id).run();
    }
  }
  return enviados;
}

// Uma linha por pedido pago na aba "Vendas do site". Se a planilha falhar, o pedido continua salvo no banco.
async function vendaParaPlanilha(env, p, itens, ent) {
  if (!env.PLANILHA_URL || !env.PLANILHA_SEGREDO) return;
  const r = c => Math.round(c || 0) / 100;
  try {
    await fetch(env.PLANILHA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        segredo: env.PLANILHA_SEGREDO, aba: 'vendas',
        pedido: p.id, data: p.pago_em || p.criado_em, modo: p.modo || env.MODO || 'teste', situacao: p.status,
        nome: ent && ent.nome || '', telefone: ent && ent.telefone || '', email: p.email_cliente || '',
        itens: itens.map(i => ({ id: i.id, nome: i.titulo || i.id, qtd: i.quantidade, preco: r(i.unitario_centavos) })),
        subtotal: r(p.subtotal_centavos), desconto: r(p.desconto_centavos), frete: r(p.frete_centavos),
        total: r(p.valor_pago_centavos || p.total_centavos), cupom: p.cupom || '', representante: p.representante || '',
        comissao: r(p.comissao_centavos),
      }),
    });
  } catch (e) { console.error('planilha de vendas falhou', e && e.message); }
}

async function mandarEmail(env, para, assunto, html) {
  if (!env.RESEND_API_KEY) return false;
  const r = await fetch(`${(env.RESEND_URL || 'https://api.resend.com').replace(/\/+$/, '')}/emails`, { // RESEND_URL só para teste local
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_REMETENTE || 'Hera Perfumes <contato@heraevodiaperfumes.com.br>', to: Array.isArray(para) ? para : [para], subject: assunto, html }),
  });
  if (!r.ok) { console.error('Resend recusou o e-mail', r.status, (await r.text()).slice(0, 300)); throw new Error('falha ao enviar e-mail'); }
  return true;
}
function moldeEmail(titulo, texto, botao, link, semRodape) {
  return `<div style="background:#FBF7F2;padding:32px 16px;font-family:Montserrat,Arial,sans-serif;color:#3B0B18">
  <div style="max-width:480px;margin:auto;background:#fff;border-radius:16px;padding:32px 28px">
    <p style="letter-spacing:4px;font-size:12px;color:#88072B;margin:0 0 12px">HERA PERFUMES</p>
    <h1 style="font-family:Georgia,serif;font-weight:400;font-size:26px;margin:0 0 12px">${titulo}</h1>
    <p style="line-height:1.6;color:#5a4a4f">${texto}</p>
    ${botao ? `<p style="margin:24px 0"><a href="${link}" style="background:#3B0B18;color:#FBF7F2;text-decoration:none;padding:14px 26px;border-radius:999px;display:inline-block">${botao}</a></p>` : ''}
    ${semRodape ? '' : '<p style="font-size:12px;color:#8a7a7f">Se você não pediu este e-mail, pode ignorar.</p>'}
  </div></div>`;
}

async function entrar(request, env) {
  const corpo = await lerCorpo(request);
  const email = emailValido(corpo.email);
  if (!email) throw new ErroCliente('Confira o e-mail digitado.');
  if (await muitosLinks(env, email)) throw new ErroCliente('Já mandamos alguns links agora há pouco. Confira seu e-mail (e a caixa de spam) ou tente de novo em 15 minutos.');

  return await enviarLink(request, env, email, {
    assunto: 'Seu link para entrar na Hera Perfumes', titulo: 'Entrar na sua conta',
    texto: `Toque no botão para ver seus pedidos e acompanhar a entrega. O link vale por ${LINK_MINUTOS} minutos e só funciona uma vez.`,
    botao: 'Entrar na minha conta', mensagem: `Enviamos um link de entrada para ${email}. Abra seu e-mail neste aparelho.`,
  });
}

async function enviarLink(request, env, email, txt, extra = {}) {
  const agora = new Date();
  const token = tokenNovo();
  await env.DB.prepare('INSERT INTO login_links (hash, email, criado_em, expira_em, senha_hash, aceite_promocoes, nome, telefone) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
    .bind(await hashDe(token), email, agora.toISOString(), new Date(+agora + LINK_MINUTOS * 60e3).toISOString(),
      extra.senha_hash || null, extra.aceite_promocoes ? 1 : 0, extra.nome || null, extra.telefone || null).run();
  const site = (env.SITE_URL || new URL(request.url).origin).replace(/\/+$/, '');
  const link = `${site}/#minha-conta/entrar/${token}`;
  const enviado = await mandarEmail(env, email, txt.assunto, moldeEmail(txt.titulo, txt.texto, txt.botao, link));
  if (enviado) return { ok: true, mensagem: txt.mensagem };
  // sem serviço de e-mail configurado: só no modo de teste o link aparece na tela, para testar
  if ((env.MODO || 'teste') === 'teste') return { ok: true, mensagem: 'Modo de teste: o e-mail ainda não está configurado, então o link aparece aqui.', link_teste: link };
  throw new Error('RESEND_API_KEY não configurado');
}

async function muitosLinks(env, email) {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_links WHERE email = ?1 AND criado_em > ?2')
    .bind(email, new Date(Date.now() - 15 * 60e3).toISOString()).first();
  return r && r.n >= 3;
}

/* ---- senha ---- */
const PBKDF2_VOLTAS = 30000; // o plano grátis do Cloudflare tem pouco tempo de processamento por pedido
function b64(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); }
function deB64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
async function hashSenha(senha, sal = crypto.getRandomValues(new Uint8Array(16)), voltas = PBKDF2_VOLTAS) {
  const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: sal, iterations: voltas }, chave, 256);
  return `pbkdf2$${voltas}$${b64(sal)}$${b64(bits)}`;
}
async function senhaConfere(senha, guardado) {
  const [tipo, voltas, sal] = String(guardado || '').split('$');
  if (tipo !== 'pbkdf2' || !sal) return false;
  return igualSeguro(await hashSenha(senha, deB64(sal), Number(voltas)), guardado);
}
function senhaValida(s) {
  s = String(s || '');
  if (s.length < 8) throw new ErroCliente('A senha precisa ter pelo menos 8 caracteres.');
  if (s.length > 128) throw new ErroCliente('Senha longa demais.');
  return s;
}

async function cadastrar(request, env) {
  const corpo = await lerCorpo(request);
  const email = emailValido(corpo.email);
  if (!email) throw new ErroCliente('Confira o e-mail digitado.');
  const senha = senhaValida(corpo.senha);
  const nome = String(corpo.nome || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (nome.split(' ').length < 2) throw new ErroCliente('Digite seu nome completo (nome e sobrenome).');
  const telefone = soNumeros(corpo.telefone);
  if (telefone.length < 10 || telefone.length > 11) throw new ErroCliente('Confira o WhatsApp com DDD.');
  if (corpo.aceite !== true) throw new ErroCliente('Para criar a conta, aceite a política de compra e de privacidade.');
  if (await muitosLinks(env, email)) throw new ErroCliente('Já mandamos alguns e-mails agora há pouco. Confira sua caixa de entrada (e o spam) ou tente de novo em 15 minutos.');
  const existe = await env.DB.prepare('SELECT senha_hash FROM clientes WHERE email = ?1').bind(email).first();
  if (existe && existe.senha_hash) throw new ErroCliente('Já existe uma conta com esse e-mail. Entre com sua senha ou use "Esqueci minha senha".');
  return await enviarLink(request, env, email, {
    assunto: 'Confirme seu e-mail para criar sua conta Hera', titulo: 'Falta só confirmar seu e-mail',
    texto: `Toque no botão para confirmar seu e-mail e ativar sua conta. O link vale por ${LINK_MINUTOS} minutos.`,
    botao: 'Confirmar e entrar', mensagem: `Quase lá! Enviamos um link para ${email}. Abra o e-mail e toque em "Confirmar e entrar" para ativar sua conta.`,
  }, { senha_hash: await hashSenha(senha), aceite_promocoes: corpo.promocoes === true, nome, telefone });
}

async function login(request, env) {
  const corpo = await lerCorpo(request);
  const email = emailValido(corpo.email);
  const senha = String(corpo.senha || '');
  if (!email || !senha) throw new ErroCliente('Digite seu e-mail e sua senha.');
  const desde = new Date(Date.now() - 15 * 60e3).toISOString();
  const erros = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentativas_login WHERE email = ?1 AND em > ?2').bind(email, desde).first();
  if (erros && erros.n >= 8) throw new ErroCliente('Muitas tentativas com senha errada. Espere 15 minutos ou use "Esqueci minha senha".');
  const c = await env.DB.prepare('SELECT senha_hash FROM clientes WHERE email = ?1').bind(email).first();
  if (!c || !c.senha_hash || !(await senhaConfere(senha, c.senha_hash))) {
    await env.DB.prepare('INSERT INTO tentativas_login (email, em) VALUES (?1, ?2)').bind(email, new Date().toISOString()).run();
    throw new ErroCliente('E-mail ou senha incorretos. Se você ainda não tem senha, crie sua conta ou use "Esqueci minha senha".');
  }
  await env.DB.prepare('UPDATE clientes SET ultimo_acesso = ?2 WHERE email = ?1').bind(email, new Date().toISOString()).run();
  return { ok: true, sessao: await abrirSessao(env, email), email };
}

async function trocarSenha(request, env) {
  const s = await sessaoAtual(request, env);
  if (!s) throw new ErroCliente('Entre na sua conta de novo para trocar a senha.');
  const corpo = await lerCorpo(request);
  const senha = senhaValida(corpo.senha);
  await env.DB.prepare('UPDATE clientes SET senha_hash = ?2 WHERE email = ?1').bind(s.email, await hashSenha(senha)).run();
  return { ok: true, mensagem: 'Senha salva. Da próxima vez, entre com seu e-mail e senha.' };
}

async function confirmarEntrada(request, env, ctx) {
  const corpo = await lerCorpo(request);
  const token = String(corpo.token || '');
  if (!/^[0-9a-f]{64}$/.test(token)) throw new ErroCliente('Esse link de entrada não é válido. Peça um novo.');
  const agora = new Date().toISOString();
  const link = await env.DB.prepare('SELECT * FROM login_links WHERE hash = ?1').bind(await hashDe(token)).first();
  if (!link || link.usado_em || link.expira_em < agora) throw new ErroCliente('Esse link já foi usado ou expirou. Peça um novo.');
  await env.DB.prepare('UPDATE login_links SET usado_em = ?2 WHERE hash = ?1').bind(link.hash, agora).run();
  const jaCliente = await env.DB.prepare('SELECT 1 FROM clientes WHERE email = ?1').bind(link.email).first();
  if (!jaCliente) paraPlanilha(env, ctx, { aba: 'clientes', email: link.email, origem: 'minha conta' });
  await env.DB.prepare('INSERT INTO clientes (email, criado_em, ultimo_acesso) VALUES (?1, ?2, ?2) ON CONFLICT(email) DO UPDATE SET ultimo_acesso = ?2')
    .bind(link.email, agora).run();
  if (link.nome || link.telefone) {
    await env.DB.prepare(`UPDATE clientes SET nome = COALESCE(NULLIF(nome, ''), ?2), telefone = COALESCE(NULLIF(telefone, ''), ?3) WHERE email = ?1`)
      .bind(link.email, link.nome || null, link.telefone || null).run();
  }
  if (link.senha_hash) { // veio do "Criar conta": a senha passa a valer agora que o e-mail foi confirmado
    await env.DB.prepare('UPDATE clientes SET senha_hash = ?2, aceite_termos_em = ?3, aceite_promocoes = ?4 WHERE email = ?1')
      .bind(link.email, link.senha_hash, agora, link.aceite_promocoes ? 1 : 0).run();
    if (link.aceite_promocoes) {
      await env.DB.prepare(`INSERT INTO newsletter (email, nome, origem, aceite_em, criado_em, ativo) VALUES (?1, ?2, 'cadastro', ?3, ?3, 1)
        ON CONFLICT(email) DO UPDATE SET ativo = 1, aceite_em = ?3`).bind(link.email, link.nome || '', agora).run();
      paraPlanilha(env, ctx, { aba: 'newsletter', email: link.email, nome: link.nome || '', origem: 'cadastro' });
      await boasVindasNewsletter(env, ctx, link.email, link.nome || '');
    }
  }
  if (link.pedido_visitante) { // conta criada pelo convite depois da compra sem conta: preenche o que faltar com os dados do pedido
    const p = await env.DB.prepare('SELECT entrega FROM pedidos WHERE id = ?1 AND email_cliente = ?2').bind(link.pedido_visitante, link.email).first().catch(() => null);
    let e = null; try { e = p && JSON.parse(p.entrega || 'null'); } catch (x) {}
    if (e) {
      await env.DB.prepare(`UPDATE clientes SET cpf = COALESCE(NULLIF(cpf, ''), ?2), cep = COALESCE(NULLIF(cep, ''), ?3), logradouro = COALESCE(NULLIF(logradouro, ''), ?4),
          numero = COALESCE(NULLIF(numero, ''), ?5), complemento = COALESCE(NULLIF(complemento, ''), ?6), bairro = COALESCE(NULLIF(bairro, ''), ?7),
          cidade = COALESCE(NULLIF(cidade, ''), ?8), uf = COALESCE(NULLIF(uf, ''), ?9), atualizado_em = ?10 WHERE email = ?1`)
        .bind(link.email, e.cpf || null, e.cep || null, e.logradouro || null, e.numero || null, e.complemento || null, e.bairro || null, e.cidade || null, e.uf || null, agora).run();
    }
  }
  return { ok: true, sessao: await abrirSessao(env, link.email), email: link.email };
}

async function abrirSessao(env, email) {
  const sessao = tokenNovo();
  const agora = new Date().toISOString();
  await env.DB.prepare('INSERT INTO sessoes (hash, email, criado_em, expira_em) VALUES (?1, ?2, ?3, ?4)')
    .bind(await hashDe(sessao), email, agora, new Date(Date.now() + SESSAO_DIAS * 864e5).toISOString()).run();
  return sessao;
}

async function sessaoAtual(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer ([0-9a-f]{64})$/);
  if (!m || !env.DB) return null;
  const s = await env.DB.prepare('SELECT email, expira_em FROM sessoes WHERE hash = ?1').bind(await hashDe(m[1])).first();
  if (!s || s.expira_em < new Date().toISOString()) return null;
  return s;
}

/* ---------------- Carrinho guardado (cliente conectada) ---------------- */
async function salvarCarrinho(request, env) {
  const s = await sessaoAtual(request, env);
  if (!s) return { ok: false };
  const corpo = await lerCorpo(request);
  const itens = (Array.isArray(corpo.itens) ? corpo.itens : []).slice(0, MAX_ITENS)
    .map(i => ({ id: String(i && i.id || '').slice(0, 100), quantidade: Math.min(MAX_QTD, Math.max(1, parseInt(i && i.quantidade, 10) || 1)) }))
    .filter(i => i.id);
  // perfume esgotado não fica guardado no carrinho da conta
  const produtos = await produtosOficiais(env).catch(() => null);
  const esgotados = produtos ? itens.filter(i => (produtos.get(i.id) || {}).esgotado).map(i => i.id) : [];
  const resp = esgotados.length ? { ok: true, esgotados, aviso: MSG_ESGOTADO } : { ok: true };
  if (esgotados.length) itens.splice(0, itens.length, ...itens.filter(i => !esgotados.includes(i.id)));
  if (!itens.length) {
    await env.DB.prepare('DELETE FROM carrinhos WHERE email = ?1').bind(s.email).run();
    return resp;
  }
  await env.DB.prepare(
    `INSERT INTO carrinhos (email, itens, cupom, atualizado_em) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(email) DO UPDATE SET itens = excluded.itens, cupom = excluded.cupom, atualizado_em = excluded.atualizado_em`
  ).bind(s.email, JSON.stringify(itens), normalizaCupom(corpo.cupom) || null, new Date().toISOString()).run();
  return resp;
}
async function lerCarrinho(request, env) {
  const s = await sessaoAtual(request, env);
  if (!s) return { itens: [] };
  const c = await env.DB.prepare('SELECT itens, cupom FROM carrinhos WHERE email = ?1').bind(s.email).first();
  let itens = []; try { itens = c ? JSON.parse(c.itens) : []; } catch (e) {}
  const produtos = itens.length ? await produtosOficiais(env).catch(() => null) : null;
  const esgotados = produtos ? itens.filter(i => (produtos.get(i && i.id) || {}).esgotado).map(i => i.id) : [];
  if (esgotados.length) return { itens: itens.filter(i => !esgotados.includes(i.id)), cupom: c && c.cupom || '', esgotados, aviso: MSG_ESGOTADO };
  return { itens, cupom: c && c.cupom || '' };
}

/* ---------------- Dados para o Painel da Hera (arquivo no Drive) ---------------- */
/* ---------------- Lembrete de carrinho abandonado (24 horas depois) ---------------- */
const reaisTexto = c => 'R$ ' + ((c || 0) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

// O cupom do lembrete vem do Painel (hera-cupons.json, campo carrinho_abandonado), nunca do código.
// É o primeiro cupom ativo e dentro da validade marcado assim; sem nenhum, o e-mail sai sem cupom.
async function cupomCarrinhoAbandonado(env) {
  const hoje = new Date().toISOString().slice(0, 10);
  return await env.DB.prepare(
    `SELECT codigo, desconto_pct, desconto_centavos FROM cupons
     WHERE ativo = 1 AND carrinho_abandonado = 1 AND (valido_ate IS NULL OR valido_ate = '' OR valido_ate >= ?1)
     ORDER BY rowid LIMIT 1`
  ).bind(hoje).first();
}

// Monta o texto e o link do botão do lembrete de carrinho, com ou sem cupom (mesmo molde para
// carrinho salvo e para checkout abandonado).
function textoLembreteCarrinho(nome, lista, total, pixPct, cupomGuardado, cupomOferta, site) {
  const primeiro = String(nome || '').trim().split(/\s+/)[0];
  let abertura, assunto, link = `${site}/#carrinho`;
  if (cupomOferta) {
    const valorTxt = cupomOferta.desconto_centavos > 0 ? reaisTexto(cupomOferta.desconto_centavos) + ' de desconto' : `${cupomOferta.desconto_pct}% de desconto`;
    const caixa = `<div style="margin:16px 0;padding:14px 20px;background:#3B0B18;color:#F5EBCA;text-align:center;border-radius:8px;font-size:20px;font-weight:bold;letter-spacing:1px">${escHtml(cupomOferta.codigo)}</div>`;
    abertura = `${primeiro ? 'Olá, ' + escHtml(primeiro) + '! V' : 'V'}i que você se interessou por um produto no nosso site. Para ajudar você a concluir a sua experiência, ` +
      `estamos com um cupom novo de ${valorTxt} para você:${caixa}`;
    assunto = 'Um presente para você concluir a sua escolha';
    link = `${site}/?cupom=${encodeURIComponent(cupomOferta.codigo)}#carrinho`;
  } else {
    abertura = `${primeiro ? escHtml(primeiro) + ', s' : 'S'}eus perfumes ainda estão esperando por você no carrinho da Hera:`;
    assunto = 'Seus perfumes ficaram no carrinho';
  }
  const texto = `${abertura}<br><br>${lista}<br><br>Total: <b>${reaisTexto(total)}</b>${pixPct ? ` · no Pix, ${pixPct}% off nos perfumes` : ''}` +
    `${!cupomOferta && cupomGuardado ? `<br>Seu código ${escHtml(cupomGuardado)} continua guardado.` : ''}<br><br>` +
    (cupomOferta
      ? 'Se tiver alguma dúvida ou quiser fazer uma consulta olfativa, é só responder este e-mail ou chamar a Hera no WhatsApp (11) 91318-4495.'
      : 'Ficou com alguma dúvida? Responda este e-mail ou chame a Hera no WhatsApp (11) 91318-4495.');
  return { texto, assunto, link };
}

// Roda junto com o relógio de 30 em 30 minutos. Um e-mail só por carrinho (ou por pedido, no caso do
// checkout abandonado): se a cliente mexer no carrinho de novo, conta outra vez do zero. Carrinhos/pedidos
// com mais de 3 dias não recebem (evita lembrar coisa velha). Nunca para pedido de teste nem para a Hera.
export async function lembrarCarrinhos(env) {
  if (!env.DB || !env.RESEND_API_KEY) return;
  const horas = Math.max(1, Number(env.LEMBRETE_CARRINHO_HORAS || 24));
  const agora = Date.now(), iso = d => new Date(d).toISOString();
  const internos = listaAvisoVenda(env);
  const site = (env.SITE_URL || env.LOJA_URL || '').replace(/\/+$/, '');
  const loja = (env.LOJA_URL || env.SITE_URL || '').replace(/\/+$/, '');
  if (!site) return;
  const pixPct = regras(env).pixDescontoPct;
  const cupomOferta = await cupomCarrinhoAbandonado(env).catch(() => null);

  // 1) carrinhos salvos (cliente logada)
  const car = (await env.DB.prepare(
    `SELECT c.email, c.itens, c.cupom, c.atualizado_em, cl.nome FROM carrinhos c LEFT JOIN clientes cl ON cl.email = c.email
     WHERE c.atualizado_em < ?1 AND c.atualizado_em >= ?2
       AND NOT EXISTS (SELECT 1 FROM pedidos p WHERE p.email_cliente = c.email AND p.status LIKE 'aprovado%' AND p.criado_em >= c.atualizado_em)
       AND NOT EXISTS (SELECT 1 FROM lembretes l WHERE l.email = c.email AND l.carrinho_em = c.atualizado_em)
       AND NOT EXISTS (SELECT 1 FROM sem_lembrete s WHERE s.email = c.email)
       AND NOT EXISTS (SELECT 1 FROM pedidos p2 WHERE p2.email_cliente = c.email AND p2.aviso_pagamento_em >= c.atualizado_em)
     ORDER BY c.atualizado_em LIMIT 20`
  ).bind(iso(agora - horas * 3600e3), iso(agora - (horas + 48) * 3600e3)).all()).results || [];
  if (car.length) {
    const produtos = await produtosOficiais(env);
    for (const c of car) {
      if (internos.includes(String(c.email || '').toLowerCase())) continue;
      let itens = []; try { itens = JSON.parse(c.itens) || []; } catch (e) {}
      const linhas = itens.map(i => ({ p: produtos.get(i.id), q: i.quantidade || 1 })).filter(x => x.p && x.p.ativo && !x.p.esgotado);
      if (!linhas.length) continue;
      const total = linhas.reduce((t, x) => t + x.p.precoCentavos * x.q, 0);
      const lista = linhas.map(x => `${x.q > 1 ? x.q + 'x ' : ''}${escHtml(x.p.titulo)} · ${reaisTexto(x.p.precoCentavos)}`).join('<br>');
      const token = tokenNovo();
      const { texto, assunto, link } = textoLembreteCarrinho(c.nome, lista, total, pixPct, c.cupom, cupomOferta, site);
      const corpo = texto + `<br><br><span style="font-size:12px;color:#8a7a7f">Não quer mais receber este lembrete? <a href="${loja}/api/lembrete/sair?t=${token}" style="color:#8a7a7f">Clique aqui</a>.</span>`;
      let enviado = false;
      try { enviado = await mandarEmail(env, c.email, assunto, moldeEmail('Seu carrinho está guardado', corpo, 'Voltar ao meu carrinho', link, true)); } catch (e) { console.error('lembrete', c.email, e && e.message); }
      if (enviado) {
        await env.DB.prepare('INSERT OR IGNORE INTO lembretes (email, carrinho_em, enviado_em, token_hash, cupom_enviado) VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(c.email, c.atualizado_em, new Date().toISOString(), await hashDe(token), cupomOferta ? cupomOferta.codigo : null).run();
      }
    }
  }

  // 2) checkout iniciado (pedido "criado", sem pagamento) sem carrinho salvo (cadastro rápido / sem conta)
  const ped = (await env.DB.prepare(
    `SELECT id, email_cliente AS email, itens, cupom, criado_em, entrega, modo FROM pedidos p
     WHERE status = 'criado' AND excluido_em IS NULL AND email_cliente IS NOT NULL
       AND criado_em < ?1 AND criado_em >= ?2
       AND NOT EXISTS (SELECT 1 FROM carrinhos ca WHERE ca.email = p.email_cliente)
       AND NOT EXISTS (SELECT 1 FROM pedidos q WHERE q.email_cliente = p.email_cliente AND q.status LIKE 'aprovado%' AND q.criado_em >= p.criado_em)
       AND NOT EXISTS (SELECT 1 FROM lembretes_checkout lc WHERE lc.pedido = p.id)
       AND NOT EXISTS (SELECT 1 FROM sem_lembrete s WHERE s.email = p.email_cliente)
       AND aviso_pagamento_em IS NULL
     ORDER BY criado_em LIMIT 20`
  ).bind(iso(agora - horas * 3600e3), iso(agora - (horas + 48) * 3600e3)).all()).results || [];
  for (const p of ped) {
    if (ehTeste(p) || internos.includes(String(p.email || '').toLowerCase())) continue;
    let itens = []; try { itens = JSON.parse(p.itens) || []; } catch (e) {}
    if (!itens.length) continue;
    const total = itens.reduce((t, i) => t + (i.unitario_centavos || 0) * (i.quantidade || 1), 0);
    const lista = itens.map(i => `${i.quantidade > 1 ? i.quantidade + 'x ' : ''}${escHtml(i.titulo)} · ${reaisTexto(i.unitario_centavos)}`).join('<br>');
    let nome = ''; try { nome = (JSON.parse(p.entrega || '{}') || {}).nome || ''; } catch (e) {}
    const token = tokenNovo();
    const { texto, assunto, link } = textoLembreteCarrinho(nome, lista, total, pixPct, p.cupom, cupomOferta, site);
    const corpo = texto + `<br><br><span style="font-size:12px;color:#8a7a7f">Não quer mais receber este lembrete? <a href="${loja}/api/lembrete/sair?t=${token}" style="color:#8a7a7f">Clique aqui</a>.</span>`;
    let enviado = false;
    try { enviado = await mandarEmail(env, p.email, assunto, moldeEmail('Seu carrinho está guardado', corpo, 'Voltar ao meu carrinho', link, true)); } catch (e) { console.error('lembrete checkout', p.email, e && e.message); }
    if (enviado) {
      await env.DB.prepare('INSERT OR IGNORE INTO lembretes_checkout (pedido, email, enviado_em, token_hash, cupom_enviado) VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(p.id, p.email, new Date().toISOString(), await hashDe(token), cupomOferta ? cupomOferta.codigo : null).run();
    }
  }
}

/* ---------------- E-mails automáticos (avaliação, pagamento pendente/recusado, boas-vindas) ---------------- */
const primeiroNome = nome => String(nome || '').trim().split(/\s+/)[0] || '';
const ehTeste = p => (p.modo || '') === 'teste' || /"id":"teste-/.test(p.itens || '');

// De 30 em 30 minutos (cron). Cada aviso sai uma vez por pedido.
async function rodadaAvisos(env) {
  if (!env.DB || !env.RESEND_API_KEY) return;
  const agora = Date.now(), iso = d => new Date(d).toISOString();
  const site = (env.SITE_URL || env.LOJA_URL || '').replace(/\/+$/, '');
  if (!site) return;
  const reais = c => 'R$ ' + ((c || 0) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const nomeDe = p => { try { return primeiroNome((JSON.parse(p.entrega || '{}') || {}).nome); } catch (e) { return ''; } };
  const marca = (id, col) => env.DB.prepare(`UPDATE pedidos SET ${col} = ?2 WHERE id = ?1`).bind(id, iso(Date.now())).run();
  const pixPct = regras(env).pixDescontoPct;

  // 1) Pix/boleto gerado e não pago: 2 horas depois (até 3 dias), se ela não comprou depois
  const pend = (await env.DB.prepare(
    `SELECT * FROM pedidos p WHERE status = 'pendente' AND excluido_em IS NULL AND aviso_pagamento_em IS NULL AND email_cliente IS NOT NULL
       AND criado_em < ?1 AND criado_em >= ?2
       AND NOT EXISTS (SELECT 1 FROM pedidos q WHERE q.email_cliente = p.email_cliente AND q.status LIKE 'aprovado%' AND q.criado_em >= p.criado_em)
     ORDER BY criado_em LIMIT 20`).bind(iso(agora - 2 * 3600e3), iso(agora - 3 * 86400e3)).all()).results || [];
  for (const p of pend) {
    if (ehTeste(p)) { await marca(p.id, 'aviso_pagamento_em'); continue; }
    const n = nomeDe(p);
    const ok = await mandarEmail(env, p.email_cliente, 'Seu pedido está esperando o pagamento', moldeEmail('Falta só o pagamento',
      `${n ? escHtml(n) + ', r' : 'R'}ecebemos seu pedido <b>${escHtml(p.id)}</b> (${reais(p.total_centavos)}), mas o pagamento ainda não foi confirmado.<br><br>` +
      `Se você escolheu Pix, é só pagar o código no app do seu banco: ele também está no e-mail do Mercado Pago. Se o Pix expirou, refaça a compra pelo carrinho, seus perfumes continuam guardados.<br><br>` +
      `Ficou com alguma dúvida? Responda este e-mail ou chame a Hera no WhatsApp (11) 91318-4495.`,
      'Voltar ao meu carrinho', `${site}/#carrinho`, true)).catch(() => false);
    if (ok) await marca(p.id, 'aviso_pagamento_em');
  }

  // 2) Pagamento recusado: 30 minutos depois (até 2 dias), se ela não conseguiu pagar em seguida
  const rec = (await env.DB.prepare(
    `SELECT * FROM pedidos p WHERE status = 'recusado' AND excluido_em IS NULL AND aviso_pagamento_em IS NULL AND email_cliente IS NOT NULL
       AND COALESCE(atualizado_em, criado_em) < ?1 AND criado_em >= ?2
       AND NOT EXISTS (SELECT 1 FROM pedidos q WHERE q.email_cliente = p.email_cliente AND (q.status LIKE 'aprovado%' OR q.status = 'pendente') AND q.criado_em >= p.criado_em)
     ORDER BY criado_em LIMIT 20`).bind(iso(agora - 30 * 60e3), iso(agora - 2 * 86400e3)).all()).results || [];
  for (const p of rec) {
    if (ehTeste(p)) { await marca(p.id, 'aviso_pagamento_em'); continue; }
    const n = nomeDe(p);
    const ok = await mandarEmail(env, p.email_cliente, 'Seu pagamento não foi aprovado', moldeEmail('O pagamento não deu certo',
      `${n ? escHtml(n) + ', o' : 'O'} pagamento do pedido <b>${escHtml(p.id)}</b> não foi aprovado, e <b>nada foi cobrado</b>.<br><br>` +
      `Isso costuma acontecer por limite do cartão ou por uma checagem de segurança do banco. Você pode tentar de novo com outro cartão${pixPct ? ` ou pagar no Pix, com ${pixPct}% de desconto nos perfumes` : ' ou pagar no Pix'}. Seus perfumes continuam no carrinho.<br><br>` +
      `Precisa de ajuda? Responda este e-mail ou chame a Hera no WhatsApp (11) 91318-4495.`,
      'Tentar de novo', `${site}/#carrinho`, true)).catch(() => false);
    if (ok) await marca(p.id, 'aviso_pagamento_em');
  }

  // 3) Avaliação no Google: 2 dias depois da entrega (até 30 dias). Só com o link GOOGLE_AVALIACAO_URL configurado.
  const linkGoogle = String(env.GOOGLE_AVALIACAO_URL || '').trim();
  if (/^https:\/\//.test(linkGoogle)) {
    const ent = (await env.DB.prepare(
      `SELECT * FROM pedidos WHERE status LIKE 'aprovado%' AND status_envio = 'entregue' AND avaliacao_pedida_em IS NULL AND email_cliente IS NOT NULL
         AND entregue_em < ?1 AND entregue_em >= ?2 ORDER BY entregue_em LIMIT 20`
    ).bind(iso(agora - 2 * 86400e3), iso(agora - 30 * 86400e3)).all()).results || [];
    for (const p of ent) {
      if (ehTeste(p)) { await marca(p.id, 'avaliacao_pedida_em'); continue; }
      let itens = []; try { itens = JSON.parse(p.itens || '[]'); } catch (e) {}
      const perf = itens.length === 1 ? escHtml(itens[0].titulo || 'seu perfume') : 'seus perfumes';
      const n = nomeDe(p);
      const ok = await mandarEmail(env, p.email_cliente, 'Como foi sua experiência com a Hera?', moldeEmail('Seu perfume chegou bem?',
        `${n ? escHtml(n) + ', e' : 'E'}speramos que você esteja amando ${itens.length === 1 ? 'o ' + perf : perf}!<br><br>` +
        `A Hera é uma loja nova, e a sua opinião faz muita diferença para outras pessoas comprarem com confiança. Leva menos de 1 minuto para deixar uma avaliação no Google.<br><br>` +
        `Se algo não saiu como você esperava, responda este e-mail que a gente resolve.`,
        'Avaliar a Hera no Google', linkGoogle, true)).catch(() => false);
      if (ok) await marca(p.id, 'avaliacao_pedida_em');
    }
  }
}

// link "sair da lista de promoções" (assinado, sem precisar entrar na conta)
async function assinaturaNews(env, email) {
  const segredo = env.PLANILHA_SEGREDO || env.RELATORIO_SENHA || 'hera';
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const m = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode('sair-news:' + email));
  return [...new Uint8Array(m)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sairDaNewsletter(url, env) {
  const email = emailValido(url.searchParams.get('e'));
  const t = String(url.searchParams.get('t') || '');
  const pagina = (titulo, texto) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title>
    <body style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#3b0b18"><h1 style="font-weight:500">${titulo}</h1><p style="font-size:17px;line-height:1.5">${texto}</p></body>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (!email || !t || !igualSeguro(t, await assinaturaNews(env, email))) return pagina('Link inválido', 'Esse link não é válido. Para sair da lista, responda qualquer e-mail da Hera.');
  await env.DB.prepare('UPDATE newsletter SET ativo = 0 WHERE email = ?1').bind(email).run();
  await env.DB.prepare('UPDATE clientes SET aceite_promocoes = 0 WHERE email = ?1').bind(email).run();
  return pagina('Pronto, você saiu da lista', 'Você não vai mais receber e-mails de promoções da Hera. Os e-mails sobre seus pedidos continuam chegando normalmente.');
}

// Boas-vindas para quem entrou na lista de promoções (uma vez só por e-mail).
// O "#2" no fim da data marca quem já recebeu o modelo novo (Evodiá, 23/12/2026).
const BV_MODELO = '#2';
const BV_FALTA = `ativo = 1 AND (boas_vindas_em IS NULL OR boas_vindas_em NOT LIKE '%${BV_MODELO}')`;

// Cupom de boas-vindas: o cupom ativo que começa com START (START…HERA, cadastrado no Painel) ou o do segredo CUPOM_BOAS_VINDAS.
async function cupomBoasVindas(env) {
  const l = await env.DB.prepare("SELECT codigo FROM cupons WHERE codigo LIKE 'START%HERA' AND ativo = 1 ORDER BY codigo").all().catch(() => null);
  for (const cod of [...((l && l.results) || []).map(c => c.codigo), normalizaCupom(env.CUPOM_BOAS_VINDAS || '')]) {
    const c = cod ? await buscaCupom(env, cod) : null; // confere se está ativo e na validade
    if (!c) continue;
    const cent = Number(c.desconto_centavos) || 0, pct = Number(c.desconto_pct) || 0;
    const vale = cent > 0 ? 'R$ ' + (cent % 100 ? (cent / 100).toFixed(2).replace('.', ',') : cent / 100) : pct > 0 ? pct + '%' : '';
    if (vale) return { codigo: c.codigo, vale, ate: c.valido_ate ? String(c.valido_ate).slice(0, 10).split('-').reverse().join('/') : '' };
  }
  return null;
}

async function enviaBoasVindas(env, email, nome, cupom) {
  const antes = await env.DB.prepare(`SELECT boas_vindas_em FROM newsletter WHERE email = ?1 AND ${BV_FALTA}`).bind(email).first();
  if (!antes) return false;
  // marca antes de enviar, para nunca sair duas vezes; se o envio falhar, desmarca
  const r = await env.DB.prepare(`UPDATE newsletter SET boas_vindas_em = ?2 WHERE email = ?1 AND ${BV_FALTA}`).bind(email, new Date().toISOString() + BV_MODELO).run();
  if (!(r && r.meta && r.meta.changes)) return false;
  const loja = (env.LOJA_URL || env.SITE_URL || '').replace(/\/+$/, '');
  const linkSair = `${loja}/api/newsletter/sair?e=${encodeURIComponent(email)}&t=${await assinaturaNews(env, email)}`;
  const ok = await mandarEmail(env, email, ASSUNTO_BOAS_VINDAS, emailBoasVindas({ nome, cupom, linkSair })).catch(() => false);
  if (!ok) await env.DB.prepare('UPDATE newsletter SET boas_vindas_em = ?2 WHERE email = ?1').bind(email, antes.boas_vindas_em).run();
  return ok;
}

async function boasVindasNewsletter(env, ctx, email, nome) {
  const tarefa = (async () => {
    if (!env.RESEND_API_KEY || !env.DB) return;
    await enviaBoasVindas(env, email, nome, await cupomBoasVindas(env));
  })().catch(e => console.error('boas-vindas', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(tarefa); else await tarefa;
}

// De 30 em 30 minutos: manda para quem já estava inscrito e ainda não recebeu o modelo novo.
// Só envia com um cupom de boas-vindas ativo. Endereços de teste (@example.com) ficam de fora.
async function rodadaBoasVindas(env) {
  if (!env.RESEND_API_KEY || !env.DB) return;
  const { results } = await env.DB.prepare(`SELECT email, nome FROM newsletter WHERE ${BV_FALTA} AND email NOT LIKE '%@example.%' ORDER BY criado_em LIMIT 20`).all();
  if (!results.length) return;
  const cupom = await cupomBoasVindas(env);
  if (!cupom) return;
  for (const n of results) {
    await enviaBoasVindas(env, n.email, n.nome, cupom).catch(e => console.error('boas-vindas', e && e.message));
    await new Promise(r => setTimeout(r, 600)); // respeita o limite de envios por segundo do Resend
  }
}

async function sairDosLembretes(url, env) {
  const t = String(url.searchParams.get('t') || '').slice(0, 200);
  let ok = false;
  if (t && env.DB) {
    const l = await env.DB.prepare('SELECT email FROM lembretes WHERE token_hash = ?1').bind(await hashDe(t)).first();
    if (l) {
      await env.DB.prepare('INSERT OR IGNORE INTO sem_lembrete (email, em) VALUES (?1, ?2)').bind(l.email, new Date().toISOString()).run();
      ok = true;
    }
  }
  const corpo = moldeEmail(ok ? 'Pronto' : 'Link inválido', ok ? 'Você não vai mais receber lembretes de carrinho da Hera. Os e-mails do seu pedido (pagamento e envio) continuam chegando normalmente.' : 'Esse link não funciona mais. Se quiser, peça pelo e-mail contato@heraevodiaperfumes.com.br.', '', '', true);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hera Perfumes</title><body style="margin:0">${corpo}</body>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// ---- "Ativar no site agora" do Painel ----
// O Painel grava no Drive hera-sincronizar.json = {"pedido_em": "<data ISO>"}. A cada 1 minuto o site pergunta só
// esse pedido_em ao Apps Script (aba "sincronizar"). Se for mais novo que a última sincronização feita (e que o
// último pedido já atendido), roda a sincronização completa: relê hera-cupons.json, grava os cupons e devolve
// o hera-site-dados.json com cupons_ativos. Sem arquivo, sem mudança ou com o Drive fora do ar: não faz nada
// (os cupons que já estão no banco continuam valendo e o carrinho não depende disso).
const CRON_PEDIDO_PAINEL = '* * * * *';
export async function conferePedidoPainel(env, agora = new Date()) {
  if (!env.PLANILHA_URL || !env.PLANILHA_SEGREDO || !env.DB) return 'não configurado';
  if (agora.getUTCMinutes() % 30 === 0) return 'rodada de 30 minutos';   // nessa hora a sincronização completa já roda
  let resp = null;
  try {
    const r = await fetch(env.PLANILHA_URL, {
      method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ segredo: env.PLANILHA_SEGREDO, aba: 'sincronizar' }),
    });
    resp = JSON.parse(await r.text());
  } catch (e) { return 'Drive sem resposta'; }
  if (!resp || resp.ok !== true || !resp.pedido_em) return 'sem pedido';
  const pedido = Date.parse(resp.pedido_em);
  if (!Number.isFinite(pedido)) return 'pedido_em inválido';

  const linhas = ((await env.DB.prepare("SELECT nome, em, ok, resultado FROM sincronia WHERE nome IN ('painel', 'painel_pedido')").all()).results) || [];
  const sync = linhas.find(l => l.nome === 'painel'), atendido = linhas.find(l => l.nome === 'painel_pedido');
  const ultimaOk = sync && sync.ok ? Date.parse(sync.em) || 0 : 0;
  const ultimoAtendido = atendido ? Date.parse(atendido.resultado) || 0 : 0;
  if (pedido <= ultimaOk || pedido <= ultimoAtendido) return 'nada novo';

  // 1º lê e grava os cupons (aba "cupons"), depois manda o hera-site-dados.json já com os cupons_ativos novos
  try {
    const r = await fetch(env.PLANILHA_URL, {
      method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ segredo: env.PLANILHA_SEGREDO, aba: 'cupons' }),
    });
    const c = JSON.parse(await r.text());
    if (c && c.ok === true && Array.isArray(c.cupons)) {
      await aplicarCuponsDoPainel(env, c.cupons);
      await aplicarRepresentantesDoPainel(env, helpersRep(), c.representantes, c.cupons).catch(e => console.error('representantes do painel', e && e.message));
    }
  } catch (e) { return 'Drive sem resposta ao ler os cupons (tenta de novo no próximo minuto)'; }
  try { await enviarDadosPainel(env); } catch (e) { return 'sincronização falhou (tenta de novo no próximo minuto)'; }
  await env.DB.prepare('INSERT OR REPLACE INTO sincronia (nome, em, ok, resultado) VALUES (?1, ?2, 1, ?3)')
    .bind('painel_pedido', new Date().toISOString(), String(resp.pedido_em).slice(0, 40)).run();
  return 'sincronizado';
}

// Manda o hera-site-dados.json logo depois de um acontecimento (Pix gerado, cadastro rápido, envio),
// no máximo 1 vez por minuto; o resto fica para a sincronização de 30 em 30 minutos.
function painelLogo(env, ctx) {
  const tarefa = (async () => {
    const ult = await env.DB.prepare("SELECT em FROM sincronia WHERE nome = 'painel'").first().catch(() => null);
    if (!(ult && Date.now() - Date.parse(ult.em) < 60_000)) await enviarDadosPainel(env);
  })().catch(e => console.error('dados do painel', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(tarefa); else return tarefa;
}

async function enviarDadosPainel(env) {
  if (!env.PLANILHA_URL || !env.PLANILHA_SEGREDO || !env.DB) return;
  const agora = Date.now(), iso = d => new Date(d).toISOString();
  const produtos = await produtosOficiais(env).catch(() => new Map());
  const titulo = id => (produtos.get(id) || {}).titulo || id;
  const resumo = itensJson => { try { return JSON.parse(itensJson || '[]').map(i => `${i.quantidade}x ${i.titulo || titulo(i.id)}`).join(' | '); } catch (e) { return ''; } };
  const entregaNome = e => { try { const j = JSON.parse(e || 'null'); return j ? { nome: j.nome || '', telefone: j.telefone || '' } : {}; } catch (x) { return {}; } };

  const cad = (await env.DB.prepare(
    `SELECT email, nome, telefone, cidade, uf, criado_em, ultimo_acesso, aceite_promocoes FROM clientes ORDER BY criado_em DESC LIMIT 500`
  ).all()).results || [];
  // carrinho parado há mais de 1 hora, sem pedido pago depois dele
  const car = (await env.DB.prepare(
    `SELECT c.email, c.itens, c.cupom, c.atualizado_em, cl.nome, cl.telefone FROM carrinhos c LEFT JOIN clientes cl ON cl.email = c.email
     WHERE c.atualizado_em < ?1 AND NOT EXISTS (SELECT 1 FROM pedidos p WHERE p.email_cliente = c.email AND p.status LIKE 'aprovado%' AND p.criado_em >= c.atualizado_em)
     ORDER BY c.atualizado_em DESC LIMIT 200`
  ).bind(iso(agora - 3600_000)).all()).results || [];
  // foi até o Mercado Pago e não pagou (últimos 30 dias), sem compra paga depois
  const chk = (await env.DB.prepare(
    `SELECT id, criado_em, status, email_cliente, entrega, itens, total_centavos, cupom, modo FROM pedidos p
     WHERE status NOT LIKE 'aprovado%' AND criado_em >= ?1 AND criado_em < ?2
       AND COALESCE(modo, '') <> 'teste' AND itens NOT LIKE '%"id":"teste-%'
       AND NOT EXISTS (SELECT 1 FROM pedidos q WHERE q.email_cliente = p.email_cliente AND q.status LIKE 'aprovado%' AND q.criado_em >= p.criado_em)
     ORDER BY criado_em DESC LIMIT 200`
  ).bind(iso(agora - 30 * 86400_000), iso(agora - 1800_000)).all()).results || [];
  const ped = (await env.DB.prepare(
    `SELECT * FROM pedidos
     WHERE status LIKE 'aprovado%' AND COALESCE(modo, '') <> 'teste' AND itens NOT LIKE '%"id":"teste-%'
     ORDER BY criado_em DESC LIMIT 300`
  ).all()).results || [];

  // Pix gerado e ainda não pago (últimos 3 dias, site oficial): sai ao ser pago, recusado, vencido ou excluído no /admin
  const pixAg = (await env.DB.prepare(
    `SELECT id, criado_em, email_cliente, entrega, itens, total_centavos, cupom, modo, pix_expira_em FROM pedidos
     WHERE status = 'pendente' AND excluido_em IS NULL AND criado_em >= ?1
       AND COALESCE(modo, '') = 'producao' AND itens NOT LIKE '%"id":"teste-%'
       AND COALESCE(json_extract(entrega, '$.pagamento'), 'Pix') = 'Pix'
     ORDER BY criado_em DESC LIMIT 200`
  ).bind(iso(agora - 3 * 86400_000)).all().catch(() => ({ results: [] }))).results || [];
  const pixAguardando = pixAg.map(p => {
    let e = {}; try { e = JSON.parse(p.entrega || '{}') || {}; } catch (x) {}
    // sem o vencimento do Mercado Pago, conta 24 horas a partir do pedido
    const expira = p.pix_expira_em || iso(Date.parse(p.criado_em) + 86400_000);
    return { pedido: p.id, nome: e.nome || '', email: p.email_cliente || '', telefone: String(e.telefone || '').replace(/\D/g, ''),
      valor: (p.total_centavos || 0) / 100,
      itens: (() => { try { return JSON.parse(p.itens || '[]').map(i => ({ nome: i.titulo || titulo(i.id), qtd: i.quantidade || 1, preco: (i.unitario_centavos || 0) / 100 })); } catch (x) { return []; } })(),
      cupom: p.cupom || '', criado_em: p.criado_em, expira_em: expira, modo: p.modo || '' };
  }).filter(p => Date.parse(p.expira_em) > agora);

  // cadastro rápido ("Receba nossas promoções": pop-up e rodapé), separado do cadastro completo de clientes
  // (fica de fora quem marcou promoções no cadastro completo, em Minha conta ou na compra sem conta, e os testes)
  const NOME_ORIGEM = { popup: 'pop-up', rodape: 'rodapé' };
  const rap = (await env.DB.prepare(
    `SELECT email, nome, origem, criado_em, ativo, telefone, cidade, interesse FROM newsletter
     WHERE COALESCE(origem, '') NOT IN ('cadastro', 'minha conta', 'compra sem conta', 'teste') ORDER BY criado_em DESC LIMIT 1000`
  ).all().catch(() => ({ results: [] }))).results || [];
  const cadastrosRapidos = rap.map(c => ({ nome: c.nome || '', email: c.email, telefone: c.telefone || '', cidade: c.cidade || '',
    interesse: c.interesse || '', promocoes: !!c.ativo, origem: NOME_ORIGEM[c.origem] || c.origem || 'site', criado_em: c.criado_em }));

  // códigos promocionais ativos e dentro da validade (o Painel marca "no site" sozinho)
  const hojeBr = new Date(agora - 3 * 3600e3).toISOString().slice(0, 10);
  const cuponsAtivos = ((await env.DB.prepare(
    `SELECT codigo FROM cupons WHERE ativo = 1 AND (valido_ate IS NULL OR valido_ate = '' OR substr(valido_ate, 1, 10) >= ?1) ORDER BY codigo`
  ).bind(hojeBr).all()).results || []).map(c => c.codigo);

  // % do representante dono de cada código (a comissão do pedido segue a mesma regra da Área do Representante)
  const pctRep = new Map((((await env.DB.prepare(
    'SELECT rc.codigo, r.comissao_pct FROM representante_cupons rc JOIN representantes r ON r.id = rc.representante_id'
  ).all().catch(() => ({ results: [] }))).results) || []).map(x => [x.codigo, x.comissao_pct]));

  const porCodigo = await resumoPorCodigo(env).catch(() => []);
  const dados = {
    gerado_em: iso(agora), modo: env.MODO || 'teste', cupons_ativos: cuponsAtivos,
    // vendas pagas agrupadas pelo código promocional ('' = sem código), valores em reais
    vendas_por_codigo: porCodigo.map(r => ({
      codigo: r.codigo, representante: r.codigo ? r.representante || '' : '', pedidos: r.pedidos,
      vendido: (r.vendido_centavos || 0) / 100, desconto: (r.desconto_centavos || 0) / 100, comissao: (r.comissao_centavos || 0) / 100,
      ultima_venda: r.ultima_venda || '' })),
    // quantas vezes cada cupom já foi usado em pedidos pagos (o Painel usa isso para mostrar os de uso único)
    usos_cupom: Object.fromEntries(porCodigo.filter(r => r.codigo).map(r => [r.codigo, r.pedidos])),
    // lembretes de carrinho/checkout abandonado enviados nos últimos 30 dias
    lembretes_carrinho: await (async () => {
      const desde = iso(agora - 30 * 86400e3);
      const a = (await env.DB.prepare('SELECT email, enviado_em, cupom_enviado FROM lembretes WHERE enviado_em >= ?1').bind(desde).all().catch(() => ({ results: [] }))).results || [];
      const b = (await env.DB.prepare('SELECT email, enviado_em, cupom_enviado FROM lembretes_checkout WHERE enviado_em >= ?1').bind(desde).all().catch(() => ({ results: [] }))).results || [];
      return [...a, ...b].sort((x, y) => (x.enviado_em < y.enviado_em ? 1 : -1))
        .map(r => ({ email: r.email, enviado_em: r.enviado_em, cupom: r.cupom_enviado || '' }));
    })(),
    cadastros: cad.map(c => ({ email: c.email, nome: c.nome || '', telefone: c.telefone || '', cidade: c.cidade ? `${c.cidade}/${c.uf || ''}` : '', criado_em: c.criado_em, ultimo_acesso: c.ultimo_acesso || '', promocoes: !!c.aceite_promocoes })),
    carrinhos: car.map(c => {
      let itens = []; try { itens = JSON.parse(c.itens); } catch (e) {}
      const total = itens.reduce((t, i) => t + ((produtos.get(i.id) || {}).precoCentavos || 0) * (i.quantidade || 1), 0);
      return { email: c.email, nome: c.nome || '', telefone: c.telefone || '', atualizado_em: c.atualizado_em, cupom: c.cupom || '', itens: itens.map(i => `${i.quantidade}x ${titulo(i.id)}`).join(' | '), valor: total / 100 };
    }),
    pix_aguardando: pixAguardando,
    cadastros_rapidos: cadastrosRapidos,
    checkouts: chk.map(p => ({ pedido: p.id, criado_em: p.criado_em, status: p.status, email: p.email_cliente || '', ...entregaNome(p.entrega), itens: resumo(p.itens), valor: (p.total_centavos || 0) / 100, cupom: p.cupom || '', modo: p.modo })),
    pedidos: ped.map(p => ({ pedido: p.id, canal: 'Site', pago_em: p.pago_em || '', status: p.status, envio: p.status_envio || 'aguardando', transportadora: p.transportadora || '', rastreio: p.rastreio_codigo || '', rastreio_url: p.rastreio_url || '', enviado_em: p.enviado_em || '', entregue_em: p.entregue_em || '', modo: p.modo,
      ...entregaNome(p.entrega), email: p.email_cliente || '', valor: (p.total_centavos || 0) / 100,
      cupom: p.cupom || '', desconto: (p.desconto_centavos || 0) / 100, comissao: (pctRep.has(p.cupom) ? comissaoDaVenda(p, pctRep.get(p.cupom)) : (p.comissao_centavos || 0)) / 100, frete: (p.frete_centavos || 0) / 100,
      itens: (() => { try { return JSON.parse(p.itens || '[]').map(i => ({ nome: i.titulo || titulo(i.id), qtd: i.quantidade || 1, preco: (i.unitario_centavos || 0) / 100 })); } catch (e) { return []; } })(),
      bling: p.bling_pedido_id ? 'no Bling' : (p.bling_erro ? 'erro: ' + p.bling_erro : ''),
      nota: p.nfe_numero || '', nota_situacao: nomeSituacaoNfe(p.nfe_situacao), nota_link: p.nfe_link || p.nota_fiscal_url || '',
      // status simples da nota para o Painel: emitida (autorizada pela SEFAZ), quando foi o e-mail da Hera para a cliente e o erro, se houver
      nota_emitida: [5, 6, 7].includes(Number(p.nfe_situacao)), nota_email_cliente_em: p.nfe_email_em && p.nfe_email_em !== 'enviando' ? p.nfe_email_em : '',
      nota_erro: [5, 6, 7].includes(Number(p.nfe_situacao)) ? '' : (p.bling_erro || (Number(p.nfe_situacao) === 4 ? 'Nota rejeitada pela SEFAZ: veja o motivo no Bling' : '')) })),
    notas_fiscais: await notasParaPainel(env).catch(() => ({ conectado: false, notas: [] })),
    representantes: await representantesParaPainel(env).catch(() => []),
    // estado de cada serviço para a aba "Conexões" do Painel (sem chave, token ou dado de cliente)
    conexoes: await conexoesParaPainel(env).catch(() => ({})),
  };
  const r = await fetch(env.PLANILHA_URL, {
    method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ segredo: env.PLANILHA_SEGREDO, aba: 'painel', dados }),
  });
  const txt = await r.text().catch(() => '');
  let resp = null; try { resp = JSON.parse(txt); } catch (e) {}
  const ok = r.ok && !!resp && resp.ok === true;
  let cuponsMsg = 'cupons do Painel: arquivo não lido (nada mudou)';
  if (ok && Array.isArray(resp.cupons)) {
    try { cuponsMsg = await aplicarCuponsDoPainel(env, resp.cupons); }
    catch (e) { cuponsMsg = 'cupons do Painel: erro (' + String(e && e.message).slice(0, 80) + '), nada mudou'; }
    try { cuponsMsg += ' · ' + await aplicarRepresentantesDoPainel(env, helpersRep(), resp.representantes, resp.cupons); }
    catch (e) { cuponsMsg += ' · representantes: erro (' + String(e && e.message).slice(0, 80) + ')'; }
  }
  await env.DB.prepare('INSERT OR REPLACE INTO sincronia (nome, em, ok, resultado) VALUES (?1, ?2, ?3, ?4)')
    .bind('painel', new Date().toISOString(), ok ? 1 : 0,
      `${r.status} ${ok ? 'ok' : txt.slice(0, 200)} · ${dados.cadastros.length} cadastros, ${dados.pedidos.length} pedidos, ${dados.pix_aguardando.length} Pix aguardando, ${dados.cadastros_rapidos.length} cadastros rápidos · ${cuponsMsg}`).run().catch(() => {});
  if (!ok) throw new Error('Apps Script respondeu ' + r.status + ' ' + txt.slice(0, 200));
}

/* ---------------- Estado das conexões (aba "Conexões" do Painel) ----------------
   Uma chamada leve de leitura em cada serviço (nada é criado nem gravado lá). Cada item:
   {ok, detalhe (português simples), verificado_em (ISO), como (o que fazer; vazio quando está tudo certo)}.
   Nunca põe chave, token ou dado de cliente aqui. Guardado 5 minutos (tabela sincronia), para as sincronizações
   seguidas (aviso da SuperFrete, pagamento, "Ativar no site agora") não repetirem as chamadas. */
const PASSAGEIRO = 'Costuma ser passageiro: a próxima verificação (em até 30 minutos) confere de novo. Se continuar, me avise.';
async function conexoesParaPainel(env) {
  const ult = await env.DB.prepare("SELECT em, resultado FROM sincronia WHERE nome = 'conexoes'").first().catch(() => null);
  if (ult && Date.now() - Date.parse(ult.em) < 5 * 60_000) { try { return JSON.parse(ult.resultado); } catch (e) {} }
  const c = await verificarConexoes(env);
  await env.DB.prepare("INSERT OR REPLACE INTO sincronia (nome, em, ok, resultado) VALUES ('conexoes', ?1, ?2, ?3)")
    .bind(new Date().toISOString(), Object.values(c).every(x => x.ok) ? 1 : 0, JSON.stringify(c)).run().catch(() => {});
  return c;
}

function dataBr(iso, comHora) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return '';
  const d = new Date(t - 3 * 3600_000).toISOString(); // horário de Brasília
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}${comHora ? ' ' + d.slice(11, 16) : ''}`;
}

// validade do certificado A1: o Bling não mostra pela API, então vem de BLING_CERTIFICADO_VALIDADE (AAAA-MM-DD, wrangler.toml)
function certificadoA1(env, agora = Date.now()) {
  const v = String(env.BLING_CERTIFICADO_VALIDADE || '').trim();
  const renovar = 'Renove o e-CNPJ A1, instale no Bling (Configurações › Certificado digital) e atualize a data em BLING_CERTIFICADO_VALIDADE (wrangler.toml).';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return { ok: true, texto: 'validade do certificado A1: não informada (o Bling não mostra pela API)',
    como: 'Veja a validade em Bling › Configurações › Certificado digital e coloque a data em BLING_CERTIFICADO_VALIDADE no wrangler.toml (formato AAAA-MM-DD), para o Painel avisar antes de vencer.' };
  const dias = Math.floor((Date.parse(v + 'T23:59:59-03:00') - agora) / 86400_000);
  if (dias < 0) return { ok: false, texto: `certificado A1 venceu em ${dataBr(v + 'T12:00:00Z')}: a nota fiscal não sai`, como: renovar };
  if (dias <= 30) return { ok: true, texto: `certificado A1 vence em ${dataBr(v + 'T12:00:00Z')} (falta${dias === 1 ? '' : 'm'} ${dias} dia${dias === 1 ? '' : 's'})`, como: renovar };
  return { ok: true, texto: `certificado A1 válido até ${dataBr(v + 'T12:00:00Z')}`, como: '' };
}

async function verificarConexoes(env) {
  const item = (ok, detalhe, como) => ({ ok: !!ok, detalhe: String(detalhe), verificado_em: new Date().toISOString(), como: como || '' });
  const seguro = async fn => {
    try { return await fn(); }
    catch (e) { return item(false, e && e.name === 'TimeoutError' ? 'Não respondeu a tempo agora.' : 'Não consegui falar com o serviço agora.', PASSAGEIRO); }
  };
  const naoLer = r => { try { r.body && r.body.cancel(); } catch (e) {} };

  const mercadopago = async () => {
    if (!env.MP_ACCESS_TOKEN) return item(false, 'Falta a chave do Mercado Pago no servidor: o site não consegue cobrar.',
      'No Cloudflare (Workers › hera-loja › Configurações › Variáveis e segredos), cadastre o segredo MP_ACCESS_TOKEN com o Access Token de produção do Mercado Pago.');
    const r = await fetch(`${MP_API}/users/me`, { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` }, signal: AbortSignal.timeout(8000) });
    naoLer(r);
    if (r.status === 401 || r.status === 403) return item(false, 'O Mercado Pago recusou a chave do site (vencida ou trocada): o site não consegue cobrar.',
      'Gere um Access Token de produção no Mercado Pago (Suas integrações › Credenciais) e troque o segredo MP_ACCESS_TOKEN no Cloudflare.');
    if (!r.ok) return item(false, `O Mercado Pago não respondeu direito agora (erro ${r.status}).`, PASSAGEIRO);
    const teste = String(env.MP_ACCESS_TOKEN).startsWith('TEST-');
    const det = `Conta conectada · ${teste ? 'chave de TESTE (não cobra de verdade)' : 'chave de produção'} · ${env.MP_WEBHOOK_SECRET ? 'aviso de pagamento com assinatura' : 'aviso de pagamento sem assinatura'}`;
    if (teste && env.MODO === 'producao') return item(false, det, 'Troque o segredo MP_ACCESS_TOKEN no Cloudflare pela chave de produção (começa com APP_USR-).');
    return item(true, det, env.MP_WEBHOOK_SECRET ? '' : 'Cadastre o segredo MP_WEBHOOK_SECRET no Cloudflare (Mercado Pago › Suas integrações › Webhooks › Assinatura secreta).');
  };

  const superfrete = async () => {
    if (!env.SUPERFRETE_TOKEN) return item(false, 'Falta a chave da SuperFrete no servidor: o site não cota frete nem cria etiqueta.',
      'Cadastre o segredo SUPERFRETE_TOKEN no Cloudflare (o token fica em web.superfrete.com › Integrações).');
    let u;
    try { u = await chamarSuperFrete(env, 'GET', '/api/v0/user'); }
    catch (e) {
      if (e && e.name === 'TimeoutError') throw e;
      const s = Number((/SuperFrete (\d+)/.exec(e && e.message || '') || [])[1]) || 0;
      if (s === 401 || s === 403) return item(false, 'A SuperFrete recusou a chave do site (token vencido ou apagado): o frete e as etiquetas param.',
        'Gere um token novo em web.superfrete.com › Integrações e troque o segredo SUPERFRETE_TOKEN no Cloudflare.');
      return item(false, s ? `A SuperFrete não respondeu direito agora (erro ${s}).` : 'A SuperFrete não respondeu agora.', PASSAGEIRO);
    }
    const saldo = Number(u && u.balance);
    let aviso = 'desligado';
    const cfg = await avisoSuperFrete(env);
    if (cfg && cfg.id) {
      try {
        const ws = await chamarSuperFrete(env, 'GET', '/api/v0/webhook');
        const w = (Array.isArray(ws) ? ws : []).find(x => x && String(x.id) === cfg.id);
        aviso = w && w.is_active !== false ? 'ligado' : 'desligado (foi apagado ou pausado na SuperFrete)';
      } catch (e) { aviso = 'ligado (não deu para conferir agora)'; }
    }
    const det = `Conta conectada${Number.isFinite(saldo) ? ' · saldo R$ ' + saldo.toFixed(2).replace('.', ',') : ''} · aviso automático de envio: ${aviso} · conferência do status de 30 em 30 minutos`;
    return item(true, det, aviso.startsWith('ligado') ? '' : 'Para o status do envio mudar na hora, abra o /admin da loja e clique em "Ligar aviso automático da SuperFrete". Sem isso, muda em até 30 minutos.');
  };

  const bling = async () => {
    const s = await statusBling(env);
    const emissao = `emissão automática de nota: ${s.emissao_automatica ? 'ligada' : 'desligada'}`;
    const cert = certificadoA1(env);
    if (!s.configurado) return item(false, `Bling não configurado · ${emissao} · ${cert.texto}`,
      'Cadastre os segredos BLING_CLIENT_ID e BLING_CLIENT_SECRET no Cloudflare e depois clique em "Conectar Bling" no /admin da loja.');
    if (!s.conectado) return item(false, `Bling desconectado: os pedidos e as notas não vão para o Bling · ${emissao} · ${cert.texto}`,
      'Abra o /admin da loja e clique em "Conectar Bling" (entre com a conta do Bling da Hera).');
    try { await testarBling(env); }
    catch (e) {
      if (e && e.name === 'TimeoutError') throw e;
      if (e && e.conexao && !/esperar/.test(e.message || '')) return item(false, `O Bling recusou o acesso do site · ${emissao} · ${cert.texto}`,
        'Abra o /admin da loja e clique em "Conectar Bling" para autorizar de novo.');
      return item(false, `O Bling não respondeu direito agora · ${emissao} · ${cert.texto}`, PASSAGEIRO);
    }
    return item(cert.ok, `Conectado · ${emissao} · ${cert.texto}`, cert.como);
  };

  const email = async () => {
    if (!env.RESEND_API_KEY) return item(false, 'Falta a chave do Resend: o site não manda e-mails (entrada, envio, nota fiscal).',
      'Cadastre o segredo RESEND_API_KEY no Cloudflare (chave em resend.com › API Keys).');
    const dominio = ((/@([^>\s]+)/.exec(env.EMAIL_REMETENTE || '') || [])[1] || 'heraevodiaperfumes.com.br').toLowerCase();
    const r = await fetch(`${(env.RESEND_URL || 'https://api.resend.com').replace(/\/+$/, '')}/domains`, { headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` }, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const d = (Array.isArray(j.data) ? j.data : []).find(x => x && String(x.name || '').toLowerCase() === dominio);
      if (!d) return item(false, `O domínio ${dominio} não está cadastrado no Resend: os e-mails não saem.`, 'No resend.com › Domains, adicione o domínio e copie os registros DNS para o Registro.br.');
      if (d.status !== 'verified') return item(false, `O domínio ${dominio} ainda não está verificado no Resend (situação: ${String(d.status || '?').slice(0, 30)}).`,
        'Confira os registros DNS do Resend no Registro.br e clique em "Verify" em resend.com › Domains.');
      return item(true, `Resend conectado · domínio ${dominio} verificado`, '');
    }
    // chave "só de envio" responde 401 restricted_api_key aqui: a chave é aceita, só não lista os domínios
    if (r.status === 401 && /restrict/i.test(JSON.stringify(j))) return item(true, `Resend conectado (chave só de envio) · envia como ${dominio}`, '');
    if (r.status >= 400 && r.status < 500) return item(false, 'O Resend recusou a chave do site: os e-mails não saem.',
      'Crie uma chave nova em resend.com › API Keys (permissão de envio) e troque o segredo RESEND_API_KEY no Cloudflare.');
    return item(false, `O Resend não respondeu direito agora (erro ${r.status}).`, PASSAGEIRO);
  };

  const drive = async () => {
    if (!env.PLANILHA_URL || !env.PLANILHA_SEGREDO) return item(false, 'Falta o endereço do Apps Script no servidor: preços, cupons e Painel não sincronizam.',
      'Cadastre os segredos PLANILHA_URL e PLANILHA_SEGREDO no Cloudflare.');
    const pede = async aba => {
      const r = await fetch(env.PLANILHA_URL, {
        method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ segredo: env.PLANILHA_SEGREDO, aba }),
      });
      return JSON.parse(await r.text());
    };
    const [p, c] = await Promise.all([pede('precos').catch(() => null), pede('cupons').catch(() => null)]);
    if (!p && !c) return item(false, 'O Apps Script "Hera - e-mails do site" não respondeu: preços e cupons do Painel não chegam ao site.',
      'Abra o Apps Script, confira em Implantar › Gerenciar implantações se a implantação está ativa e se a conta dona ainda tem acesso à pasta Hera › Site.');
    const partes = [], como = [];
    if (p && p.ok) partes.push(`hera-precos.json lido (arquivo de ${dataBr(p.arquivo && p.arquivo.modificado_em, true) || 'data não informada'})`);
    else if (!p) { partes.push('hera-precos.json: o Apps Script não respondeu'); como.push(PASSAGEIRO); }
    else if (/não encontrado/.test(p.erro || '')) {
      partes.push('hera-precos.json não encontrado na pasta Hera › Site (o site usa os preços do produtos.json)');
      como.push('No Painel, salve os preços: ele grava o hera-precos.json na pasta Hera › Site.');
    } else if (/sem acesso/.test(p.erro || '')) {
      partes.push('sem acesso à pasta Hera › Site');
      como.push('Compartilhe a pasta Hera › Site com a conta dona do Apps Script, como editora.');
    } else { partes.push('hera-precos.json não foi lido (arquivo com defeito)'); como.push('No Painel, salve os preços de novo para regravar o hera-precos.json.'); }
    if (c && c.ok) {
      const a = c.arquivo || null;
      partes.push(`hera-cupons.json lido (${a && a.modificado_em ? 'arquivo de ' + dataBr(a.modificado_em, true) + (a.onde === 'reserva' ? ', fora da pasta Hera › Site' : '') : 'data não informada'})`);
      if (!a) como.push('Atualize o Apps Script "Hera - e-mails do site" com o código de docs/planilha-apps-script.gs para aparecer a data do hera-cupons.json.');
      else if (a.onde === 'reserva') como.push('Peça para o Painel gravar o hera-cupons.json dentro da pasta Hera › Site.');
    } else if (!c) { partes.push('hera-cupons.json: o Apps Script não respondeu'); como.push(PASSAGEIRO); }
    else { partes.push('hera-cupons.json não encontrado (os cupons que já estão no site continuam valendo)'); como.push('No Painel, salve os cupons: ele grava o hera-cupons.json na pasta Hera › Site.'); }
    const ok = !!(p && p.ok && c && c.ok);
    return item(ok, partes.join(' · '), [...new Set(como)].join(' '));
  };

  const analytics = async () => {
    const site = (env.SITE_URL || '').replace(/\/+$/, '');
    if (!site) return item(false, 'Endereço do site oficial não configurado.', 'Preencha SITE_URL no wrangler.toml.');
    const r = await fetch(site + '/', { signal: AbortSignal.timeout(8000), cf: { cacheTtl: 0 } });
    if (!r.ok) { naoLer(r); return item(false, `O site oficial não abriu agora (erro ${r.status}).`, PASSAGEIRO); }
    const html = await r.text();
    const id = (/'(G-[A-Z0-9]{6,})'/.exec(html) || [])[1];
    if (!id) return item(false, 'O site oficial está sem a etiqueta do Google Analytics: nada é medido.', 'Peça para pôr o ID de medição (G-…) do Google Analytics no index.html.');
    if (/var GA_OFICIAL\s*=\s*false/.test(html)) return item(false, 'A etiqueta do Google Analytics está desligada no domínio oficial (só mede o site de teste).',
      'Depois que a política de privacidade tiver o trecho do Google Analytics, peça para ligar GA_OFICIAL no index.html.');
    const g = await fetch(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(8000) });
    naoLer(g);
    if (!g.ok) return item(false, `O Google não entregou a etiqueta do Analytics agora (erro ${g.status}).`,
      'Confira no Google Analytics (Administrador › Fluxos de dados) se o ID de medição é o mesmo do site. Se for, é passageiro.');
    return item(true, 'Etiqueta do Google Analytics no site oficial, carregando normalmente (mede quem aceita os cookies) · os números ficam no Google Analytics', '');
  };

  const [mp, sf, bl, em, dr, ga] = await Promise.all([mercadopago, superfrete, bling, email, drive, analytics].map(seguro));
  return { mercadopago: mp, superfrete: sf, bling: bl, email: em, drive: dr, analytics: ga };
}

// Cupons que vêm do Painel (hera-cupons.json): grava/atualiza na tabela cupons.
// Formato de cada um: {codigo, tipo:"valor"|"pct", valor, validoAte, representante, comissao, condicoes, ativo,
//   uso_unico, uso_unico_total, carrinho_abandonado}
// Nunca mexe em nada se a lista vier vazia ou se nenhum cupom for válido.
// Cupom que veio do Painel e sumiu do arquivo: ativo = 0 (não apaga). Cupons criados no site ficam como estão.
async function aplicarCuponsDoPainel(env, lista) {
  const num = v => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
  const validos = [];
  for (const c of Array.isArray(lista) ? lista : []) {
    if (!c || typeof c !== 'object') continue;
    const codigo = normalizaCupom(c.codigo);
    const tipo = c.tipo === 'pct' ? 'pct' : c.tipo === 'valor' ? 'valor' : '';
    const valor = num(c.valor);
    if (!codigo || !tipo || !(valor > 0) || (tipo === 'pct' && valor > 90)) continue;
    const ate = String(c.validoAte || '').slice(0, 10);
    const comissao = num(c.comissao);
    validos.push({
      codigo,
      desconto_pct: tipo === 'pct' ? valor : 0,
      desconto_centavos: tipo === 'valor' ? Math.round(valor * 100) : 0,
      valido_ate: /^\d{4}-\d{2}-\d{2}$/.test(ate) ? ate : null,
      representante: String(c.representante || '').trim().slice(0, 80) || 'Hera',
      comissao_pct: comissao >= 0 && comissao <= 100 ? comissao : 0,
      condicoes: c.condicoes ? String(c.condicoes).trim().slice(0, 300) : null,
      ativo: c.ativo === false || c.ativo === 0 || c.ativo === 'nao' ? 0 : 1,
      uso_unico: c.uso_unico === true || c.uso_unico === 1 || c.uso_unico === 'sim' ? 1 : 0,
      uso_unico_total: c.uso_unico_total === true || c.uso_unico_total === 1 || c.uso_unico_total === 'sim' ? 1 : 0,
      carrinho_abandonado: c.carrinho_abandonado === true || c.carrinho_abandonado === 1 || c.carrinho_abandonado === 'sim' ? 1 : 0,
    });
  }
  if (!validos.length) return `cupons do Painel: ${Array.isArray(lista) ? lista.length : 0} no arquivo, nenhum válido (nada mudou)`;
  const stmts = validos.map(v => env.DB.prepare(
    `INSERT INTO cupons (codigo, representante, desconto_pct, comissao_pct, ativo, desconto_centavos, condicoes, valido_ate, origem, uso_unico, uso_unico_total, carrinho_abandonado)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'painel', ?9, ?10, ?11)
     ON CONFLICT(codigo) DO UPDATE SET representante = ?2, desconto_pct = ?3, comissao_pct = ?4, ativo = ?5,
       desconto_centavos = ?6, condicoes = ?7, valido_ate = ?8, origem = 'painel', uso_unico = ?9, uso_unico_total = ?10, carrinho_abandonado = ?11`
  ).bind(v.codigo, v.representante, v.desconto_pct, v.comissao_pct, v.ativo, v.desconto_centavos, v.condicoes, v.valido_ate, v.uso_unico, v.uso_unico_total, v.carrinho_abandonado));
  const codigos = validos.map(v => v.codigo);
  stmts.push(env.DB.prepare(
    `UPDATE cupons SET ativo = 0 WHERE origem = 'painel' AND ativo = 1 AND codigo NOT IN (${codigos.map((_, i) => '?' + (i + 1)).join(',')})`
  ).bind(...codigos));
  const res = await env.DB.batch(stmts);
  const desligados = (res[res.length - 1] && res[res.length - 1].meta && res[res.length - 1].meta.changes) || 0;
  return `cupons do Painel: ${validos.length} gravados${desligados ? ', ' + desligados + ' desativados' : ''}`;
}

async function minhaConta(request, env) {
  const s = await sessaoAtual(request, env);
  if (!s) return { conectada: false };
  const { results } = await env.DB.prepare(
    `SELECT id, criado_em, itens, total_centavos, status, pago_em, status_envio, transportadora, rastreio_codigo, rastreio_url, nota_fiscal_url, enviado_em, entregue_em, entrega
     FROM pedidos WHERE email_cliente = ?1 AND status NOT IN ('criado', 'erro_ao_criar') AND excluido_em IS NULL ORDER BY criado_em DESC LIMIT 50`
  ).bind(s.email).all();
  const pedidos = results.map(p => {
    let itens = [];
    try { itens = JSON.parse(p.itens).map(i => ({ id: i.id, titulo: i.titulo, quantidade: i.quantidade })); } catch {}
    let entrega = null;
    try { entrega = p.entrega ? JSON.parse(p.entrega) : null; } catch {}
    if (entrega) entrega = { nome: entrega.nome, endereco: entrega.endereco };
    return { ...p, itens, entrega };
  });
  const perfil = await env.DB.prepare('SELECT * FROM clientes WHERE email = ?1').bind(s.email).first();
  return { conectada: true, email: s.email, pedidos, perfil: perfilPublico(perfil), perfil_completo: perfilCompleto(perfil) };
}

async function sair(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer ([0-9a-f]{64})$/);
  if (m) await env.DB.prepare('DELETE FROM sessoes WHERE hash = ?1').bind(await hashDe(m[1])).run();
  return { ok: true };
}

/* ---------------- Painel da Hera: rastreio e situação da entrega ---------------- */
function senhaAdminOk(request, env) {
  const auth = request.headers.get('Authorization') || '';
  let senha = '';
  if (auth.startsWith('Basic ')) { try { senha = atob(auth.slice(6)).split(':').slice(1).join(':'); } catch { senha = ''; } }
  return !!env.RELATORIO_SENHA && !!senha && igualSeguro(senha, env.RELATORIO_SENHA);
}
function pedeSenha() {
  return new Response('Senha necessária', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Painel Hera", charset="UTF-8"' } });
}
/* ---------------- Etiqueta automática na SuperFrete ---------------- */
// Quando o pedido é pago, cria a etiqueta na SuperFrete com status "aguardando pagamento".
// A Hera paga e imprime no painel da SuperFrete (web.superfrete.com > Minhas etiquetas).
// Pedidos de teste nunca viram etiqueta automática (só pelo botão do /admin, com forcar).
async function chamarSuperFrete(env, metodo, caminho, corpo) {
  const base = (env.SUPERFRETE_URL || 'https://api.superfrete.com').replace(/\/+$/, '');
  const r = await fetch(base + caminho, {
    method: metodo, signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${env.SUPERFRETE_TOKEN}`,
      'User-Agent': 'HeraPerfumes/1.0 (contato@heraevodiaperfumes.com.br)',
      'Content-Type': 'application/json', accept: 'application/json',
    },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (!r.ok) {
    const det = j && j.errors ? Object.entries(j.errors).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`).join('; ') : '';
    throw new Error(`SuperFrete ${r.status}: ${(j && (j.message || j.error)) || txt.slice(0, 200)}${det ? ' (' + det + ')' : ''}`);
  }
  return j;
}

async function etiquetaSuperFrete(env, pedidoId, forcar) {
  if (!env.SUPERFRETE_TOKEN || String(env.ETIQUETA_SUPERFRETE || 'criar') !== 'criar') return null;
  const p = await env.DB.prepare('SELECT * FROM pedidos WHERE id = ?1').bind(pedidoId).first();
  if (!p || !String(p.status).startsWith('aprovado') || p.superfrete_id) return null;
  let itens = []; try { itens = JSON.parse(p.itens || '[]'); } catch (e) {}
  const soTeste = itens.length > 0 && itens.every(i => String(i.id).startsWith('teste-'));
  if (!forcar && (p.modo === 'teste' || soTeste)) return null;
  let ent = {}; try { ent = JSON.parse(p.entrega || '{}'); } catch (e) {}
  const grava = msg => env.DB.prepare('UPDATE pedidos SET superfrete_erro = ?2, superfrete_tentativas = COALESCE(superfrete_tentativas, 0) + 1 WHERE id = ?1')
    .bind(pedidoId, String(msg).slice(0, 300)).run();
  try {
    let servico = Number(Object.keys(SERVICOS_FRETE).find(k => SERVICOS_FRETE[k] === ent.envio)) || 0;
    if (!servico && soTeste) servico = 1; // produto de teste (sem frete escolhido): PAC
    if (!servico) throw new Error(`forma de envio desconhecida ("${ent.envio || 'nenhuma'}")`);
    const cep = String(ent.cep || '').replace(/\D/g, '');
    if (cep.length !== 8 || !ent.logradouro || !ent.cidade || !ent.uf) throw new Error('endereço de entrega incompleto no pedido');
    const origem = String(env.FRETE_CEP_ORIGEM || '').replace(/\D/g, '');
    const produtos = await produtosOficiais(env);
    // cota de novo só para pegar a caixa que a SuperFrete usa (a etiqueta sai com as mesmas medidas da cotação)
    const caixas = itens.map(l => ({ quantity: l.quantidade, ...caixaDoPerfume(produtos.get(l.id)) }));
    const cot = await chamarSuperFrete(env, 'POST', '/api/v0/calculator', {
      from: { postal_code: origem }, to: { postal_code: cep }, services: String(servico),
      options: { own_hand: false, receipt: false, insurance_value: 0, use_insurance_value: false }, products: caixas,
    });
    const q = (Array.isArray(cot) ? cot : []).find(x => Number(x.id) === servico && !x.has_error);
    if (!q) throw new Error(`${SERVICOS_FRETE[servico]} não atende esse CEP agora`);
    const pac = q.packages && q.packages[0];
    const volumes = pac && pac.dimensions
      ? { height: Number(pac.dimensions.height), width: Number(pac.dimensions.width), length: Number(pac.dimensions.length), weight: Number(pac.weight) }
      : { height: caixas[0].height, width: caixas[0].width, length: caixas[0].length, weight: caixas.reduce((s, c) => s + c.weight * c.quantity, 0) };
    const so = v => String(v || '').trim();
    const fone = so(ent.telefone).replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const corpo = {
      from: {
        name: so(env.FRETE_REMETENTE_NOME) || 'Hera Perfumes',
        address: so(env.FRETE_REMETENTE_RUA).slice(0, 50), number: so(env.FRETE_REMETENTE_NUMERO).slice(0, 10),
        complement: so(env.FRETE_REMETENTE_COMPLEMENTO).slice(0, 20), district: so(env.FRETE_REMETENTE_BAIRRO).slice(0, 60),
        city: so(env.FRETE_REMETENTE_CIDADE).slice(0, 50), state_abbr: so(env.FRETE_REMETENTE_UF).toUpperCase(), postal_code: origem,
        email: so(env.AVISO_PEDIDO_EMAIL) || 'contato@heraevodiaperfumes.com.br',
      },
      to: {
        name: so(ent.nome).slice(0, 50), address: so(ent.logradouro).slice(0, 50), number: so(ent.numero).slice(0, 10),
        complement: so(ent.complemento).slice(0, 20), district: so(ent.bairro).slice(0, 50), city: so(ent.cidade).slice(0, 50),
        state_abbr: so(ent.uf).toUpperCase(), postal_code: cep,
        email: p.email_cliente || null, document: so(ent.cpf).replace(/\D/g, '') || null,
        phone: fone.length === 10 || fone.length === 11 ? fone : null,
      },
      service: servico,
      // sem nota fiscal ainda: etiqueta com declaração de conteúdo (lista dos perfumes e valores)
      products: itens.map(i => ({ name: so(i.titulo || i.id).slice(0, 80), quantity: i.quantidade, unitary_value: Math.round(i.unitario_centavos || 0) / 100 })),
      volumes,
      options: { insurance_value: null, use_insurance_value: false, receipt: false, own_hand: false, tags: [{ tag: p.id }] },
      platform: 'Hera Perfumes',
    };
    const r = await chamarSuperFrete(env, 'POST', '/api/v0/cart', corpo);
    if (!r || !r.id) throw new Error('a SuperFrete não devolveu o número da etiqueta');
    await env.DB.prepare(
      `UPDATE pedidos SET superfrete_id = ?2, superfrete_preco_centavos = ?3, superfrete_em = ?4, superfrete_erro = NULL,
         transportadora = COALESCE(transportadora, ?5) WHERE id = ?1`
    ).bind(pedidoId, String(r.id), Math.round(Number(r.price || 0) * 100), new Date().toISOString(), SERVICOS_FRETE[servico]).run();
    return r;
  } catch (e) {
    await grava(e.message).catch(() => {}); // aparece no /admin, com o botão "Tentar de novo"
    throw e;
  }
}

// rodada do cron: pedidos pagos nos últimos 15 dias que ficaram sem etiqueta (até 5 tentativas)
async function rodadaEtiquetas(env) {
  if (!env.SUPERFRETE_TOKEN || String(env.ETIQUETA_SUPERFRETE || 'criar') !== 'criar') return;
  const desde = new Date(Date.now() - 15 * 86400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id FROM pedidos WHERE status LIKE 'aprovado%' AND superfrete_id IS NULL AND COALESCE(modo, '') <> 'teste'
       AND itens NOT LIKE '%"id":"teste-%' AND COALESCE(superfrete_tentativas, 0) < 5 AND COALESCE(pago_em, criado_em) >= ?1
     ORDER BY criado_em LIMIT 10`
  ).bind(desde).all();
  for (const r of results || []) { try { await etiquetaSuperFrete(env, r.id); } catch (e) { console.error('etiqueta', r.id, e.message); } }
}

/* ---------------- Status do envio pela SuperFrete ----------------
   Dois caminhos, a mesma regra (aplicarStatusSuperFrete):
   1) aviso automático (webhook): a SuperFrete chama /api/superfrete/webhook na hora em que a etiqueta é paga,
      gerada, postada, entregue ou cancelada. Liga uma vez pelo botão do /admin ("Ligar aviso automático").
   2) conferência de 30 em 30 minutos (rodadaRastreio): consulta /api/v0/order/info de cada pedido pago ainda
      não entregue, porque um aviso perdido não é reenviado.
   Etiqueta paga ou gerada → "Em separação" (e o código de rastreio); postada → "Enviado" (enviado_em, transportadora,
   rastreio e link, se ainda não tiver) e e-mail para a cliente (uma vez só); entregue → "Entregue" (entregue_em).
   Nunca volta etapa e nunca passa por cima do que foi marcado à mão mais à frente. */
const ORDEM_ENVIO = { aguardando: 0, separando: 1, enviado: 2, entregue: 3 };
const EVENTOS_SUPERFRETE = ['order.released', 'order.generated', 'order.posted', 'order.delivered', 'order.cancelled', 'tracking.updated'];
const CANCELADA_SF = 'a etiqueta foi cancelada na SuperFrete';
const dataIso = v => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

async function aplicarStatusSuperFrete(env, p, o, ctx) {
  const st = String(o && o.status || '').toLowerCase();
  const agora = new Date().toISOString();
  if (st === 'canceled' || st === 'cancelled') { // na API é "canceled"; no aviso, "cancelled"
    await env.DB.prepare('UPDATE pedidos SET superfrete_erro = COALESCE(superfrete_erro, ?2), superfrete_conferido_em = ?3 WHERE id = ?1')
      .bind(p.id, CANCELADA_SF, agora).run();
    return false;
  }
  const atual = ORDEM_ENVIO[p.status_envio] !== undefined ? p.status_envio : 'aguardando';
  const daSf = st === 'delivered' ? 'entregue' : st === 'posted' ? 'enviado' : (st === 'released' || st === 'generated') ? 'separando' : atual;
  const envio = ORDEM_ENVIO[daSf] > ORDEM_ENVIO[atual] ? daSf : atual;
  const codigo = String(o.tracking || '').trim().slice(0, 60) || null;
  let link = String(o.tracking_url || '').trim();
  if (link && !/^https?:\/\//i.test(link)) link = 'https://' + link;
  if (!/^https:\/\//i.test(link)) link = codigo ? `https://rastreio.superfrete.com/#/tracking/${encodeURIComponent(codigo)}` : '';
  // só preenche o que está vazio (o que foi digitado à mão fica)
  const novoCodigo = !p.rastreio_codigo && codigo ? codigo : null;
  const novoLink = !p.rastreio_url && link && (!p.rastreio_codigo || p.rastreio_codigo === codigo) ? link.slice(0, 500) : null;
  const novaTransp = !p.transportadora ? (SERVICOS_FRETE[Number(o.service_id)] || null) : null;
  const enviadoEm = ORDEM_ENVIO[envio] >= 2 && !p.enviado_em ? (dataIso(o.posted_at) || agora) : null;
  const entregueEm = envio === 'entregue' && !p.entregue_em ? (dataIso(o.delivered_at) || agora) : null;
  if (envio === atual && !novoCodigo && !novoLink && !novaTransp && !enviadoEm && !entregueEm) {
    await env.DB.prepare('UPDATE pedidos SET superfrete_conferido_em = ?2 WHERE id = ?1').bind(p.id, agora).run();
    return false;
  }
  const r = await env.DB.prepare(
    `UPDATE pedidos SET status_envio = ?2, rastreio_codigo = COALESCE(rastreio_codigo, ?3), rastreio_url = COALESCE(rastreio_url, ?4),
       transportadora = COALESCE(transportadora, ?5), enviado_em = COALESCE(enviado_em, ?6), entregue_em = COALESCE(entregue_em, ?7),
       superfrete_conferido_em = ?8, atualizado_em = ?8
     WHERE id = ?1 AND COALESCE(status_envio, 'aguardando') = ?9`
  ).bind(p.id, envio, novoCodigo, novoLink, novaTransp, enviadoEm, entregueEm, agora, atual).run();
  if (!(r.meta && r.meta.changes)) return false; // alguém mudou o pedido à mão agora: a próxima conferência vê de novo
  if (envio === 'enviado' && ORDEM_ENVIO[atual] < 2) {
    const tarefa = emailPedidoEnviado(env, p.id).catch(e => console.error('e-mail de envio', p.id, e && e.message));
    if (ctx) ctx.waitUntil(tarefa); else await tarefa;
  }
  return true;
}

// E-mail "Seu pedido foi enviado" (o mesmo do /admin): sai uma vez só por pedido (trava em envio_email_em antes de mandar)
async function emailPedidoEnviado(env, id, origem) {
  const agora = new Date().toISOString();
  const trava = await env.DB.prepare(
    "UPDATE pedidos SET envio_email_em = ?2 WHERE id = ?1 AND envio_email_em IS NULL AND COALESCE(email_cliente, '') <> ''"
  ).bind(id, agora).run();
  if (!(trava.meta && trava.meta.changes)) return false;
  const solta = () => env.DB.prepare('UPDATE pedidos SET envio_email_em = NULL WHERE id = ?1 AND envio_email_em = ?2').bind(id, agora).run().catch(() => {});
  try {
    const p = await env.DB.prepare('SELECT id, email_cliente, transportadora, rastreio_codigo FROM pedidos WHERE id = ?1').bind(id).first();
    const site = (env.SITE_URL || origem || env.LOJA_URL || '').replace(/\/+$/, '');
    const transp = p.transportadora || '', codigo = p.rastreio_codigo || '';
    const ok = await mandarEmail(env, p.email_cliente, `Seu pedido ${p.id} foi enviado`,
      moldeEmail('Seu perfume está a caminho!', `O pedido <b>${escHtml(p.id)}</b> foi enviado${transp ? ' por ' + escHtml(transp) : ''}.${codigo ? ' Código de rastreio: <b>' + escHtml(codigo) + '</b>.' : ''}`,
        'Acompanhar meu pedido', `${site}/#minha-conta`));
    if (!ok) await solta();
    return ok;
  } catch (e) { await solta(); throw e; }
}

// Etiqueta feita à mão na SuperFrete (ou a do site cancelada e refeita lá): acha pelo código de rastreio na lista
// de pedidos da conta e devolve o id dela. "lista" guarda a página dos 100 mais recentes para a rodada inteira.
async function acharEtiquetaPeloRastreio(env, codigo, lista) {
  const cod = String(codigo || '').trim().toUpperCase();
  if (!cod) return null;
  const acha = r => (r && Array.isArray(r.data) ? r.data : []).find(o => o && o.status !== 'canceled' && String(o.tracking || '').trim().toUpperCase() === cod);
  let o = acha(await chamarSuperFrete(env, 'GET', `/api/v0/me/orders?q=${encodeURIComponent(cod)}&per_page=20`).catch(() => null));
  if (!o && lista) {
    if (!lista.pagina) lista.pagina = await chamarSuperFrete(env, 'GET', '/api/v0/me/orders?per_page=100&sort_by=updated_at&order=desc').catch(() => ({}));
    o = acha(lista.pagina);
  }
  return o && o.order_id ? String(o.order_id).slice(0, 80) : null;
}
// A etiqueta do site foi cancelada e refeita à mão (com outro código de rastreio): acha a nova pelo destinatário.
// Vale a etiqueta não cancelada, criada depois do pagamento, para o mesmo CEP e com o mesmo CPF (ou o mesmo nome),
// e só se houver exatamente uma assim (com duas ou mais, não adivinha).
const soLetras = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z]/g, '');
async function acharEtiquetaPeloDestinatario(env, p, lista) {
  let ent = {}; try { ent = JSON.parse(p.entrega || '{}'); } catch (e) {}
  const cep = String(ent.cep || '').replace(/\D/g, ''), cpf = String(ent.cpf || '').replace(/\D/g, ''), nome = soLetras(ent.nome);
  if (cep.length !== 8 || (!cpf && !nome)) return null;
  if (!lista.pagina) lista.pagina = await chamarSuperFrete(env, 'GET', '/api/v0/me/orders?per_page=100&sort_by=updated_at&order=desc').catch(() => ({}));
  const desde = Date.parse(p.pago_em || p.criado_em) || 0;
  const achadas = (Array.isArray(lista.pagina && lista.pagina.data) ? lista.pagina.data : []).filter(o => {
    if (!o || !o.order_id || o.status === 'canceled' || String(o.order_id) === String(p.superfrete_id)) return false;
    const to = o.to || {};
    if (String(to.postal_code || '').replace(/\D/g, '') !== cep) return false;
    if ((Date.parse(o.created_at) || 0) < desde) return false;
    const doc = String(to.document || '').replace(/\D/g, '');
    return (cpf && doc === cpf) || (nome && soLetras(to.name) === nome);
  });
  return achadas.length === 1 ? String(achadas[0].order_id).slice(0, 80) : null;
}
// liga a etiqueta ao pedido (se ela ainda não estiver em outro pedido) e tira o aviso de etiqueta cancelada.
// trocarRastreio: o código e o link que estavam no pedido eram da etiqueta cancelada; a rodada grava os da nova.
async function ligarEtiqueta(env, pedidoId, sfId, trocarRastreio) {
  const outro = await env.DB.prepare('SELECT id FROM pedidos WHERE superfrete_id = ?1 AND id <> ?2').bind(sfId, pedidoId).first();
  if (outro) return false;
  await env.DB.prepare(
    `UPDATE pedidos SET superfrete_id = ?2, superfrete_erro = NULL,
       rastreio_codigo = CASE WHEN ?3 = 1 THEN NULL ELSE rastreio_codigo END, rastreio_url = CASE WHEN ?3 = 1 THEN NULL ELSE rastreio_url END
     WHERE id = ?1`
  ).bind(pedidoId, sfId, trocarRastreio ? 1 : 0).run();
  return true;
}
// pedidos pagos sem etiqueta ligada (com código de rastreio digitado) ou com a etiqueta do site cancelada: até 3 por rodada
async function religarEtiquetas(env, desde) {
  const { results } = await env.DB.prepare(
    `SELECT id, rastreio_codigo, entrega, pago_em, criado_em, superfrete_id, superfrete_erro FROM pedidos
     WHERE status LIKE 'aprovado%' AND COALESCE(status_envio, 'aguardando') <> 'entregue' AND COALESCE(pago_em, criado_em) >= ?1
       AND ((superfrete_id IS NULL AND COALESCE(rastreio_codigo, '') <> '') OR superfrete_erro = ?2)
     ORDER BY COALESCE(superfrete_conferido_em, ''), criado_em LIMIT 3`
  ).bind(desde, CANCELADA_SF).all();
  const lista = {};
  for (const p of results || []) {
    try {
      let sfId = p.rastreio_codigo ? await acharEtiquetaPeloRastreio(env, p.rastreio_codigo, lista) : null;
      let ligou = !!(sfId && await ligarEtiqueta(env, p.id, sfId, false));
      if (!ligou && p.superfrete_erro === CANCELADA_SF) {
        sfId = await acharEtiquetaPeloDestinatario(env, p, lista);
        ligou = !!(sfId && await ligarEtiqueta(env, p.id, sfId, true));
      }
      if (!ligou) await env.DB.prepare('UPDATE pedidos SET superfrete_conferido_em = ?2 WHERE id = ?1').bind(p.id, new Date().toISOString()).run();
    } catch (e) { console.error('ligar etiqueta', p.id, e.message); }
  }
}

// conferência de 30 em 30 minutos: até 15 pedidos pagos ainda não entregues (plano gratuito: poucas chamadas por rodada),
// primeiro os conferidos há mais tempo; antes, liga as etiquetas feitas à mão pelo código de rastreio
async function rodadaRastreio(env) {
  if (!env.SUPERFRETE_TOKEN) return false;
  const desde = new Date(Date.now() - 60 * 86400_000).toISOString();
  await religarEtiquetas(env, desde).catch(e => console.error('ligar etiquetas', e && e.message));
  const { results } = await env.DB.prepare(
    `SELECT * FROM pedidos WHERE superfrete_id IS NOT NULL AND status LIKE 'aprovado%' AND COALESCE(status_envio, 'aguardando') <> 'entregue'
       AND COALESCE(superfrete_erro, '') <> ?2 AND COALESCE(pago_em, criado_em) >= ?1
     ORDER BY COALESCE(superfrete_conferido_em, ''), criado_em LIMIT 15`
  ).bind(desde, CANCELADA_SF).all();
  let mudou = false;
  for (const p of results || []) {
    try {
      const o = await chamarSuperFrete(env, 'GET', `/api/v0/order/info/${encodeURIComponent(p.superfrete_id)}`);
      if (o && await aplicarStatusSuperFrete(env, p, o)) mudou = true;
    } catch (e) { console.error('rastreio', p.id, e.message); }
  }
  return mudou;
}

async function ajuste(env, nome) {
  const r = await env.DB.prepare('SELECT valor FROM ajustes WHERE nome = ?1').bind(nome).first().catch(() => null);
  return r ? r.valor : null;
}
async function avisoSuperFrete(env) { try { return JSON.parse(await ajuste(env, 'superfrete_webhook') || 'null'); } catch (e) { return null; } }
const urlAvisoSuperFrete = (env, origem) => `${(env.LOJA_URL || origem || '').replace(/\/+$/, '')}/api/superfrete/webhook`;

// Cria o aviso automático (Webhook App) na SuperFrete. O secret_token só vem nesta resposta: fica guardado no banco
// (tabela ajustes), nunca na tela nem em arquivo. Ligar de novo apaga o aviso antigo deste mesmo endereço.
async function ligarWebhookSuperFrete(env, origem) {
  if (!env.SUPERFRETE_TOKEN) throw new Error('falta o segredo SUPERFRETE_TOKEN');
  const alvo = urlAvisoSuperFrete(env, origem);
  const lista = await chamarSuperFrete(env, 'GET', '/api/v0/webhook').catch(() => []);
  for (const w of Array.isArray(lista) ? lista : []) {
    if (w && w.id && w.url === alvo) await chamarSuperFrete(env, 'DELETE', `/api/v0/webhook/${encodeURIComponent(w.id)}`).catch(() => {});
  }
  const r = await chamarSuperFrete(env, 'POST', '/api/v0/webhook', { name: 'Hera Perfumes (site)', url: alvo, events: EVENTOS_SUPERFRETE });
  if (!r || !r.id || !r.secret_token) throw new Error('a SuperFrete não devolveu o aviso criado');
  await env.DB.prepare('INSERT OR REPLACE INTO ajustes (nome, valor, em) VALUES (?1, ?2, ?3)')
    .bind('superfrete_webhook', JSON.stringify({ id: String(r.id), segredo: String(r.secret_token), url: alvo }), new Date().toISOString()).run();
  return String(r.id);
}

// POST da SuperFrete: confere a assinatura (X-ME-Signature = HMAC-SHA256 do corpo, em hexadecimal) e aplica o status
async function webhookSuperFrete(request, env, ctx) {
  const corpo = await request.text();
  if (corpo.length > 200_000) return new Response('grande demais', { status: 413 });
  const cfg = await avisoSuperFrete(env);
  if (!cfg || !cfg.segredo) return new Response('aviso não ligado', { status: 404 });
  const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(corpo));
  const esperada = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (!igualSeguro(String(request.headers.get('X-ME-Signature') || '').trim().toLowerCase(), esperada)) return new Response('assinatura inválida', { status: 401 });
  let ev = null; try { ev = JSON.parse(corpo); } catch (e) {}
  const d = ev && ev.data;
  const sfId = d ? String(d.id || d.order_id || '').slice(0, 80) : '';
  if (!sfId) return new Response('ok');
  let p = await env.DB.prepare(
    "SELECT * FROM pedidos WHERE superfrete_id = ?1 AND status LIKE 'aprovado%' AND COALESCE(status_envio, 'aguardando') <> 'entregue'"
  ).bind(sfId).first();
  // etiqueta feita à mão na SuperFrete: liga ao pedido que tem o mesmo código de rastreio
  const codigo = String(d.tracking || '').trim();
  if (!p && codigo) {
    const q = await env.DB.prepare(
      `SELECT * FROM pedidos WHERE UPPER(rastreio_codigo) = UPPER(?1) AND status LIKE 'aprovado%' AND COALESCE(status_envio, 'aguardando') <> 'entregue'
         AND (superfrete_id IS NULL OR superfrete_erro = ?2) LIMIT 1`
    ).bind(codigo, CANCELADA_SF).first();
    if (q && await ligarEtiqueta(env, q.id, sfId)) p = { ...q, superfrete_id: sfId, superfrete_erro: null };
  }
  if (!p) return new Response('ok'); // etiqueta feita fora do site, pedido já entregue ou não pago
  if (await aplicarStatusSuperFrete(env, p, d, ctx)) {
    // o Painel move o cartão sozinho: manda o hera-site-dados.json logo (no máximo 1 vez por minuto)
    painelLogo(env, ctx);
  }
  return new Response('ok');
}

function superfreteLinha(p) {
  const botao = `<button formaction="/api/superfrete/criar" formmethod="post">${p.superfrete_erro ? 'Tentar de novo' : 'Criar etiqueta na SuperFrete'}</button>`;
  if (p.superfrete_id) return `<div class="bl"><span>✔ Etiqueta na SuperFrete${p.superfrete_preco_centavos ? ' · R$ ' + (p.superfrete_preco_centavos / 100).toFixed(2).replace('.', ',') : ''} · pague e imprima em <a href="https://web.superfrete.com/#/minhas-etiquetas" target="_blank" rel="noopener">Minhas etiquetas</a></span></div>`;
  if (p.superfrete_erro) return `<div class="bl"><span class="er">SuperFrete: ${escHtml(p.superfrete_erro)}</span> ${botao}</div>`;
  return String(p.status || '').startsWith('aprovado') ? `<div class="bl">${botao}</div>` : '';
}

function blingLinha(p) {
  if (!p.bling_pedido_id && !p.bling_erro) return '';
  const nota = p.nfe_numero ? `Nota nº ${escHtml(p.nfe_numero)} · ${escHtml(nomeSituacaoNfe(p.nfe_situacao))}${p.nfe_link ? ` · <a href="${escHtml(p.nfe_link)}" target="_blank" rel="noopener">ver nota</a>` : ''}` : '';
  const erro = p.bling_erro ? `<span class="er">Bling: ${escHtml(p.bling_erro)}</span> <button formaction="/api/bling/reenviar" formmethod="post">Tentar de novo</button>` : '';
  return `<div class="bl">${p.bling_pedido_id ? '<span>✔ no Bling</span>' : ''}${nota ? '<span>' + nota + '</span>' : ''}${erro}</div>`;
}
const ENVIO = { aguardando: 'Aguardando', separando: 'Em separação', enviado: 'Enviado', entregue: 'Entregue' };

// Vendas pagas agrupadas pelo código promocional (pedidos de teste ficam de fora)
async function resumoPorCodigo(env) {
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(NULLIF(cupom, ''), '') AS codigo, MAX(representante) AS representante, COUNT(*) AS pedidos,
       SUM(COALESCE(valor_pago_centavos, total_centavos)) AS vendido_centavos, SUM(COALESCE(desconto_centavos, 0)) AS desconto_centavos,
       SUM(COALESCE(comissao_centavos, 0)) AS comissao_centavos, MAX(COALESCE(pago_em, criado_em)) AS ultima_venda
     FROM pedidos WHERE status LIKE 'aprovado%' AND COALESCE(modo, '') <> 'teste' AND itens NOT LIKE '%"id":"teste-%'
     GROUP BY COALESCE(NULLIF(cupom, ''), '') ORDER BY vendido_centavos DESC`
  ).all();
  return results || [];
}

async function painelAdmin(request, env) {
  if (!env.RELATORIO_SENHA) return new Response('Defina o segredo RELATORIO_SENHA no Cloudflare.', { status: 503 });
  if (!senhaAdminOk(request, env)) return pedeSenha();
  const url = new URL(request.url);
  // ?codigo=XXX mostra só os pedidos daquele código; ?codigo=sem mostra os pedidos sem código
  const pedeCodigo = url.searchParams.get('codigo');
  const filtroCodigo = pedeCodigo === 'sem' ? 'sem' : normalizaCupom(pedeCodigo || '');
  const { results } = await (filtroCodigo
    ? env.DB.prepare(
        `SELECT * FROM pedidos WHERE (status LIKE 'aprovado%' OR status = 'pendente') AND excluido_em IS NULL AND ${filtroCodigo === 'sem' ? "COALESCE(cupom, '') = ''" : 'cupom = ?1'}
         ORDER BY criado_em DESC LIMIT 200`).bind(...(filtroCodigo === 'sem' ? [] : [filtroCodigo]))
    : env.DB.prepare(`SELECT * FROM pedidos WHERE (status LIKE 'aprovado%' OR status = 'pendente') AND excluido_em IS NULL ORDER BY criado_em DESC LIMIT 100`)
  ).all();
  const reais = c => 'R$ ' + ((c || 0) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const dataBr = d => String(d || '').slice(0, 10).split('-').reverse().join('/');
  const resumo = await resumoPorCodigo(env).catch(() => []);
  const linkCod = c => '/admin?codigo=' + encodeURIComponent(c || 'sem');

  // números do topo (só vendas pagas de verdade; pedidos de teste ficam de fora)
  const mesAtual = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 7);
  const k = await env.DB.prepare(
    `SELECT COUNT(*) AS pedidos, SUM(COALESCE(valor_pago_centavos, total_centavos)) AS vendido,
       SUM(CASE WHEN substr(COALESCE(pago_em, criado_em), 1, 7) = ?1 THEN 1 ELSE 0 END) AS pedidos_mes,
       SUM(CASE WHEN substr(COALESCE(pago_em, criado_em), 1, 7) = ?1 THEN COALESCE(valor_pago_centavos, total_centavos) ELSE 0 END) AS vendido_mes,
       SUM(CASE WHEN COALESCE(status_envio, 'aguardando') IN ('aguardando', 'separando') THEN 1 ELSE 0 END) AS a_enviar
     FROM pedidos WHERE status LIKE 'aprovado%' AND COALESCE(modo, '') <> 'teste' AND itens NOT LIKE '%"id":"teste-%'`
  ).bind(mesAtual).first().catch(() => ({}));
  const pendentes = results.filter(p => p.status === 'pendente').length;
  const kpis = `<div class="kpis">
    <div class="kpi"><span>Vendido no mês</span><b>${reais(k.vendido_mes)}</b><small>${k.pedidos_mes || 0} pedido${k.pedidos_mes === 1 ? '' : 's'} pago${k.pedidos_mes === 1 ? '' : 's'}</small></div>
    <div class="kpi${k.a_enviar ? ' alerta' : ''}"><span>Para enviar</span><b>${k.a_enviar || 0}</b><small>aguardando ou em separação</small></div>
    <div class="kpi"><span>Pix aguardando</span><b>${pendentes}</b><small>pedidos ainda não pagos</small></div>
    <div class="kpi"><span>Desde o início</span><b>${reais(k.vendido)}</b><small>${k.pedidos || 0} pedidos pagos</small></div>
  </div>`;

  // filtro por etapa da entrega (?envio=...)
  const filtroEnvio = ENVIO[url.searchParams.get('envio')] ? url.searchParams.get('envio') : '';
  const lista = filtroEnvio ? results.filter(p => (p.status_envio || 'aguardando') === filtroEnvio) : results;
  const conta = e => results.filter(p => (p.status_envio || 'aguardando') === e).length;
  const qsCod = filtroCodigo ? '&codigo=' + encodeURIComponent(filtroCodigo) : '';
  const abas = `<nav class="abas" aria-label="Filtrar pedidos">
    <a href="/admin${filtroCodigo ? '?codigo=' + encodeURIComponent(filtroCodigo) : ''}"${filtroEnvio ? '' : ' class="ativo"'}>Todos <em>${results.length}</em></a>
    ${Object.entries(ENVIO).map(([e, nome]) => `<a href="/admin?envio=${e}${qsCod}"${filtroEnvio === e ? ' class="ativo"' : ''}>${nome} <em>${conta(e)}</em></a>`).join('')}
  </nav>`;

  const resumoHtml = `<section class="cartao" id="vendas"><h2>Vendas por código promocional</h2>${resumo.length ? `<div class="rolar"><table class="tabela porcod">
    <thead><tr><th>Código</th><th>Representante</th><th>Pedidos</th><th>Vendido</th><th>Desconto dado</th><th>Comissão</th><th>Última venda</th></tr></thead><tbody>
    ${resumo.map(r => `<tr${(filtroCodigo === 'sem' ? !r.codigo : filtroCodigo === r.codigo) ? ' class="sel"' : ''}>
      <td><a href="${linkCod(r.codigo)}">${r.codigo ? escHtml(r.codigo) : 'sem código'}</a></td><td>${escHtml(r.codigo ? r.representante || '—' : '—')}</td>
      <td>${r.pedidos}</td><td>${reais(r.vendido_centavos)}</td><td>${reais(r.desconto_centavos)}</td><td>${reais(r.comissao_centavos)}</td>
      <td>${escHtml(dataBr(r.ultima_venda))}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>Total</td><td></td><td>${resumo.reduce((t, r) => t + r.pedidos, 0)}</td><td>${reais(resumo.reduce((t, r) => t + (r.vendido_centavos || 0), 0))}</td>
      <td>${reais(resumo.reduce((t, r) => t + (r.desconto_centavos || 0), 0))}</td><td>${reais(resumo.reduce((t, r) => t + (r.comissao_centavos || 0), 0))}</td><td></td></tr></tfoot>
  </table></div>` : '<p class="info">Ainda não há vendas pagas.</p>'}</section>`;

  const cpfFmt = c => String(c || '').replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  const linhas = lista.map(p => {
    let itens = [];
    try { itens = JSON.parse(p.itens).map(i => `${i.quantidade}× ${escHtml(i.titulo)}`); } catch {}
    let ent = null; try { ent = p.entrega ? JSON.parse(p.entrega) : null; } catch {}
    const envio = p.status_envio || 'aguardando';
    const pago = String(p.status || '').startsWith('aprovado');
    const opc = Object.entries(ENVIO).map(([k2, v]) => `<option value="${k2}"${envio === k2 ? ' selected' : ''}>${v}</option>`).join('');
    const tags = [p.visitante ? '<span class="tag">compra sem conta</span>' : '', p.cupom ? `<span class="tag">código ${escHtml(p.cupom)}</span>` : '', p.rastreio_codigo ? `<span class="tag">rastreio ${escHtml(p.rastreio_codigo)}</span>` : ''].join('');
    const aberto = url.searchParams.get('ok') === p.id || url.searchParams.get('bling') === p.id || url.searchParams.get('etiqueta') === p.id;
    return `<details class="ped" id="p-${escHtml(p.id)}"${aberto ? ' open' : ''}>
      <summary>
        <span class="p-id"><b>${escHtml(p.id)}</b><small>${escHtml(dataBr(p.criado_em))}</small></span>
        <span class="p-cli"><b>${escHtml(ent && ent.nome ? ent.nome : (p.email_cliente || 'sem nome'))}</b><small>${itens.length} ${itens.length === 1 ? 'item' : 'itens'}${ent && ent.cidade ? ' · ' + escHtml(ent.cidade) + (ent.uf ? '/' + escHtml(ent.uf) : '') : ''}</small></span>
        <span class="p-st"><span class="st st-${pago ? 'aprovado' : 'pendente'}">${pago ? 'Pago' : 'Aguardando Pix'}</span><span class="st st-${envio}">${ENVIO[envio] || envio}</span></span>
        <span class="p-val">${reais(p.valor_pago_centavos || p.total_centavos)}</span>
        <span class="p-seta" aria-hidden="true"></span>
      </summary>
      <form method="post" action="/api/admin/pedido" class="p-corpo">
        <input type="hidden" name="id" value="${escHtml(p.id)}">
        <div class="p-info">
          <div><h4>Itens</h4><p>${itens.join('<br>') || '—'}</p>${tags ? `<p class="tags">${tags}</p>` : ''}</div>
          <div><h4>Cliente</h4><p>${escHtml(p.email_cliente || 'sem e-mail')}${ent ? `<br>WhatsApp ${escHtml(String(ent.telefone || '—').replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3'))}${ent.cpf ? '<br>CPF ' + escHtml(cpfFmt(ent.cpf)) : ''}` : ''}</p></div>
          <div><h4>Entregar em</h4><p>${ent ? escHtml(ent.endereco || '—') : '—'}</p></div>
        </div>
        <div class="campos">
          <label><span>Etapa da entrega</span><select name="status_envio">${opc}</select></label>
          <label><span>Transportadora</span><input name="transportadora" value="${escHtml(p.transportadora || '')}" placeholder="Correios, Loggi…"></label>
          <label><span>Código de rastreio</span><input name="rastreio_codigo" value="${escHtml(p.rastreio_codigo || '')}"></label>
          <label><span>Link do rastreio <i>(opcional)</i></span><input name="rastreio_url" value="${escHtml(p.rastreio_url || '')}" placeholder="https://…"></label>
          <label><span>Nota fiscal <i>(link, opcional)</i></span><input name="nota_fiscal_url" value="${escHtml(p.nota_fiscal_url || '')}" placeholder="https://…"></label>
        </div>
        <div class="p-rodape">${blingLinha(p)}${superfreteLinha(p)}${!pago || p.modo === 'teste' ? `<button class="mini perigo" formaction="/api/admin/excluir" formmethod="post" formnovalidate onclick="return confirm('Excluir o pedido ${escHtml(p.id)} do painel? Ele some das listas. Se a cliente pagar depois, o pedido volta sozinho.')">Excluir pedido</button>` : ''}<button class="salvar">Salvar alterações</button></div>
      </form>
    </details>`;
  }).join('') || `<p class="vazio">${filtroEnvio ? 'Nenhum pedido nesta etapa.' : 'Nenhum pedido pago ainda.'}</p>`;

  const bs = await statusBling(env);
  const blingBox = !bs.configurado
    ? `<div class="integ"><div><b>Bling</b><span class="st st-off">não configurado</span></div><p>Faltam os segredos <b>BLING_CLIENT_ID</b> e <b>BLING_CLIENT_SECRET</b> no Cloudflare.</p></div>`
    : bs.conectado
      ? `<div class="integ"><div><b>Bling</b><span class="st st-ok">conectado</span></div><p>Desde ${escHtml(dataBr(bs.conectado_em))} · nota automática <b>${bs.emissao_automatica ? 'ligada' : 'desligada'}</b>${bs.ncm ? '' : ' · <b>falta o NCM (BLING_NCM)</b>'}</p><a class="btn mini borda" href="/api/bling/conectar">Reconectar</a></div>`
      : `<div class="integ"><div><b>Bling</b><span class="st st-pendente">desconectado</span></div><p>${bs.aviso ? escHtml(bs.aviso) : 'Entre com a conta do Bling da Hera.'}</p><a class="btn mini" href="/api/bling/conectar">Conectar Bling</a></div>`;
  const sfAviso = await avisoSuperFrete(env);
  const sfR = url.searchParams.get('aviso_sf');
  const sfBox = !env.SUPERFRETE_TOKEN ? '' : `<form method="post" action="/api/superfrete/ligar-aviso" class="integ"><div><b>SuperFrete</b><span class="st ${sfAviso ? 'st-ok' : 'st-pendente'}">aviso ${sfAviso ? 'ligado' : 'desligado'}</span></div><p>${sfAviso ? 'O status muda na hora em que a etiqueta é postada ou entregue.' : 'Sem o aviso, o status muda na conferência de 30 em 30 minutos.'}${sfR ? (sfR === 'erro' ? ' <b class="er">Não consegui ligar agora, tente de novo.</b>' : ' <b>Ligado!</b>') : ''}</p><button class="mini${sfAviso ? ' borda' : ''}">${sfAviso ? 'Ligar de novo' : 'Ligar aviso automático'}</button></form>`;
  const blingMsg = url.searchParams.get('bling') ? `<p class="ok">Pedido ${escHtml(url.searchParams.get('bling'))}: ${url.searchParams.get('r') === 'erro' ? 'o Bling recusou de novo (veja o motivo no pedido)' : 'enviado para o Bling'}.</p>` : '';
  const excl = url.searchParams.get('excluido'), naoExcl = url.searchParams.get('nao_excluido'), varios = url.searchParams.get('excluidos');
  const avisoExcl = (excl ? `<p class="ok">Pedido ${escHtml(excl)} excluído do painel.</p>` : '') +
    (naoExcl ? `<p class="ok erro">O pedido ${escHtml(naoExcl)} não foi excluído: pedido pago não pode ser excluído.</p>` : '') +
    (varios !== null ? `<p class="ok">${Number(varios) || 0} pedido${Number(varios) === 1 ? '' : 's'} não pago${Number(varios) === 1 ? '' : 's'} excluído${Number(varios) === 1 ? '' : 's'} do painel.</p>` : '');
  const aviso = avisoExcl + blingMsg + (url.searchParams.get('ok') ? `<p class="ok">Pedido ${escHtml(url.searchParams.get('ok'))} atualizado${url.searchParams.get('email') ? ' e e-mail enviado para a cliente' : ''}.</p>` : '');
  const filtroTxt = filtroCodigo ? `<p class="filtro">Mostrando só os pedidos ${filtroCodigo === 'sem' ? 'sem código' : 'com o código <b>' + escHtml(filtroCodigo) + '</b>'} · <a href="/admin">ver todos</a></p>` : '';
  const conteudo = `<header class="cabeca"><div><h1>Pedidos</h1><p>Pedidos pagos e Pix aguardando, do mais novo para o mais antigo.</p></div></header>
    ${aviso}${kpis}
    <section class="cartao"><div class="lista-topo"><h2>Lista de pedidos <small>toque num pedido para abrir</small></h2>
      <form method="post" action="/api/admin/excluir" onsubmit="return confirm('Excluir do painel todos os pedidos NÃO PAGOS com mais de 24 horas? Pedidos pagos não são tocados. Se alguém pagar depois, o pedido volta sozinho.')"><input type="hidden" name="todos_nao_pagos" value="1"><button class="mini perigo">Excluir não pagos (+24 h)</button></form></div>${filtroTxt}${abas}<div class="lista">${linhas}</div>
      <p class="info ajuda">Com a etiqueta paga na SuperFrete, o código de rastreio entra sozinho no pedido e a cliente vê em "Minha conta". Postada vira <b>Enviado</b> (com e-mail para a cliente, uma vez só); entregue vira <b>Entregue</b>. O site nunca volta uma etapa nem desfaz o que você marcou à mão mais à frente.</p></section>
    ${resumoHtml}
    <div class="duas"><section class="cartao" id="integracoes"><h2>Integrações</h2>${blingBox}${sfBox}</section>
    <section class="cartao" id="representantes">${await adminRepresentantesHtml(env, helpersRep()).catch(e => '<p>Representantes: ' + escHtml(e.message) + '</p>')}</section></div>`;
  const html = molduraAdmin({ titulo: 'Pedidos', ativo: 'pedidos', conteudo, css: ADMIN_PEDIDOS_CSS });
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const ADMIN_PEDIDOS_CSS = `
.lista-topo{display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;margin:0 0 12px}.lista-topo h2{font-size:21px;margin:0}.lista-topo h2 small{font-family:Montserrat,Arial,sans-serif;font-size:12px;color:#7A4B56;margin-left:8px}
.perigo{background:#fff;color:#9a1c1c;border:1px solid #e3b3b3}.perigo:hover{background:#fdf0f0}.ok.erro{background:#fdf0f0;color:#9a1c1c}
.abas{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}
.abas a{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;border:1px solid #EADFD8;text-decoration:none;color:#3B0B18;font-weight:600;font-size:13px;background:#fff}
.abas a em{font-style:normal;background:#F3E6E9;border-radius:999px;padding:1px 8px;font-size:11px}
.abas a.ativo{background:#3B0B18;color:#fff;border-color:#3B0B18}.abas a.ativo em{background:rgba(255,255,255,.2)}
.lista{display:flex;flex-direction:column;gap:10px}
.ped{border:1px solid #EADFD8;border-radius:14px;background:#fff;overflow:hidden}.ped[open]{border-color:#C9A9B1;box-shadow:0 6px 20px rgba(59,11,24,.06)}
.ped summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:200px minmax(0,1fr) auto 110px 20px;gap:14px;align-items:center;padding:14px 16px}
.ped summary::-webkit-details-marker{display:none}.ped summary:hover{background:#FCF8F5}
.ped summary small{display:block;color:#7A4B56;font-size:12px;margin-top:2px;font-weight:400}
.p-cli b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.p-st{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}.p-val{text-align:right;font-weight:700;font-size:15px}
.p-seta{display:block;width:10px;height:10px;justify-self:center;border-right:2px solid #88072B;border-bottom:2px solid #88072B;transform:translateY(-3px) rotate(45deg);transition:transform .2s}
.ped[open] .p-seta{transform:translateY(3px) rotate(225deg)}
.p-id b{white-space:nowrap}
.p-corpo{border-top:1px solid #F0E6E0;padding:16px;background:#FDFBF9}
.p-info{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-bottom:16px}
.p-info h4{margin:0 0 4px;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#88072B}.p-info p{margin:0;line-height:1.5}
.tags{margin-top:8px!important;display:flex;gap:6px;flex-wrap:wrap}.tag{background:#F3E6E9;border-radius:6px;padding:2px 8px;font-size:12px}
.campos{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));align-items:end}@media (min-width:1180px){.campos{grid-template-columns:repeat(5,minmax(0,1fr))}}
.campos label>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}label i{font-style:normal;font-weight:400}
.p-rodape{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:flex-end;margin-top:14px;padding-top:14px;border-top:1px dashed #EADFD8}
.p-rodape .bl{margin-right:auto;display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:13px}.p-rodape .bl+.bl{margin-right:0}
.er{color:#9a1c1c}.vazio{padding:24px;text-align:center;color:#7A4B56;background:#FCF8F5;border-radius:12px;margin:0}
.ajuda{margin:16px 0 0}.filtro{margin:0 0 12px}
.porcod td:nth-child(n+3),.porcod th:nth-child(n+3){text-align:right}.porcod{min-width:680px}.porcod tr.sel td{background:#FBF0F2;font-weight:600}
.porcod tfoot td{font-weight:700;border-bottom:0;border-top:2px solid #EADFD8}.porcod a{font-weight:600}
.duas{display:grid;gap:18px;grid-template-columns:repeat(auto-fit,minmax(320px,1fr))}.duas .cartao{margin:0}
.integ{display:grid;gap:6px;padding:12px 0;border-bottom:1px solid #F0E6E0}.integ:last-child{border-bottom:0}
.integ>div{display:flex;gap:10px;align-items:center}.integ p{margin:0;color:#7A4B56;font-size:13px}.integ .btn,.integ button{justify-self:start}
#representantes h2{font-size:21px;margin:0 0 8px}#representantes .info{margin:0 0 14px}
@media (max-width:860px){
  .ped summary{grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;padding:12px 14px}
  .p-id{grid-column:1}.p-val{grid-column:2;grid-row:1}.p-cli{grid-column:1/3}.p-st{grid-column:1/3;justify-content:flex-start}.p-seta{display:none}
  .p-rodape{justify-content:stretch}.p-rodape .salvar{width:100%}
}`;

// "Excluir pedido": só pedido não pago (Pix gerado e não pago, recusado) ou de teste. Pedido pago de verdade nunca.
// Não apaga do banco: marca excluido_em. Se o pagamento for aprovado depois, o webhook traz o pedido de volta.
// "todos_nao_pagos": exclui de uma vez os não pagos com mais de 24 horas.
async function excluirAdmin(request, env) {
  if (!senhaAdminOk(request, env)) return pedeSenha();
  const propria = new URL(request.url).origin;
  const origem = request.headers.get('Origin');
  if (origem && origem !== propria) return new Response('Origem não permitida', { status: 403 });
  const f = await request.formData();
  const agora = new Date().toISOString();
  const podeExcluir = `(status NOT LIKE 'aprovado%' OR COALESCE(modo, '') = 'teste' OR itens LIKE '%"id":"teste-%')`;
  if (f.get('todos_nao_pagos')) {
    const limite = new Date(Date.now() - 24 * 3600e3).toISOString();
    const r = await env.DB.prepare(
      `UPDATE pedidos SET excluido_em = ?1 WHERE excluido_em IS NULL AND status NOT LIKE 'aprovado%' AND status NOT IN ('estornado', 'em_disputa') AND criado_em < ?2`
    ).bind(agora, limite).run();
    return Response.redirect(`${propria}/admin?excluidos=${(r.meta && r.meta.changes) || 0}`, 303);
  }
  const id = String(f.get('id') || '');
  const r = await env.DB.prepare(`UPDATE pedidos SET excluido_em = ?2 WHERE id = ?1 AND excluido_em IS NULL AND ${podeExcluir}`).bind(id, agora).run();
  const ok = (r.meta && r.meta.changes) > 0;
  return Response.redirect(`${propria}/admin?${ok ? 'excluido' : 'nao_excluido'}=${encodeURIComponent(id)}`, 303);
}

async function salvarAdmin(request, env) {
  if (!senhaAdminOk(request, env)) return pedeSenha();
  const propria = new URL(request.url).origin;
  const origem = request.headers.get('Origin');
  if (origem && origem !== propria) return new Response('Origem não permitida', { status: 403 });
  const f = await request.formData();
  const id = String(f.get('id') || '');
  const antes = await env.DB.prepare('SELECT * FROM pedidos WHERE id = ?1').bind(id).first();
  if (!antes) return new Response('Pedido não encontrado', { status: 404 });
  const campo = (n, max = 300) => String(f.get(n) || '').trim().slice(0, max) || null;
  const link = n => { const v = campo(n, 500); return v && /^https:\/\//i.test(v) ? v : null; };
  const envio = ENVIO[f.get('status_envio')] ? String(f.get('status_envio')) : 'aguardando';
  const agora = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE pedidos SET status_envio = ?2, transportadora = ?3, rastreio_codigo = ?4, rastreio_url = ?5, nota_fiscal_url = ?6,
       enviado_em = CASE WHEN ?2 IN ('enviado','entregue') THEN COALESCE(enviado_em, ?7) ELSE enviado_em END,
       entregue_em = CASE WHEN ?2 = 'entregue' THEN COALESCE(entregue_em, ?7) ELSE entregue_em END,
       atualizado_em = ?7 WHERE id = ?1`
  ).bind(id, envio, campo('transportadora', 60), campo('rastreio_codigo', 60), link('rastreio_url'), link('nota_fiscal_url'), agora).run();

  let avisou = false;
  if (envio === 'enviado' && antes.status_envio !== 'enviado' && antes.email_cliente) {
    try { avisou = await emailPedidoEnviado(env, id, propria); } catch { avisou = false; }
  }
  return Response.redirect(`${propria}/admin?ok=${encodeURIComponent(id)}${avisou ? '&email=1' : ''}#p-${encodeURIComponent(id)}`, 303);
}


/* ---------------- Planilha Google (cópia dos e-mails no Drive) ---------------- */
// Manda o e-mail para a planilha sem atrasar a resposta para a cliente. Se a planilha falhar, o cadastro continua salvo no banco.
function paraPlanilha(env, ctx, dados) {
  if (!env.PLANILHA_URL || !env.PLANILHA_SEGREDO) return;
  const envio = fetch(env.PLANILHA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...dados, segredo: env.PLANILHA_SEGREDO }),
    redirect: 'follow',
  }).then(async r => {
    const txt = (await r.text().catch(() => '')).slice(0, 300);
    if (!r.ok || /erro|error|exception|"ok"\s*:\s*false/i.test(txt)) console.error('planilha respondeu', r.status, txt);
    else console.log('planilha ok', dados.aba, r.status, txt.slice(0, 120));
  }).catch(e => console.error('planilha falhou', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(envio);
}


/* ---------------- Continuar com Google ---------------- */
// O Google entrega um "crachá" assinado (ID token). Conferimos a assinatura com as chaves públicas do Google,
// se o crachá é para o nosso site (aud), se não venceu e se o e-mail foi verificado.
let CHAVES_GOOGLE = null, CHAVES_GOOGLE_VALIDADE = 0;
async function chavesGoogle() {
  if (CHAVES_GOOGLE && Date.now() < CHAVES_GOOGLE_VALIDADE) return CHAVES_GOOGLE;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('não foi possível buscar as chaves do Google');
  const m = /max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '');
  CHAVES_GOOGLE = (await r.json()).keys || [];
  CHAVES_GOOGLE_VALIDADE = Date.now() + (m ? Number(m[1]) : 3600) * 1000;
  return CHAVES_GOOGLE;
}
function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
export async function verificaTokenGoogle(token, clientId, chaves, agoraSeg = Math.floor(Date.now() / 1000)) {
  const partes = String(token || '').split('.');
  if (partes.length !== 3) return null;
  let cab, dados;
  try { cab = JSON.parse(new TextDecoder().decode(b64url(partes[0]))); dados = JSON.parse(new TextDecoder().decode(b64url(partes[1]))); } catch { return null; }
  if (cab.alg !== 'RS256') return null;
  const jwk = chaves.find(k => k.kid === cab.kid);
  if (!jwk) return null;
  const chave = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chave, b64url(partes[2]), new TextEncoder().encode(partes[0] + '.' + partes[1]));
  if (!ok) return null;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(dados.iss)) return null;
  if (dados.aud !== clientId) return null;
  if (!dados.exp || dados.exp < agoraSeg - 60) return null;
  if (dados.email_verified !== true && dados.email_verified !== 'true') return null;
  return dados;
}

async function loginGoogle(request, env, ctx) {
  if (!env.GOOGLE_CLIENT_ID) throw new ErroCliente('O login com Google ainda não está ligado.');
  const corpo = await lerCorpo(request);
  const dados = await verificaTokenGoogle(corpo.credencial, env.GOOGLE_CLIENT_ID, await chavesGoogle());
  const email = dados && emailValido(dados.email);
  if (!email) throw new ErroCliente('Não foi possível entrar com o Google. Tente de novo ou entre com e-mail e senha.');
  const agora = new Date().toISOString();
  const jaCliente = await env.DB.prepare('SELECT 1 FROM clientes WHERE email = ?1').bind(email).first();
  if (!jaCliente) paraPlanilha(env, ctx, { aba: 'clientes', email, origem: 'Google' });
  // ao entrar pelo botão, a cliente aceita a política (o aviso fica logo abaixo do botão)
  await env.DB.prepare(`INSERT INTO clientes (email, criado_em, ultimo_acesso, aceite_termos_em) VALUES (?1, ?2, ?2, ?2)
    ON CONFLICT(email) DO UPDATE SET ultimo_acesso = ?2, aceite_termos_em = COALESCE(aceite_termos_em, ?2)`).bind(email, agora).run();
  const nomeGoogle = String(dados.name || [dados.given_name, dados.family_name].filter(Boolean).join(' ') || '').trim().slice(0, 120);
  if (nomeGoogle) await env.DB.prepare(`UPDATE clientes SET nome = COALESCE(NULLIF(nome, ''), ?2) WHERE email = ?1`).bind(email, nomeGoogle).run();
  const c = await env.DB.prepare('SELECT telefone FROM clientes WHERE email = ?1').bind(email).first();
  // o Google não manda telefone: no primeiro acesso, o site pede o WhatsApp
  return { ok: true, sessao: await abrirSessao(env, email), email, nome: dados.given_name || '', precisa_telefone: !(c && c.telefone) };
}


/* ---------------- Perfil da cliente (Meus dados) ---------------- */
const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'];
function soNumeros(v) { return String(v || '').replace(/\D/g, ''); }
function cpfValido(c) {
  c = soNumeros(c);
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  for (let t = 9; t < 11; t++) {
    let s = 0;
    for (let i = 0; i < t; i++) s += Number(c[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(c[t])) return false;
  }
  return true;
}
function perfilCompleto(p) {
  return !!(p && p.nome && p.telefone && p.cpf && p.cep && p.logradouro && p.numero && p.bairro && p.cidade && p.uf);
}
function perfilPublico(p) {
  if (!p) return {};
  const campos = ['nome', 'cpf', 'telefone', 'nascimento', 'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'uf'];
  const o = {}; campos.forEach(k => { o[k] = p[k] || ''; }); o.promocoes = !!p.aceite_promocoes; return o;
}
function entregaDe(p) {
  const end = `${p.logradouro}, ${p.numero}${p.complemento ? ' - ' + p.complemento : ''} · ${p.bairro} · ${p.cidade}/${p.uf} · CEP ${p.cep.replace(/(\d{5})(\d{3})/, '$1-$2')}`;
  return { nome: p.nome, cpf: p.cpf, telefone: p.telefone, endereco: end,
    logradouro: p.logradouro, numero: p.numero, complemento: p.complemento || '', bairro: p.bairro, cidade: p.cidade, uf: p.uf, cep: p.cep };
}
async function lerPerfil(request, env) {
  const s = await sessaoAtual(request, env);
  if (!s) throw new ErroCliente('Entre na sua conta de novo.');
  const p = await env.DB.prepare('SELECT * FROM clientes WHERE email = ?1').bind(s.email).first();
  return { ok: true, email: s.email, perfil: perfilPublico(p), completo: perfilCompleto(p) };
}
async function salvarPerfil(request, env, ctx) {
  const s = await sessaoAtual(request, env);
  if (!s) throw new ErroCliente('Entre na sua conta de novo para salvar seus dados.');
  const d = await lerCorpo(request);
  const txt = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const p = {
    nome: txt(d.nome, 120), cpf: soNumeros(d.cpf), telefone: soNumeros(d.telefone), nascimento: txt(d.nascimento, 10),
    cep: soNumeros(d.cep), logradouro: txt(d.logradouro, 160), numero: txt(d.numero, 20), complemento: txt(d.complemento, 80),
    bairro: txt(d.bairro, 80), cidade: txt(d.cidade, 80), uf: txt(d.uf, 2).toUpperCase(),
  };
  if (p.nome.split(' ').length < 2) throw new ErroCliente('Digite seu nome completo (nome e sobrenome).');
  if (p.telefone.length < 10 || p.telefone.length > 11) throw new ErroCliente('Confira o WhatsApp com DDD.');
  // CPF e endereço podem ficar para depois (são pedidos na hora de pagar); se preenchidos, precisam estar certos
  if (p.cpf && !cpfValido(p.cpf)) throw new ErroCliente('Confira o CPF: ele precisa ser válido para emitir a nota fiscal.');
  if (p.nascimento && !/^\d{4}-\d{2}-\d{2}$/.test(p.nascimento)) p.nascimento = '';
  const temEndereco = !!(p.cep || p.logradouro || p.numero || p.bairro || p.cidade);
  if (temEndereco) {
    if (p.cep.length !== 8) throw new ErroCliente('Confira o CEP (8 números).');
    if (!p.logradouro || !p.numero || !p.bairro || !p.cidade) throw new ErroCliente('Preencha o endereço completo: rua, número, bairro e cidade.');
    if (!UFS.includes(p.uf)) throw new ErroCliente('Confira o estado (UF).');
  } else p.uf = '';
  const agora = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO clientes (email, criado_em, ultimo_acesso, nome, cpf, telefone, nascimento, cep, logradouro, numero, complemento, bairro, cidade, uf, atualizado_em)
     VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?2)
     ON CONFLICT(email) DO UPDATE SET nome=?3, cpf=?4, telefone=?5, nascimento=?6, cep=?7, logradouro=?8, numero=?9, complemento=?10, bairro=?11, cidade=?12, uf=?13, atualizado_em=?2`
  ).bind(s.email, agora, p.nome, p.cpf, p.telefone, p.nascimento, p.cep, p.logradouro, p.numero, p.complemento, p.bairro, p.cidade, p.uf).run();
  if (typeof d.promocoes === 'boolean') { // caixinha "Autorizo a Hera a me enviar e-mails"
    const antes = await env.DB.prepare('SELECT aceite_promocoes FROM clientes WHERE email = ?1').bind(s.email).first();
    await env.DB.prepare('UPDATE clientes SET aceite_promocoes = ?2 WHERE email = ?1').bind(s.email, d.promocoes ? 1 : 0).run();
    if (d.promocoes) {
      await env.DB.prepare(`INSERT INTO newsletter (email, nome, origem, aceite_em, criado_em, ativo) VALUES (?1, ?2, 'minha conta', ?3, ?3, 1)
        ON CONFLICT(email) DO UPDATE SET ativo = 1, aceite_em = ?3`).bind(s.email, p.nome, agora).run();
      if (!(antes && antes.aceite_promocoes)) { paraPlanilha(env, ctx, { aba: 'newsletter', email: s.email, nome: p.nome, origem: 'minha conta' }); await boasVindasNewsletter(env, ctx, s.email, p.nome); }
    } else {
      await env.DB.prepare('UPDATE newsletter SET ativo = 0 WHERE email = ?1').bind(s.email).run();
    }
    p.promocoes = d.promocoes;
  }
  const completo = perfilCompleto(p);
  return { ok: true, mensagem: completo ? 'Dados salvos.' : 'Dados salvos. O CPF e o endereço de entrega são pedidos na hora de pagar.', perfil: p, completo };
}
