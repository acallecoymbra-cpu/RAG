# QA Knowledge Agent

Plataforma multiproyecto que indexa el conocimiento de un equipo de QA (user stories, test cases, bugs, reglas de negocio, specs de API y tests), lo recupera con búsqueda híbrida y lo expone como servidor MCP de solo lectura para los agentes de Playwright.

- Reglas del proyecto: [`CLAUDE.md`](CLAUDE.md)
- Estado de avance: [`PROGRESS.md`](PROGRESS.md)
- Decisiones de arquitectura: [`docs/adr/`](docs/adr)

> Estado: **etapa 7**, servidor MCP de solo lectura `team-knowledge` (stdio) sobre la recuperación híbrida de la etapa 6: búsqueda con citas, documento completo y resumen del proyecto, con proyectos permitidos, consulta enmascarada y modo degradado sin claves.

- Arquitectura (puertos y adaptadores): [`docs/architecture.md`](docs/architecture.md)

## Requisitos

| Herramienta | Versión                           | Cómo se fija                                      |
| ----------- | --------------------------------- | ------------------------------------------------- |
| Node.js     | 24.22.3 (LTS)                     | `.nvmrc` y `engines`                              |
| pnpm        | 12.23.0                           | `packageManager` + corepack                       |
| Docker      | Docker Desktop 4.x con motor ≥ 29 | necesario para `db:up` y los tests de integración |
| git         | ≥ 2.40                            | —                                                 |

`pnpm doctor:env` comprueba Node y pnpm y explica cómo corregirlos si no coinciden.

### Windows (entorno principal de desarrollo)

1. Node con **nvm-windows**:
   ```powershell
   nvm install 24.22.3
   nvm use 24.22.3
   ```
   `nvm use` cambia la versión **global** de Node en la máquina.
2. pnpm con **corepack** (incluido en Node 24):
   ```powershell
   corepack enable pnpm
   corepack prepare pnpm@12.23.0 --activate
   ```
3. **Docker Desktop** con el backend WSL2 (por defecto en Windows 11). Requisitos para testcontainers:
   - Docker Desktop **en marcha** antes de `pnpm db:up` o `pnpm test:integration`. Si no lo está, el error será `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine`.
   - testcontainers detecta solo el named pipe de Docker Desktop; no hace falta exponer el daemon por TCP.
   - El primer `pnpm test:integration` descarga la imagen `pgvector/pgvector:0.8.7-pg18-trixie` (~**150 MB**) y el contenedor auxiliar `testcontainers/ryuk`, que limpia los contenedores huérfanos. Necesita salida a Docker Hub.
   - Si el puerto **5432** está ocupado por otro Postgres local, usa otro para `db:up`: `$env:QAKB_DB_PORT=5433; pnpm db:up`, y ajusta `DATABASE_URL`. A testcontainers no le afecta, porque usa puertos aleatorios.
   - Podman Desktop no se usa en este proyecto. Si está instalado junto a Docker, comprueba que el contexto activo sea el de Docker (`docker context ls`).

### Linux / macOS / WSL2

Lo mismo, pero con `fnm use --install-if-missing` (lee `.nvmrc`) y Docker Engine o Docker Desktop. Los scripts del repo son multiplataforma: solo usan Node y Docker, sin bash.

## Quickstart

```bash
pnpm install
pnpm doctor:env          # Node y pnpm correctos
pnpm verify              # lint + formato + typecheck + tests unitarios + build
pnpm db:up               # Postgres + pgvector en Docker (espera al healthcheck)
pnpm db:migrate          # crea las extensiones vector y unaccent
pnpm test:integration    # tests con contenedores reales (testcontainers)
pnpm build && pnpm qakb doctor   # valida la configuración de entorno
```

## Variables de entorno

Los secretos y la configuración se leen **solo** del entorno o de un archivo `.env` en la raíz, que está en `.gitignore`.

- La plantilla documentada de cada variable es [`.env.example`](.env.example): cópiala a `.env` y ajústala.
- El esquema que las valida es `BaseEnvSchema` en `packages/core/src/env.ts`. El test `packages/core/src/env-example.test.ts` comprueba que ambos declaran exactamente las mismas variables.

Si falta una variable obligatoria o es inválida, el proceso falla al arrancar con un mensaje en español que nombra cada variable afectada, sin mostrar su valor.

## Comandos

| Comando                                                                                       | Qué hace                                                                                          |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `pnpm verify`                                                                                 | doctor:env + lint + formato + typecheck + tests unitarios con cobertura + build                   |
| `pnpm test` / `test:integration` / `test:live`                                                | unitarios / con contenedores / contra APIs reales (opcional, fuera de CI)                         |
| `pnpm test:coverage`                                                                          | unitarios + integración con cobertura combinada y umbral por paquete (requiere Docker; lo usa CI) |
| `pnpm lint` / `format` / `format:check`                                                       | ESLint (incluye la regla de límites de importación) / Prettier                                    |
| `pnpm typecheck` / `build`                                                                    | `tsc -b` con project references; los tests se tipan con `tsconfig.test.json`                      |
| `pnpm db:up` / `db:down` / `db:migrate [up\|down] [n]`                                        | infraestructura local y migraciones SQL                                                           |
| `pnpm doctor:env`                                                                             | valida las versiones de Node y pnpm                                                               |
| `pnpm qakb doctor [--project <id>]`                                                           | valida el entorno y, si se indica, `projects/<id>/project.yaml` (requiere `pnpm build`)           |
| `pnpm qakb ingest --project <id> [--reindex] [--since <fecha>] [--dry-run] [--contextualize]` | indexa solo lo que cambió (o simula con `--dry-run`); `--reindex` al cambiar de modelo            |
| `pnpm qakb doctor --project <id>`                                                             | comprueba entorno, `project.yaml`, base de datos, modelo del índice, conteos y última indexación  |
| `pnpm schema:generate`                                                                        | regenera `projects/_schema/project.schema.json` desde el esquema zod                              |
| `pnpm clean`                                                                                  | borra `dist/` y `coverage/`                                                                       |

## Proyectos (`project.yaml`)

Cada proyecto vive en `projects/<id>/project.yaml`. Para crear uno, copia [`projects/_template`](projects/_template/project.yaml): está comentado campo a campo.

- **Validación en el editor:** la primera línea enlaza el JSON Schema (`projects/_schema/project.schema.json`). Con la extensión YAML de Red Hat tendrás autocompletado y errores al escribir.
- **Validación completa:** `pnpm build && pnpm qakb doctor --project <id>`. Aplica además las reglas entre campos y las del perfil `QAKB_PROFILE` (`dev | ci | prod`).
- **Política de datos:** cada fuente declara `classification: synthetic | real`. Solo las fuentes listadas en `dataPolicy.externalProviders.allowedSources` pueden enviarse a Voyage, OpenAI o Anthropic, y nunca una fuente `real`. En `prod`, además, el enmascarado de PII es obligatorio. Más detalle en el ADR 0004.

### Ingesta y PII

- **Corpus de ejemplo:** `projects/demo-bank/corpus/` (todo sintético): user stories, test cases, bugs, reglas de negocio, specs de API y specs de Playwright de ejemplo. Está en LF y excluido de ESLint y Prettier porque su ruido es intencionado.
- **Enmascarado:** correos, IBAN (mod 97), tarjetas (Luhn), DNI/NIE, teléfonos y nombres tras una etiqueta o de campos de persona, con marcadores consistentes (`<EMAIL_1>`). Los identificadores de QA (`TC-45`, `#231`, montos, fechas, versiones) nunca se enmascaran (`pii.protectedPatterns`, ADR 0005).
- **Inyección de prompts:** los documentos sospechosos se marcan en `metadata.flags`; no se borran.
- **Prueba:** `pnpm build && pnpm qakb ingest --project demo-bank --dry-run`.

### Chunking y contextualización

- Un chunk por unidad natural: story (o un chunk por criterio si no cabe), test case, bug, regla con su vigencia, endpoint de API y test. Configurable por tipo en `project.yaml` → `chunking` (`maxTokens`, `overlapTokens`, `strategy`).
- Los tokens se estiman (1 cada 3 caracteres, con un margen del 10 %; ADR 0006).
- **Contextualización (opcional, con coste):** `chunking.<tipo>.contextualize: true` y un bloque `llm`. El prefijo generado por Claude (`llm.bulkModel`, por defecto `claude-haiku-5-5`) se guarda aparte del texto. Una caché persistente en `.qakb-cache/` evita repetir llamadas, y `contextualization.maxCallsPerRun` limita el gasto por ejecución.
- La clave de Anthropic se lee de la variable indicada en `llm.apiKeyEnv` (por defecto `ANTHROPIC_API_KEY`).

### Indexación (etapa 5)

```bash
pnpm db:up && pnpm db:migrate        # Postgres + pgvector y el esquema del índice
pnpm build
pnpm qakb ingest --project demo-bank # indexa todo la primera vez; después, solo lo que cambió
pnpm qakb doctor --project demo-bank # conexión, extensiones, modelo del índice, conteos, última ejecución
```

- **Claves:** `demo-bank` usa Voyage (`VOYAGE_API_KEY`). Sin clave, usa `embedder: { provider: local, … }` o `fake` en un proyecto propio. Las variables de las claves las indica cada `apiKeyEnv` de `project.yaml`.
- **Sin mezclar modelos:** si cambias `embedder`, la ingesta falla hasta que ejecutes `--reindex`.
- **Seguro ante fallos:** cada documento se guarda en su propia transacción; si se corta, la siguiente ejecución completa lo pendiente. Dos ingestas del mismo proyecto a la vez: la segunda falla con `INDEX_LOCKED`.
- **Documentos borrados en la fuente:** se eliminan (o se marcan con `store.deletedDocuments: tombstone`). Nunca se borra nada con `--since` ni si la ingesta tuvo errores.

### Búsqueda (etapa 6)

```bash
pnpm qakb search --project demo-bank "Como cliente quiero transferir dinero a otra persona"
pnpm qakb search --project demo-bank "#231" --explain          # vías, fusión RRF y postproceso
pnpm qakb search --project demo-bank "límite" --type business_rule --include-deprecated
```

- **Tres vías en paralelo:**
  - léxica: términos sin stopwords, en OR;
  - vectorial: coseno;
  - por ID: coincidencia exacta de `ids.patterns`, con la forma canónica (`#231` → `BUG-231` en demo-bank).
- Se fusionan con RRF; los documentos cuyo ID se pide van primero.
- **Salida:** el contexto va delimitado como DATOS NO CONFIABLES (nonce aleatorio), con citas (externalId, título, tipo y URL) y un resumen de los tipos encontrados y los que faltan.
- **Si el embedder o el reranker fallan,** la búsqueda sigue con las demás vías y lo indica («Búsqueda PARCIAL»).
- **Reranker opcional:** `retrieval.rerank` admite `voyage` (`rerank-2.5`) o `tei` (local). Embedder real local: `docs/runbooks/embedder-local.md`.
- **La consulta se enmascara** (PII) antes de llegar al embedder, al reranker, al LLM o al log.

### Servidor MCP `team-knowledge` (etapa 7)

```bash
pnpm build                                   # el cliente lanza el servidor compilado
node apps/cli/dist/main.js mcp               # stdio; lo normal es que lo lance el cliente MCP
```

- **Solo lectura**, tres herramientas: `search_knowledge` (contexto con citas), `get_document`
  (documento completo desde el índice) y `project_summary` (qué hay indexado y si va degradado).
- **Proyectos:** solo los de `QAKB_MCP_PROJECTS`; `QAKB_DEFAULT_PROJECT` es el de por defecto. Un
  proyecto fuera de la lista recibe `Proyecto no disponible.`, exista o no.
- **Sin claves** arranca degradado (vías léxica y por ID) y lo dice en `project_summary`.
- Opciones: `--pool-size` (**5**), `--max-concurrent` (**4**), `--tool-timeout-ms` (**30000**).
- `.mcp.json` (raíz) lo configura para Claude Code y otros clientes con `node` + `dist` (sin
  `pnpm`/`npx`, que en Windows son shims `.cmd`).
- Inspector, prueba manual en Claude Code y problemas frecuentes: `docs/runbooks/mcp-team-knowledge.md`.

## Estructura

Ver la sección 4 de [`CLAUDE.md`](CLAUDE.md#4-estructura-del-repositorio). Cada paquete `@qakb/<x>` solo puede importar `@qakb/core` o lo que declare en su `package.json`. La regla ESLint `qakb/import-boundaries` (`tools/eslint-rules/`) lo comprueba.

## Convenciones de tests

| Sufijo           | Suite         | Notas                                                                                                               |
| ---------------- | ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `*.test.ts`      | `unit`        | sin red ni contenedores; cobertura mínima de líneas: **80 %** en core, chunking y retrieval, y **70 %** en el resto |
| `*.int.test.ts`  | `integration` | testcontainers; requiere Docker                                                                                     |
| `*.live.test.ts` | `live`        | APIs reales; opcional y excluida de CI                                                                              |
