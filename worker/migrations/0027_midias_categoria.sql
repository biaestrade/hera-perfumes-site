-- Tags de cada mídia (ex.: posts, stories, institucional, campanha), separadas por vírgula.
-- Livre: a Hera digita o que quiser. Os representantes clicam numa tag para ver só as daquele tipo.
ALTER TABLE midias ADD COLUMN tags TEXT NOT NULL DEFAULT '';
