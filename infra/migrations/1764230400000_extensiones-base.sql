-- Up Migration
-- vector: tipos y operadores de pgvector (búsqueda vectorial).
-- unaccent: normalización de acentos para la búsqueda léxica (config simple + unaccent, CLAUDE.md §3).
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Down Migration
DROP EXTENSION IF EXISTS unaccent;
DROP EXTENSION IF EXISTS vector;
