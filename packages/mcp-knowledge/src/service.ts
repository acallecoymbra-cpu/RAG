import { randomUUID } from 'node:crypto';

import {
  AppError,
  ConfigError,
  ErrorCode,
  sha256Hex,
  type Embedder,
  type IdExtractor,
  type PiiMasker,
  type ProjectConfig,
  type Reranker,
  type RetrievedChunk,
  type SourceType,
  type StoredDocument,
  type VectorStore,
} from '@qakb/core';
import {
  formatContext,
  maskQuery,
  retrieve,
  settingsFromConfig,
  type QueryExpander,
} from '@qakb/retrieval';

import { Semaphore, ToolAbortedError, runLimited } from './limits.js';

/** Mensaje ÚNICO para un proyecto fuera de la lista permitida o inexistente: no revela cuál es. */
export const PROJECT_UNAVAILABLE = 'Proyecto no disponible.';

/** Pasos que pueden faltar desde el arranque (sin clave, desactivados) o fallar en una llamada. */
export type Via = 'lexical' | 'vector' | 'id' | 'rerank' | 'expansion';

export interface ViaStatus {
  readonly via: Via;
  readonly available: boolean;
  /** Por qué no está disponible (nunca contiene valores de secretos). */
  readonly reason?: string;
}

/** Un proyecto permitido, con sus adaptadores ya construidos por la raíz de composición. */
export interface ProjectRuntime {
  readonly config: ProjectConfig;
  /** El store es compartido por todos los proyectos (un solo pool). */
  readonly store: VectorStore;
  /** Sin embedder (falta la clave, por ejemplo), la búsqueda sigue con las vías léxica y por ID. */
  readonly embedder?: Embedder;
  readonly reranker?: Reranker;
  readonly expander?: QueryExpander;
  readonly masker: PiiMasker;
  readonly ids: IdExtractor;
  /** Pasos no disponibles desde el arranque y por qué (`falta VOYAGE_API_KEY`). */
  readonly unavailable: readonly { readonly via: Via; readonly reason: string }[];
}

/** Logger de auditoría (compatible con pino). Escribe en stderr: stdout es del protocolo. */
export interface AuditLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface KnowledgeServiceOptions {
  /** Proyectos PERMITIDOS (`QAKB_MCP_PROJECTS`). Ningún otro se consulta nunca. */
  readonly projects: ReadonlyMap<string, ProjectRuntime>;
  /** Proyecto por defecto (`QAKB_DEFAULT_PROJECT`): debe estar en `projects`. */
  readonly defaultProject: string;
  readonly audit: AuditLogger;
  readonly maxConcurrent: number;
  readonly toolTimeoutMs: number;
  /** Nonce de los delimitadores (solo tests); por defecto, aleatorio por respuesta. */
  readonly nonce?: () => string;
  /** Reloj en ms (tests). */
  readonly now?: () => number;
}

/** Respuesta de una herramienta: texto para el modelo y datos estructurados, o un error saneado. */
export type ToolResponse =
  | { readonly ok: true; readonly text: string; readonly structured: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export interface SearchInput {
  readonly query: string;
  readonly project?: string | undefined;
  readonly types?: readonly SourceType[] | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly module?: string | undefined;
  readonly includeDeprecated?: boolean | undefined;
  readonly topK?: number | undefined;
}

export interface GetDocumentInput {
  readonly externalId: string;
  readonly project?: string | undefined;
  readonly type?: SourceType | undefined;
}

export interface ProjectSummaryInput {
  readonly project?: string | undefined;
}

/** Error con un mensaje apto para el cliente (sin datos internos). */
class PublicError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** Fragmentos máximos que devuelve `get_document` (un documento enorme no inunda el contexto). */
export const MAX_DOCUMENT_CHUNKS = 50;

const CITE_HINT =
  'Cita el externalId (por ejemplo, BUG-231) de cada bloque que uses en tu respuesta. ' +
  'Sin cita, la afirmación no es verificable.';

/**
 * Lógica de las herramientas del servidor `team-knowledge`, independiente del transporte MCP.
 *
 * - Solo lectura: ninguna operación escribe en el store.
 * - Proyectos: solo los de la lista permitida; cualquier otro recibe {@link PROJECT_UNAVAILABLE}.
 * - Consulta: es entrada no confiable; se enmascara (PII) antes de cualquier proveedor y del log.
 * - Límite de concurrencia y timeout por llamada; errores saneados (sin mensajes internos).
 * - Auditoría en cada llamada: herramienta, proyecto, consulta ENMASCARADA, su hash y la longitud de
 *   la original, duración, vías y resultado. Nunca la consulta original.
 */
export class KnowledgeService {
  private readonly semaphore: Semaphore;
  private readonly now: () => number;

  private readonly options: KnowledgeServiceOptions;

  constructor(options: KnowledgeServiceOptions) {
    this.options = options;
    if (!options.projects.has(options.defaultProject)) {
      const issue = `QAKB_DEFAULT_PROJECT: '${options.defaultProject}' no está en QAKB_MCP_PROJECTS`;
      throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
    }
    this.semaphore = new Semaphore(options.maxConcurrent);
    this.now = options.now ?? (() => performance.now());
  }

  /** Proyectos permitidos, en orden. */
  get projectIds(): string[] {
    return [...this.options.projects.keys()].sort();
  }

  get defaultProject(): string {
    return this.options.defaultProject;
  }

  search(input: SearchInput, signal?: AbortSignal): Promise<ToolResponse> {
    return this.call('search_knowledge', input.project, signal, async (rt, s, audit) => {
      const original = input.query;
      // El enmascarado va primero: el resto (IDs, proveedores, log) solo ve la consulta enmascarada.
      const masked = await maskQuery(rt.masker, original);
      Object.assign(audit, {
        query: masked.query,
        queryLength: original.length,
        queryHash: sha256Hex(masked.query),
        queryPii: masked.queryPii,
      });
      const meta = await rt.store.getIndexMeta(rt.config.id, { signal: s });
      if (!meta) throw new PublicError('El proyecto no está indexado todavía.', 'NOT_INDEXED');
      const startup = [...rt.unavailable];
      let embedder = rt.embedder;
      if (
        embedder &&
        (meta.embeddingModel !== embedder.modelId || meta.dimensions !== embedder.dimensions)
      ) {
        startup.push({ via: 'vector', reason: 'el índice se creó con otro modelo de embeddings' });
        embedder = undefined;
      }
      const settings = settingsFromConfig(rt.config);
      const result = await retrieve(
        {
          store: rt.store,
          ...(embedder ? { embedder } : {}),
          ...(rt.reranker ? { reranker: rt.reranker } : {}),
          ...(rt.expander ? { expander: rt.expander } : {}),
          // Sin `masker`: la consulta ya llega enmascarada (arriba).
          ids: rt.ids,
          logger: { warn: (o, msg) => this.options.audit.warn(o, msg) },
        },
        {
          projectId: rt.config.id,
          query: masked.query,
          settings: input.topK === undefined ? settings : { ...settings, topK: input.topK },
          ...(input.types && input.types.length > 0 ? { sourceTypes: input.types } : {}),
          ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
          ...(input.module !== undefined ? { module: input.module } : {}),
          includeDeprecated: input.includeDeprecated ?? false,
          signal: s,
        },
      );
      // Los motivos de los fallos en la llamada (mensajes de proveedores) solo van al log.
      const degraded = [
        ...startup.map((d) => ({ via: d.via, reason: d.reason })),
        ...result.degraded.map((d) => ({ via: d.via, reason: 'falló durante esta búsqueda' })),
      ];
      const expected = input.types?.length ? [...input.types] : projectTypes(rt.config);
      const nonce = this.nonce();
      const text = formatContext(
        { query: result.query, results: result.results, degraded },
        { nonce, expectedTypes: expected },
      );
      const typesFound: Record<string, number> = {};
      for (const r of result.results) {
        typesFound[r.chunk.sourceType] = (typesFound[r.chunk.sourceType] ?? 0) + 1;
      }
      Object.assign(audit, {
        results: result.results.length,
        degraded: degraded.map((d) => d.via),
        failures: result.degraded,
      });
      return {
        text: `${text}\n\n${CITE_HINT}`,
        structured: {
          project: rt.config.id,
          query: result.query,
          queryPii: masked.queryPii,
          ids: result.ids,
          results: result.results.map((r, i) => resultSummary(r, i + 1)),
          typesFound,
          typesMissing: expected.filter((t) => !(t in typesFound)),
          degraded,
          nonce,
          untrustedContent: true,
        },
      };
    });
  }

  getDocument(input: GetDocumentInput, signal?: AbortSignal): Promise<ToolResponse> {
    return this.call('get_document', input.project, signal, async (rt, s, audit) => {
      const masked = await maskQuery(rt.masker, input.externalId);
      Object.assign(audit, { externalId: masked.query, type: input.type });
      // Solo el índice: nunca se relee la fuente (lo indexado ya está normalizado y enmascarado).
      const docs = await rt.store.getDocument(rt.config.id, input.externalId, {
        ...(input.type ? { sourceType: input.type } : {}),
        signal: s,
      });
      audit['found'] = docs.length;
      const nonce = this.nonce();
      if (docs.length === 0) {
        return {
          text:
            `No hay ningún documento activo con el ID «${masked.query}» en el proyecto ` +
            `'${rt.config.id}'. Usa search_knowledge para encontrar el externalId correcto.`,
          structured: {
            project: rt.config.id,
            externalId: masked.query,
            documents: [],
            nonce,
            untrustedContent: true,
          },
        };
      }
      const pseudo: RetrievedChunk[] = docs.flatMap((d) =>
        d.chunks.slice(0, MAX_DOCUMENT_CHUNKS).map((chunk, i) => ({
          chunk,
          score: 0,
          rank: i + 1,
          matchedBy: ['id' as const],
          scores: {},
          document: {
            externalId: d.externalId,
            title: d.title,
            ...(d.uri !== undefined ? { uri: d.uri } : {}),
          },
        })),
      );
      const text = formatContext(
        { query: `documento ${masked.query}`, results: pseudo, degraded: [] },
        { nonce, expectedTypes: docs.map((d) => d.sourceType) },
      );
      return {
        text: `${text}\n\n${CITE_HINT}`,
        structured: {
          project: rt.config.id,
          externalId: masked.query,
          documents: docs.map(documentSummary),
          nonce,
          untrustedContent: true,
        },
      };
    });
  }

  projectSummary(input: ProjectSummaryInput, signal?: AbortSignal): Promise<ToolResponse> {
    return this.call('project_summary', input.project, signal, async (rt, s) => {
      const id = rt.config.id;
      const [meta, stats, last] = await Promise.all([
        rt.store.getIndexMeta(id, { signal: s }),
        rt.store.stats(id, { signal: s }),
        rt.store.lastRun(id, { signal: s }),
      ]);
      const vias = viaStatuses(rt, meta);
      // Degradado: falta la vía vectorial o algo configurado no se pudo activar (sin clave).
      const degraded =
        vias.some((v) => v.via === 'vector' && !v.available) || rt.unavailable.length > 0;
      const byType: Record<string, { documents: number; chunks: number }> = {};
      for (const [type, n] of Object.entries(stats.byType ?? {})) byType[type] = { ...n };
      const lines = [
        `Proyecto '${id}' (${rt.config.name})${id === this.options.defaultProject ? ', proyecto por defecto' : ''}.`,
        `Proyectos disponibles: ${this.projectIds.join(', ')}.`,
        meta
          ? `Índice: ${meta.embeddingModel} (${meta.dimensions} dimensiones). Documentos: ${stats.documents}; fragmentos: ${stats.chunks}.`
          : 'Índice: el proyecto no está indexado todavía.',
        ...Object.entries(byType)
          .sort()
          .map(([t, n]) => `  ${t}: ${n.documents} documentos, ${n.chunks} fragmentos`),
        last
          ? `Última indexación: ${last.status}, ${(last.finishedAt ?? last.startedAt).toISOString()}.`
          : 'Última indexación: ninguna.',
        `Vías: ${vias.map((v) => `${v.via} ${v.available ? 'disponible' : `NO disponible (${v.reason ?? ''})`}`).join('; ')}.`,
        degraded
          ? 'Modo DEGRADADO: la búsqueda funciona con las vías disponibles (como mínimo, léxica y por ID).'
          : 'Todas las vías configuradas están disponibles.',
      ];
      return {
        text: lines.join('\n'),
        structured: {
          project: id,
          name: rt.config.name,
          isDefault: id === this.options.defaultProject,
          availableProjects: this.projectIds,
          indexed: meta !== undefined,
          ...(meta ? { embeddingModel: meta.embeddingModel, dimensions: meta.dimensions } : {}),
          documents: stats.documents,
          chunks: stats.chunks,
          byType,
          ...(last
            ? {
                lastRun: {
                  status: last.status,
                  startedAt: last.startedAt.toISOString(),
                  ...(last.finishedAt ? { finishedAt: last.finishedAt.toISOString() } : {}),
                },
              }
            : {}),
          vias,
          degraded,
        },
      };
    });
  }

  private nonce(): string {
    return this.options.nonce?.() ?? randomUUID().replace(/-/g, '').slice(0, 24);
  }

  /** Proyecto pedido o el por defecto; fuera de la lista, el mismo error exista o no. */
  private resolve(requested: string | undefined): ProjectRuntime {
    const rt = this.options.projects.get(requested ?? this.options.defaultProject);
    if (!rt) throw new PublicError(PROJECT_UNAVAILABLE, 'PROJECT_UNAVAILABLE');
    return rt;
  }

  /** Envoltorio común: proyecto, concurrencia, timeout, saneado de errores y auditoría. */
  private async call(
    tool: string,
    requestedProject: string | undefined,
    signal: AbortSignal | undefined,
    work: (
      rt: ProjectRuntime,
      signal: AbortSignal,
      audit: Record<string, unknown>,
    ) => Promise<{ text: string; structured: Record<string, unknown> }>,
  ): Promise<ToolResponse> {
    const start = this.now();
    const callId = randomUUID();
    const audit: Record<string, unknown> = { tool, callId };
    let response: ToolResponse;
    try {
      const rt = this.resolve(requestedProject);
      audit['project'] = rt.config.id;
      const out = await runLimited(this.semaphore, this.options.toolTimeoutMs, signal, (s) =>
        work(rt, s, audit),
      );
      response = { ok: true, ...out };
      audit['outcome'] = 'ok';
    } catch (error) {
      const { message, code } = this.publicError(error, callId);
      response = { ok: false, message };
      Object.assign(audit, { outcome: 'error', code });
      if (code === 'PROJECT_UNAVAILABLE') audit['project'] = null;
      if (!(error instanceof PublicError) && !(error instanceof ToolAbortedError)) {
        // Detalle interno solo en el log (stderr), nunca en la respuesta.
        audit['error'] = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
    }
    audit['durationMs'] = Math.round(this.now() - start);
    this.options.audit.info(audit, 'mcp tool call');
    return response;
  }

  private publicError(error: unknown, callId: string): { message: string; code: string } {
    if (error instanceof PublicError) return { message: error.message, code: error.code };
    if (error instanceof ToolAbortedError) {
      return error.reason === 'timeout'
        ? {
            message: `La herramienta superó el tiempo máximo (${this.options.toolTimeoutMs} ms). Inténtalo de nuevo con una consulta más concreta.`,
            code: 'TIMEOUT',
          }
        : { message: 'La llamada se canceló.', code: 'CANCELLED' };
    }
    if (error instanceof AppError && error.code === ErrorCode.RetrievalFailed) {
      return {
        message: 'La búsqueda falló en todas las vías. Inténtalo más tarde.',
        code: error.code,
      };
    }
    const code = error instanceof AppError ? error.code : 'INTERNAL';
    return { message: `Error interno (${code}, llamada ${callId}).`, code };
  }
}

/** Tipos de fuente del proyecto, sin repetir y en orden de configuración. */
function projectTypes(config: ProjectConfig): SourceType[] {
  return [...new Set(config.sources.map((s) => s.type))];
}

function resultSummary(r: RetrievedChunk, n: number) {
  const externalId = r.document?.externalId ?? r.chunk.documentId.split(':').slice(2).join(':');
  return {
    n,
    externalId,
    title: r.document?.title ?? '',
    sourceType: r.chunk.sourceType,
    ...(r.document?.uri !== undefined ? { uri: r.document.uri } : {}),
    documentId: r.chunk.documentId,
    chunkId: r.chunk.id,
    matchedBy: [...r.matchedBy],
    scores: { ...r.scores },
  };
}

function documentSummary(d: StoredDocument) {
  return {
    externalId: d.externalId,
    title: d.title,
    sourceType: d.sourceType,
    ...(d.uri !== undefined ? { uri: d.uri } : {}),
    documentId: d.id,
    contentHash: d.contentHash,
    ...(d.indexedAt ? { indexedAt: d.indexedAt.toISOString() } : {}),
    metadata: { ...d.metadata },
    chunks: d.chunks.slice(0, MAX_DOCUMENT_CHUNKS).map((c) => ({
      chunkId: c.id,
      index: c.index,
      ...(c.tokenCount !== undefined ? { tokenCount: c.tokenCount } : {}),
    })),
    truncated: d.chunks.length > MAX_DOCUMENT_CHUNKS,
  };
}

/** Estado de cada vía de un proyecto: disponible, desactivada o sin clave. */
function viaStatuses(
  rt: ProjectRuntime,
  meta: { embeddingModel: string; dimensions: number } | undefined,
): ViaStatus[] {
  const missing = (via: Via) => rt.unavailable.find((u) => u.via === via)?.reason;
  const status = (via: Via, available: boolean, reason?: string): ViaStatus =>
    available ? { via, available } : { via, available, reason: reason ?? 'no disponible' };
  const vectorReason =
    missing('vector') ??
    (!rt.embedder
      ? 'sin embedder'
      : meta &&
          (meta.embeddingModel !== rt.embedder.modelId ||
            meta.dimensions !== rt.embedder.dimensions)
        ? 'el índice se creó con otro modelo de embeddings'
        : undefined);
  return [
    status('lexical', true),
    status('id', rt.config.ids.patterns.length > 0, 'sin ids.patterns'),
    status('vector', vectorReason === undefined, vectorReason),
    status('rerank', rt.reranker !== undefined, missing('rerank') ?? 'desactivado en project.yaml'),
    status(
      'expansion',
      rt.expander !== undefined,
      missing('expansion') ?? 'desactivada en project.yaml',
    ),
  ];
}
