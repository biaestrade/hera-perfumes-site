-- Envio automático pela SuperFrete (webhook + conferência de 30 em 30 minutos)
-- envio_email_em: quando saiu o e-mail "Seu pedido foi enviado" (uma vez só por pedido)
ALTER TABLE pedidos ADD COLUMN envio_email_em TEXT;
-- superfrete_conferido_em: última consulta do status na SuperFrete (a rodada confere primeiro os mais antigos)
ALTER TABLE pedidos ADD COLUMN superfrete_conferido_em TEXT;
-- pedidos que já estavam Enviado/Entregue antes disso: o e-mail de envio já saiu (pelo /admin ou pela rodada)
UPDATE pedidos SET envio_email_em = COALESCE(enviado_em, atualizado_em, criado_em)
  WHERE status_envio IN ('enviado', 'entregue') AND COALESCE(email_cliente, '') <> '';
-- ajustes internos do servidor (ex.: o aviso automático da SuperFrete; o segredo dele nunca aparece na tela)
CREATE TABLE IF NOT EXISTS ajustes (nome TEXT PRIMARY KEY, valor TEXT, em TEXT);
