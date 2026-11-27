-- Up Migration
-- Esquema del índice (ADR 0007). Un solo conjunto de tablas para todos los proyectos: cada fila
-- lleva project_id y todas las consultas filtran por él.

-- unaccent() no es IMMUTABLE y una columna generada exige funciones inmutables. Este envoltorio con
-- el diccionario explícito sí lo es (patrón habitual con la extensión unaccent).
CREATE OR REPLACE FUNCTION qakb_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

-- Modelo y dimensión con los que se indexó cada proyecto: no se mezclan modelos.
CREATE TABLE project_index_meta (
  project_id      text PRIMARY KEY,
  embedding_model text NOT NULL,
  dimensions      integer NOT NULL CHECK (dimensions BETWEEN 1 AND 2000),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  project_id     text NOT NULL,
  id             text NOT NULL,
  source_type    text NOT NULL,
  external_id    text NOT NULL,
  classification text NOT NULL CHECK (classification IN ('synthetic', 'real')),
  title          text NOT NULL,
  content_hash   char(64) NOT NULL,
  metadata       jsonb NOT NULL DEFAULT '{}'::jsonb,
  uri            text,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  indexed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id)
);
CREATE INDEX documents_project_type_status ON documents (project_id, source_type, status);

-- embedding es `vector` SIN dimensión fija: cada proyecto usa la suya y el índice HNSW se crea por
-- dimensión como índice parcial de expresión (patrón documentado por pgvector). dims debe coincidir
-- con la dimensión real del vector.
CREATE TABLE chunks (
  project_id      text NOT NULL,
  id              text NOT NULL,
  document_id     text NOT NULL,
  idx             integer NOT NULL CHECK (idx >= 0),
  source_type     text NOT NULL,
  text            text NOT NULL,
  context         text,
  content_hash    char(64) NOT NULL,
  token_count     integer,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding       vector NOT NULL,
  dims            integer NOT NULL,
  embedding_model text NOT NULL,
  tsv             tsvector GENERATED ALWAYS AS (
                    to_tsvector('simple', qakb_unaccent(coalesce(context, '') || ' ' || text))
                  ) STORED,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, document_id) REFERENCES documents (project_id, id) ON DELETE CASCADE,
  CHECK (vector_dims(embedding) = dims)
);
CREATE INDEX chunks_document ON chunks (project_id, document_id);
CREATE INDEX chunks_project_type ON chunks (project_id, source_type);
CREATE INDEX chunks_tsv ON chunks USING gin (tsv);

CREATE TABLE index_runs (
  id              uuid PRIMARY KEY,
  project_id      text NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  status          text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  embedding_model text NOT NULL,
  reindex         boolean NOT NULL DEFAULT false,
  counters        jsonb NOT NULL DEFAULT '{}'::jsonb,
  errors          jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX index_runs_project_started ON index_runs (project_id, started_at DESC);
CREATE INDEX index_runs_status ON index_runs (status);

-- Down Migration
DROP TABLE IF EXISTS index_runs;
DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS documents;
DROP TABLE IF EXISTS project_index_meta;
DROP FUNCTION IF EXISTS qakb_unaccent(text);
