# CI

| Plataforma         | Estado                                             | Dónde                                                                                                |
| ------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **GitHub Actions** | principal, activa desde la etapa 1                 | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml): GitHub solo lee los workflows de esa ruta |
| Azure Pipelines    | **pendiente: etapa 10**                            | aquí irá `ci/azure-pipelines.yml`                                                                    |
| Jenkins            | **pendiente: etapa 10**, como plantilla secundaria | aquí irá `ci/Jenkinsfile`                                                                            |

## GitHub Actions (etapa 1)

Corre en `ubuntu-24.04`. Node se toma de `.nvmrc` y pnpm del campo `packageManager`, con caché de pnpm.

- **verify:** `pnpm install --frozen-lockfile` y `pnpm verify`. Publica la cobertura como artefacto.
- **integración:**
  - un servicio Postgres con `pgvector/pgvector:0.8.7-pg18-trixie`, la misma imagen que `infra/docker-compose.yml` (lo comprueba `tools/infra-consistency.test.ts`);
  - `db:migrate` hacia arriba, hacia abajo y otra vez hacia arriba contra ese servicio;
  - `pnpm test:integration`, con testcontainers sobre el Docker del runner.

Las acciones están fijadas a versiones concretas (`@vX.Y.Z`), no a ramas.
