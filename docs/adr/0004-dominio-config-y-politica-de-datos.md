# ADR 0004 — Modelo de dominio, project.yaml, perfiles y política de datos

- **Estado:** aceptado
- **Fecha:** 2026-11-27
- **Etapa:** 2
- **Decisores:** responsable del proyecto (aprobó el plan de la etapa 2 y la decisión sobre fuentes `real`) + agente

## Contexto

La etapa 2 fija los contratos de los que dependen todas las etapas siguientes: los tipos de dominio, los puertos y la configuración por proyecto. Además, el responsable pidió:

1. un JSON Schema de `project.yaml` generado con la utilidad oficial de zod 4;
2. un embedder por defecto Voyage `voyage-4` con dimensiones validadas contra la documentación oficial;
3. un campo que declare qué fuentes pueden enviarse a APIs externas, con el perfil `prod` endurecido.

## Decisiones

### 1. zod 4 como fuente de verdad, con mensajes en español

- Los tipos se derivan de los esquemas (`z.output`). Se usa `import * as z from 'zod'` en todo el núcleo.
- `parseOrThrow` valida con el locale oficial `z.locales.es()` **por llamada** (`safeParse(data, { error })`), sin configurar zod globalmente. Los mensajes propios de un esquema tienen prioridad.
- Las rutas se formatean como `sources[2].pii.enabled`. Los mensajes nunca incluyen el valor recibido.

### 2. Dos capas de validación de `project.yaml`

1. **`ProjectConfigSchema`**: forma y valores por defecto, objetos estrictos (un campo desconocido es un error).
2. **`checkProjectRules(config, profile)`**: reglas entre campos y por perfil, con ruta exacta.

Las reglas de la segunda capa no se pueden expresar en JSON Schema; mantenerlas fuera del esquema permite exportar este sin pérdidas.

### 3. JSON Schema generado y versionado

- `pnpm schema:generate` usa `z.toJSONSchema(ProjectConfigSchema, { io: 'input', target: 'draft-2020-12' })` y escribe `projects/_schema/project.schema.json`.
- `io: 'input'` describe lo que una persona escribe: los campos con valor por defecto son opcionales.
- El archivo está en `.prettierignore` porque es generado. `project.test.ts` falla si difiere del generado.
- `_template` y `demo-bank` lo enlazan con `# yaml-language-server: $schema=../_schema/project.schema.json`.

### 4. Embedder por defecto y catálogo verificado

- Por defecto: `provider: voyage`, `model: voyage-4`, `dimensions: 1024`. Alternativas: `local` (TEI/Ollama, dimensiones libres), `openai` y `fake` (prohibido en `prod`).
- `KNOWN_EMBEDDING_MODELS` recoge los límites verificados (tabla de abajo). Voyage solo acepta las dimensiones del catálogo.
- **pgvector:** el índice HNSW sobre `vector` admite como máximo **2000** dimensiones; `halfvec`, hasta 4000. Se rechaza cualquier embedder con más de 2000 dimensiones (incluido Voyage 2048) hasta que la etapa 5 decida si usa `halfvec`.

### 5. Política de datos hacia proveedores externos

- Cada fuente declara `classification: synthetic | real` (obligatorio, sin valor por defecto).
- `dataPolicy.externalProviders.allowedSources` lista las fuentes cuyo contenido puede enviarse a APIs externas. Son externos el embedder `voyage` u `openai`, el LLM `anthropic` y el reranker `voyage`.
- Reglas, en **todos** los perfiles (decisión del responsable, 2026-11-27):
  - una fuente `real` nunca puede estar en `allowedSources`;
  - con un proveedor externo, toda fuente habilitada debe estar en `allowedSources`;
  - `allowedSources` solo puede referenciar fuentes existentes.
- Reglas adicionales en `prod`: PII obligatoria en todas las fuentes, ninguna fuente sin enmascarar hacia proveedores externos y ningún fake.

### 6. Cargador

`loadProjectConfig` sigue estos pasos:

1. valida el ID como slug, lo que impide rutas como `../x`;
2. lee el YAML con `yaml` 2.9.1; un error de sintaxis indica línea y columna;
3. interpola `${VAR}`, y `$${VAR}` produce el literal;
4. valida, comprueba que `id` coincide con la carpeta y aplica las reglas del perfil;
5. devuelve la configuración congelada en profundidad.

Los secretos nunca van en el YAML: solo el **nombre** de la variable que los contiene (campos `*Env`).

### 7. Puertos y fakes

- Los puertos viven en `packages/core/src/ports/` y los fakes deterministas se publican en la subruta `@qakb/core/testing`.
- `FakeEmbedder` genera los vectores con un PRNG mulberry32 sembrado con `sha256(modelId, inputType, texto)` y los normaliza (norma L2 = 1).
- Las escrituras en trackers y CI (`createDraft`, `requestRun`) solo devuelven borradores `pending_approval`.

## Alternativas consideradas

| Alternativa                                         | Por qué no                                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Reglas de perfil dentro del esquema (`superRefine`) | Habría que generar un esquema por perfil; las reglas no son exportables a JSON Schema                                         |
| `io: 'output'` en el JSON Schema                    | Marcaría como obligatorios los campos con valor por defecto y el editor exigiría escribirlos                                  |
| `z.config(z.locales.es())` global                   | Cambia el comportamiento de zod para cualquier consumidor del proceso                                                         |
| Admitir 2048 dimensiones con `vector`               | pgvector no puede indexarlas con HNSW; la búsqueda sería secuencial                                                           |
| Lista de fuentes prohibidas en vez de permitidas    | Una fuente nueva quedaría permitida por omisión; con la lista de permitidas, olvidarla falla al arrancar (seguro por defecto) |

## Consecuencias

- **Positivas:** contratos estables para las etapas 3 a 11; errores de configuración legibles con su ruta; autocompletado en el editor; imposibilidad de enviar datos reales a Voyage, OpenAI o Anthropic por configuración.
- **Negativas / deuda aceptada:**
  - las reglas entre campos no aparecen en el editor, solo en `qakb doctor --project <id>`;
  - el catálogo de OpenAI **no** está verificado (ver abajo);
  - el modelo de rerank no tiene valor por defecto hasta la etapa 6.
- **Riesgos:** si Voyage cambia sus límites, el catálogo queda desactualizado. Se mitiga con la fuente y la fecha registradas aquí, y los tests `live` de la etapa 5 lo comprobarán contra la API.

## Versiones verificadas

| Componente                                           | Valor                                                                                                                                                                                                                            | Fuente                                                                         | Fecha      |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------- |
| Voyage `voyage-4`, `voyage-4-lite`, `voyage-4-large` | `output_dimension`: 256, 512, 1024 (por defecto) o 2048; contexto: 32,000 tokens por texto; 1,000 textos por petición; tokens por petición: 320K (`voyage-4`), 1M (`-lite`), 120K (`-large`); `input_type`: `query` o `document` | docs.voyageai.com/docs/embeddings y docs.voyageai.com/reference/embeddings-api | 2026-11-27 |
| pgvector                                             | HNSW: `vector` hasta 2000 dimensiones, `halfvec` hasta 4000                                                                                                                                                                      | github.com/pgvector/pgvector (README)                                          | 2026-11-27 |
| zod                                                  | 4.6.7: `z.toJSONSchema` (draft 2020-12 por defecto, `io: 'input'`), `z.locales.es()`                                                                                                                                             | zod.dev/json-schema; comprobado ejecutándolo                                   | 2026-11-27 |
| yaml                                                 | 2.9.1                                                                                                                                                                                                                            | registro npm                                                                   | 2026-11-27 |
| OpenAI embeddings                                    | **No verificado.** Solo se exige un entero positivo como máximo de 2000. Se verificará al implementar el adaptador.                                                                                                              | —                                                                              | —          |
| Modelo de rerank de Voyage                           | **No verificado.** Sin valor por defecto; lo fijará el adaptador de la etapa 6 tras consultar la documentación.                                                                                                                  | —                                                                              | —          |

## Cómo se verifica

- `packages/core/src/config/project.test.ts`:
  - `demo-bank` y `_template` son válidos en `dev`, `ci` y `prod`;
  - valores por defecto, rutas exactas y reglas de la política de datos;
  - dimensiones, interpolación y errores de YAML;
  - JSON Schema al día.
- `packages/core/src/architecture.test.ts`: el núcleo no depende de SDKs.
- `pnpm build && pnpm qakb doctor --project demo-bank`.
