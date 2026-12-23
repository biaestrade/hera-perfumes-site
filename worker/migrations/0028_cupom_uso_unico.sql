-- Cupom de uso único: true quando o Painel marca "uso único" / "uma vez" / "1 uso" nas condições.
-- Só pode ser usado uma vez por cliente (por e-mail, CPF ou telefone), contando só pedidos pagos.
ALTER TABLE cupons ADD COLUMN uso_unico INTEGER NOT NULL DEFAULT 0;
