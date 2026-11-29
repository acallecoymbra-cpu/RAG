# ADR 0008 — Medir la cobertura combinada en CI, versionar el pre-push y exigir claves solo por proveedor

- **Estado:** aceptado
- **Fecha:** 2026-11-28
- **Etapa:** 6 (ajustes previos)
- **Decisores:** responsable del proyecto, agente de desarrollo

## Contexto

- La cobertura (CLAUDE.md §5) solo se medía con la suite unitaria. El código que solo se ejecuta contra
  Postgres real (`@qakb/store`, la escritura de `qakb ingest`) quedaba fuera de la medida, y el umbral
  global ocultaba paquetes concretos por debajo del mínimo.
- Los tests solo se ejecutaban en el pre-commit (lint-staged) y en CI; un `git push` podía subir
  código con tests en rojo.
- `.env.example` y el esquema de entorno no declaraban las claves de los proveedores (Voyage, OpenAI,
  Anthropic). Si se declaran obligatorias, cualquier comando exige claves que el proyecto no usa.
- La ingesta podía borrar la mayor parte del índice si una fuente devolvía pocos documentos por un
  fallo silencioso (carpeta vacía, filtro mal escrito).

## Decisión

1. **Cobertura combinada.** `pnpm test:coverage` ejecuta las suites unitaria e integración en una
   sola ejecución de Vitest (`QAKB_COVERAGE_SCOPE=combined`) y aplica el umbral de **cada** paquete y
   app al resultado combinado: 80 % de líneas en `core`, `chunking` y `retrieval`; 70 % en el resto.
   El job de integración de CI lo usa y publica `coverage-combined/` como artefacto, también cuando
   falla (`reportOnFailure`). En local, `pnpm test` (y por tanto `pnpm verify`) sigue siendo solo
   unitario, con sus umbrales de siempre.
2. **Pre-push versionado.** El hook `pre-push: pnpm test` se declara en el bloque `simple-git-hooks`
   de `package.json`, igual que el pre-commit. El script `prepare` lo instala en cada `pnpm install`,
   así que funciona en cualquier clon.
3. **Claves opcionales en el esquema, obligatorias por proveedor.** `ANTHROPIC_API_KEY`,
   `VOYAGE_API_KEY` y `OPENAI_API_KEY` son opcionales en `BaseEnvSchema`. `assertProjectSecrets`
   exige solo las que necesitan los proveedores configurados en `project.yaml` (embedder, y LLM si se
   contextualiza) al ejecutar `qakb ingest` con escritura o `--contextualize`. `qakb doctor` marca
   con ✗ las que faltan, nombrando el campo que las pide.
4. **Freno contra borrados masivos.** Si una ingesta borraría más de `store.maxDeleteRatio` (por
   defecto **0,2**) de los documentos indexados de un tipo de fuente, aborta antes de escribir nada
   con `MASS_DELETE_BLOCKED`, salvo `--allow-mass-delete`.

## Alternativas consideradas

| Alternativa                                   | Pros                       | Contras                                                 | Por qué no                                                     |
| --------------------------------------------- | -------------------------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| Fusionar dos informes (unit + integración)    | Ejecuciones independientes | Requiere `istanbul-merge` o `nyc merge`; más piezas     | Vitest ya combina si ambas suites corren en la misma ejecución |
| Medir la cobertura combinada en `pnpm verify` | Una sola puerta            | Obliga a tener Docker para cualquier verificación local | `verify` debe funcionar sin Docker                             |
| Hook escrito a mano en `.git/hooks`           | Ninguna dependencia        | No se versiona; cada clon lo pierde                     | Contradice el objetivo                                         |
| Claves obligatorias en el esquema             | Falla pronto               | Exige claves de proveedores que el proyecto no usa      | Bloquea `fake`/`local` sin motivo                              |

## Consecuencias

- **Positivas:** la cobertura de `store` cuenta (**93,7 %** combinada); un push con tests rojos se
  detiene en local; un proyecto con embedder `fake` o `local` no necesita claves.
- **Negativas / deuda aceptada:** el job de integración tarda algo más (instrumentación v8). En la
  ejecución combinada los unitarios comparten CPU con el arranque de contenedores, por lo que su
  `testTimeout` sube a **30 s** solo en ese modo.
- **Riesgos y cómo se mitigan:** `SKIP_SIMPLE_GIT_HOOKS=1` o `git push --no-verify` saltan el hook;
  CI sigue siendo la puerta definitiva. Sin Docker, la suite de integración falla con código distinto
  de cero (no se salta), comprobado con `DOCKER_HOST` apuntando a un puerto cerrado.

## Versiones verificadas

| Componente          | Versión | Fuente   | Fecha de verificación |
| ------------------- | ------- | -------- | --------------------- |
| vitest              | 5.1.2   | lockfile | 2026-11-28            |
| @vitest/coverage-v8 | 5.1.2   | lockfile | 2026-11-28            |
| simple-git-hooks    | 2.14.0  | lockfile | 2026-11-28            |

## Cómo se verifica

- `pnpm test:coverage` (requiere Docker) termina en 0 y escribe `coverage-combined/coverage-summary.json`.
- `pnpm install` en un clon limpio deja `.git/hooks/pre-push` con `pnpm test`.
- `packages/core/src/config/project.test.ts` y `apps/cli/src/run.test.ts` (claves por proveedor),
  `packages/ingest/src/index-project.test.ts` (freno de borrados).
