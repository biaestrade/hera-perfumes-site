-- Representantes controlados pelo Painel da Hera (hera-representantes.json / hera-cupons.json).
-- O e-mail passa a ser opcional: o representante pode existir (comissão e vendas contando) antes de o Painel
-- mandar o e-mail; o acesso à Área do Representante só é liberado quando houver e-mail.
CREATE TABLE representantes_novo (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  nome               TEXT NOT NULL,
  email              TEXT UNIQUE,              -- minúsculas; vazio = ainda sem acesso
  telefone           TEXT,
  comissao_pct       REAL NOT NULL DEFAULT 0,
  ativo              INTEGER NOT NULL DEFAULT 1,
  senha_hash         TEXT,
  criado_em          TEXT NOT NULL,
  atualizado_em      TEXT,
  ultimo_acesso      TEXT,
  origem             TEXT,                     -- 'painel' = controlado pelo Painel; vazio = cadastrado no /admin
  painel_id          TEXT UNIQUE,              -- identificador do representante no Painel
  convite_enviado_em TEXT                      -- último e-mail de primeiro acesso enviado
);
INSERT INTO representantes_novo (id, nome, email, telefone, comissao_pct, ativo, senha_hash, criado_em, atualizado_em, ultimo_acesso)
  SELECT id, nome, email, telefone, comissao_pct, ativo, senha_hash, criado_em, atualizado_em, ultimo_acesso FROM representantes;
DROP TABLE representantes;
ALTER TABLE representantes_novo RENAME TO representantes;

-- Pagamento de comissão que veio do Painel (o Painel é a fonte; o site regrava a lista a cada sincronização)
ALTER TABLE comissoes_pagas ADD COLUMN origem TEXT;
