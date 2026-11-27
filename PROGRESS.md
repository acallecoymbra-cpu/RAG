# PROGRESS — QA Knowledge Agent

**Etapa actual:** 1 cerrada (monorepo, puertas de calidad e infraestructura local). A la espera de la instrucción de la etapa 2.
**Última actualización:** 2026-11-27

## Hecho

### Etapa 0 — Arranque

- Versiones verificadas y stack aceptado en el ADR 0001: Node 24, TS 6.0, zod 4, MCP SDK v2.
- Sección 3 de `CLAUDE.md` corregida.

### Etapa 1 — Monorepo, calidad e infraestructura

- pnpm workspaces con **10** paquetes y **3** apps (`@qakb/*`), cada uno compilable y con su prueba de humo. TS 6.0.3 estricto con project references. `tsconfig.base.json` sin opciones deprecadas (ADR 0002).
- Entorno fijado:
  - `.nvmrc` = 24.22.3;
  - `engines`;
  - `packageManager: pnpm@12.23.0` (corepack);
  - `pnpm doctor:env`.
  - El humano eligió Windows nativo con nvm-windows, sin Volta.
- Calidad:
  - ESLint 10 + typescript-eslint 8.74 (strict) + Prettier 3.10 con `endOfLine: lf`;
  - `.gitattributes` y `.editorconfig`;
  - lint-staged + simple-git-hooks en pre-commit.
- Regla propia `qakb/import-boundaries` con **15** tests (ADR 0003).
- vitest 5.1.2 con 3 suites (`unit`, `integration`, `live`) y umbrales de cobertura por paquete. Los tests resuelven `@qakb/*` a `src` mediante alias.
- `@qakb/core`: `AppError` y `ConfigError` con códigos estables, `loadEnv` con zod (mensajes legibles y sin valores), y `createLogger` con pino, `correlationId` y redacción de secretos hasta **4** niveles.
- Infraestructura:
  - `infra/docker-compose.yml` con `pgvector/pgvector:0.8.7-pg18-trixie` y healthcheck;
  - migraciones SQL con node-pg-migrate 9.0.0; la migración `0001` crea `vector` y `unaccent`;
  - `db:up`, `db:down` y `db:migrate` multiplataforma.
- CLI `qakb doctor`, que valida el entorno.
- CI en `.github/workflows/ci.yml`:
  - job `verify`;
  - job `integration` con servicio pgvector, migraciones up/down/up y testcontainers.
  - `ci/README.md` anuncia Azure Pipelines y Jenkins para la etapa 10.
- `tools/infra-consistency.test.ts` comprueba que la imagen sea la misma en compose y CI, que todas las dependencias tengan versión exacta y que `.nvmrc`, `engines` y `packageManager` sean coherentes.
- Documentación: `README.md` (requisitos de Docker para testcontainers en Windows), `ci/README.md` y ADR 0002 y 0003.

## Pendiente

- **`.env.example`:** la configuración de permisos impide que el agente escriba archivos `.env*`. Su contenido está en el README, en la sección "Variables de entorno". El humano debe crearlo copiando ese bloque.
- **CI en GitHub:** el repo no tiene remoto, así que el workflow no se ha ejecutado nunca en GitHub. Solo se validó localmente lo que ejecuta (`verify`, `db:migrate` y `test:integration`).
- Etapa 2: modelo de dominio, puertos y `project.yaml`.

## Deuda técnica

- `minimumReleaseAgeExclude: eslint-config-prettier@10.1.9` en `pnpm-workspace.yaml`. Se puede quitar cuando la versión supere la antigüedad mínima de pnpm.
- `typescript` fijado en 6.0.3 hasta que typescript-eslint soporte TS ≥ 6.1 o 7.
- El workflow de CI no tiene lint de sintaxis propio (actionlint). Se valorará en la etapa 10 junto con las demás plantillas.

## Riesgos abiertos

- `nvm use` cambia la versión de Node **global** en la máquina: otros proyectos ahora usan la 24.
- El primer `test:integration` necesita Docker Desktop en marcha y acceso a Docker Hub.

## Plan de etapas

| #   | Etapa                                     | Depende de                     | Riesgo principal                                                         |
| --- | ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| 1   | Monorepo, calidad, infraestructura ✅     | 0                              | —                                                                        |
| 2   | Dominio, puertos, project.yaml            | 1                              | Un mal diseño de los puertos afecta a todas las etapas siguientes        |
| 3   | Ingesta, normalización, PII               | 2                              | Falsos positivos o negativos de PII; AST de tests                        |
| 4   | Chunking y contextualización              | 3                              | Coste del LLM; determinismo del caché                                    |
| 5   | Embeddings, pgvector, ingesta incremental | 2, 4                           | Convergencia tras un fallo; bloqueo por advisory lock; mezcla de modelos |
| 6   | Recuperación híbrida y citas              | 5                              | Calidad léxica con contenido mixto español/inglés; presupuesto por tipo  |
| 7   | Servidor MCP `team-knowledge`             | 6                              | Cambios del SDK v2 y de la especificación 2026-07-28                     |
| 8   | App demo, Playwright y Test Agents        | 7                              | Herramienta joven; el healer no debe relajar aserciones                  |
| 9   | Evaluación continua                       | 6 (8 para los tests generados) | Tamaño del golden set; coste del embedder real                           |
| 10  | Trackers, CI, OTel                        | 5, 9                           | APIs y permisos externos; escritura solo como borrador                   |
| 11  | Multiproyecto y release 1.0               | todas                          | Fugas entre proyectos; benchmark de 10K documentos                       |
