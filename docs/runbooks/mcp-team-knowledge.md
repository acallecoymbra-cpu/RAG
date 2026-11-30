# Runbook: servidor MCP `team-knowledge`

Cómo arrancar, inspeccionar y probar desde Claude Code el servidor MCP de solo lectura (etapa 7,
ADR 0010).

## Qué se usa (verificado el 2026-11-30)

| Pieza            | Valor                                                                  | Fuente                                         |
| ---------------- | ---------------------------------------------------------------------- | ---------------------------------------------- |
| SDK del servidor | `@modelcontextprotocol/server` **2.4.0** (con `core` 2.4.0)            | registro npm y tipos del paquete               |
| Transporte       | stdio (HTTP: pendiente, ver ADR 0010)                                  | —                                              |
| Protocolo        | 2025-11-25 (clientes actuales) y 2026-07-28 (negociación `auto`)       | `serveStdio` del SDK; test `mcp.int.test.ts`   |
| Inspector        | `@modelcontextprotocol/inspector@2.15.0` (requiere Node ≥ **24.22.1**) | `package.json` y CLI del paquete (`--help`)    |
| Configuración    | `.mcp.json` en la raíz: `node apps/cli/dist/main.js mcp`               | documentación de Claude Code (MCP de proyecto) |

## 1. Requisitos

1. Base de datos y demo-bank indexado:

   ```sh
   pnpm db:up
   pnpm db:migrate
   pnpm qakb ingest --project demo-bank
   ```

2. Compilar: el cliente lanza el servidor **compilado**, no el código fuente.

   ```sh
   pnpm build
   ```

3. En `.env` (ver `.env.example`):

   | Variable               | Para qué                                                                     |
   | ---------------------- | ---------------------------------------------------------------------------- |
   | `DATABASE_URL`         | Base de datos del índice (un solo pool para todos los proyectos)             |
   | `QAKB_MCP_PROJECTS`    | Lista **permitida** de proyectos, separados por comas (`demo-bank`)          |
   | `QAKB_DEFAULT_PROJECT` | Proyecto de las llamadas que no indican uno; debe estar en la lista          |
   | `VOYAGE_API_KEY`       | Opcional. Sin ella, el servidor arranca **degradado** (vías léxica y por ID) |

   La CLI carga el `.env` del **directorio actual**; las variables ya definidas en el entorno ganan.

Opciones de `qakb mcp`: `--pool-size` (**5**), `--max-concurrent` (**4**), `--tool-timeout-ms`
(**30000**) y `--projects-dir`.

## 2. Inspector (interfaz web)

Desde la raíz del repo:

```sh
npx -y @modelcontextprotocol/inspector@2.15.0 node apps/cli/dist/main.js mcp
```

Se abre el navegador. Conecta, abre **Tools** y comprueba:

- Hay tres herramientas: `search_knowledge`, `get_document` y `project_summary`.
- Las tres llevan `readOnlyHint: true` y `openWorldHint: false`.
- `search_knowledge` con `query` = «límite diario de transferencias, ver #231» devuelve texto con
  bloques `<<<DATOS_NO_CONFIABLES nonce=…>>>`, citas `[n] BUG-231 · …` y un `structuredContent` con
  `results`, `ids`, `typesFound`, `typesMissing` y `degraded`.

`npx` está bien aquí porque lo ejecutas tú en la terminal. En `.mcp.json` **no** se usa (ver §5).

## 3. Inspector (modo CLI, sin navegador)

```sh
npx -y @modelcontextprotocol/inspector@2.15.0 --cli node apps/cli/dist/main.js mcp --method tools/list
npx -y @modelcontextprotocol/inspector@2.15.0 --cli node apps/cli/dist/main.js mcp \
  --method tools/call --tool-name search_knowledge --tool-arg "query=límite diario #231"
npx -y @modelcontextprotocol/inspector@2.15.0 --cli node apps/cli/dist/main.js mcp \
  --method tools/call --tool-name project_summary
```

También puede leer la configuración versionada: `--config .mcp.json --server team-knowledge`.

## 4. Prueba manual desde Claude Code

1. Arranca Claude Code **desde la raíz del repo** (la ruta de `.mcp.json` es relativa a ella).
2. La primera vez, Claude Code pide aprobar el servidor de proyecto `team-knowledge`: apruébalo.
3. Comprueba con `/mcp` que `team-knowledge` está **connected** y lista **3** herramientas.
4. Pregunta, por ejemplo:

   > Usando team-knowledge, ¿qué reglas de negocio, bugs conocidos y casos de prueba existen para
   > esta story? «Como cliente quiero transferir dinero a la cuenta de otra persona indicando su
   > IBAN, sin superar el máximo permitido por día y sin que se cobre dos veces si pulso el botón
   > repetidamente.»

5. **Lo que debe verse:**
   - Una llamada a la herramienta `search_knowledge` (Claude Code la muestra con su entrada).
   - En el resultado, bloques `DATOS_NO_CONFIABLES` con citas como **RN-001** (límite diario),
     **BUG-231** (doble clic) y **TC-45** (transferencia a terceros).
   - La respuesta cita esos `externalId`.
   - Sin `VOYAGE_API_KEY`, el resultado dice «Búsqueda PARCIAL» (vía vectorial no disponible) y
     `project_summary` informa del modo degradado. Con la clave, las tres vías.

6. Opcional: pide «lee el documento BUG-231 con get_document». Debe devolver sus fragmentos tal
   como están en el índice.

## 5. Por qué `node` y no `pnpm` o `npx` en `.mcp.json`

En Windows, `pnpm` y `npx` son scripts `.cmd`. Un cliente MCP que lanza el proceso sin shell no
puede ejecutarlos, o necesita `cmd /c`, que añade otra capa y otra forma de romper stdio. `node`
con la ruta a `dist` funciona igual en Windows, macOS y Linux, y arranca más rápido.

## 6. Problemas frecuentes

| Síntoma                                 | Causa y solución                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `failed` en `/mcp`                      | Falta `pnpm build`, o Claude Code no se arrancó en la raíz del repo                       |
| `QAKB_MCP_PROJECTS: es obligatoria`     | Añade las variables a `.env` (los errores de arranque salen por stderr)                   |
| `Proyecto no disponible.`               | El proyecto no está en `QAKB_MCP_PROJECTS` (es el mismo mensaje si no existe)             |
| `El proyecto no está indexado todavía.` | Ejecuta `pnpm qakb ingest --project <id>`                                                 |
| «Búsqueda PARCIAL» / `degraded: true`   | Falta la clave del embedder, o el índice se creó con otro modelo (`qakb doctor`)          |
| `superó el tiempo máximo`               | Sube `--tool-timeout-ms` o revisa la base de datos                                        |
| Mensajes extraños en el cliente         | Algo escribió en stdout. El servidor solo escribe protocolo en stdout; el log va a stderr |

El log de auditoría (stderr, JSON de pino) registra cada llamada: herramienta, proyecto, consulta
**enmascarada**, su hash, la longitud de la original, duración, vías degradadas y resultado. Nunca
la consulta original.
