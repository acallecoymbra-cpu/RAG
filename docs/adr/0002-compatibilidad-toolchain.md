# ADR 0002 — Compatibilidad de toolchain para la etapa 1

- **Estado:** propuesto (pendiente de que el humano apruebe el plan de la etapa 1)
- **Fecha:** 2026-11-26
- **Etapa:** 1
- **Decisores:** responsable del proyecto (humano) + agente

## Contexto

Antes de planificar la etapa 1 hay que confirmar que el stack del ADR 0001 (Node 24, TypeScript 6.0, zod 4, MCP v2) funciona en conjunto. Se verifica en el registro npm, en Docker Hub y en la documentación oficial.

## Hallazgos verificados (2026-11-26)

### 1. typescript-eslint y TypeScript 6.0

`typescript-eslint` **8.74.0** es una versión estable, no beta. Sus peers son `typescript: ">=4.8.4 <6.1.0"` y `eslint: "^8.57.0 || ^9.0.0 || ^10.0.0"`, así que **TS 6.0.x tiene soporte estable**. No hace falta Biome ni volver a TS 5.x.

Restricción derivada: fijar `typescript` en **6.0.3** exacto. TS 6.1 o 7.x rompen el peer y se revisarán en otro ADR.

### 2. Opciones de tsconfig deprecadas o eliminadas en TS 6.0

Fuentes: el anuncio de TS 6.0 en devblogs.microsoft.com y las release notes del handbook.

| Opción o valor                                                   | Estado en 6.0                                     |
| ---------------------------------------------------------------- | ------------------------------------------------- |
| `target: "es5"`                                                  | deprecada (el objetivo mínimo pasa a ES2015)      |
| `downlevelIteration` (con cualquier valor)                       | deprecada; usarla produce un error de deprecación |
| `moduleResolution: "node"` / `"node10"`                          | deprecada                                         |
| `moduleResolution: "classic"`                                    | eliminada                                         |
| `module: "amd"`, `"umd"`, `"systemjs"`, `"none"`                 | ya no se admiten                                  |
| `baseUrl`                                                        | deprecada; deja de ser raíz de resolución         |
| `outFile`                                                        | eliminada                                         |
| `esModuleInterop: false` / `allowSyntheticDefaultImports: false` | ya no se pueden poner en `false`                  |
| `alwaysStrict: false`                                            | deprecada                                         |

Además cambian estos valores por defecto: `strict` pasa a `true`, `module` a `esnext`, `target` a `es2025`, `types` a `[]` y `rootDir` al directorio del `tsconfig.json`; `noUncheckedSideEffectImports` pasa a `true` y `libReplacement` a `false`. Si `tsc` recibe archivos por línea de comandos habiendo un `tsconfig.json`, da el error TS5112.

**Decisión:** el `tsconfig.base.json` no usa ninguna de las opciones de la tabla y **tampoco** `ignoreDeprecations`. Declara de forma explícita (sin depender de los nuevos valores por defecto):

- `module: "nodenext"`, `moduleResolution: "nodenext"`, `target: "es2024"`, `lib: ["es2024"]`, `types: ["node"]`;
- `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`;
- `verbatimModuleSyntax`, `isolatedModules`;
- `composite` y `rootDir: "src"` en cada paquete.

`es2024` se elige porque Node 24 lo soporta por completo. `es2025` queda para cuando haga falta.

### 3. SDK de MCP v2, zod 4 y Node 24

- `@modelcontextprotocol/server` y `@modelcontextprotocol/client` **2.4.0**:
  - `peerDependencies`: `{ zod: "^4.2.0" }`, compatible con zod **4.6.7**;
  - `engines.node`: `>=20`, compatible con Node 24.
- `@anthropic-ai/sdk` **1.14.0** declara como peer `zod: "^3.25.0 || ^4.0.0"`, también compatible.

### 4. vitest, testcontainers, pgvector y Node 24

| Paquete                                     | Versión | engines                               | ¿Node 24? |
| ------------------------------------------- | ------- | ------------------------------------- | --------- |
| vitest / @vitest/coverage-v8                | 5.1.2   | `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0` | sí        |
| testcontainers / @testcontainers/postgresql | 12.2.2  | `>=22.22`                             | sí        |
| eslint                                      | 10.15.0 | `^20.19.0 \|\| ^22.13.0 \|\| >=24`    | sí        |
| typescript-eslint                           | 8.74.0  | `^18.18 \|\| ^20.9 \|\| >=21.1`       | sí        |
| pg                                          | 8.23.1  | `>=16`                                | sí        |
| pnpm                                        | 12.23.0 | `>=18`                                | sí        |

- **Imagen de pgvector:** se fija en **`pgvector/pgvector:0.8.7-pg18-trixie`**, con el tag de versión completo y nunca `latest` ni `pg18`. Existen tags de pg13 a pg19 para 0.8.7. Se elige PG 18 en lugar de 19 porque es la mayor con más tiempo en producción; se puede revisar.
  - La imagen corre en un contenedor, así que la versión de Node no le afecta.
  - `unaccent` viene en `contrib` de la imagen oficial de Postgres; se verifica en la migración inicial.
- **Corepack:** Node 24.22.3 lo incluye (está en `node_modules/corepack` de la instalación). Desde Node 25 deja de incluirse, lo que no afecta a Node 24.
  - `packageManager` se fija en `pnpm@12.23.0`. La versión local actual es 12.18.0 y corepack la sustituye por la fijada.

### 5. Entorno local detectado

- **Windows 11, nativo.** nvm-windows 1.2.2 con Node 20.20.2 (activa), 22.23.4 y 24.22.3.
- **WSL2:** solo tiene las distros de servicio `docker-desktop` y `podman-dz-internal`, ambas detenidas. **No hay distro Linux de trabajo** (Ubuntu) ni `fnm`.
- **Docker Desktop:** instalado, pero **el daemon no estaba en marcha** (`dockerDesktopLinuxEngine` no responde).

## Decisión

Se adopta el toolchain de las tablas anteriores con versiones exactas. El entorno de desarrollo queda pendiente de que el humano lo confirme (ver el plan de la etapa 1). Hasta entonces, la opción propuesta es **Windows nativo con nvm-windows + Docker Desktop**, con CI en Ubuntu.

## Alternativas consideradas

| Alternativa                         | Por qué no                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Biome en lugar de ESLint + Prettier | typescript-eslint ya soporta TS 6.0, y Biome no tiene una regla madura de límites de importación por dependencias declaradas. |
| Fijar TS 5.9                        | Innecesario, porque hay soporte estable para 6.0.                                                                             |
| `ignoreDeprecations: "6.0"`         | Esconde problemas que TS 7 convertirá en errores.                                                                             |
| WSL2 + fnm                          | No hay distro de trabajo instalada. Sería una alternativa válida si el humano la prefiere.                                    |

## Consecuencias

- Hay que mantener `typescript` por debajo de 6.1 mientras typescript-eslint no amplíe su peer. Renovate o Dependabot deben respetarlo.
- `pnpm doctor:env` controla que Node y pnpm coincidan con lo fijado.
- testcontainers necesita el daemon de Docker en marcha. Queda documentado en el README.

## Cómo se verifica

- `pnpm doctor:env` en verde;
- `pnpm verify` en verde;
- `tsc --showConfig` sin opciones deprecadas;
- un test de integración que levanta `pgvector/pgvector:0.8.7-pg18-trixie` con testcontainers.
