-- Aviso interno "Nova venda no site": sai uma vez só por pedido
ALTER TABLE pedidos ADD COLUMN aviso_venda_em TEXT;    -- quando o aviso foi disparado (trava contra aviso repetido do Mercado Pago)
ALTER TABLE pedidos ADD COLUMN aviso_venda_erro TEXT;  -- se o envio falhou, o motivo (a venda segue normal)
