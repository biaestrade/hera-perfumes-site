-- Cupom de uso único NO TOTAL (uma vez só, para qualquer pessoa) e cupom usado no
-- e-mail de carrinho abandonado. Os dois vêm marcados no hera-cupons.json do Painel.
ALTER TABLE cupons ADD COLUMN uso_unico_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cupons ADD COLUMN carrinho_abandonado INTEGER NOT NULL DEFAULT 0;
-- reserva temporária do cupom de uso único no total, para duas pessoas não pagarem ao
-- mesmo tempo: criarPagamento reserva o código para o pedido; a reserva é liberada se o
-- pagamento for recusado, se outro pedido já tiver pago com esse código, ou sozinha depois
-- de um tempo (pedido abandonado sem nem tentar pagar).
ALTER TABLE cupons ADD COLUMN reservado_pedido TEXT;
ALTER TABLE cupons ADD COLUMN reservado_em TEXT;

-- Lembrete de carrinho abandonado também para quem chegou no checkout (pedido status "criado",
-- sem pagamento) mas não tem carrinho salvo — um e-mail por pedido.
CREATE TABLE IF NOT EXISTS lembretes_checkout (
  pedido      TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  enviado_em  TEXT NOT NULL,
  token_hash  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lembretes_checkout_token ON lembretes_checkout (token_hash);

-- Se o lembrete levou cupom (e qual), para o Painel mostrar em "lembretes_carrinho"
ALTER TABLE lembretes ADD COLUMN cupom_enviado TEXT;
ALTER TABLE lembretes_checkout ADD COLUMN cupom_enviado TEXT;
