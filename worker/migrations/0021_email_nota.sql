-- E-mail da Hera com a nota fiscal autorizada: sai uma vez só por pedido
ALTER TABLE pedidos ADD COLUMN nfe_email_em TEXT;
