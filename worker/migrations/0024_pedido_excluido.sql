-- "Excluir pedido" no /admin: o pedido some das listas, mas não é apagado.
-- Se o Mercado Pago avisar um pagamento aprovado depois, o pedido volta sozinho (o webhook limpa excluido_em).
ALTER TABLE pedidos ADD COLUMN excluido_em TEXT;
