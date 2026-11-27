# ADR 0001 — Stack base y arquitectura hexagonal

- **Estado:** aceptado (2026-11-26)
- **Fecha:** 2026-11-26
- **Etapa:** 0
- **Decisores:** responsable del proyecto (humano) + agente

## Contexto

QA Knowledge Agent indexa el conocimiento de un equipo de QA, lo recupera con búsqueda híbrida y lo expone por MCP en modo de solo lectura para los agentes de Playwright. `CLAUDE.md` fija el stack. Este ADR comprueba que ese stack sigue vigente a la fecha y registra las diferencias encontradas.

Entorno local detectado: Node **v20.20.2**, pnpm **12.18.0**, git **2.53**, Docker **29.6.1**, Windows 11.

## Decisión

1. **Arquitectura hexagonal.** `packages/core` define los tipos de dominio (zod como fuente de verdad), los puertos y los errores. Los adaptadores viven en paquetes propios. Cada puerto tiene un fake determinista en `core/testing`. Los límites de importación se verifican con lint.
2. **Runtime:** Node **24 LTS (Krypton)**, fijado en `.nvmrc` y `engines`. No se usa Node 20: está fuera de soporte y vitest 5 exige `^22.12 || ^24 || >=26`.
3. **Lenguaje:** TypeScript **6.0.x** en modo estricto. **No se usa TS 7.0**, porque typescript-eslint 8.74 solo soporta `typescript >=4.8.4 <6.1.0`. Se revisará cuando typescript-eslint soporte la versión 7.
4. **MCP:** SDK v2 dividido en `@modelcontextprotocol/server` y `@modelcontextprotocol/client` (**2.4.0**), con la especificación MCP 2026-07-28. Esto **difiere de `CLAUDE.md`**, que menciona `@modelcontextprotocol/sdk` (la línea v1, que solo recibe mantenimiento). Requiere zod `^4.2`.
5. **Validación:** zod **4.x** en todo el monorepo, compatible con el SDK de MCP v2 y con `@anthropic-ai/sdk`.
6. **Base de datos:** PostgreSQL + pgvector **0.8.7**. Imagen `pgvector/pgvector:pg18-trixie` o `pg19-trixie`, a decidir en la etapa 1 según la disponibilidad de `unaccent` y de testcontainers. El tag queda fijado, nunca `latest`.
   - Índice HNSW con `vector_cosine_ops`. Límite: **2 000** dimensiones con `vector` y **4 000** con `halfvec`.
   - Para búsquedas filtradas: `hnsw.iterative_scan = relaxed_order`.
7. **Embeddings:** puerto `Embedder`. El adaptador por defecto propuesto es Voyage `voyage-4` (**1024** dimensiones, `input_type` query/document, hasta **1 000** textos y **320K** tokens por lote). También hay adaptadores OpenAI y local (TEI/Ollama). `FakeEmbedder` en los tests.
8. **LLM:** puerto `LlmClient` con adaptador `@anthropic-ai/sdk` **1.14.0**.
   - Modelo por defecto: `claude-opus-5-5`. Para contextualización y expansión masivas, configurable a `claude-haiku-5-5` (**$0.10 / $0.50** por MTok).
   - Restricciones de la API actual que el adaptador debe respetar:
     - sin prefill del asistente;
     - sin `tool_choice` forzado en Opus 5.5 y Sonnet 5.5;
     - `thinking` no desactivable en Opus 5.5 (se controla con `output_config.effort`);
     - sin `temperature`, `top_p` ni `top_k`;
     - manejo de `stop_reason: "refusal"`;
     - prompt caching con el prefijo estable primero.
   - Salida estructurada mediante `output_config.format`.
9. **E2E:** `@playwright/test` **1.65.1** + Playwright Test Agents (`npx playwright init-agents --loop=claude`) + `@playwright/mcp` **0.0.86**, con la versión fijada, nunca `@latest`.
10. **Tooling:** pnpm workspaces, vitest **5.1.2**, ESLint **10.15** + typescript-eslint **8.74** + Prettier **3.10**, pino **10.4**, testcontainers **12.2.2**.
    - Herramienta de migraciones SQL: se decide en un ADR de la etapa 1. Candidatas: `node-pg-migrate` 9.0.0, `dbmate` 2.38.2 o SQL plano con un runner propio.

## Respuestas del humano a las preguntas bloqueantes (2026-11-26)

1. **Embeddings:** Voyage `voyage-4` como principal, con un adaptador local (Ollama/TEI) como alternativa.
2. **Datos hacia APIs externas:** solo se permite el corpus sintético ya enmascarado. Con datos reales, únicamente el embedder local.
3. **Tracker y CI:** Azure DevOps y GitHub Actions como principales; Jira y Jenkins como plantillas secundarias.
4. **Node 24:** se instala con nvm-windows junto a la versión 20, sin desinstalarla.
5. **Stack:** se acepta el SDK de MCP v2 y TS 6.0, y se corrige la sección 3 de `CLAUDE.md`.

## Alternativas consideradas

| Alternativa                                              | Por qué no (por ahora)                                                                                                            |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Biome en lugar de ESLint + Prettier                      | Biome **2.6.9** no tiene una regla equivalente madura para los límites de importación entre paquetes. Se puede revisar en un ADR. |
| `@modelcontextprotocol/sdk` v1 (lo que dice `CLAUDE.md`) | Solo recibe mantenimiento. Empezar un proyecto nuevo en v1 obligaría a migrar a corto plazo.                                      |
| TypeScript 7.0.2 (compilador nativo)                     | Rompe el linting con typescript-eslint.                                                                                           |
| Qdrant como store principal                              | `CLAUDE.md` lo define como adaptador opcional posterior.                                                                          |

## Consecuencias

- **Positivas:** dependencias vigentes y soportadas; MCP alineado con la especificación actual.
- **Negativas:**
  - hay que instalar Node 24 en la máquina de desarrollo y en CI;
  - `CLAUDE.md` necesita una corrección menor en la sección 3: SDK de MCP v2.
- **Riesgos:**
  - Playwright Test Agents genera las definiciones en `.github/` y hay que regenerarlas al actualizar Playwright. Se controla fijando la versión.
  - `@playwright/mcp` sigue en `0.0.x` y no promete estabilidad. Se controla fijando la versión exacta.
  - La documentación de Playwright MCP indica que **no es una frontera de seguridad**: `--allowed-origins` no aísla. La allowlist de hosts se aplica en nuestra configuración E2E.
  - `browser_run_code_unsafe` equivale a ejecución remota de código: no se habilita.

## Versiones verificadas (2026-11-26, registro npm y documentación oficial)

| Componente                            | Versión                                          | Fuente                                      |
| ------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| Node LTS                              | 24.22.3 (Krypton); 26.13.1 (Lithium) también LTS | nodejs.org/dist/index.json                  |
| @anthropic-ai/sdk                     | 1.14.0                                           | npm                                         |
| @modelcontextprotocol/server / client | 2.4.0                                            | npm + README del repositorio typescript-sdk |
| @modelcontextprotocol/inspector       | 2.16.0                                           | npm                                         |
| @playwright/test                      | 1.65.1                                           | npm; docs playwright.dev/docs/test-agents   |
| @playwright/mcp                       | 0.0.86                                           | npm; README de microsoft/playwright-mcp     |
| pgvector                              | 0.8.7                                            | README de pgvector                          |
| voyageai (cliente TS)                 | 0.6.0                                            | npm; docs.voyageai.com                      |
| openai                                | 7.65.0                                           | npm                                         |
| zod                                   | 4.6.7                                            | npm                                         |
| typescript                            | 6.0.3 (se elige esta) / 7.0.2 (descartada)       | npm                                         |
| typescript-eslint                     | 8.74.0 (peer: TS <6.1)                           | npm                                         |
| eslint / prettier                     | 10.15.0 / 3.10.1                                 | npm                                         |
| vitest                                | 5.1.2 (Node ^22.12 \|\| ^24 \|\| >=26)           | npm                                         |
| pino                                  | 10.4.0                                           | npm                                         |
| testcontainers                        | 12.2.2                                           | npm                                         |

**No verificado todavía:**

- versión mínima de Playwright para Test Agents (la documentación no la indica);
- formato exacto de los archivos que genera `--loop=claude` (se comprueba en la etapa 8);
- APIs de Azure DevOps, Jira, Jenkins y Datadog (etapa 10).

## Cómo se verifica

`pnpm verify` en verde con estas versiones fijadas en el lockfile (etapa 1) y `node --version` igual al de `.nvmrc`.
