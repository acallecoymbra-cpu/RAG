# Arquitectura

QA Knowledge Agent sigue una **arquitectura hexagonal** (puertos y adaptadores). `@qakb/core` define el dominio y los **puertos** (interfaces). Los demás paquetes aportan **adaptadores** que implementan esos puertos contra servicios reales, y la aplicación (CLI, servidor MCP) los conecta según `projects/<id>/project.yaml`.

## Puertos y adaptadores

```mermaid
flowchart LR
  subgraph apps["Aplicaciones"]
    CLI["apps/cli<br/>qakb"]
    MCP["packages/mcp-knowledge<br/>servidor MCP de solo lectura"]
  end

  subgraph core["@qakb/core"]
    direction TB
    DOM["Dominio (zod)<br/>SourceDocument · Chunk<br/>RetrievedChunk · Query"]
    CFG["Configuración<br/>project.yaml + perfiles<br/>política de datos"]
    subgraph ports["Puertos"]
      P1["SourceConnector"]
      P2["PiiMasker"]
      P3["Chunker · Contextualizer"]
      P4["Embedder"]
      P5["VectorStore"]
      P6["Reranker"]
      P7["LlmClient"]
      P8["TicketTracker · CiProvider"]
      P9["Clock · IdGenerator"]
    end
    FAKES["@qakb/core/testing<br/>fakes deterministas"]
  end

  subgraph adapters["Adaptadores (otros paquetes)"]
    A1["ingest: filesystem, Azure DevOps, Jira"]
    A2["ingest: enmascarado de PII"]
    A3["chunking: estructural + contextualización"]
    A4["embeddings: Voyage · OpenAI · local (TEI/Ollama)"]
    A5["store: pgvector · Qdrant"]
    A6["retrieval: rerank Voyage"]
    A7["llm: Anthropic"]
    A8["integrations: Azure DevOps · Jira · GitHub Actions · Azure Pipelines · Jenkins"]
  end

  CLI --> core
  MCP --> core
  A1 -. implementa .-> P1
  A2 -. implementa .-> P2
  A3 -. implementa .-> P3
  A4 -. implementa .-> P4
  A5 -. implementa .-> P5
  A6 -. implementa .-> P6
  A7 -. implementa .-> P7
  A8 -. implementa .-> P8
  FAKES -. implementa .-> ports
```

| Puerto            | Adaptadores reales (etapa)                                                                | Fake (`@qakb/core/testing`)               |
| ----------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------- |
| `SourceConnector` | `FileSystemConnector` y `TestCodeConnector` (3); Azure DevOps y Jira (10)                 | `FakeSourceConnector`                     |
| `PiiMasker`       | `RuleBasedPiiMasker` (3): regex + validadores, IDs protegidos                             | `FakePiiMasker`                           |
| `Chunker`         | `StructuralChunker` (4): por tipo, con fallback por secciones                             | `FakeChunker`                             |
| `Contextualizer`  | `LlmContextualizer` (4): caché `KeyValueCache` en disco, límite de coste                  | `FakeContextualizer`                      |
| `Embedder`        | Voyage, OpenAI y local `/v1/embeddings` (5), en `@qakb/embeddings`                        | `FakeEmbedder` (hash + PRNG, normalizado) |
| `VectorStore`     | `PgVectorStore` (5): transacción por documento, HNSW parcial por dimensión, advisory lock | `InMemoryVectorStore`                     |
| `Reranker`        | Voyage (6)                                                                                | `FakeReranker`                            |
| `LlmClient`       | `AnthropicLlmClient` (4), `@anthropic-ai/sdk` 1.14.0                                      | `FakeLlm`                                 |
| `KeyValueCache`   | `FileKeyValueCache` (4)                                                                   | `InMemoryKeyValueCache`                   |
| `TicketTracker`   | Azure DevOps (principal), Jira (10). Escritura solo como borrador                         | `FakeTicketTracker`                       |
| `CiProvider`      | GitHub Actions y Azure Pipelines (principales), Jenkins (10). Borrador                    | `FakeCiProvider`                          |
| `Clock`           | reloj del sistema                                                                         | `FakeClock`                               |
| `IdGenerator`     | `crypto.randomUUID`                                                                       | `SequentialIdGenerator`                   |

## Flujo de datos

```mermaid
flowchart LR
  SRC["Fuente"] -->|SourceConnector| RAW["RawSourceDocument"]
  RAW -->|normalizar| NORM["texto normalizado"]
  NORM -->|PiiMasker<br/>antes del chunking| DOC["SourceDocument<br/>id + contentHash(rulesVersion)<br/>flags de inyección"]
  DOC -->|¿hash cambió?<br/>VectorStore.getDocumentHashes| CH["Chunker → Contextualizer"]
  CH --> EMB["Embedder (input document)"]
  EMB --> ST["VectorStore.upsert"]
  Q["Query"] --> EQ["Embedder (input query)"]
  EQ --> SV["searchVector"]
  Q --> SL["searchLexical"]
  SV --> RRF["fusión RRF"]
  SL --> RRF
  RRF --> RR["Reranker (opcional)"]
  RR --> OUT["RetrievedChunk[]<br/>contenido NO confiable"]
```

## Reglas que lo garantizan

- **Límites de importación:** `qakb/import-boundaries` (ADR 0003). Un paquete solo importa lo que declara y las subrutas publicadas en `exports`.
- **Núcleo sin SDKs:** `packages/core/src/architecture.test.ts` falla si `core` declara o importa algo distinto de `node:*`, `zod`, `pino` o `yaml`.
- **Configuración validada al arrancar:** `loadProjectConfig` aplica el esquema y las reglas del perfil `dev | ci | prod` (ADR 0004).
- **Política de datos:** solo las fuentes de `dataPolicy.externalProviders.allowedSources` pueden ir a proveedores externos, y nunca una fuente `real` (ADR 0001 y 0004).
- **IDs deterministas:** `documentId`, `chunkId` y `contentHash` (`CLAUDE.md` §5) permiten la ingesta incremental e idempotente.
