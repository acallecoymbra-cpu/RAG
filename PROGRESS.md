# PROGRESS — QA Knowledge Agent

**Etapa actual:** 0 cerrada. A la espera de la instrucción de la etapa 1.
**Última actualización:** 2026-11-26

## Hecho

- El humano aceptó todos los valores por defecto. ADR 0001 aceptado y sección 3 de `CLAUDE.md` corregida (Node 24, TS 6.0, zod 4, MCP v2).
- Node **24.22.3** instalado con nvm-windows, junto a la 20.20.2, que sigue siendo la global. `.nvmrc` creado.

- `CLAUDE.md` copiado a la raíz y repositorio git inicializado (rama `main`, sin commits).
- Versiones actuales verificadas en npm y en la documentación oficial. Ver `docs/adr/0001-stack-y-arquitectura.md`.
- Creados `docs/adr/0000-template.md` y `docs/adr/0001-stack-y-arquitectura.md` (propuesto).

## Pendiente

- Activar Node 24 (`nvm use 24.22.3`) al empezar la etapa 1. Es un cambio global en nvm-windows.
- Etapa 1: monorepo, puertas de calidad e infraestructura local.

## Plan de etapas

| #   | Etapa                                     | Depende de                     | Riesgo principal                                                         |
| --- | ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| 1   | Monorepo, calidad, infraestructura        | 0                              | Node 24 sin instalar; Docker/testcontainers en Windows                   |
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

## Riesgos abiertos

- `nvm use` cambia la versión de Node **global** para todos los proyectos de la máquina.
- El MCP `aws-mcp` del entorno no conectó en esta sesión. No afecta a este proyecto.

## Deuda técnica

(ninguna todavía)
