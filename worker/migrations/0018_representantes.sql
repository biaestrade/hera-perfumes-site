-- Área do Representante (heraevodiaperfumes.com.br/representante). Cadastro só pela Hera, no /admin.
-- Nada de nomes, e-mails ou códigos reais aqui: este repositório é público.

CREATE TABLE IF NOT EXISTS representantes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  nome          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,      -- sempre em minúsculas
  telefone      TEXT,                      -- WhatsApp, só números
  comissao_pct  REAL NOT NULL DEFAULT 0,   -- % de comissão sobre os produtos (já com desconto, sem frete)
  ativo         INTEGER NOT NULL DEFAULT 1,
  senha_hash    TEXT,                      -- PBKDF2 com sal; vazio até o primeiro acesso
  criado_em     TEXT NOT NULL,
  atualizado_em TEXT,
  ultimo_acesso TEXT
);

-- Códigos promocionais ligados a cada representante (um código pertence a um representante só)
CREATE TABLE IF NOT EXISTS representante_cupons (
  codigo           TEXT PRIMARY KEY,       -- o mesmo código da tabela cupons (MAIÚSCULAS)
  representante_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS representante_cupons_rep ON representante_cupons (representante_id);

-- Links de primeiro acesso (48 horas) e de "esqueci minha senha" (1 hora). Só o hash do link fica guardado.
CREATE TABLE IF NOT EXISTS rep_links (
  hash             TEXT PRIMARY KEY,
  representante_id INTEGER NOT NULL,
  tipo             TEXT NOT NULL,          -- primeiro_acesso, senha
  criado_em        TEXT NOT NULL,
  expira_em        TEXT NOT NULL,
  usado_em         TEXT
);
CREATE INDEX IF NOT EXISTS rep_links_rep ON rep_links (representante_id, criado_em);

-- Sessões do representante (separadas das sessões de cliente)
CREATE TABLE IF NOT EXISTS rep_sessoes (
  hash             TEXT PRIMARY KEY,
  representante_id INTEGER NOT NULL,
  criado_em        TEXT NOT NULL,
  expira_em        TEXT NOT NULL
);

-- Senhas erradas (bloqueio depois de várias tentativas)
CREATE TABLE IF NOT EXISTS rep_tentativas (
  email TEXT NOT NULL,
  em    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rep_tentativas_email ON rep_tentativas (email, em);

-- Comissão de um mês marcada como paga pela Hera
CREATE TABLE IF NOT EXISTS comissoes_pagas (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  representante_id INTEGER NOT NULL,
  mes              TEXT NOT NULL,          -- AAAA-MM (mês das vendas)
  valor_centavos   INTEGER NOT NULL,
  pago_em          TEXT NOT NULL,          -- AAAA-MM-DD
  criado_em        TEXT NOT NULL,
  UNIQUE (representante_id, mes)
);
