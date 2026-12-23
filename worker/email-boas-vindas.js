// E-mail de boas-vindas da newsletter ("Evodiá", aprovado pela Bia em 23/12/2026).
// A imagem do topo fica em assets/email/. O bloco do cupom só aparece se houver cupom ativo.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// "BRUNO DOS PASSOS" -> "Bruno"
const primeiroNome = n => { const p = String(n || '').trim().split(/\s+/)[0] || ''; return p && (p === p.toUpperCase() || p === p.toLowerCase()) ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : p; };

export const ASSUNTO_BOAS_VINDAS = 'Evodiá: a sua boa fragrância';

// cupom: { codigo, vale: "R$ 20,00", ate: "31/12/2026" ou "" } ou null
export function emailBoasVindas({ nome, cupom, linkSair }) {
  const n = primeiroNome(nome);
  const troca = (t, d) => t.replace(/\{\{(\w+)\}\}/g, (_, k) => d[k] ?? '');
  const bloco = cupom ? troca(CUPOM, { desconto: esc(cupom.vale), cupom: esc(cupom.codigo), validade: cupom.ate ? `, válido até ${esc(cupom.ate)}` : '' }) : '';
  return troca(MODELO, { saudacao: n ? `${esc(n)}, que bom` : 'Que bom', bloco_cupom: bloco, link_sair: esc(linkSair) });
}

const CUPOM = `<tr><td class="px" align="center" bgcolor="#3B0B18" style="padding:28px 48px 0;background:#3B0B18;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:15px;line-height:25px;color:#F5EBCA">Um presente de boas-vindas: {{desconto}} de desconto no site com o código <b style="font-weight:600;white-space:nowrap">{{cupom}}</b>{{validade}}.</td></tr>`;

const MODELO = `<!DOCTYPE html>
<html lang="pt-BR" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>Que bom ter você aqui</title>
<link href="https://fonts.googleapis.com/css2?family=Marcellus&amp;family=Montserrat:wght@400;500;600&amp;display=swap" rel="stylesheet">
<style>
:root{color-scheme:light only}
body{margin:0;padding:0;-webkit-text-size-adjust:100%}
img{border:0;display:block;max-width:100%}
table{border-collapse:separate}
@media(max-width:620px){
.fora{padding:0!important}
.px{padding-left:24px!important;padding-right:24px!important}
.h1{font-size:32px!important;line-height:38px!important}
.gr{font-size:44px!important;line-height:54px!important}
.t{padding-left:5px!important;padding-right:5px!important}
}
</style>
</head>
<body style="margin:0;padding:0;background:#3B0B18">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:#3B0B18">Uma palavra grega explica o nosso nome.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#3B0B18" style="background:#3B0B18"><tr><td class="fora" align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">

<tr><td bgcolor="#3B0B18" style="background:#3B0B18"><a href="https://heraevodiaperfumes.com.br/"><img src="https://heraevodiaperfumes.com.br/assets/email/topo-evodia.jpg" width="600" alt="Hera Perfumes. ευωδιά" style="width:100%;height:auto;font-family:Marcellus,Georgia,'Times New Roman',serif;font-weight:400;font-size:32px;line-height:48px;color:#F5EBCA;text-align:center"></a></td></tr>
<tr><td class="px" align="center" bgcolor="#3B0B18" style="padding:8px 48px 20px;background:#3B0B18;color:#F5EBCA">
<h1 class="h1" style="margin:0 0 22px;font-family:Marcellus,Georgia,'Times New Roman',serif;font-weight:400;font-size:36px;line-height:43px;color:#F5EBCA">{{saudacao}} ter você aqui.</h1>
<p style="margin:0 0 16px;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;line-height:27px;color:#F5EBCA;">Evodiá, em grego, é a boa fragrância. É o que a Hera deseja para você: a sua fragrância, a sua boa jornada.</p>
<p style="margin:0 0 16px;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;line-height:27px;color:#F5EBCA;">A pena do nosso símbolo é de pavão, a ave de Hera, rainha do Olimpo.</p>
<p style="margin:0 0 16px;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;line-height:27px;color:#F5EBCA;">A partir de agora, você fica sabendo antes dos lançamentos, das ofertas e dos perfumes que acabaram de chegar.</p>
</td></tr>
<tr><td class="px" align="center" bgcolor="#3B0B18" style="padding:8px 48px 44px;background:#3B0B18"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto"><tr><td align="center" bgcolor="#F5EBCA" style="border-radius:999px;background:#F5EBCA"><a href="https://heraevodiaperfumes.com.br/#catalogo" style="display:inline-block;padding:16px 34px;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;font-weight:600;line-height:20px;color:#3B0B18;text-decoration:none;border-radius:999px">Descobrir a minha fragrância</a></td></tr></table></td></tr>
<tr><td class="px" align="center" bgcolor="#88072B" style="padding:34px 48px;background:#88072B">
<h2 style="margin:0 0 10px;font-family:Marcellus,Georgia,'Times New Roman',serif;font-weight:400;font-size:24px;line-height:31px;color:#F5EBCA">Quer ajuda para escolher?</h2>
<p style="margin:0 0 16px;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;line-height:27px;color:#F5EBCA;margin-bottom:10px">Conte como você é, ou como é quem vai ganhar o perfume. A consultoria olfativa é gratuita.</p>
<a href="https://wa.me/5511913184495?text=Ol%C3%A1!%20Gostaria%20de%20uma%20consultoria%20olfativa." style="font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:16px;line-height:28px;font-weight:600;color:#F5EBCA;text-decoration:underline">Falar com a Hera no WhatsApp</a></td></tr>{{bloco_cupom}}<tr><td class="px" align="center" bgcolor="#3B0B18" style="padding:28px 48px 36px;background:#3B0B18;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:13px;line-height:22px;color:#E3CFC0">
Hera Perfumes. Perfumaria de grife.<br>
<a href="https://heraevodiaperfumes.com.br/" style="color:#E3CFC0;text-decoration:underline">Site</a> &nbsp;·&nbsp; <a href="https://www.instagram.com/heraevodia_perfumes/" style="color:#E3CFC0;text-decoration:underline">Instagram</a> &nbsp;·&nbsp; <a href="https://wa.me/5511913184495" style="color:#E3CFC0;text-decoration:underline">WhatsApp 11 91318-4495</a><br><br>
Você recebeu este e-mail porque se inscreveu para receber as novidades da Hera. <a href="{{link_sair}}" style="color:#E3CFC0;text-decoration:underline">Sair da lista</a><br>
CNPJ 68.454.334/0001-79</td></tr>
</table></td></tr></table>
</body></html>`;
