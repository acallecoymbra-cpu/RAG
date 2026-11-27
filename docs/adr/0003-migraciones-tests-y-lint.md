# ADR 0003 — Migraciones SQL, resolución en tests y regla de límites de importación

- **Estado:** aceptado
- **Fecha:** 2026-11-27
- **Etapa:** 1
- **Decisores:** responsable del proyecto (aprobó el plan de la etapa 1) + agente

## Contexto

La etapa 1 exige migraciones SQL versionadas con una herramienta simple y fijada, una regla de lint que impida imports prohibidos entre paquetes, y scripts multiplataforma sin bash.

## Decisiones

### 1. Migraciones: `node-pg-migrate` 9.0.0 con archivos `.sql` planos

- Viven en `infra/migrations/<timestamp>_<nombre>.sql`, con las secciones `-- Up Migration` y `-- Down Migration` (plantilla oficial de la herramienta).
- Se aplican con la API programática `runner` desde `scripts/db-migrate.ts`, con `checkOrder: true` y la tabla `pgmigrations`. La herramienta usa un advisory lock para impedir migraciones concurrentes.
- El SQL queda legible sin conocer la herramienta. Si se cambia de herramienta, los archivos siguen sirviendo.

### 2. Los tests resuelven `@qakb/*` al código fuente mediante un alias de Vitest

- Cada paquete publica en `exports` la condición `@qakb/source → ./src/index.ts`.
- `tsconfig.test.json` usa `customConditions: ["@qakb/source"]`, así que el typecheck de los tests no necesita compilar antes.
- En Vitest **no** se usa `resolve.conditions`: sustituir las condiciones de Vite rompió la resolución CommonJS de `pg` (`Class extends value [object Module] is not a constructor`). En su lugar, `vitest.config.ts` genera un alias exacto por paquete.
- La compilación (`tsc -b`) resuelve `@qakb/*` a `dist/*.d.ts` mediante las project references.

### 3. Regla ESLint propia `qakb/import-boundaries`

Vive en `tools/eslint-rules/import-boundaries.js` y la prueban **15** casos de RuleTester. Prohíbe:

- importar un `@qakb/*` que no esté declarado en el `package.json` del paquete;
- importar subrutas internas no publicadas en `exports`;
- imports relativos que salgan del paquete;
- que un paquete se importe a sí mismo por nombre.

Se prefirió a `eslint-plugin-boundaries` o `dependency-cruiser` porque son unas **100** líneas sin dependencias nuevas y la regla expresa exactamente la de `CLAUDE.md` §4.

### 4. Scripts en TypeScript ejecutados con el type stripping nativo de Node 24

`scripts/*.ts` se ejecutan con `node scripts/x.ts`, sin `tsx` ni compilación. El tsconfig base activa `erasableSyntaxOnly` para garantizar que solo se usa sintaxis borrable.

### 5. Scripts de instalación de dependencias bloqueados

pnpm 12 bloquea por defecto los scripts de instalación. En `pnpm-workspace.yaml` → `allowBuilds` se deniegan explícitamente:

- `cpu-features` y `ssh2`: aceleración nativa opcional de testcontainers;
- `protobufjs`: comprobación de versión;
- `simple-git-hooks`: los hooks los instala el script `prepare`.

Ninguno hace falta.

## Consecuencias

- Una migración nueva es un archivo `.sql`. El test de integración comprueba que se aplica, que es idempotente y que se puede revertir.
- La regla de límites es local: si cambia la estructura de `packages/` o `apps/`, hay que actualizar la regla y sus tests.
- `minimumReleaseAgeExclude` incluye `eslint-config-prettier@10.1.9`, publicado hace menos del mínimo de antigüedad de pnpm. Se puede quitar en cuanto supere ese mínimo.

## Versiones verificadas (2026-11-27)

| Componente        | Versión                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| node-pg-migrate   | 9.0.0 (peer `pg >=4.3 <9`)                                                           |
| pg                | 8.23.1                                                                               |
| GitHub Actions    | checkout v7.0.1, setup-node v7.1.0, pnpm/action-setup v6.1.1, upload-artifact v7.0.2 |
| pgvector en local | 0.8.7; `unaccent` 1.1 (comprobado con `pg_extension`)                                |

## Cómo se verifica

`pnpm verify`, `pnpm test:integration` y `pnpm db:up && pnpm db:migrate` en verde.
