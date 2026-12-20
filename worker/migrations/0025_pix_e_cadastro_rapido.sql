-- Vencimento do Pix gerado (vem do Mercado Pago no aviso de pagamento pendente), para a lista "pix_aguardando" do Painel
ALTER TABLE pedidos ADD COLUMN pix_expira_em TEXT;
-- Cadastro rápido ("Receba nossas promoções"): campos opcionais além de nome e e-mail
ALTER TABLE newsletter ADD COLUMN telefone TEXT;   -- só números
ALTER TABLE newsletter ADD COLUMN cidade TEXT;
ALTER TABLE newsletter ADD COLUMN interesse TEXT;  -- perfume ou observação
