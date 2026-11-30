import { resolve } from 'node:path';

import {
  ConfigError,
  PiiKindSchema,
  SourceDocumentSchema,
  documentHash,
  documentId,
  formatIssuePath,
  maskerProtectedPatterns,
  type LoadedProject,
  type Metadata,
  type PiiKind,
  type PiiMasker,
  type ProjectConfig,
  type SourceConnector,
  type SourceDocument,
  type SourceType,
} from '@qakb/core';

import { FileSystemConnector } from './connectors/filesystem.js';
import { TestCodeConnector } from './connectors/test-code.js';
import { PROMPT_INJECTION_FLAG, detectPromptInjection } from './injection.js';
import { NORMALIZER_VERSION, normalizeText } from './normalize.js';
import { RuleBasedPiiMasker } from './pii/rule-based-masker.js';

type SourceConfig = ProjectConfig['sources'][number];

/** Un documento que no se pudo ingerir: fuente, ubicación y motivo. */
export interface IngestFailure {
  readonly sourceId: string;
  readonly location: string;
  readonly reason: string;
}

export interface IngestSummary {
  readonly documents: number;
  readonly byType: Partial<Record<SourceType, number>>;
  readonly bySource: Readonly<Record<string, number>>;
  /** Documentos con al menos un dato personal enmascarado. */
  readonly maskedDocuments: number;
  /** Ocurrencias enmascaradas por tipo (sin valores). */
  readonly findings: Partial<Record<PiiKind, number>>;
  /** Documentos marcados como posible inyección de prompts. */
  readonly flaggedDocuments: number;
  readonly failures: number;
}

export interface IngestReport {
  readonly documents: readonly SourceDocument[];
  readonly failures: readonly IngestFailure[];
  readonly summary: IngestSummary;
}

export interface IngestOptions {
  /** Conectores por ID de fuente (tests). Por defecto se construyen desde project.yaml. */
  readonly connectors?: Readonly<Record<string, SourceConnector>>;
  /** Enmascarador por fuente (tests o un servicio externo como Presidio). */
  readonly maskerFor?: (source: SourceConfig, config: ProjectConfig) => PiiMasker;
  readonly signal?: AbortSignal;
}

/** Construye el conector de una fuente a partir de su configuración. */
export function connectorFor(source: SourceConfig, projectDir: string): SourceConnector {
  // resolve: admite rutas relativas a la carpeta del proyecto y rutas absolutas.
  const root = resolve(projectDir, source.connector.path);
  switch (source.connector.kind) {
    case 'filesystem':
      return new FileSystemConnector({
        sourceId: source.id,
        sourceType: source.type,
        root,
        include: source.connector.include,
        fields: {
          externalId: source.connector.fields.externalId,
          title: source.connector.fields.title,
          ...(source.connector.fields.body ? { body: source.connector.fields.body } : {}),
        },
      });
    case 'typescript-tests':
      return new TestCodeConnector({
        sourceId: source.id,
        sourceType: source.type,
        root,
        include: source.connector.include,
      });
  }
}

/** Enmascarador por defecto: reglas de la fuente + identificadores protegidos del proyecto. */
export function defaultMaskerFor(source: SourceConfig, config: ProjectConfig): PiiMasker {
  return new RuleBasedPiiMasker({
    detectors: source.pii.detectors,
    protectedPatterns: maskerProtectedPatterns(config),
    personLabels: config.pii.personLabels,
  });
}

/**
 * Enmascarador de las CONSULTAS (etapa 7): la consulta es entrada no confiable y puede traer datos
 * personales. Usa TODOS los detectores (no depende de una fuente) y protege los mismos IDs que la
 * ingesta, para que «TC-45» o «#231» sigan funcionando. No se desactiva con `pii.enabled`.
 */
export function queryMaskerFor(config: ProjectConfig): PiiMasker {
  return new RuleBasedPiiMasker({
    detectors: PiiKindSchema.options,
    protectedPatterns: maskerProtectedPatterns(config),
    personLabels: config.pii.personLabels,
  });
}

/** Textos de los metadatos (escalares de texto y listas) en orden estable. */
function metadataStrings(metadata: Metadata): { key: string; index: number; value: string }[] {
  const out: { key: string; index: number; value: string }[] = [];
  for (const key of Object.keys(metadata).sort()) {
    const value = metadata[key];
    if (typeof value === 'string') out.push({ key, index: -1, value });
    else if (Array.isArray(value)) value.forEach((v, index) => out.push({ key, index, value: v }));
  }
  return out;
}

/**
 * Ingesta (sin escritura): conectores → normalización → enmascarado de PII → hash → validación.
 *
 * - El documento hereda `classification` de su fuente.
 * - En `prod`, una fuente sin PII es un error de configuración aunque llegue hasta aquí.
 * - `contentHash = documentHash(rulesVersion, texto normalizado y enmascarado)` (ADR 0005).
 * - Un documento con errores se reporta (fuente, ruta y motivo) y la ingesta continúa.
 * - Determinista: el mismo corpus produce los mismos IDs y hashes.
 */
export async function ingestProject(
  project: LoadedProject,
  options: IngestOptions = {},
): Promise<IngestReport> {
  const { config, profile } = project;
  const documents: SourceDocument[] = [];
  const failures: IngestFailure[] = [];
  const findings: Partial<Record<PiiKind, number>> = {};
  let maskedDocuments = 0;
  let flaggedDocuments = 0;
  const bySource: Record<string, number> = {};

  for (const [index, source] of config.sources.entries()) {
    if (!source.enabled) continue;
    if (!source.pii.enabled && profile === 'prod') {
      const issue = `${formatIssuePath(['sources', index, 'pii', 'enabled'])}: el enmascarado de PII es obligatorio en el perfil prod`;
      throw new ConfigError(`Ingesta rechazada:\n  - ${issue}`, [issue]);
    }
    const connector = options.connectors?.[source.id] ?? connectorFor(source, project.dir);
    const masker = source.pii.enabled
      ? (options.maskerFor ?? defaultMaskerFor)(source, config)
      : undefined;
    const rulesVersion = `${NORMALIZER_VERSION}|${masker?.version ?? 'pii-off'}`;
    const seen = new Set<string>();
    bySource[source.id] = 0;

    const fail = (location: string, reason: string) =>
      failures.push({ sourceId: source.id, location, reason });
    const list = connector.list({
      onError: (e) => fail(e.location, e.reason),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    for await (const raw of list) {
      const location = raw.location ?? raw.externalId;
      try {
        const id = documentId(config.id, source.type, raw.externalId);
        if (seen.has(id)) {
          fail(location, `externalId duplicado '${raw.externalId}' en la fuente`);
          continue;
        }
        seen.add(id);

        const title = normalizeText(raw.title).replace(/\s*\n\s*/g, ' ');
        const text = normalizeText(raw.text);
        const metadata: Record<string, Metadata[string]> = {};
        for (const [k, v] of Object.entries(raw.metadata ?? {})) {
          metadata[k] = Array.isArray(v)
            ? [...(v as readonly string[])]
            : (v as string | number | boolean);
        }

        let maskedTitle = title;
        let maskedText = text;
        let documentFindings = 0;
        if (masker) {
          const metaTexts = metadataStrings(metadata);
          const personNames = config.pii.personFields.flatMap((field) => {
            const v = metadata[field];
            return typeof v === 'string' ? [v] : Array.isArray(v) ? v : [];
          });
          const result = await masker.mask({
            texts: [title, text, ...metaTexts.map((m) => m.value)],
            personNames,
          });
          [maskedTitle = title, maskedText = text] = result.texts;
          metaTexts.forEach((m, i) => {
            const masked = result.texts[i + 2] ?? m.value;
            const current = metadata[m.key];
            if (m.index < 0) metadata[m.key] = masked;
            else if (Array.isArray(current)) current[m.index] = masked;
          });
          for (const [kind, n] of Object.entries(result.findings) as [PiiKind, number][]) {
            findings[kind] = (findings[kind] ?? 0) + n;
            documentFindings += n;
          }
        }

        const injection = detectPromptInjection(`${maskedTitle}\n${maskedText}`);
        if (injection.length > 0) {
          metadata['flags'] = [PROMPT_INJECTION_FLAG];
          metadata['injectionRules'] = injection;
          flaggedDocuments++;
        }
        if (documentFindings > 0) maskedDocuments++;
        metadata['rulesVersion'] = rulesVersion;
        metadata['piiMasked'] = documentFindings;

        const parsed = SourceDocumentSchema.safeParse({
          id,
          projectId: config.id,
          sourceType: source.type,
          externalId: raw.externalId,
          classification: source.classification,
          title: maskedTitle,
          text: maskedText,
          contentHash: documentHash(rulesVersion, `${maskedTitle}\n\n${maskedText}`),
          metadata,
          ...(raw.uri ? { uri: raw.uri } : {}),
        });
        if (!parsed.success) {
          fail(
            location,
            parsed.error.issues.map((i) => `${formatIssuePath(i.path)}: ${i.message}`).join('; '),
          );
          continue;
        }
        if (parsed.data.text === '') {
          fail(location, 'el documento queda vacío tras normalizar');
          continue;
        }
        documents.push(parsed.data);
        bySource[source.id] = (bySource[source.id] ?? 0) + 1;
      } catch (error) {
        fail(location, error instanceof Error ? error.message : String(error));
      }
    }
  }

  const byType: Partial<Record<SourceType, number>> = {};
  for (const doc of documents) byType[doc.sourceType] = (byType[doc.sourceType] ?? 0) + 1;

  return {
    documents,
    failures,
    summary: {
      documents: documents.length,
      byType,
      bySource,
      maskedDocuments,
      findings,
      flaggedDocuments,
      failures: failures.length,
    },
  };
}
