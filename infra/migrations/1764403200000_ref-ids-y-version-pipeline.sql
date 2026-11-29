-- Up Migration
-- Etapa 6 (ADR 0009): búsqueda exacta por ID sin tsvector y versión del pipeline por documento.

-- IDs de QA que referencia cada fragmento, en forma canónica (ids.patterns del proyecto): el
-- externalId de su documento y los que menciona su texto o los metadatos del documento.
-- La consulta usa `ref_ids && $ids` (solapamiento de arrays), que el índice GIN resuelve.
ALTER TABLE chunks ADD COLUMN ref_ids text[] NOT NULL DEFAULT '{}';
CREATE INDEX chunks_ref_ids ON chunks USING gin (ref_ids);

-- Versión del pipeline con la que se generaron los chunks del documento: código del chunking, de la
-- extracción de IDs y hash de la configuración del proyecto que les afecta. Si cambia, la ingesta
-- incremental reprocesa el documento aunque su contenido no haya cambiado. Las filas existentes
-- quedan con '' y se reprocesan en la siguiente ingesta (así se rellenan sus ref_ids).
ALTER TABLE documents ADD COLUMN pipeline_version text NOT NULL DEFAULT '';

-- Down Migration
ALTER TABLE documents DROP COLUMN IF EXISTS pipeline_version;
DROP INDEX IF EXISTS chunks_ref_ids;
ALTER TABLE chunks DROP COLUMN IF EXISTS ref_ids;
