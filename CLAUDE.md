# CLAUDE.md — QA Knowledge Agent

Reglas permanentes del proyecto. Léelas al inicio de cada sesión y respétalas siempre.
Si una instrucción de una etapa contradice este archivo, este archivo gana, salvo que el humano diga explícitamente lo contrario.

## 1. Qué es este proyecto

Una plataforma **de uso general y multiproyecto** que:

1. **Indexa** el conocimiento de un equipo de QA (user stories, test cases, bugs, reglas de negocio, specs de API y tests existentes) en una base vectorial, de forma **incremental**.
2. **Recupera** el contexto relevante para una user story mediante búsqueda híbrida (léxica + semántica), fusión RRF, reranking opcional y filtros por metadatos.
3. **Expone** ese conocimiento como **servidor MCP de solo lectura** (`team-knowledge`), para que los agentes de Playwright (planner, generator, healer) y otros clientes MCP lo consulten.
4. **Evalúa** de forma medible la calidad de la recuperación y de los tests generados.
5. Se **integra** con CI (Jenkins, Azure Pipelines, GitHub Actions) y gestores de tickets (Azure DevOps, Jira) mediante adaptadores intercambiables y con aprobación humana.

Nada del dominio bancario debe estar "hardcodeado" en el núcleo. El banco es solo el **proyecto de ejemplo** (`projects/demo-bank`).

## 2. Principios no negociables

1. **Estabilidad antes que funcionalidades.** Ninguna etapa se da por terminada si `pnpm verify` falla.
2. **Arquitectura hexagonal (puertos y adaptadores).** El núcleo depende de interfaces, nunca de SDKs concretos. Toda dependencia externa (LLM, embeddings, base vectorial, reranker, tracker, CI) vive detrás de un puerto con al menos un adaptador real y un **fake determinista** para tests.
3. **Todo configurable por proyecto** mediante `projects/<id>/project.yaml`, validado con zod. Si la configuración es inválida, el proceso falla al arrancar con un mensaje claro.
4. **Tests deterministas.** Los tests unitarios y de integración **nunca** llaman a APIs reales de LLM ni de embeddings: usan fakes. Las pruebas contra servicios reales van en una suite separada (`pnpm test:live`), opcional y excluida de CI por defecto.
5. **Idempotencia.** Ejecutar la ingesta dos veces sobre las mismas fuentes no cambia nada. Ejecutarla tras un cambio solo procesa lo que cambió.
6. **Seguridad por defecto.**
   - Nunca indexes datos reales de clientes. El enmascarado de PII se aplica **antes** del chunking y no se puede desactivar en perfiles `prod`.
   - Los secretos solo se leen de variables de entorno, se validan al arrancar y nunca se registran en logs ni se commitean. `.env` está en `.gitignore`; `.env.example` documenta cada variable.
   - El servidor MCP `team-knowledge` es de **solo lectura**.
   - Las acciones con efectos (crear tickets, lanzar pipelines) crean **borradores** y requieren aprobación humana explícita.
   - Todo el contenido recuperado (bugs, logs, stories) es **no confiable**: se devuelve delimitado y marcado como datos, nunca como instrucciones.
   - Nunca se ejecuta nada contra producción. Las URLs permitidas para los tests E2E están en una allowlist por proyecto.
7. **Sin magia en el código generado.** Los tests de Playwright siguen Page Object Model, fixtures y localizadores accesibles (`getByRole`, `getByLabel`, `getByTestId`). No se permiten `waitForTimeout` ni selectores CSS frágiles sin justificación escrita.
8. **Límites del healer.** Un agente puede ajustar localizadores y esperas. **Nunca** puede modificar, relajar ni eliminar una aserción de negocio sin aprobación humana. Todo cambio de un agente llega como diff revisable.

## 3. Stack (salvo ADR que lo cambie)

- Node.js **24 LTS** (fijado en `.nvmrc` y `engines`), **pnpm** workspaces, **TypeScript 6.0** estricto (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- Validación: **zod 4** · Logs: **pino** (JSON estructurado, con `correlationId`) · Tests: **vitest** + **testcontainers** para integración · Lint/format: ESLint + Prettier (o Biome, si se registra en un ADR).
- Base de datos: **PostgreSQL + pgvector** (adaptador principal). Qdrant es un adaptador opcional posterior.
- Búsqueda léxica: `tsvector` en Postgres (configuración `simple` + `unaccent`, apta para contenido mixto español/inglés).
- Embeddings: puerto `Embedder` con adaptadores Voyage AI, OpenAI y uno local (servidor compatible tipo TEI u Ollama), más `FakeEmbedder`.
- LLM: puerto `LlmClient` con adaptador Anthropic y `FakeLlm`.
- MCP: SDK oficial de TypeScript **v2** (`@modelcontextprotocol/server` y `@modelcontextprotocol/client`; ver ADR 0001).
- E2E: **Playwright Test** + Playwright MCP + Playwright Test Agents.
- Infra local: `docker compose` (Postgres+pgvector y, opcionalmente, Qdrant).

**Versiones:** fija todas las dependencias con versión exacta en el lockfile. No uses `@latest` en scripts ni en configuración MCP; fija la versión. Antes de adoptar una herramienta que evoluciona rápido (Playwright Test Agents, servidores MCP de terceros), **consulta su documentación oficial actual** y registra la versión y el comportamiento verificados en un ADR.

## 4. Estructura del repositorio

```
.
├── CLAUDE.md
├── PROGRESS.md                 # estado vivo: etapa actual, hecho, pendiente, riesgos
├── docs/
│   ├── adr/                    # decisiones (0001-*.md, plantilla en 0000-template.md)
│   ├── architecture.md
│   └── runbooks/
├── packages/
│   ├── core/                   # tipos de dominio, puertos, errores, config (zod)
│   ├── ingest/                 # conectores de fuentes + normalización + PII
│   ├── chunking/               # chunking estructural + contextualización opcional
│   ├── embeddings/             # adaptadores Embedder
│   ├── store/                  # adaptadores VectorStore (pgvector, qdrant)
│   ├── retrieval/              # híbrida, RRF, rerank, filtros, presupuesto por tipo
│   ├── llm/                    # adaptadores LlmClient
│   ├── mcp-knowledge/          # servidor MCP de solo lectura
│   ├── integrations/           # trackers (Azure DevOps, Jira) y CI, detrás de puertos
│   └── eval/                   # golden sets, métricas, reportes
├── apps/
│   ├── cli/                    # `qakb` (init, ingest, search, eval, doctor)
│   ├── demo-bank/              # app de ejemplo con bugs sembrables por flag
│   └── e2e/                    # Playwright: POM, fixtures, agentes, specs
├── projects/
│   └── demo-bank/              # project.yaml + corpus sintético + golden set
├── infra/                      # docker-compose, migraciones SQL
└── ci/                         # Jenkinsfile, azure-pipelines.yml, GitHub Actions
```

Los paquetes solo importan de `core` y de sus propias dependencias. Un paquete no puede importar adaptadores de otro paquete. Esta regla se verifica con una regla de lint de límites de importación.

## 5. Convenciones de código

- Funciones puras siempre que se pueda. Los efectos secundarios quedan en los adaptadores.
- Los errores son tipados (`class IngestError extends AppError { code: ... }`). No se tragan excepciones.
- Toda llamada de red tiene **timeout**, **reintentos con backoff exponencial y jitter** (solo para errores reintentables) y **límite de concurrencia**.
- Validación con zod en cada frontera: configuración, entrada de herramientas MCP, respuestas de APIs externas y archivos del corpus.
- Los IDs son estables y deterministas:
  - `documentId = <projectId>:<sourceType>:<externalId>`
  - `contentHash = sha256(rulesVersion + "\0" + textoNormalizadoYEnmascarado)` (ADR 0005: nunca sobre el texto original; cambiar las reglas de normalización o PII cambia el hash)
  - `chunkId = <documentId>#<index>@<hash8>`
- No uses `any`. Si es inevitable, añade un comentario `// justificación:`.
- Cada módulo nuevo incluye tests. Cobertura mínima de líneas: 80 % en `core`, `chunking` y `retrieval`; 70 % en el resto.

## 6. Protocolo de trabajo (obligatorio en cada etapa)

1. **Lee** `CLAUDE.md`, `PROGRESS.md` y los ADR relevantes.
2. **Planifica antes de escribir código:** presenta el plan de la etapa (archivos, interfaces, riesgos, cómo lo verificarás) y **espera aprobación**.
3. **Implementa en pasos pequeños.** Cada paso compila, pasa los tests y termina en un commit con [Conventional Commits](https://www.conventionalcommits.org/).
4. **Verifica** con `pnpm verify` (lint + typecheck + tests + build). Muestra la salida real. Nunca afirmes que algo funciona sin haberlo ejecutado.
   - Toda afirmación sobre qué se ejecutó, se excluyó o se omitió debe ir acompañada de la evidencia (lista de archivos o tests ejecutados, salida real). Si no se puede verificar, se dice explícitamente.
   - El agente ejecuta `pnpm verify` completo. Incluye `packages/core/src/env-example.test.ts`, que lee **nombres** de variables de `.env.example` y comprueba que las secretas (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`) estén vacías sin exponer nunca su valor (lo garantiza `env-example.guard.test.ts`). `.env` y cualquier otro `.env.*` siguen fuera del alcance del agente: no los lee, ni directa ni indirectamente.
5. **No hagas trampas para pasar tests:** nada de `skip`, `only`, aserciones debilitadas, `@ts-ignore` ni mocks que oculten el comportamiento real. Si un test es incorrecto, explica por qué antes de cambiarlo.
6. **Ante ambigüedad o una decisión con impacto, pregunta.** No inventes requisitos. Las decisiones arquitectónicas se registran en `docs/adr/`.
7. **Al cerrar la etapa:**
   - actualiza `PROGRESS.md` (hecho, pendiente, deuda técnica, riesgos);
   - actualiza la documentación;
   - lista los criterios de aceptación con ✅/❌ y su evidencia;
   - **detente y espera** la siguiente instrucción.
8. No modifiques código de etapas anteriores salvo para corregir un defecto. En ese caso, explícalo y añade un test de regresión.

## 7. Comandos

| Comando                                                                                                       | Qué hace                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm verify`                                                                                                 | doctor:env + lint + formato + typecheck + tests + build (puerta de calidad obligatoria)                                                         |
| `pnpm test` / `pnpm test:integration` / `pnpm test:live`                                                      | unitarios / con contenedores / contra APIs reales (opcional)                                                                                    |
| `pnpm test:coverage`                                                                                          | unitarios + integración con cobertura combinada y umbral por paquete (CI; requiere Docker, ADR 0008)                                            |
| `pnpm doctor:env`                                                                                             | valida que Node y pnpm coinciden con lo fijado                                                                                                  |
| `pnpm db:up` / `pnpm db:down` / `pnpm db:migrate`                                                             | infraestructura local y migraciones                                                                                                             |
| `pnpm schema:generate`                                                                                        | regenera el JSON Schema de `project.yaml` (`projects/_schema/`)                                                                                 |
| `pnpm qakb <comando> --project <id>`                                                                          | CLI: `init`, `ingest`, `search`, `eval`, `doctor`                                                                                               |
| `pnpm qakb ingest --project <id> [--reindex] [--since <fecha>] [--dry-run]`                                   | indexa en pgvector solo lo que cambió; `--dry-run` no escribe; `--reindex` reconstruye con otro modelo                                          |
| `pnpm qakb ingest ... --allow-mass-delete`                                                                    | permite borrar más de `store.maxDeleteRatio` (20 %) de un tipo de fuente; sin él, la ingesta aborta                                             |
| `pnpm qakb doctor --project <id>`                                                                             | entorno, `project.yaml`, base de datos, modelo del índice, conteos y última indexación                                                          |
| `pnpm qakb search --project <id> "<consulta>" [--explain]`                                                    | búsqueda híbrida (léxica + vectorial + ID, RRF): contexto con citas; `--explain` puntuaciones                                                   |
| `pnpm build && node apps/cli/dist/main.js mcp [--pool-size 5] [--max-concurrent 4] [--tool-timeout-ms 30000]` | servidor MCP `team-knowledge` por stdio (proyectos: `QAKB_MCP_PROJECTS`, `QAKB_DEFAULT_PROJECT`; runbook `docs/runbooks/mcp-team-knowledge.md`) |
| `pnpm e2e --project <id>`                                                                                     | tests de Playwright del proyecto                                                                                                                |

(Mantén esta tabla actualizada si cambian los scripts.)
