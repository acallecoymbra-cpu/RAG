# ADR 0009 — Recuperación híbrida con IDs canónicos, RRF, degradación y contexto con nonce

- **Estado:** aceptado
- **Fecha:** 2026-11-29
- **Etapa:** 6
- **Decisores:** responsable del proyecto, agente de desarrollo

## Contexto

La etapa 6 recupera el contexto de una user story combinando búsqueda léxica, semántica y por ID.
Las fuerzas en juego son estas:

- Los IDs de QA (TC-45, «Bug #231») no se recuperan bien con `tsvector` ni con vectores. Además,
  «#231» y «BUG-231» deben ser el mismo ID.
- `plainto_tsquery` une con AND: una story completa casi nunca coincide entera.
- HNSW filtra después de recorrer el grafo. Un proyecto minoritario recibe menos candidatos de los
  pedidos (`ef_search` = 40 por defecto).
- Los proveedores fallan: el embedder o el reranker pueden caer, y la búsqueda no debe caer con ellos.
- El contenido recuperado es no confiable (CLAUDE.md §2.6) y puede intentar cerrar el bloque de
  datos e inyectar instrucciones.

## Decisión

1. **`ids.patterns` es la única definición de ID.** Cada patrón admite una forma canónica opcional;
   en demo-bank, `#(\d+)` → `BUG-$1`.
   - Los mismos patrones protegen los IDs del enmascarado de PII, alimentan la columna
     `chunks.ref_ids` (`text[]` con índice GIN, migración 0003) y extraen los IDs de la consulta.
   - `pii.protectedPatterns` queda para montos, fechas y versiones. Con los valores por defecto, el
     enmascarador recibe la misma lista que antes, así que no cambia la versión de PII.
2. **Versión del pipeline por documento** (`documents.pipeline_version`). Es un hash del código de
   chunking, de la contextualización (si el tipo la usa) y de la extracción de IDs, más la
   configuración que afecta al tipo (`ids.patterns` y `chunking.<tipo>`). Si cambia, la ingesta
   incremental reprocesa el documento aunque su contenido no haya cambiado.
3. **Consulta léxica:** se tokeniza igual que `tsv` (minúsculas, sin tildes) y se quitan las
   stopwords en español e inglés, más las muletillas de la plantilla de story. La lista está
   versionada en `core/domain/lexical.ts` (`stop-v1`). Los términos se unen con OR como lexemas
   citados (`quote_literal`) y se ordena con `ts_rank_cd`.
4. **Vía vectorial:** cada consulta fija `hnsw.ef_search = clamp(topK, 40, 1000)` e
   `hnsw.iterative_scan = strict_order` con `set_config(..., true)`, que equivale a `SET LOCAL`.
5. **Fusión:**
   - Las tres vías van en paralelo y se fusionan con RRF (k = 60). Todos los empates se resuelven
     por `chunkId`, sin `localeCompare`.
   - Los fragmentos del documento cuyo ID se pidió van primero, también después del rerank.
   - Después del rerank se aplican la deduplicación por documento, el presupuesto por tipo y el
     límite de tokens.
   - **Presupuesto por tipo `{ min, max }`** (ajuste del 2026-11-30). Un número suelto equivale a
     `{ max }`, por compatibilidad. Funciona en dos fases y el resultado conserva el orden del
     ranking:
     1. Recorriendo el ranking se reservan hasta `min` fragmentos de cada tipo con candidatos. Si un
        tipo no tiene suficientes, sus plazas pasan a la fase siguiente.
     2. Se completa `topK` con los mejores restantes sin superar ningún `max`.
   - El esquema exige `min ≤ max` y que la suma de los `min` no supere `topK`.
   - **demo-bank** usa `business_rule { min: 2 }`, `bug { min: 2, max: 4 }` y
     `test_case { min: 2, max: 4 }`, **por diseño**. El contexto de una story debe traer los tres
     tipos de evidencia que necesita quien diseña o revisa pruebas:
     - la regla de negocio que se valida;
     - los bugs conocidos de esa funcionalidad;
     - los casos de prueba que ya existen.

     Sin cuota, un tipo numeroso (stories, especificaciones de API) puede desplazar a otro tipo
     igual de necesario por unas centésimas de puntuación RRF. El tope de **4** evita que bugs o
     casos acaparen el contexto. La suma de los mínimos (**6**) deja **4** plazas de **10** al
     ranking libre.
6. **Degradación:**
   - Si falla una vía, la expansión o el reranker, se devuelve lo demás. El fallo se registra en
     `degraded` y en el log, y el contexto dice «Búsqueda PARCIAL».
   - Solo si fallan todas las vías se lanza `RETRIEVAL_FAILED`.
7. **Contexto:**
   - Cada fragmento va entre `<<<DATOS_NO_CONFIABLES nonce=… n=…>>>` y su cierre.
   - El nonce son 96 bits aleatorios **por respuesta**.
   - Además, toda secuencia `<<<` o `>>>` del contenido se neutraliza (`‹<<`, `>>›`), así que un
     texto no puede fabricar un delimitador ni conociendo el nonce.
8. **Reranker:**
   - Puerto `Reranker`, desactivado por defecto (equivale a `NoopReranker`).
   - Adaptadores Voyage (`rerank-2.5`, multilingüe documentado) y TEI local (`/rerank`, en lotes de
     32), en `@qakb/embeddings`, que ya tiene el cliente HTTP con timeout, reintentos y
     concurrencia.
9. **Embedder real en las pruebas:** Ollama `0.40.17` + `bge-m3` (1024 dimensiones) en `test:live`.
   Hay un workflow manual, semanal y en los PR que tocan recuperación, embeddings o almacén, con el
   modelo en caché.

## Alternativas consideradas

| Alternativa                             | Pros              | Contras                                      | Por qué no                                     |
| --------------------------------------- | ----------------- | -------------------------------------------- | ---------------------------------------------- |
| Buscar IDs con `tsvector`               | Sin columna nueva | `simple` parte «TC-45» en «tc» y «45»; ruido | Coincidencia exacta y canónica imposible       |
| Equivalencia general `#N` ↔ `PREFIJO-N` | Sin configurar    | Depende del proyecto (bug, ticket, PR…)      | Se declara por proyecto con `canonical`        |
| Delimitador fijo                        | Simple            | El contenido puede cerrarlo                  | Inyección trivial                              |
| Solo escapar, sin nonce                 | Determinista      | Un fallo del escape rompe la garantía        | Se combinan los dos (defensa en profundidad)   |
| `rerank-3` de Voyage                    | Más reciente      | Soporte de español no documentado            | Se puede configurar; por defecto, `rerank-2.5` |
| `relaxed_order` en el escaneo iterativo | Mejor recall      | Resultados ligeramente desordenados          | Se prefiere un orden exacto y determinista     |

## Consecuencias

- **Positivas:** las consultas por ID son exactas y priorizadas; una story larga recupera
  candidatos léxicos; un proyecto pequeño en un índice compartido recibe todos sus candidatos; la
  búsqueda sobrevive a la caída del embedder o del reranker; el contexto no se puede falsificar.
- **Negativas / deuda aceptada:**
  - Cambiar `ids.patterns` (o subir de versión el chunking) reprocesa y vuelve a embeber los
    documentos afectados, lo que tiene coste con Voyage.
  - La primera ingesta tras la migración 0003 reprocesa todo (`pipeline_version` vacía).
  - El test en vivo no corre en el CI principal.
- **Riesgos y cómo se mitigan:**
  - Un patrón de ID demasiado amplio llena `ref_ids` de ruido. Se mitiga con la validación de
    grupos y de ReDoS y con el test del mini golden set.
  - Si una consulta pide más de 1000 candidatos, `ef_search` queda topado en 1000 y el escaneo
    iterativo cubre el resto.

## Versiones verificadas

| Componente      | Versión          | Fuente                                           | Fecha de verificación |
| --------------- | ---------------- | ------------------------------------------------ | --------------------- |
| pgvector        | 0.8.7            | README y `src/hnsw.c` (ef_search 1..1000)        | 2026-11-29            |
| Voyage rerank   | `rerank-2.5`     | docs.voyageai.com/docs/reranker                  | 2026-11-29            |
| TEI (CPU)       | `cpu-1.9.4`      | github.com/huggingface/text-embeddings-inference | 2026-11-29            |
| Ollama          | 0.40.17          | github.com/ollama/ollama/releases                | 2026-11-29            |
| bge-m3 (Ollama) | 1,2 GB, 1024 dim | ollama.com/library/bge-m3                        | 2026-11-29            |
| actions/cache   | v6.1.0           | github.com/actions/cache/releases                | 2026-11-29            |

## Cómo se verifica

- Unitarios: `packages/retrieval/src/retrieval.test.ts` (RRF, determinismo, presupuesto con
  relleno, deduplicación, límite de tokens, formateador frente a un intento de inyección,
  degradación); `packages/core/src/domain/{ref-ids,lexical}.test.ts`;
  `packages/ingest/src/index-project.test.ts` (pipelineVersion).
- Integración (Postgres real): `packages/store/src/pgvector-store.int.test.ts` (HNSW con un
  proyecto del 5 % y su control, GIN de `ref_ids`, consulta léxica de una story) y
  `apps/cli/src/search.int.test.ts` (mini golden set, aislamiento, deprecated, embedder caído).
- En vivo: `apps/cli/src/search.live.test.ts` (runbook `docs/runbooks/embedder-local.md`).
