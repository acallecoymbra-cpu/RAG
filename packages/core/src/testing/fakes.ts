import { chunkId, contentHash, documentHash, documentId } from '../domain/ids.js';
import type { Chunk, RetrievedChunk, SourceDocument, SourceType } from '../domain/types.js';
import type {
  Chunker,
  CiProvider,
  CiRun,
  CiRunRequest,
  Clock,
  Contextualizer,
  DraftRef,
  IdGenerator,
  KeyValueCache,
  LlmClient,
  LlmRequest,
  LlmResponse,
  PiiKind,
  ListOptions,
  PiiMaskInput,
  PiiMasker,
  PiiMaskResult,
  RawSourceDocument,
  Reranker,
  SourceConnector,
  TicketTracker,
  WorkItem,
  WorkItemDraft,
} from '../ports/index.js';
import { lexicalTokens } from '../domain/lexical.js';

/** Reloj fijo que solo avanza cuando el test lo pide. */
export class FakeClock implements Clock {
  private current: Date;

  constructor(start: Date | string = '2026-01-01T00:00:00.000Z') {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** IDs secuenciales: `<prefijo>-1`, `<prefijo>-2`… */
export class SequentialIdGenerator implements IdGenerator {
  private n = 0;
  private readonly prefix: string;

  constructor(prefix = 'id') {
    this.prefix = prefix;
  }

  next(): string {
    this.n += 1;
    return `${this.prefix}-${this.n}`;
  }
}

/** Fuente en memoria que devuelve los documentos dados, en orden. */
export class FakeSourceConnector implements SourceConnector {
  readonly sourceId: string;
  readonly sourceType: SourceType;
  private readonly documents: readonly RawSourceDocument[];

  constructor(sourceId: string, sourceType: SourceType, documents: readonly RawSourceDocument[]) {
    this.sourceId = sourceId;
    this.sourceType = sourceType;
    this.documents = documents;
  }

  async *list(options?: ListOptions): AsyncIterable<RawSourceDocument> {
    for (const doc of this.documents) {
      options?.signal?.throwIfAborted();
      yield await Promise.resolve(doc);
    }
  }
}

/**
 * Enmascarado sencillo por expresiones regulares (emails y teléfonos), con `[EMAIL]` y `[PHONE]`.
 * Solo para tests: el real es `RuleBasedPiiMasker` (@qakb/ingest).
 */
export class FakePiiMasker implements PiiMasker {
  readonly version = 'fake-pii-v1';
  private static readonly RULES: readonly (readonly [PiiKind, RegExp, string])[] = [
    ['email', /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[EMAIL]'],
    ['phone', /\+?\d[\d -]{7,}\d/g, '[PHONE]'],
  ];

  mask(input: PiiMaskInput): Promise<PiiMaskResult> {
    const findings: Partial<Record<PiiKind, number>> = {};
    const texts = input.texts.map((text) => {
      let out = text;
      for (const [kind, regex, token] of FakePiiMasker.RULES) {
        out = out.replace(regex, () => {
          findings[kind] = (findings[kind] ?? 0) + 1;
          return token;
        });
      }
      return out;
    });
    return Promise.resolve({ texts, findings });
  }
}

/** Trocea por párrafos (líneas en blanco). IDs deterministas según CLAUDE.md §5. */
export class FakeChunker implements Chunker {
  readonly version: string = 'fake-chunk-v1';

  chunk(document: SourceDocument): readonly Chunk[] {
    return document.text
      .split(/\n\s*\n/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((text, index) => {
        const hash = contentHash(text);
        return {
          id: chunkId(document.id, index, hash),
          documentId: document.id,
          projectId: document.projectId,
          sourceType: document.sourceType,
          index,
          text,
          contentHash: hash,
          tokenCount: lexicalTokens(text).length,
          metadata: { ...document.metadata, documentHash: document.contentHash },
        };
      });
  }
}

/** Contexto determinista: «Documento: <título>». Cuenta llamadas para probar el caché. */
export class FakeContextualizer implements Contextualizer {
  calls = 0;

  contextualize(document: SourceDocument, chunks: readonly Chunk[]): Promise<readonly Chunk[]> {
    this.calls += 1;
    return Promise.resolve(chunks.map((c) => ({ ...c, context: `Documento: ${document.title}` })));
  }
}

/** Reranker determinista: ordena por términos de la consulta presentes en el fragmento. */
export class FakeReranker implements Reranker {
  rerank(
    query: string,
    candidates: readonly RetrievedChunk[],
    topK: number,
  ): Promise<RetrievedChunk[]> {
    const terms = new Set(lexicalTokens(query));
    const scored = candidates.map((c) => {
      const tokens = new Set(lexicalTokens(c.chunk.text));
      let hits = 0;
      for (const t of terms) if (tokens.has(t)) hits++;
      return { c, score: terms.size === 0 ? 0 : hits / terms.size };
    });
    scored.sort((a, b) => b.score - a.score || a.c.rank - b.c.rank);
    return Promise.resolve(
      scored.slice(0, topK).map(({ c, score }, i) => ({
        ...c,
        score,
        rank: i + 1,
        scores: { ...c.scores, rerank: score },
      })),
    );
  }
}

/**
 * LLM determinista. Devuelve la respuesta registrada para el último mensaje del usuario o, si no
 * hay ninguna, un eco `[fake] <mensaje>`. Registra todas las peticiones.
 */
export class FakeLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  private readonly responses = new Map<string, string>();
  private readonly model: string;

  constructor(model = 'fake-llm') {
    this.model = model;
  }

  /** Registra la respuesta a un mensaje concreto. */
  respond(userMessage: string, text: string): this {
    this.responses.set(userMessage, text);
    return this;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    request.signal?.throwIfAborted();
    this.requests.push(request);
    const last = [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const full = this.responses.get(last) ?? `[fake] ${last}`;
    const words = full.split(/\s+/).filter(Boolean);
    const truncated = words.length > request.maxTokens;
    return Promise.resolve({
      text: truncated ? words.slice(0, request.maxTokens).join(' ') : full,
      model: request.model ?? this.model,
      usage: {
        inputTokens: request.messages.reduce((n, m) => n + m.content.split(/\s+/).length, 0),
        outputTokens: Math.min(words.length, request.maxTokens),
      },
      stopReason: truncated ? 'max_tokens' : 'end_turn',
    });
  }
}

/** Tracker en memoria. Los borradores se guardan, nunca se convierten en tickets reales. */
export class FakeTicketTracker implements TicketTracker {
  readonly drafts: WorkItemDraft[] = [];
  private readonly items: readonly WorkItem[];
  private readonly ids: IdGenerator;

  constructor(
    items: readonly WorkItem[] = [],
    ids: IdGenerator = new SequentialIdGenerator('draft'),
  ) {
    this.items = items;
    this.ids = ids;
  }

  getWorkItem(id: string): Promise<WorkItem | undefined> {
    return Promise.resolve(this.items.find((i) => i.id === id));
  }

  createDraft(draft: WorkItemDraft): Promise<DraftRef> {
    this.drafts.push(draft);
    return Promise.resolve({ draftId: this.ids.next(), status: 'pending_approval' });
  }
}

/** Proveedor de CI en memoria. Las peticiones de ejecución quedan como borradores. */
export class FakeCiProvider implements CiProvider {
  readonly requested: CiRunRequest[] = [];
  private readonly runs: readonly CiRun[];
  private readonly ids: IdGenerator;

  constructor(
    runs: readonly CiRun[] = [],
    ids: IdGenerator = new SequentialIdGenerator('run-draft'),
  ) {
    this.runs = runs;
    this.ids = ids;
  }

  getRun(runId: string): Promise<CiRun | undefined> {
    return Promise.resolve(this.runs.find((r) => r.id === runId));
  }

  requestRun(request: CiRunRequest): Promise<DraftRef> {
    this.requested.push(request);
    return Promise.resolve({ draftId: this.ids.next(), status: 'pending_approval' });
  }
}

/** Construye un SourceDocument válido para tests. */
export function makeDocument(
  overrides: Partial<SourceDocument> & { projectId?: string; sourceType?: SourceType } = {},
): SourceDocument {
  const projectId = overrides.projectId ?? 'demo-bank';
  const sourceType = overrides.sourceType ?? 'user_story';
  const externalId = overrides.externalId ?? 'US-1';
  const text = overrides.text ?? 'Como cliente quiero transferir dinero.';
  return {
    id: documentId(projectId, sourceType, externalId),
    projectId,
    sourceType,
    externalId,
    classification: 'synthetic',
    title: 'Documento de prueba',
    text,
    contentHash: documentHash('test-rules-v1', text),
    metadata: {},
    ...overrides,
  };
}

/** Caché clave-valor en memoria. Cuenta lecturas y escrituras para probar aciertos de caché. */
export class InMemoryKeyValueCache implements KeyValueCache {
  readonly entries = new Map<string, string>();
  hits = 0;
  misses = 0;

  get(key: string): Promise<string | undefined> {
    const value = this.entries.get(key);
    if (value === undefined) this.misses++;
    else this.hits++;
    return Promise.resolve(value);
  }

  set(key: string, value: string): Promise<void> {
    this.entries.set(key, value);
    return Promise.resolve();
  }
}
