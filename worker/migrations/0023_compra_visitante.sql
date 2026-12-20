-- Compra sem conta (visitante): o pedido guarda os dados de entrega no campo "entrega", como os outros.
ALTER TABLE pedidos ADD COLUMN visitante INTEGER NOT NULL DEFAULT 0;      -- 1 = comprou sem conta
ALTER TABLE pedidos ADD COLUMN visitante_token_hash TEXT;                  -- prova de que é quem fez o pedido (convite "Crie uma senha")
-- link de confirmação de e-mail criado pelo convite pós-compra: ao confirmar, os dados do pedido preenchem a conta
ALTER TABLE login_links ADD COLUMN pedido_visitante TEXT;
-- limite de tentativas de pedido sem conta (por IP e por CPF)
CREATE TABLE IF NOT EXISTS tentativas_visitante (
  chave TEXT NOT NULL,   -- 'ip:<endereço>' ou 'cpf:<hash>'
  em    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tentativas_visitante ON tentativas_visitante (chave, em);
