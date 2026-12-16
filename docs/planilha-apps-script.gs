/**
 * Hera Perfumes — recebe os e-mails do site e grava na planilha
 * Planilha: "Hera Perfumes — E-mails (newsletter e clientes)", abas "Newsletter" e "Clientes".
 * Vendas pagas vão para outra planilha, "Hera Perfumes — Vendas do site" (o Painel da Hera lê dela).
 *
 * Como instalar (uma vez só):
 * 1. Abra script.google.com > Novo projeto (ou, na planilha, Extensões > Apps Script). Apague o que estiver lá e cole este arquivo inteiro.
 * 2. Na linha da constante SEGREDO (logo abaixo deste comentário), troque o texto entre aspas pela senha da planilha (a mesma do segredo PLANILHA_SEGREDO no Cloudflare).
 * 3. Salve. Clique em Implantar > Nova implantação > tipo "App da Web".
 *    Executar como: Eu. Quem pode acessar: Qualquer pessoa. Implantar e autorizar.
 * 4. Copie o "URL do app da Web" e cole no Cloudflare como segredo PLANILHA_URL.
 *
 * Para ATUALIZAR (quando este arquivo mudar no repositório): cole o arquivo novo por cima (mantendo o SEGREDO),
 * salve e vá em Implantar > Gerenciar implantações > lápis (editar) > Versão: "Nova versão" > Implantar.
 * Assim o URL continua o mesmo e não precisa mexer no Cloudflare.
 */
const SEGREDO = 'COLE_AQUI_O_SEGREDO';
// id da planilha (o trecho do endereço entre /d/ e /edit); assim o script funciona também fora da planilha
const PLANILHA_ID = '1OAMdJe0iYFT7pkftfj-2G8dT2qQpRbnDLYBDZWdSlc0';

function doPost(e) {
  let d = {};
  try { d = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return saida({ ok: false }); }
  if (!SEGREDO || SEGREDO === 'COLE_AQUI_O_SEGREDO' || d.segredo !== SEGREDO) return saida({ ok: false });

  if (d.aba === 'vendas') return saida({ ok: gravaVenda(d) });
  if (d.aba === 'painel') { const ok = gravaDadosPainel(d.dados); return saida({ ok: ok, cupons: lerCuponsPainel(), representantes: lerRepresentantesPainel() }); }
  if (d.aba === 'sincronizar') return saida({ ok: true, pedido_em: lerPedidoSincronia() });
  if (d.aba === 'cupons') { const c = lerCuponsPainel(); return saida({ ok: !!c, cupons: c, representantes: lerRepresentantesPainel(), arquivo: CUPONS_LIDO }); }
  if (d.aba === 'precos') return saida(lerPrecosPainel());

  const clientes = d.aba === 'clientes';
  const aba = SpreadsheetApp.openById(PLANILHA_ID).getSheetByName(clientes ? 'Clientes' : 'Newsletter');
  const email = limpa(String(d.email || '').trim().toLowerCase());
  if (!aba || !email || email.indexOf('@') < 1) return saida({ ok: false });

  const trava = LockService.getScriptLock();
  trava.waitLock(10000);
  try {
    const colunaEmail = clientes ? 2 : 3;
    const n = aba.getLastRow() - 1;
    const existentes = n > 0 ? aba.getRange(2, colunaEmail, n, 1).getValues().map(function (l) { return String(l[0]).toLowerCase(); }) : [];
    if (existentes.indexOf(email) < 0) {
      aba.appendRow(clientes
        ? [new Date(), email, limpa(d.origem || 'site')]
        : [new Date(), limpa(d.nome || ''), email, limpa(d.origem || 'site'), 'Sim']);
    }
  } finally { trava.releaseLock(); }
  return saida({ ok: true });
}

// Uma linha por pedido pago (não repete o mesmo pedido), na planilha "Hera Perfumes — Vendas do site" (o Painel lê a 1ª aba dela).
const VENDAS_ID = '1V5ZviIA3tjKOaM8Ti6WgDqloN3e9PMl7fBruieI02t4';
const VENDAS_CABECALHO = ['Recebido em', 'Pedido', 'Data do pagamento', 'Modo', 'Situação', 'Cliente', 'WhatsApp', 'E-mail',
  'Itens (resumo)', 'Subtotal', 'Desconto', 'Frete', 'Total pago', 'Cupom', 'Representante', 'Comissão', 'Itens (dados)'];
function gravaVenda(d) {
  const pedido = limpa(String(d.pedido || '').trim());
  if (!pedido) return false;
  const trava = LockService.getScriptLock();
  trava.waitLock(10000);
  try {
    const aba = SpreadsheetApp.openById(VENDAS_ID).getSheets()[0];
    if (aba.getLastRow() < 1) aba.appendRow(VENDAS_CABECALHO);
    const n = aba.getLastRow() - 1;
    const existentes = n > 0 ? aba.getRange(2, 2, n, 1).getValues().map(function (l) { return String(l[0]); }) : [];
    if (existentes.indexOf(pedido) >= 0) return true;
    const itens = Array.isArray(d.itens) ? d.itens.slice(0, 50) : [];
    const resumo = itens.map(function (i) { return (Number(i.qtd) || 1) + 'x ' + String(i.nome || ''); }).join(' | ');
    const valor = function (v) { return Number(v) || 0; };
    aba.appendRow([new Date(), pedido, limpa(d.data || ''), limpa(d.modo || ''), limpa(d.situacao || ''), limpa(d.nome || ''),
      limpa(d.telefone || ''), limpa(d.email || ''), limpa(resumo), valor(d.subtotal), valor(d.desconto), valor(d.frete),
      valor(d.total), limpa(d.cupom || ''), limpa(d.representante || ''), valor(d.comissao), JSON.stringify(itens).slice(0, 45000)]);
    return true;
  } finally { trava.releaseLock(); }
}

// Arquivo hera-site-dados.json no Drive (o Painel da Hera lê): o site manda de 30 em 30 minutos
const DADOS_PAINEL_ID = '1kzgphlvfNi6w1vSIj74eHS4bX8OiqDHV';
function gravaDadosPainel(dados) {
  if (!dados || typeof dados !== 'object') return false;
  DriveApp.getFileById(DADOS_PAINEL_ID).setContent(JSON.stringify(dados));
  return true;
}

// Arquivos que o Painel grava no Drive, procurados na mesma pasta do hera-site-dados.json
// (se não achar lá, no Drive todo). Pode haver mais de um com o mesmo nome: devolve todos os que não estão na lixeira.
function arquivosDoPainel(nome) {
  const lista = [];
  const junta = it => { while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) lista.push(f); } };
  const pastas = DriveApp.getFileById(DADOS_PAINEL_ID).getParents();
  while (pastas.hasNext()) junta(pastas.next().getFilesByName(nome));
  if (!lista.length) junta(DriveApp.getFilesByName(nome));
  return lista;
}
// Pasta "Hera › Site" (compartilhada entre a Bia e o Fernando): o Painel grava aqui hera-precos.json e hera-cupons.json.
// Os arquivos são recriados a cada mudança (o id muda) e, por alguns instantes, pode haver dois com o mesmo nome:
// vale sempre o MAIS RECENTE (maior data de modificação no Drive), fora da lixeira.
const PASTA_SITE_ID = '1F3F2ULAdSKq5_hACuqpQ9RKV_GmWvvf3';
function maisRecenteNaPasta(nome) {
  let melhor = null;
  const it = DriveApp.getFolderById(PASTA_SITE_ID).getFilesByName(nome);
  while (it.hasNext()) {
    const f = it.next();
    if (f.isTrashed()) continue;
    if (!melhor || f.getLastUpdated().getTime() > melhor.getLastUpdated().getTime()) melhor = f;
  }
  return melhor;
}

// Arquivo hera-precos.json: {"atualizado_em": ISO, "precos": {"<id>": {preco, preco_de, estoque, esgotado}}}.
// O site pergunta (aba "precos", guardado 60 s no servidor). Sem arquivo ou sem leitura: ok false (o site usa o produtos.json).
const PRECOS_ARQUIVO = 'hera-precos.json';
function lerPrecosPainel() {
  try {
    const f = maisRecenteNaPasta(PRECOS_ARQUIVO);
    if (!f) return { ok: false, erro: 'arquivo não encontrado na pasta' };
    const j = lerJson(f);
    if (!j || !j.precos || typeof j.precos !== 'object') return { ok: false, erro: 'arquivo ilegível' };
    return { ok: true, atualizado_em: j.atualizado_em || null, precos: j.precos,
      arquivo: { id: f.getId(), modificado_em: f.getLastUpdated().toISOString() } };
  } catch (err) { return { ok: false, erro: 'sem acesso à pasta: ' + String(err && err.message || err).slice(0, 120) }; }
}

function lerJson(f) { try { return JSON.parse(f.getBlob().getDataAsString('UTF-8')); } catch (err) { return null; } }
function quando(v) { const t = Date.parse(String(v || '')); return isNaN(t) ? 0 : t; }

// Arquivo hera-cupons.json (o Painel grava; o site lê de 30 em 30 minutos, ou logo depois de "Ativar no site agora").
// 1º procura na pasta "Hera › Site" e usa o modificado por último. Reserva (nada na pasta): a leitura antiga,
// na pasta do hera-site-dados.json ou no Drive todo, onde vale o de "atualizado_em" mais recente.
// Se não achar ou não conseguir ler, devolve null (o site então não mexe em nenhum cupom).
const CUPONS_ARQUIVO = 'hera-cupons.json';
// CUPONS_LIDO: de onde veio a última leitura ({modificado_em, onde: 'pasta' | 'reserva'}), para a aba Conexões do Painel
let CUPONS_LIDO = null;
function lerCuponsPainel() {
  CUPONS_LIDO = null;
  try {
    const f = maisRecenteNaPasta(CUPONS_ARQUIVO);
    const j = f ? lerJson(f) : null;
    if (j && Array.isArray(j.cupons)) { CUPONS_LIDO = { modificado_em: f.getLastUpdated().toISOString(), onde: 'pasta' }; return j.cupons; }
  } catch (err) { /* sem acesso à pasta: segue para a leitura antiga */ }
  try {
    let melhor = null;
    arquivosDoPainel(CUPONS_ARQUIVO).forEach(function (f) {
      const j = lerJson(f);
      if (!j || !Array.isArray(j.cupons)) return;
      const c = { j: j, t: quando(j.atualizado_em), m: f.getLastUpdated().getTime() };
      if (!melhor || c.t > melhor.t || (c.t === melhor.t && c.m > melhor.m)) melhor = c;
    });
    if (melhor) CUPONS_LIDO = { modificado_em: new Date(melhor.m).toISOString(), onde: 'reserva' };
    return melhor ? melhor.j.cupons : null;
  } catch (err) { return null; }
}

// Arquivo hera-representantes.json (o Painel grava): {"atualizado_em": ISO, "representantes": [...]}.
// 1º procura na pasta "Hera › Site" (onde o Painel grava) e usa o modificado por último. Reserva (nada na pasta):
// a leitura antiga, na pasta do hera-site-dados.json ou no Drive todo, onde vale o de "atualizado_em" mais recente.
// Sem arquivo ou sem leitura: null (o site então monta os representantes a partir do campo "representante" dos cupons).
const REPRESENTANTES_ARQUIVO = 'hera-representantes.json';
function lerRepresentantesPainel() {
  try {
    const f = maisRecenteNaPasta(REPRESENTANTES_ARQUIVO);
    const j = f ? lerJson(f) : null;
    if (j && Array.isArray(j.representantes)) return j.representantes;
  } catch (err) { /* sem acesso à pasta: segue para a leitura antiga */ }
  try {
    let melhor = null;
    arquivosDoPainel(REPRESENTANTES_ARQUIVO).forEach(function (f) {
      const j = lerJson(f);
      if (!j || !Array.isArray(j.representantes)) return;
      const c = { j: j, t: quando(j.atualizado_em), m: f.getLastUpdated().getTime() };
      if (!melhor || c.t > melhor.t || (c.t === melhor.t && c.m > melhor.m)) melhor = c;
    });
    return melhor ? melhor.j.representantes : null;
  } catch (err) { return null; }
}

// Arquivo hera-sincronizar.json: {"pedido_em": "<data ISO>"}, gravado pelo Painel no botão "Ativar no site agora".
// O site pergunta a cada 1 minuto (aba "sincronizar"); devolve o pedido_em mais recente, ou null se não houver arquivo.
const SINCRONIZAR_ARQUIVO = 'hera-sincronizar.json';
function lerPedidoSincronia() {
  try {
    let maior = 0, texto = null;
    arquivosDoPainel(SINCRONIZAR_ARQUIVO).forEach(function (f) {
      const j = lerJson(f);
      const t = j ? quando(j.pedido_em) : 0;
      if (t > maior) { maior = t; texto = String(j.pedido_em); }
    });
    return texto;
  } catch (err) { return null; }
}

// evita que um texto vire fórmula na planilha
function limpa(v) { v = String(v).slice(0, 120); return /^[=+\-@]/.test(v) ? "'" + v : v; }
function saida(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
