# Loja online da Hera: guia passo a passo

Este guia explica, sem termos técnicos, o que foi feito e o que **você** precisa fazer no Mercado Pago e no Cloudflare.
Tudo começa em **modo de teste**: nenhum dinheiro de verdade passa por aqui, e o site no ar não muda enquanto você não aprovar.

---

## 1. Como funciona

```
Cliente no site  ──►  Carrinho ("Minha lista")  ──►  "Pagar agora"
                                                        │
                                   Servidor da Hera (Cloudflare)
                                   • confere os preços na lista oficial (produtos.json)
                                   • confere o código do representante
                                   • calcula os descontos
                                                        │
                                              Mercado Pago (Pix ou cartão)
                                                        │
                      volta para o site: aprovado / pendente / recusado
                                                        │
                   Mercado Pago avisa o servidor ──► venda registrada (com a comissão)
```

- **O pedido pelo WhatsApp continua igual**, como alternativa: agora é um botão verde **"Finalizar pelo WhatsApp"** ao lado do botão de pagar. Se a cliente digitar um código de representante, ele vai junto na mensagem.

### Compra sem conta (visitante)

Quem **não está logado** pode comprar sem criar conta:

1. No carrinho, toca em **"Finalizar compra"**. Abre a tela **"Como você prefere continuar?"**, com duas opções lado a lado (no celular, uma embaixo da outra):
   - **Com uma conta:** "Continuar com o Google", "Criar conta com e-mail" ou "Já tenho conta: entrar". Depois de entrar ou criar a conta, ela volta para o carrinho (que fica guardado).
   - **Sem criar conta:** "Finalizar sem criar conta" fecha o carrinho e abre a página **"Seus dados para a entrega"** (endereço `#finalizar`), com o formulário à esquerda e o resumo do pedido à direita (no celular, o resumo fica embaixo). O link "← Voltar ao carrinho" leva de volta sem perder nada.
   Quem já está conectada não vê essa tela: vai direto para a confirmação.
2. Nessa página, ela preenche: nome completo, e-mail, celular com DDD, CPF (opcional), CEP e número. Com o CEP, a rua, o bairro e a cidade aparecem sozinhos.
3. Marca a caixa obrigatória **"Li e aceito a política de compra e de privacidade…"** (LGPD). A caixa **"Quero receber novidades"** vem desmarcada; só quem marcar entra na lista de e-mails (origem "compra sem conta").
4. Toca em **"Ir para o pagamento"** (no resumo do pedido), confere os dados e escolhe Pix ou cartão. O Mercado Pago abre numa **nova guia** (se o navegador bloquear, aparece o botão "Abrir o pagamento"). A partir daí é o mesmo Mercado Pago, o mesmo cálculo de preço, cupom e frete (sempre refeito no servidor), o mesmo Bling, os mesmos e-mails e a mesma etiqueta.
5. Depois de pagar, a página mostra o **número do pedido** e o convite opcional **"Crie uma senha para acompanhar seus pedidos"**. Ela escolhe a senha, recebe um link no e-mail do pedido e, ao confirmar, a conta já vem com nome, celular, CPF, endereço e o pedido em Minha conta. Se o e-mail já tinha conta com senha, o site pede para ela entrar com a senha de sempre (nada é trocado).

Quem **já tem conta e está logado** continua exatamente como antes (dados salvos, sem formulário).

- **Proteção contra abuso:** no máximo 12 tentativas de pedido por hora do mesmo aparelho/rede (IP) e 6 por hora do mesmo CPF (ou do mesmo e-mail, quando vem sem CPF). Passou disso, o site pede para esperar ou finalizar pelo WhatsApp.
- **CPF opcional (no site todo, com ou sem conta):** sem CPF, o pedido vai normalmente para o Mercado Pago, o Bling e a etiqueta; no Bling o cadastro da cliente fica sem documento. Se a nota fiscal for recusada por falta de CPF, é só completar o CPF no cadastro da cliente no Bling e emitir de novo.
- **No painel /admin**, o pedido aparece com a marca **"compra sem conta"**. No banco, `pedidos.visitante = 1`.
- **Anúncios (Meta e Google):** "Iniciar compra" dispara quando a cliente toca em "Ir para o pagamento" com o formulário válido; "Compra" dispara na volta do pagamento aprovado, com o mesmo código `pedido-<número>` da compra com conta (assim a Meta não conta duas vezes).
- **Os preços**: o servidor sempre recalcula pelo `produtos.json`. Mesmo que alguém altere o preço no navegador, não adianta nada.
- **Os cupons** ficam no banco de dados do Cloudflare, **não** no GitHub. O repositório do site é público, e qualquer pessoa poderia ver os códigos.

### Volta do pagamento (Pix)

Quando a cliente volta do Mercado Pago, o site **não confia no endereço da volta**: ele pergunta ao servidor (`/api/pedido-status`) se o pedido já foi pago.
- Pix gerado e ainda não pago: a página mostra **"Seu pedido ainda não foi pago."**, o carrinho continua guardado e a página confere sozinha de 5 em 5 segundos (por até 10 minutos).
- Assim que o Mercado Pago avisa o pagamento, a página muda para **"Obrigada! Seu pedido está confirmado."**, esvazia o carrinho e conta a venda nos anúncios.

### Painel /admin

Menu lateral (Pedidos, Vendas por código, Representantes, Mídias, Integrações), números do mês no topo e a lista de pedidos com filtros por etapa (Aguardando, Em separação, Enviado, Entregue). Toque num pedido para abrir: itens, cliente, endereço, campos de entrega e os botões de Bling e SuperFrete. Depois de salvar, o painel volta aberto no mesmo pedido.

**Excluir pedidos de teste ou não pagos:** abra o pedido e toque em **"Excluir pedido"** (o botão só aparece em pedido não pago ou de teste; pedido pago de verdade não pode ser excluído). Para limpar de uma vez, **"Excluir não pagos (+24 h)"** no topo da lista tira todos os não pagos com mais de 24 horas. O pedido não é apagado do banco: só some do painel, de Minha conta e dos lembretes de pagamento. Se a cliente pagar depois, o Mercado Pago avisa e o pedido volta sozinho para a lista (coluna `pedidos.excluido_em`, migração 0024).

Em **Representantes** (/admin/representantes): números do mês no topo (ativos, vendido com código, comissão e quanto falta pagar) e uma lista com uma linha por representante (nome e login, códigos, vendas do mês, a receber e situação do acesso). Toque numa linha para ver contato, vendas, comissões pagas e os botões (marcar comissão como paga, editar, mandar link de nova senha, desativar).

Em **Mídias** (/admin/midias): arraste fotos, vídeos ou PDFs (até 500 MB cada), escolha quem vê (todos os representantes ou um só) e as tags (ex.: post, story, institucional, campanha, perfumes — pode digitar qualquer outra, separadas por vírgula). Eles aparecem na Área do Representante, em "Mídias para divulgar", com botões "Baixar" e "Compartilhar" (manda o arquivo direto pro WhatsApp/Instagram quando o celular permite; senão copia o link) — e o representante clica numa tag para ver só as daquele tipo. Dá para trocar o nome, as tags, quem vê e excluir. Os arquivos ficam num espaço privado do Cloudflare (R2, bucket `hera-midias`, 10 GB grátis) e os links vencem em até 24 horas. Precisa das migrações 0026 e 0027 no banco.

**Ver como representante**: em Representantes, abra uma linha e toque em "Ver como representante". Abre a tela exata daquele representante (vendas, comissão, códigos e mídias), só para olhar. Não precisa da senha dele e não conta como acesso.

### Listas novas no hera-site-dados.json (Painel da Hera)

- **`pix_aguardando`**: Pix gerado e ainda não pago, dos últimos 3 dias, só do site oficial. Sai da lista quando é pago (entra em `pedidos`), recusado, vencido ou excluído no /admin. O vencimento (`expira_em`) vem do Mercado Pago; sem ele, conta 24 horas a partir do pedido.
- **`cadastros_rapidos`**: quem se cadastrou pelo **cadastro rápido "Receba nossas promoções"** (pop-up que abre sozinho e botão no rodapé do site). Ficam de fora quem marcou promoções no cadastro completo, em Minha conta ou na compra sem conta. Telefone, cidade e interesse são opcionais e o formulário de hoje não pede: ficam vazios até o formulário ganhar esses campos.
- O arquivo é mandado na hora quando um Pix é gerado e quando alguém faz o cadastro rápido (no máximo 1 vez por minuto), além da sincronização de 30 em 30 minutos. Precisa da migração 0025 no banco.

### Pop-up de promoções

Aparece uma vez só, 3 segundos depois que a pessoa entra no site, e não volta por 7 dias (nem a cada página). Não aparece se a pessoa já estiver no carrinho, na finalização, no pagamento ou em Minha conta.

### Onde fica cada coisa

| O quê | Onde | Como trocar |
|---|---|---|
| Perfumes e preços | `produtos.json` | Edite o arquivo (o preço é em reais, ex.: `359.0`) |
| Regras de desconto (5%, se soma com o cupom, frete) | `wrangler.toml`, seção `[vars]` | Edite e publique de novo o servidor |
| Cupons dos representantes | Cloudflare > D1 > `hera-loja` > tabela `cupons` | Pelo painel (veja a seção 5) |
| Vendas e comissões | Cloudflare > D1 > tabela `pedidos` | Baixe a planilha (veja a seção 6) |
| Chaves secretas | Cloudflare > Worker `hera-loja` > Configurações > Variáveis e segredos | Só pelo painel |

---

## 2. Mercado Pago (em modo de teste)

1. Entre em **https://www.mercadopago.com.br/developers** com a conta da Hera.
2. Clique em **Suas integrações** → **Criar aplicação**.
   - Nome: `Hera Perfumes - Site`
   - Tipo de pagamento: **Pagamentos on-line** → **Checkout Pro**
3. Dentro da aplicação, abra **Contas de teste** e crie **duas contas**: uma **Vendedor** e uma **Comprador** (país: Brasil).
   Anote o usuário e a senha de cada uma (o Mercado Pago mostra na tela).
4. Pegue o **Access Token de teste**:
   - Em **Credenciais de teste**, copie o **Access Token**. Ele começa com `TEST-` ou `APP_USR-`.
   - Se o painel pedir, use as credenciais da **conta de teste Vendedor**. O nome dos menus pode mudar um pouco; o importante é que seja a credencial **de teste**.
   - ⚠️ **Não mande essa chave por WhatsApp, e-mail ou chat** (nem para mim). Você vai colar direto no Cloudflare (seção 3, passo 6).
5. Configure o aviso de pagamento (webhook). **Faça este passo depois da seção 3**, porque você vai precisar do endereço do servidor:
   - Na aplicação, abra **Webhooks** → **Configurar notificações** → aba **Modo de teste**.
   - URL: `https://hera-loja.SEU-SUBDOMINIO.workers.dev/api/mp-webhook`
   - Eventos: marque **Pagamentos**.
   - Salve. O Mercado Pago mostra uma **Assinatura secreta**. Copie e cole no Cloudflare como `MP_WEBHOOK_SECRET` (seção 3, passo 6).

---

## 3. Cloudflare (plano gratuito)

1. Crie uma conta grátis em **https://dash.cloudflare.com/sign-up**.
2. Em **Workers e Pages**, escolha um subdomínio (ex.: `heraperfumes`). O endereço de teste vai ficar `https://hera-loja.heraperfumes.workers.dev`.
3. No seu computador é preciso ter o **Node.js** (programa gratuito que o Cloudflare usa para publicar).
4. Na pasta do projeto, rode **um de cada vez** (o Claude pode rodar para você):

   ```powershell
   npm install
   ```
   ```powershell
   npx wrangler login
   ```
   *(abre o navegador: entre na sua conta do Cloudflare e clique em **Allow**)*
   ```powershell
   npx wrangler d1 create hera-loja
   ```
   *(mostra um `database_id`: ele vai no `wrangler.toml`, no lugar de `COLE-AQUI-O-ID-DO-BANCO`)*
   ```powershell
   npm run banco:criar-tabelas
   ```
   ```powershell
   npx wrangler deploy
   ```
   No final, aparece o endereço do servidor: `https://hera-loja.....workers.dev`. Esse é o **site de teste** completo.

5. Abra `https://hera-loja.SEU-SUBDOMINIO.workers.dev/api/saude`. Deve aparecer `"ok": true`.

6. **Cole as chaves secretas (só você faz isto):**
   1. Em **https://dash.cloudflare.com**, abra **Workers e Pages** → **hera-loja**.
   2. Abra **Configurações** (*Settings*) → **Variáveis e segredos** (*Variables and Secrets*) → **Adicionar** (*Add*).
   3. Em **Tipo**, escolha **Segredo** (*Secret*). Não use "Texto", porque o segredo fica escondido até de quem tem acesso ao painel.
   4. Crie os três segredos:

      | Nome (igual, com maiúsculas) | Valor |
      |---|---|
      | `MP_ACCESS_TOKEN` | o Access Token de teste do Mercado Pago |
      | `MP_WEBHOOK_SECRET` | a "Assinatura secreta" dos webhooks (seção 2, passo 5) |
      | `RELATORIO_SENHA` | uma senha forte que você inventar, para baixar a planilha de vendas |

   5. Clique em **Implantar** (*Deploy*) para salvar.
   6. Abra de novo o endereço `/api/saude`. Os três itens devem estar como `true`.

---

## 4. Roteiro de teste (compra de mentira)

Use uma **janela anônima** do navegador (assim você não fica logada na sua conta real do Mercado Pago).

1. Abra o site de teste: `https://hera-loja.SEU-SUBDOMINIO.workers.dev`
2. No catálogo, toque em **+ Lista** em 2 perfumes. Abra a **Minha lista** e aumente a quantidade de um deles para 2.
   Confira que o **subtotal** é a soma do preço de tabela × quantidade.
3. Em **Código do representante**, digite `teste10` e toque em **Aplicar**.
   Deve aparecer *"Código aplicado: 10% de desconto."*, e o total online deve cair 10% em relação ao subtotal.
   Teste também um código errado (ex.: `ABC`): deve aparecer *"Código não encontrado ou inativo."*
4. Toque em **Pagar agora**. Vai abrir o Mercado Pago.
5. Entre com a **conta de teste Comprador** (seção 2, passo 3) e pague com um **cartão de teste**:
   - Cartão Mastercard: `5031 4332 1540 6351`, validade `11/30`, código `123`
   - CPF: `12345678909`
   - **Nome no cartão** decide o resultado:
     - `APRO`: aprovado
     - `CONT`: pendente
     - `OTHE`: recusado
6. Confira se você voltou para a página certa do site (aprovado, pendente ou recusado). No aprovado, o carrinho fica vazio.
7. Baixe a planilha: `https://hera-loja.SEU-SUBDOMINIO.workers.dev/api/relatorio.csv`
   - Usuário: qualquer um (ex.: `hera`). Senha: a sua `RELATORIO_SENHA`.
   - A venda aprovada deve aparecer com o código `TESTE10`, o representante, o valor pago e a **comissão de 5%**.
   - Para ver **todas** as tentativas (inclusive recusadas e pendentes), use `.../api/relatorio.csv?todos=1`.
8. Teste o **WhatsApp**: monte outra lista com o código e toque em **Enviar pelo WhatsApp**. A mensagem deve listar as quantidades e o código.

---

## 5. Cupons dos representantes

Começam 2 cupons de **teste**:

| Código | Representante | Desconto | Comissão |
|---|---|---|---|
| `TESTE10` | Representante Teste 1 | 10% | 5% |
| `TESTE15` | Representante Teste 2 | 15% | 8% |

Para cadastrar ou mudar um cupom: Cloudflare → **Armazenamento e bancos de dados** → **D1** → **hera-loja** → **Console**. Cole um dos comandos abaixo e clique em **Executar**.

Os comandos mais úteis:

```sql
-- novo cupom (código sempre em MAIÚSCULAS e sem espaços)
INSERT INTO cupons (codigo, representante, desconto_pct, comissao_pct, ativo)
VALUES ('MARIA10', 'Maria Souza', 10, 5, 1);

-- mudar desconto ou comissão
UPDATE cupons SET desconto_pct = 8, comissao_pct = 6 WHERE codigo = 'MARIA10';

-- desativar (o código para de funcionar, mas o histórico fica)
UPDATE cupons SET ativo = 0 WHERE codigo = 'MARIA10';

-- ver todos
SELECT * FROM cupons;

-- comissão por representante (só vendas aprovadas)
SELECT representante, COUNT(*) AS vendas, SUM(total_centavos)/100.0 AS vendido, SUM(comissao_centavos)/100.0 AS comissao
FROM pedidos WHERE status = 'aprovado' GROUP BY representante;
```

> Antes de ir para produção, desative os cupons de teste: `UPDATE cupons SET ativo = 0 WHERE codigo LIKE 'TESTE%';`

---

## 6. Regras ainda em aberto (já preparadas)

Tudo fica no `wrangler.toml`, seção `[vars]`. Depois de mudar, publique de novo com `npx wrangler deploy`.

| Decisão | Opção no arquivo | Agora (teste) |
|---|---|---|
| Os 5% valem pagando online? | `DESCONTO_BASE_NO_ONLINE = "sim"` ou `"nao"` | `sim` |
| O cupom soma com os 5%? | `COMBINAR_DESCONTOS = "maior"` (vale o maior) ou `"somar"` (5% + cupom) | `maior` |
| Valor do desconto de cada cupom | tabela `cupons` (seção 5) | 10% e 15% |
| Comissão de cada representante | tabela `cupons` (seção 5) | 5% e 8% |
| Frete no pagamento online | `FRETE_CENTAVOS` (ex.: `"2500"` = R$ 25,00) | `0` (sem frete) |
| Estoque | campo `estoque` em cada perfume do `produtos.json` (o servidor já lê, mas ainda não bloqueia) | desligado |

Como a comissão é calculada: **% do representante × valor dos perfumes já com desconto** (sem o frete).

Para tirar um perfume da venda online sem apagá-lo, coloque `"ativo": false` nele no `produtos.json`.

### Preços e cupons em tempo real (pelo Drive)

O **Pricing do Painel é a fonte da verdade** e já tem dupla confirmação lá. A cada mudança, o Painel (da Bia ou do Fernando) recria dois arquivos na pasta do Drive **"Hera › Site"** (id `1F3F2ULAdSKq5_hACuqpQ9RKV_GmWvvf3`, da conta da Bia, compartilhada com o Fernando):
- `hera-precos.json` = `{"atualizado_em": "...", "precos": {"<id do produto>": {"preco": 664.49, "preco_de": 977.9, "estoque": 3 ou null, "esgotado": true/false}}}`
- `hera-cupons.json` = o mesmo formato de antes, só mudou de lugar.

Como o site usa esses arquivos:
1. O servidor (Worker) pergunta ao Apps Script (`docs/planilha-apps-script.gs`), que procura os arquivos **pelo nome, dentro dessa pasta**, fora da lixeira. Se houver mais de um com o mesmo nome, vale o **modificado por último**. Os cupons têm reserva: se não houver nada na pasta, o Apps Script lê o `hera-cupons.json` do jeito antigo.
2. O endereço `https://hera-loja.hera-loja.workers.dev/api/precos` devolve `{atualizado_em, precos: {id: {preco, preco_de, esgotado}}}`, guardado por 60 segundos. A quantidade em estoque não sai daí. Com erro (Drive fora do ar ou arquivo ilegível), devolve `precos` vazio e tudo segue com o `produtos.json`.
3. O site (catálogo, página do produto e carrinho) busca `/api/precos` e põe o `preco` e o `preco_de` do Painel por cima do `produtos.json`. Preço zero, negativo ou ausente é ignorado. O frete embutido continua sendo somado, como antes.
4. **Esgotado** só quando `esgotado` vier `true`. Estoque zero ou vazio **não** é esgotado, porque a Hera vende sob encomenda. O site nunca mostra a quantidade em estoque.
5. **Pagamento:** o valor cobrado no Mercado Pago é calculado no servidor com os preços de `/api/precos` (reserva: `produtos.json`), nunca com o preço que vem do navegador. Se o preço mudou entre o carrinho e o pagamento, o pagamento não abre: o site atualiza o carrinho com o preço novo e avisa a cliente ("O preço mudou... toque em pagar de novo"). No clique seguinte, ela paga o preço novo.

Quando o `docs/planilha-apps-script.gs` muda, é preciso colar a versão nova no Apps Script (mantendo a linha do `SEGREDO`) e publicar em **Implantar > Gerenciar implantações > lápis > Versão: Nova versão > Implantar**. O endereço continua o mesmo.

Para testar: abra `https://hera-loja.hera-loja.workers.dev/api/precos` no navegador. Com o arquivo na pasta, aparecem os preços; sem ele, aparece `"precos":{}`.

### Tarefa diária (reserva das 5h47)

Ela grava no `produtos.json` os mesmos preços, para que o site continue certo mesmo se o Drive sair do ar. Salve o documento `site/painel` como `painel.json` e rode `python ferramentas/precos-do-painel.py painel.json`.
- O script aplica **sempre** o `preco` e o `preco_de` que vêm no `mapa`, do jeito que vieram. Ele não faz checagem própria de margem, de variação de preço, de desconto nem de "De" menor ou igual ao "Por".
- `preco_de` vazio ou ausente tira o "De" do perfume. O site só mostra o "De" riscado (e a % de desconto) quando ele é maior que o preço em destaque.
- Só fica sem preço novo o perfume com `preco` ausente, zero ou negativo, ou que esteja na lista `alertas` (que agora só traz produtos sem preço). Eles aparecem como "pulado" no resumo.
- `estoque` e `siteEsgotado` (ou `esgotado`) também vêm do Painel. Esgotado segue a mesma regra do item 4 acima: só com `true`. Marca, nome e os demais campos do `produtos.json` nunca são alterados pelo script.

Fotos pelo Painel (tarefa diária, depois dos preços): o documento `site/painel` traz o `fotoId` de cada produto.
1. `python ferramentas/fotos-do-painel.py painel.json --listar` mostra as fotos a baixar (fotoId mudou ou produto sem foto no site).
2. Baixe cada uma do artefato do Painel (`read_asset` com o fotoId) para uma pasta, com o nome `<fotoId>.jpg`.
3. `python ferramentas/fotos-do-painel.py painel.json --pasta PASTA` recorta o fundo (precisa de `pip install "rembg[cpu]"`; sem ele, recorta só o fundo liso), enquadra em até 800x900 com 4 px de margem, salva em `assets/produtos/<id do site>.webp`, põe no mapa `FOTOS` do index.html e anota o fotoId em `ferramentas/fotos-painel.json`. Foto que falhar fica a antiga e aparece no resumo.

Perfume que acabou: marque esgotado no Painel (vale no site em até 1 minuto, pelo `hera-precos.json`) ou coloque `"esgotado": true` no `produtos.json`. Estoque zero não é esgotado (venda sob encomenda). Ele continua no site, no fim do catálogo, com a etiqueta "Esgotado" e o botão "Avise-me quando chegar" (WhatsApp); o servidor recusa a compra e tira do carrinho.

### Envio automático pela SuperFrete

O "envio" de cada pedido pago (aguardando → em separação → enviado → entregue) muda sozinho com os dados da SuperFrete:
- **Aviso automático (webhook):** a SuperFrete chama `https://hera-loja.hera-loja.workers.dev/api/superfrete/webhook` na hora em que a etiqueta é paga, gerada, postada, entregue ou cancelada. O servidor confere a assinatura (`X-ME-Signature`) antes de aceitar. Para ligar, abra o `/admin` da loja e clique em **"Ligar aviso automático da SuperFrete"** (uma vez só). A chave do aviso fica guardada no banco da loja, nunca na tela nem em arquivo.
- **Conferência de 30 em 30 minutos:** a rodada completa consulta na SuperFrete até 15 pedidos pagos ainda não entregues (primeiro os conferidos há mais tempo), porque a SuperFrete não reenvia um aviso perdido.
- Etiqueta paga/gerada → **Em separação** (e o código de rastreio). Postada → **Enviado**: preenche `enviado_em`, transportadora, código e link de rastreio, se ainda estiverem vazios, e manda para a cliente o e-mail "Seu pedido foi enviado" (uma vez só por pedido, também quando marcado à mão no /admin). Entregue → **Entregue** (`entregue_em`). Etiqueta cancelada aparece no /admin.
- Nunca volta etapa e nunca passa por cima do que foi marcado à mão mais à frente. O código de rastreio digitado à mão também fica.
- O `hera-site-dados.json` leva esses campos e é reenviado logo depois de cada aviso (no máximo 1 vez por minuto). O Painel move o cartão para "Em transporte" e "Entregue" sozinho.

### Estado das conexões (aba "Conexões" do Painel)

A cada sincronização, o `hera-site-dados.json` leva `conexoes` com `mercadopago`, `superfrete`, `bling`, `email`, `drive` e `analytics`. Cada um tem `{ok, detalhe, verificado_em, como}`. Cada serviço recebe só uma leitura leve (nada é criado), e o resultado vale por 5 minutos. Com erro, vem `ok: false`, o motivo em português simples e, em `como`, o que fazer. Nunca vai chave, token ou dado de cliente.
- **bling:** diz se a emissão automática de nota está ligada e a validade do certificado A1. O Bling não informa essa validade pela API, então ela vem de `BLING_CERTIFICADO_VALIDADE` no `wrangler.toml` (formato AAAA-MM-DD). O aviso aparece a partir de 30 dias antes de vencer.
- **drive:** diz se o `hera-precos.json` e o `hera-cupons.json` da pasta Hera › Site foram lidos e a data de cada arquivo. A data do `hera-cupons.json` só aparece depois que a versão nova do `docs/planilha-apps-script.gs` for publicada no Apps Script.

---

## 7. Para ir para produção (só com a sua aprovação)

Ainda **não** faça isto. É o roteiro para quando os testes estiverem ok:

1. No Mercado Pago, pegue o **Access Token de produção** da conta real da Hera e troque o segredo `MP_ACCESS_TOKEN` no Cloudflare.
2. Configure o webhook na aba **Modo produtivo** e troque o segredo `MP_WEBHOOK_SECRET`.
3. No `wrangler.toml`:
   `MODO = "producao"`, `SITE_URL = "https://heraevodiaperfumes.com.br"`, `PRODUTOS_URL = "https://heraevodiaperfumes.com.br/produtos.json"`. Depois publique com `npx wrangler deploy`.
4. No `index.html`, preencha `var API_LOJA = 'https://hera-loja.SEU-SUBDOMINIO.workers.dev';`.
   **Enquanto essa linha estiver vazia, o site oficial não mostra o botão "Pagar agora"**: continua só com o WhatsApp.
5. Desative os cupons de teste e cadastre os reais.
6. Aprove o Pull Request no GitHub (é isso que publica o site).
7. Faça uma compra real de valor baixo e confira na planilha.

### Publicar a compra sem conta (uma vez só)

1. Criar as colunas novas no banco da loja: `npx wrangler d1 migrations apply hera-loja --remote` (aplica a `0023_compra_visitante.sql`).
2. Publicar o servidor: `npx wrangler deploy`.
3. Levar o `index.html` para a `main` (o GitHub Pages publica o site e a Action refaz o `/arquetipos` sozinha).
4. Teste final: uma compra real de valor baixo **sem estar logada** (janela anônima), paga com Pix. Conferir o pedido no Mercado Pago, no Bling e o e-mail de confirmação.
