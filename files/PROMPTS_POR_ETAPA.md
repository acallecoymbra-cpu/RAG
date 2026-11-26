# Prompts para Claude Code — QA Knowledge Agent (RAG + Claude + MCP)

## Cómo usar este kit

1. Crea un repositorio vacío y copia `CLAUDE.md` en la raíz.
2. Abre Claude Code en esa carpeta y pega el **Prompt 0 (arranque)**.
3. Pega **una etapa a la vez**. No pases a la siguiente hasta que:
   - `pnpm verify` esté en verde;
   - Claude haya mostrado los criterios de aceptación con evidencia;
   - tú hayas revisado los commits.
4. Entre etapas, empieza con contexto limpio y pega el **prompt de reanudación** (al final). `PROGRESS.md` y los ADR guardan la memoria del proyecto.
5. Si algo falla, usa el **prompt de corrección**.

Las etapas 0 a 9 construyen un núcleo estable y genérico. La 10 integra herramientas externas y la 11 lo prepara para usarse en varios proyectos.

---

## Prompt 0 — Arranque y descubrimiento (sin escribir código)

```
Vas a construir, por etapas, "QA Knowledge Agent": una plataforma de uso general y multiproyecto que indexa el conocimiento de un equipo de QA (user stories, test cases, bugs, reglas de negocio, specs de API y tests existentes), lo recupera con búsqueda híbrida y lo expone como servidor MCP de solo lectura. Así los agentes de Playwright (planner, generator, healer) generan y mantienen tests basados en ese conocimiento, con revisión humana.

Flujo objetivo:
Fuentes → normalización + enmascarado de PII → chunking estructural → (contextualización opcional) → embeddings → Postgres+pgvector (incremental)
User story → búsqueda híbrida (léxica + vectorial) → fusión RRF → rerank → presupuesto por tipo de documento → contexto con citas → agentes Playwright vía MCP → tests + reporte → revisión humana → CI → borrador de bug en el tracker.

Ejemplo de referencia (solo como proyecto de demo, nunca en el núcleo): una app bancaria con la story "Como cliente quiero transferir dinero entre mis cuentas". El sistema debe recuperar la regla de límite diario, el Bug #231 (transferencia duplicada por doble clic) y el test case TC-45, y a partir de ahí proponer los casos "monto sobre el límite", "doble clic en Confirmar" y "cuenta destino inválida", cada uno citando su fuente.

En esta etapa NO escribas código de producción. Tareas:
1. Lee CLAUDE.md completo y confirma que lo entendiste resumiendo en 10 puntos las reglas que más afectan tu forma de trabajar.
2. Consulta la documentación oficial actual de: Playwright Test Agents y Playwright MCP, el SDK de TypeScript de MCP, pgvector, la API de Anthropic y la de Voyage AI. Reporta las versiones actuales, los comandos de inicialización y cualquier diferencia con lo que asume CLAUDE.md. Si no puedes acceder a algo, dilo explícitamente; no lo supongas.
3. Propón el plan de etapas (usaré las que te iré dando: 1 a 11) señalando riesgos técnicos y dependencias entre etapas.
4. Crea solo estos archivos: PROGRESS.md (etapa actual = 0), docs/adr/0000-template.md y docs/adr/0001-stack-y-arquitectura.md (contexto, decisión, alternativas, consecuencias, versiones verificadas).
5. Hazme como máximo 5 preguntas que bloqueen decisiones importantes (por ejemplo: proveedor de embeddings permitido, si los datos pueden salir a una API externa, tracker y CI que usa mi equipo). Para cada una, propone un valor por defecto razonable.

Detente al terminar y espera mi respuesta.
```

---

## Etapa 1 — Monorepo, puertas de calidad e infraestructura local

```
Etapa 1. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación antes de implementar.

Objetivo: un esqueleto de monorepo que sea imposible de romper sin que alguien se entere.

Alcance:
- pnpm workspaces con los paquetes y apps de la sección 4 de CLAUDE.md (vacíos, pero compilables y con un test de humo cada uno).
- TypeScript estricto con un tsconfig base compartido y project references.
- ESLint + Prettier, con una regla de límites de importación (los paquetes solo importan de core y de sus dependencias declaradas).
- vitest configurado por paquete, con umbrales de cobertura según CLAUDE.md.
- Scripts raíz: verify, test, test:integration, test:live, build, lint, typecheck, format, db:up, db:down, db:migrate.
- infra/docker-compose.yml con Postgres + pgvector (imagen con versión fijada) y healthcheck. Migraciones SQL versionadas con una herramienta simple y fijada (regístrala en un ADR).
- .nvmrc, engines, .env.example, .gitignore y .editorconfig.
- Carga de configuración de entorno validada con zod en packages/core: falla al arrancar con un mensaje claro si falta una variable.
- Logger pino compartido con redacción automática de campos sensibles (apiKey, token, password, authorization).
- CI base (GitHub Actions en ci/ o .github/workflows) que ejecute pnpm verify y los tests de integración con servicio Postgres.
- Hooks de pre-commit (lint-staged) livianos.

Fuera de alcance: lógica de negocio.

Criterios de aceptación:
- `pnpm install && pnpm verify` en verde desde un clon limpio.
- `pnpm db:up && pnpm db:migrate` crea la extensión vector y unaccent.
- Un import prohibido entre paquetes hace fallar el lint (demuéstralo con un test o un ejemplo temporal que luego reviertas).
- Que falte una variable de entorno obligatoria produce un error legible (demuéstralo).
- Ningún secreto aparece en logs (test de redacción).

Al final: actualiza PROGRESS.md, muestra la evidencia de cada criterio y detente.
```

---

## Etapa 2 — Modelo de dominio, puertos y configuración por proyecto

```
Etapa 2. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: el contrato estable sobre el que se apoyará todo lo demás.

En packages/core:
1. Tipos de dominio (con esquemas zod como fuente de verdad):
   - SourceDocument { id, projectId, sourceType: 'user_story'|'test_case'|'bug'|'business_rule'|'api_spec'|'test_code'|'other', externalId, title, body, fields (record), metadata { module, tags, status, severity?, priority?, version?, updatedAt, url? }, contentHash }
   - Chunk { id, documentId, projectId, sourceType, index, text, contextualPrefix?, metadata, contentHash, tokenCount }
   - RetrievedChunk { chunk, scores { lexical?, vector?, fused, rerank? }, citation { documentId, externalId, title, url? } }
   - Query { projectId, text, types?, filters?, budget? }
2. Puertos (interfaces) documentados con TSDoc:
   - SourceConnector, PiiMasker, Chunker, Contextualizer, Embedder (expone modelId y dimensions), VectorStore (upsert, deleteByDocument, searchVector, searchLexical, getDocumentHashes, stats), Reranker, LlmClient, TicketTracker, CiProvider, Clock, IdGenerator.
3. Fakes deterministas para cada puerto en packages/core/testing (exportados para que otros paquetes los usen en tests). FakeEmbedder debe producir vectores reproducibles a partir del texto (por ejemplo, un hash con semilla, normalizado) y respetar la dimensión configurada.
4. Errores tipados con códigos estables.
5. Esquema de project.yaml (zod) con:
   - id, nombre, idioma(s);
   - fuentes (lista de conectores con su configuración);
   - pii (habilitado, reglas, perfil);
   - chunking por sourceType;
   - embedder (proveedor, modelo, dimensiones, batchSize);
   - store;
   - retrieval (candidatos por vía, rrfK, reranker, presupuesto por tipo, máximo de tokens de contexto);
   - e2e (baseUrl, allowlist de hosts);
   - integraciones (tracker, ci), todas opcionales.
   Incluye valores por defecto sensatos y un perfil (dev | ci | prod) que endurece las reglas (por ejemplo, PII obligatorio en prod).
6. Cargador de proyectos: resuelve projects/<id>/project.yaml, interpola ${ENV_VAR} y valida. Los errores indican la ruta exacta del campo inválido.
7. projects/demo-bank/project.yaml de ejemplo y projects/_template/project.yaml comentado.

Criterios de aceptación:
- Tests de esquema: casos válidos, inválidos con mensajes claros, valores por defecto aplicados y endurecimiento en el perfil prod.
- Ningún tipo de core importa SDKs externos.
- Cobertura de core ≥ 80 %.
- docs/architecture.md con un diagrama Mermaid de puertos y adaptadores.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 3 — Ingesta, normalización y enmascarado de PII

```
Etapa 3. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: convertir fuentes heterogéneas en SourceDocument limpios, estables y sin PII.

1. Corpus sintético en projects/demo-bank/corpus/:
   - ~20 user stories, ~40 test cases, ~15 bugs y ~10 reglas de negocio, en Markdown con front-matter YAML;
   - debe incluir la regla de límite diario por transferencia, el Bug #231 (doble clic duplica la transferencia), el TC-45 (transferencia exitosa) y validación de cuenta destino;
   - añade ruido realista: documentos obsoletos (status: deprecated), una regla con versión antigua y otra vigente, IDs que se parecen entre sí, y mezcla de español e inglés;
   - PII falsa (correos, teléfonos, números de cuenta tipo IBAN, documentos de identidad) para probar el enmascarado.
2. Conector FileSystemConnector (Markdown + front-matter, JSON y YAML), con mapeo configurable de campos a SourceDocument.
3. Conector TestCodeConnector: extrae cada test (describe/test) de archivos de Playwright usando el AST de TypeScript, no regex.
4. Normalizador: Unicode NFC, espacios, saltos de línea y eliminación de ruido (firmas, logs enormes truncados con una marca explícita). Calcula contentHash sobre el texto normalizado.
5. PiiMasker basado en reglas (regex + validadores, por ejemplo Luhn para tarjetas o checksum IBAN), configurable por proyecto, con reemplazo consistente (<EMAIL_1>, <ACCOUNT_2>…) dentro de un documento. Debe ser un puerto, para poder conectar después un servicio como Presidio.
6. Detección de inyección de prompts: marca (no borra) documentos con patrones sospechosos ("ignora las instrucciones anteriores", etc.) en metadata.flags.

Criterios de aceptación:
- Snapshot tests de normalización.
- Tests de PII con casos positivos y falsos positivos conocidos. En el perfil prod no se puede desactivar.
- Re-ingerir el mismo corpus produce los mismos IDs y hashes (test de idempotencia).
- Un error en un documento no detiene la ingesta: se reporta, con la ruta y el motivo, en un resumen final.
- Comando `pnpm qakb ingest --project demo-bank --dry-run` que muestra cuántos documentos hay por tipo, cuántos se enmascararon y cuántos están marcados.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 4 — Chunking estructural y contextualización

```
Etapa 4. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: chunks que respeten la unidad natural de cada artefacto.

1. Chunker por estrategia según sourceType (configurable en project.yaml):
   - user_story: la story completa (título + descripción + criterios de aceptación). Si supera el límite de tokens, un chunk por criterio de aceptación, repitiendo título y descripción resumida.
   - test_case: uno por caso (precondiciones + pasos + resultado esperado).
   - bug: uno por bug (título, pasos, esperado/obtenido, causa raíz, fix). Los logs se resumen o truncan.
   - business_rule: una regla por chunk, incluyendo su valor y vigencia.
   - api_spec: uno por endpoint (método + ruta + parámetros + respuestas).
   - test_code: uno por test.
   - fallback: por secciones Markdown con solapamiento configurable.
2. Conteo de tokens con un tokenizador aproximado y documentado, con márgenes de seguridad.
3. Contextualizer opcional (técnica de Contextual Retrieval): genera con el LlmClient un prefijo breve (≤ 80 tokens) que sitúa el chunk dentro de su documento y proyecto.
   - Caché persistente por (contentHash del documento, contentHash del chunk, modelo, versión del prompt), para no volver a llamar al LLM si nada cambió.
   - Desactivado por defecto en tests (usa FakeLlm).
   - Control de coste: límite de llamadas por ejecución y concurrencia configurable.
4. El prefijo se usa para los embeddings y la búsqueda léxica, pero se guarda aparte del texto original para poder citar el texto real.

Criterios de aceptación:
- Tests por estrategia con documentos del corpus, incluidos casos límite (vacío, enorme, sin criterios de aceptación).
- Determinismo: la misma entrada produce los mismos chunks e IDs.
- Prueba de caché: la segunda ejecución hace cero llamadas al LLM.
- Cobertura de chunking ≥ 80 %.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 5 — Embeddings, almacén vectorial e indexación incremental

```
Etapa 5. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: indexar de forma incremental, idempotente y segura ante fallos.

1. Adaptadores Embedder:
   - Voyage AI y OpenAI;
   - uno local compatible con servidores de embeddings autohospedados;
   - todos con batching, timeouts, reintentos con backoff y jitter, rate limiting y diferenciación entre embeddings de documento y de consulta (input_type) cuando el proveedor lo soporte.
2. Adaptador PgVectorStore. Esquema con:
   - tablas documents, chunks e index_runs;
   - columna vector con la dimensión configurada;
   - columna tsvector generada (config simple + unaccent);
   - índice HNSW;
   - índices por project_id, source_type y status.
   Registra el modelId y las dimensiones del embedder usados en una tabla de metadatos y **niega mezclar modelos**: si cambia el modelo, exige una reindexación explícita (`--reindex`).
3. Pipeline de indexación incremental:
   - compara los hashes de documentos entre la fuente y el store;
   - documentos nuevos o modificados: re-chunking, embeddings y upsert en una transacción por documento;
   - documentos eliminados en la fuente: borrado (o tombstone, según la configuración);
   - documentos sin cambios: se omiten;
   - registra cada ejecución en index_runs (inicio, fin, contadores, errores);
   - reanudable: si se interrumpe, la siguiente ejecución completa lo pendiente sin duplicar.
4. Bloqueo para evitar dos indexaciones simultáneas del mismo proyecto (advisory lock de Postgres).
5. CLI: `qakb ingest --project <id> [--reindex] [--since <fecha>]` y `qakb doctor` (conectividad, extensiones, coincidencia de dimensiones, conteos y antigüedad del índice).

Criterios de aceptación (tests de integración con testcontainers y FakeEmbedder):
- La primera ingesta indexa todo; la segunda no hace nada; modificar un documento actualiza solo ese; borrar un documento lo elimina.
- Si se simula un fallo a mitad de la ingesta, la siguiente ejecución converge al estado correcto.
- Si cambia el modelo sin `--reindex`, la ingesta falla con un mensaje claro.
- Dos ingestas concurrentes: una espera o falla de forma controlada.
- `qakb doctor` en verde sobre la base local.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 6 — Recuperación híbrida, reranking y contexto con citas

```
Etapa 6. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: dada una user story, devolver el contexto justo, diverso y citable.

1. Pipeline de recuperación en packages/retrieval:
   a. Filtros previos obligatorios: projectId, y status ≠ deprecated salvo que se pida explícitamente. Además, filtros opcionales por módulo, tipos y tags.
   b. Expansión de la consulta opcional (vía LlmClient, con caché), configurable y desactivada por defecto.
   c. Dos vías en paralelo: léxica (tsvector, ts_rank_cd) y vectorial (coseno), con N candidatos cada una (configurable).
   d. Fusión con Reciprocal Rank Fusion (k configurable, por defecto 60).
   e. Reranker opcional (puerto). Adaptadores: Voyage o Cohere, más NoopReranker por defecto.
   f. Presupuesto por tipo de documento (por ejemplo, 3 business_rule + 3 bug + 3 test_case + 2 user_story), rellenando con los mejores restantes si un tipo no alcanza su cuota.
   g. Deduplicación por documentId y límite total de tokens de contexto.
2. Búsqueda exacta de identificadores: si la consulta contiene IDs (TC-45, #231, BUG-123), esos documentos se incluyen con prioridad.
3. Formateador de contexto: cada chunk va delimitado y etiquetado como DATOS NO CONFIABLES, con su cita (externalId, título, tipo, url). Incluye un resumen de qué tipos se encontraron y cuáles no ("no se encontraron reglas de negocio para esta consulta").
4. CLI: `qakb search --project demo-bank "Como cliente quiero transferir dinero entre mis cuentas" [--explain]`. Con `--explain` muestra las puntuaciones de cada vía, la fusión y el rerank.

Criterios de aceptación:
- Tests unitarios de RRF, presupuesto por tipo, deduplicación y límite de tokens.
- Test de integración: la story de transferencia recupera la regla de límite diario, el Bug #231 y el TC-45 dentro del contexto final usando el embedder real configurado. Si no hay credenciales, el test se omite explícitamente con un mensaje y existe una variante con FakeEmbedder que valida al menos la vía léxica y por ID.
- Un documento deprecated no aparece salvo que se pida.
- Un documento de otro proyecto nunca aparece (test de aislamiento).

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 7 — Servidor MCP `team-knowledge` (solo lectura)

```
Etapa 7. Lee CLAUDE.md, PROGRESS.md y los ADR. Antes de planificar, consulta la documentación actual del SDK de TypeScript de MCP. Presenta el plan y espera mi aprobación.

Objetivo: exponer el conocimiento a cualquier cliente MCP de forma segura.

1. Servidor en packages/mcp-knowledge con transporte stdio (obligatorio) y HTTP (opcional, detrás de un flag, con autenticación por token y bind a localhost por defecto).
2. Herramientas, todas de solo lectura, con esquemas zod, descripciones claras para el modelo y límites:
   - search_knowledge(query, project?, types?, module?, limit≤20): contexto formateado con citas;
   - get_document(documentId | externalId, project?): documento completo, ya enmascarado;
   - list_projects() y project_summary(project): conteos por tipo y antigüedad del índice;
   - find_related_bugs(text, project?, limit≤10): atajo útil para el planner.
3. Un proyecto por defecto configurable por variable de entorno, para que el cliente no tenga que pasarlo siempre.
4. Robustez:
   - timeouts por herramienta;
   - errores devueltos como resultados MCP de error con mensajes útiles, nunca trazas internas;
   - logs a stderr (nunca a stdout en modo stdio);
   - límite de tamaño de respuesta.
5. Seguridad:
   - sin herramientas de escritura;
   - el contenido recuperado va siempre envuelto como datos no confiables;
   - registro de auditoría de cada llamada (herramienta, parámetros saneados, duración, número de resultados).
6. Documenta cómo registrarlo como servidor MCP del proyecto con un archivo de configuración MCP versionado en el repo y versiones fijadas.

Criterios de aceptación:
- Tests de las herramientas con un cliente MCP en proceso (SDK oficial) contra fakes.
- Prueba con el inspector oficial de MCP documentada en docs/runbooks/mcp-knowledge.md.
- Entradas inválidas producen errores claros; un límite superior al máximo se recorta o rechaza según la documentación.
- Nada se escribe en stdout salvo el protocolo (test).

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 8 — App de demo, framework de Playwright y Test Agents

```
Etapa 8. Lee CLAUDE.md, PROGRESS.md y los ADR. Antes de planificar, consulta la documentación oficial actual de Playwright Test Agents y Playwright MCP. Registra en un ADR la versión y los comandos verificados. Presenta el plan y espera mi aprobación.

Objetivo: un circuito E2E real donde los agentes usan el conocimiento del equipo.

1. apps/demo-bank: una app pequeña (API + UI simple) de transferencias entre cuentas propias, con datos sintéticos en memoria, reinicio de estado por endpoint de test y atributos accesibles. Bugs sembrables por variable de entorno:
   - BUG_DOUBLE_SUBMIT: el doble clic en Confirmar duplica la transferencia;
   - BUG_LIMIT_OFF_BY_ONE: acepta un monto igual al límite + 1;
   - BUG_INVALID_DEST: acepta una cuenta destino inexistente.
   Por defecto, sin bugs.
2. apps/e2e: framework de Playwright con:
   - Page Object Model, fixtures (usuario autenticado, estado reiniciado) y datos de prueba tipados;
   - configuración por proyecto (baseUrl desde project.yaml, con validación contra la allowlist);
   - trazas, video y screenshots solo en fallos, reintentos solo en CI y reporte HTML + JUnit;
   - specs de referencia escritas a mano para TC-45, que sirvan como ejemplo de estilo para los agentes.
3. Inicializa los Playwright Test Agents para el loop de Claude según la documentación verificada. Configura MCP con playwright-mcp y team-knowledge (versiones fijadas).
4. Instrucciones para los agentes (en el archivo de instrucciones que use el planner, o en un CLAUDE.md dentro de apps/e2e):
   - Planner: antes de planificar, llama a search_knowledge y find_related_bugs con la story. Cada escenario del plan cita su fuente (externalId) o se marca como "sin evidencia: hipótesis". Incluye casos negativos y de concurrencia sugeridos por los bugs históricos.
   - Generator: sigue el estilo de los specs de referencia, usa POM y fixtures, nada de waitForTimeout, y respeta los localizadores accesibles.
   - Healer: puede cambiar localizadores y esperas; NO puede modificar, relajar ni eliminar aserciones. Si cree que la funcionalidad está rota, deja el test fallando, explica por qué y propone un borrador de bug.
5. Script `pnpm e2e:story --project demo-bank --story <archivo>` que deja todo preparado (app levantada, índice actualizado) y documenta los pasos para ejecutar planner → generator → healer con revisión humana entre pasos.

Criterios de aceptación:
- Los specs de referencia pasan contra la app sin bugs y fallan contra la versión con el bug correspondiente (pruébalo en CI con una matriz).
- Ejecuta el flujo de agentes con la story de transferencia y guarda en docs/examples/ el plan generado (con citas) y los specs. Deben aparecer los casos de límite, doble clic y cuenta destino inválida.
- Los specs generados pasan contra la app sin bugs y detectan los tres bugs sembrados. Reporta la tasa real; si alguno no lo detecta, analiza por qué en lugar de forzarlo.
- Un test que intente apuntar a un host fuera de la allowlist falla al arrancar.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 9 — Evaluación continua

```
Etapa 9. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: saber con números si el sistema mejora o empeora.

1. Golden set por proyecto (projects/<id>/eval/golden.yaml): 15–30 consultas (stories) con los externalId esperados y su relevancia (0–2), más casos negativos (consultas sin respuesta en el corpus).
2. Métricas de recuperación calculadas en código propio, deterministas: Recall@k, Precision@k, MRR, nDCG@k y cobertura por tipo de documento.
3. `qakb eval --project <id> [--compare <ejecución previa>]` que:
   - genera un reporte en Markdown y JSON en reports/eval/<fecha>/;
   - muestra la comparación con la línea base;
   - termina con código de salida ≠ 0 si una métrica cae por debajo del umbral configurado en project.yaml.
4. Experimentos reproducibles: la configuración del experimento (embedder, rrfK, reranker, contextualización on/off, presupuesto) se guarda junto al resultado. Incluye un comando para comparar variantes (ablación) en una sola tabla.
5. Evaluación de tests generados (registro manual asistido): tasa de compilación, tasa de paso contra la app sana, detección de bugs sembrados, número de aserciones y aprobación en revisión. Guárdalo en reports/agents/.
6. Integración opcional con una herramienta de evaluación de LLM (promptfoo o RAGAS) para métricas de faithfulness del plan. Debe ser aislada, opcional y documentada; no puede ser requisito de pnpm verify.
7. Un job de CI que ejecute `qakb eval` con FakeEmbedder (regresión de la vía léxica y por ID) y un job manual o nocturno con el embedder real.

Criterios de aceptación:
- Tests unitarios de las métricas con valores calculados a mano.
- Reporte de ablación con al menos: solo léxica, solo vectorial, híbrida, híbrida + rerank, híbrida + contextualización.
- La línea base queda registrada y el umbral activo en CI.

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 10 — Integraciones: trackers, CI y observabilidad

```
Etapa 10. Lee CLAUDE.md, PROGRESS.md y los ADR. Consulta la documentación oficial actual de los servidores MCP y las APIs de Azure DevOps, Jira, Jenkins y Datadog. Registra en un ADR qué existe, qué versión, qué permisos requiere y si es preview o estable. Presenta el plan y espera mi aprobación.

Objetivo: conectar con herramientas reales sin comprometer la estabilidad ni la seguridad.

1. Conectores de ingesta (detrás de SourceConnector, activables por proyecto):
   - Azure DevOps Work Items (stories, bugs, test cases) vía API REST con PAT de solo lectura;
   - Jira (issues por JQL);
   - repositorio git (tests y specs de API).
   Paginación, ingesta incremental por fecha de modificación, rate limiting y mapeo de campos configurable. Tests con respuestas grabadas (fixtures HTTP), nunca contra el servicio real en CI.
2. TicketTracker (Azure DevOps y Jira): solo create_draft_bug.
   - El bug se crea con estado/etiqueta "draft-ai" y sin asignar.
   - Incluye pasos, resultado esperado/obtenido, enlace al trace o reporte, story y fuentes citadas.
   - Deduplicación: antes de crear, busca bugs similares en el índice y en el tracker; si hay uno probable, propone comentar en lugar de crear.
   - Requiere confirmación humana: por defecto modo dry-run, que muestra el payload; solo con `--confirm` lo envía.
3. Plantillas de CI en ci/: Jenkinsfile, azure-pipelines.yml y GitHub Actions. Cada una con etapas install → verify → db → ingest (incremental) → e2e → eval → publicar reportes (JUnit + HTML + trazas), con caché y secretos desde el gestor de la plataforma.
4. Observabilidad:
   - métricas y trazas con OpenTelemetry (duración por etapa de ingesta y recuperación, llamadas y tokens de LLM y embeddings, coste estimado, tamaño del contexto), exportables a cualquier backend compatible, incluido Datadog;
   - correlationId de extremo a extremo.
5. Configuración MCP de ejemplo, documentada (no obligatoria), para usar los servidores MCP oficiales de Jenkins, Azure DevOps y Datadog con permisos mínimos y versiones fijadas, y su runbook de seguridad.

Criterios de aceptación:
- Tests de los conectores con fixtures HTTP, incluidos los casos de paginación, 429 con reintento y 401 con error claro.
- create_draft_bug en dry-run produce un payload validado. Sin `--confirm` no hay ninguna llamada de escritura (test).
- Las tres plantillas de CI son válidas sintácticamente (lint donde exista herramienta) y están documentadas.
- Las trazas OTel se ven localmente con un collector en docker compose (perfil opcional).

Al final: PROGRESS.md, evidencia y detente.
```

---

## Etapa 11 — Endurecimiento, uso multiproyecto y release 1.0

```
Etapa 11. Lee CLAUDE.md, PROGRESS.md y los ADR. Presenta el plan y espera mi aprobación.

Objetivo: que cualquier equipo pueda adoptar la plataforma en menos de una hora.

1. `qakb init --project <id>`: genera projects/<id>/ desde _template de forma interactiva o por flags (fuentes, idioma, proveedor de embeddings, tracker, CI) y valida al terminar.
2. Segundo proyecto de ejemplo, distinto del banco (por ejemplo, "e-commerce checkout" o "pago de servicios"), con su propio corpus y golden set. Debe funcionar solo con configuración, sin tocar código del núcleo. Si hace falta tocar el núcleo, es un defecto de diseño: corrígelo y regístralo en un ADR.
3. Aislamiento multiproyecto: tests que demuestran que un proyecto nunca ve datos de otro (recuperación, MCP y eval). Documenta la opción de bases o esquemas separados por tenant para clientes que lo exijan.
4. Endurecimiento:
   - revisión de dependencias (audit) y licencias;
   - fuzzing ligero de entradas MCP y de project.yaml;
   - tests de inyección de prompts sobre el corpus marcado;
   - límites de recursos;
   - degradación elegante: si falla el reranker o la contextualización, el sistema sigue funcionando y lo reporta.
5. Rendimiento: benchmark reproducible de ingesta y búsqueda (p50/p95) con un corpus sintético de 10 000 documentos, con los resultados en docs/.
6. Documentación final:
   - README con quickstart de 15 minutos;
   - docs/architecture.md actualizado;
   - guía "Adoptar en un nuevo proyecto";
   - guía de seguridad y cumplimiento;
   - guía de operación (reindexar, cambiar de modelo de embeddings, rotar secretos, interpretar el eval);
   - CHANGELOG.
7. Versionado semántico y tag v1.0.0, con notas de release.

Criterios de aceptación:
- Desde un clon limpio, siguiendo solo el README, se llega a `qakb search` funcionando en el proyecto demo.
- El segundo proyecto pasa su eval sobre el umbral y su E2E de referencia.
- pnpm verify, integración, eval y E2E en verde en CI.
- Auditoría sin vulnerabilidades altas o críticas sin justificar.

Al final: PROGRESS.md con el estado final y la deuda técnica priorizada, y detente.
```

---

## Prompt de reanudación (al empezar cada sesión nueva)

```
Retomamos el proyecto QA Knowledge Agent. Lee CLAUDE.md, PROGRESS.md y todos los ADR de docs/adr/. Ejecuta pnpm verify y dime:
(1) en qué etapa estamos y qué quedó pendiente;
(2) el resultado real de verify;
(3) cualquier inconsistencia entre el código y PROGRESS.md.
No cambies nada todavía. Después te daré la siguiente instrucción.
```

## Prompt de corrección (cuando algo falla o no te convence)

```
Detente. Hay un problema: <describe el síntoma, comando y salida>.
1. Reprodúcelo y muéstrame la salida real.
2. Identifica la causa raíz (no el síntoma) y explícala en 3–5 líneas.
3. Propón la corrección mínima y un test de regresión que falle antes y pase después.
4. Espera mi aprobación antes de aplicarla.
No desactives tests, no debilites aserciones y no añadas reintentos para ocultar el error.
```

## Prompt de revisión de etapa (opcional, antes de aprobar)

```
Actúa como revisor senior escéptico de la etapa actual. Revisa el diff completo de la etapa contra CLAUDE.md y sus criterios de aceptación. Lista, por severidad:
- incumplimientos de reglas;
- riesgos de estabilidad (fallos no manejados, falta de timeouts, no determinismo);
- riesgos de seguridad (secretos, PII, inyección, permisos);
- tests débiles o que no prueban lo que dicen;
- deuda técnica.
Para cada punto indica archivo y línea y propone una corrección. No corrijas nada aún.
```
