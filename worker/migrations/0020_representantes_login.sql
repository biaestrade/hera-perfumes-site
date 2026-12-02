-- Login dado pela Hera (pelo Painel) e 1º acesso do representante (CPF, e-mail, WhatsApp e senha nova).
ALTER TABLE representantes ADD COLUMN login TEXT;                              -- usuário dado pela Hera (minúsculas)
CREATE UNIQUE INDEX IF NOT EXISTS representantes_login ON representantes (login);
ALTER TABLE representantes ADD COLUMN cpf TEXT;                                -- só números, cadastrado pelo representante
ALTER TABLE representantes ADD COLUMN precisa_cadastro INTEGER NOT NULL DEFAULT 0;  -- 1 = no próximo acesso tem que cadastrar e trocar a senha
ALTER TABLE representantes ADD COLUMN cadastro_em TEXT;                        -- quando completou o 1º acesso
ALTER TABLE representantes ADD COLUMN senha_inicial_marca TEXT;                -- marca da última senha inicial aplicada
