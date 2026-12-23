-- Mídias (fotos, vídeos, PDFs) que a Hera sobe no /admin/midias para a Área do Representante.
-- O arquivo fica no R2 (bucket hera-midias, privado); aqui fica só a ficha.
CREATE TABLE IF NOT EXISTS midias (
  id               TEXT PRIMARY KEY,           -- 32 letras/números ao acaso (também é o nome no R2)
  titulo           TEXT NOT NULL,
  arquivo          TEXT NOT NULL,              -- nome usado ao baixar
  tipo             TEXT NOT NULL,              -- ex.: image/jpeg, video/mp4
  tamanho          INTEGER NOT NULL,           -- bytes
  representante_id INTEGER,                    -- vazio = todos os representantes
  miniatura        INTEGER NOT NULL DEFAULT 0, -- 1 = tem miniatura no R2
  envio_id         TEXT,                       -- envio em partes ainda em andamento; vazio = pronto
  criado_em        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_midias_rep ON midias (representante_id, criado_em);
