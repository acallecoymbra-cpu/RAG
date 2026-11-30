# ADR 0010 — Servidor MCP `team-knowledge`: solo lectura, stdio, proyectos permitidos y consulta enmascarada

- **Estado:** aceptado
- **Fecha:** 2026-11-30
- **Etapa:** 7
- **Decisores:** responsable del proyecto, agente de desarrollo

## Contexto

La etapa 7 expone la recuperación híbrida (ADR 0009) como servidor MCP para los agentes de
Playwright y otros clientes. Las fuerzas en juego son estas:

- El cliente es un modelo: lo que recibe puede convertirse en instrucciones. El contenido recuperado
  es no confiable (CLAUDE.md §2.6) y la **consulta** también, porque la escribe el agente o una
  persona y puede traer datos personales.
- Varios proyectos pueden compartir la base de datos. Un cliente no debe poder consultar un
  proyecto que no se le ha dado, ni averiguar si existe.
- El SDK oficial v2 cambió de API y negocia dos versiones del protocolo (2025-11-25 y 2026-07-28).
- En Windows, `pnpm` y `npx` son shims `.cmd`, y la señal fiable de cierre en stdio es el fin de
  stdin (no hay SIGTERM real).
- Sin claves de proveedores, el servidor debe seguir siendo útil.

## Decisión

1. **Paquete y composición.**
   - `packages/mcp-knowledge` define el servidor: `KnowledgeService` (lógica, sin transporte) y
     `createKnowledgeServer` (registro de herramientas).
   - Solo depende de los puertos de `core` y de la lógica pura de `@qakb/retrieval`.
   - Los adaptadores reales (`PgVectorStore`, embedder, reranker, `RuleBasedPiiMasker`) se conectan
     en la CLI (`qakb mcp`, `apps/cli/src/mcp.ts`). Un paquete no puede importar adaptadores de otro
     (CLAUDE.md §4).
2. **Herramientas.** Tres, todas con `readOnlyHint: true`, `destructiveHint: false`,
   `idempotentHint: true` y `openWorldHint: false`:

   | Herramienta        | Para qué                                               |
   | ------------------ | ------------------------------------------------------ |
   | `search_knowledge` | Contexto de una story, pregunta o IDs (filtros y topK) |
   | `get_document`     | Un documento con todos sus fragmentos, desde el índice |
   | `project_summary`  | Qué hay indexado, cuándo y si la búsqueda va degradada |
   - Cada una devuelve **texto** (bloques con nonce y citas, como `qakb search`) y
     **`structuredContent`** validado por su `outputSchema`.
   - El texto de los fragmentos va **solo** en el bloque delimitado, no en `structuredContent`.
     Así no hay una segunda copia del contenido no confiable sin delimitar.
   - Las descripciones dicen cuándo usar cada herramienta, que el resultado son datos no confiables
     y que hay que citar el `externalId`. Un snapshot de `tools/list` fija el contrato.

3. **Consulta no confiable.**
   - `retrieve()` acepta un `PiiMasker` y enmascara la consulta **antes** de extraer IDs y de llamar
     al embedder, la expansión, el reranker y el log. `qakb search` también lo hace (corrige un
     defecto de la etapa 6, con test de regresión).
   - `queryMaskerFor(config)` usa **todos** los detectores y protege los IDs del proyecto
     (`ids.patterns`), así que «#231» sigue funcionando.
   - El log de auditoría guarda la consulta **enmascarada**, su sha256 y la **longitud** de la
     original. Nunca la original ni su hash, que con datos de baja entropía se revierte por fuerza
     bruta (misma razón que el ADR 0005).
   - `get_document` lee solo el store (`VectorStore.getDocument`), nunca la fuente original.
4. **Proyectos permitidos.**
   - `QAKB_MCP_PROJECTS` es la lista permitida y `QAKB_DEFAULT_PROJECT` debe estar en ella
     (`McpEnvSchema`). El servidor solo carga esos proyectos.
   - Un proyecto fuera de la lista recibe **el mismo** `Proyecto no disponible.` exista o no. El
     servidor no lo busca en disco ni en la base de datos.
5. **Ciclo de vida.**
   - Un único pool de Postgres por servidor (`--pool-size`, **5**). Todos los proyectos permitidos
     deben usar la misma base de datos; si no, el arranque falla.
   - Cierre limpio por fin de stdin, SIGINT o SIGTERM: cierra la conexión y el pool, y sale con 0.
   - Límite de llamadas concurrentes (`--max-concurrent`, **4**, cola FIFO) y timeout por
     herramienta (`--tool-timeout-ms`, **30000**, cuenta también la espera).
   - Un error interno llega al cliente como `Error interno (<código>, llamada <id>)`. El detalle
     solo va al log.
6. **Modo degradado.** Si falta la clave del embedder, del reranker o del LLM de expansión, el
   servidor arranca sin ese paso, con el motivo (`falta VOYAGE_API_KEY`). La búsqueda funciona con
   las vías léxica y por ID, dice «Búsqueda PARCIAL» y `project_summary` lo indica. Lo mismo si el
   índice se creó con otro modelo.
7. **Transporte: solo stdio**, con `serveStdio` del SDK, que decide la versión del protocolo por
   conexión. Nada se escribe en stdout salvo el protocolo; el log (pino, JSON) va a stderr. HTTP
   queda pendiente (necesita autenticación y control de origen).
8. **Configuración de clientes.** `.mcp.json` versionado con `command: "node"` y
   `apps/cli/dist/main.js mcp`: sin `pnpm` ni `npx`, y sin secretos, que salen del entorno o del
   `.env` del directorio de trabajo.

## Alternativas consideradas

| Alternativa                                      | Pros                       | Contras                                                     | Por qué no                                   |
| ------------------------------------------------ | -------------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| Servidor dentro de `apps/cli` sin paquete propio | Menos piezas               | Mezcla protocolo y composición; peor de testear             | CLAUDE.md §4 prevé `packages/mcp-knowledge`  |
| Hash de la consulta original en el log           | Correlación exacta         | Se revierte por fuerza bruta con datos de baja entropía     | Hash de la enmascarada + longitud            |
| Error distinto para proyecto inexistente         | Más claro para el operador | Revela qué proyectos existen                                | Mensaje único; el detalle, en el log         |
| Texto de los fragmentos en `structuredContent`   | Más cómodo para el cliente | Copia sin delimitar del contenido no confiable              | Solo en el bloque con nonce                  |
| `pnpm qakb mcp` / `npx` en `.mcp.json`           | Sin compilar               | Shims `.cmd` en Windows; arranque lento                     | `node` + `dist`                              |
| Un pool por proyecto                             | Bases separadas            | Multiplica conexiones; el pool debe ser por servidor        | Una base y un pool; si no, error al arrancar |
| `McpServer.connect(new StdioServerTransport())`  | API conocida               | Solo sirve la era 2025; la negociación moderna no se activa | `serveStdio(factory)`                        |
| Rechazar llamadas cuando se llega al límite      | Respuesta inmediata        | Errores espurios con ráfagas cortas                         | Cola FIFO con el timeout incluido            |

## Consecuencias

- **Positivas:** cualquier cliente MCP recupera el contexto con citas sin poder escribir, sin ver
  otros proyectos y sin que la PII de la consulta llegue a proveedores ni logs. Funciona sin claves.
- **Negativas / deuda aceptada:**
  - Solo stdio; HTTP queda pendiente.
  - El cliente necesita `pnpm build` antes de lanzar el servidor.
  - Una consulta SQL en curso no se cancela por timeout: la respuesta sí llega a tiempo, pero la
    consulta termina en segundo plano y ocupa una conexión del pool hasta entonces.
- **Riesgos y cómo se mitigan:**
  - Que algo escriba en stdout y rompa el protocolo. Se mitiga con el log a stderr y con un test que
    lanza el binario compilado y exige que stdout solo lleve JSON-RPC.
  - Un cambio de contrato sin querer. Se mitiga con el snapshot de `tools/list`.

## Versiones verificadas

| Componente                                         | Versión                 | Fuente                                     | Fecha de verificación |
| -------------------------------------------------- | ----------------------- | ------------------------------------------ | --------------------- |
| `@modelcontextprotocol/server` / `client` / `core` | 2.4.0                   | registro npm (2026-10-23) y tipos `.d.mts` | 2026-11-30            |
| `@modelcontextprotocol/inspector`                  | 2.15.0                  | registro npm y `--help` del CLI            | 2026-11-30            |
| Protocolo                                          | 2025-11-25 y 2026-07-28 | tests en memoria y por stdio               | 2026-11-30            |

## Cómo se verifica

- Unitarios: `packages/mcp-knowledge/src/server.test.ts` (cliente oficial en memoria: contrato,
  las dos versiones del protocolo, enmascarado y auditoría, aislamiento, `get_document`, modo
  degradado, timeout, error saneado, validación); `limits.test.ts`; `apps/cli/src/mcp.test.ts`
  (raíz de composición, SIGTERM, errores de arranque, `.mcp.json`);
  `packages/retrieval/src/retrieval.test.ts` y `apps/cli/src/run.test.ts` (consulta enmascarada).
- Integración: `apps/cli/src/mcp.int.test.ts`. Lanza `node apps/cli/dist/main.js mcp` como proceso
  hijo contra Postgres real y hace `initialize` → `tools/list` → `search_knowledge`. Exige que
  stdout solo lleve JSON-RPC y que el fin de stdin cierre con código 0. Además prueba el cliente
  oficial por stdio con 2026-07-28 y el modo degradado sin `VOYAGE_API_KEY`.
- Manual: `docs/runbooks/mcp-team-knowledge.md` (inspector y Claude Code).
