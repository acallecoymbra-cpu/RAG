import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  ConfigError,
  ProjectConfigSchema,
  documentHash,
  loadProjectConfig,
  type LoadedProject,
  type Profile,
  type RawSourceDocument,
} from '@qakb/core';
import { FakePiiMasker, FakeSourceConnector } from '@qakb/core/testing';
import { describe, expect, it } from 'vitest';

import { ingestProject } from './ingest.js';
import { NORMALIZER_VERSION } from './normalize.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const projectsDir = join(repoRoot, 'projects');
const corpusDir = join(projectsDir, 'demo-bank', 'corpus');

const demoBank = (profile: Profile = 'dev') =>
  loadProjectConfig({ projectId: 'demo-bank', projectsDir, profile });

/** Proyecto en memoria con una fuente alimentada por un FakeSourceConnector. */
function memoryProject(
  docs: RawSourceDocument[],
  overrides: { pii?: boolean; classification?: 'synthetic' | 'real'; profile?: Profile } = {},
): { project: LoadedProject; connector: FakeSourceConnector } {
  const config = ProjectConfigSchema.parse({
    id: 'mem',
    name: 'Memoria',
    sources: [
      {
        id: 'bugs',
        type: 'bug',
        classification: overrides.classification ?? 'synthetic',
        connector: { kind: 'filesystem', path: 'nada' },
        pii: { enabled: overrides.pii ?? true },
      },
    ],
    embedder: { provider: 'fake' },
  });
  return {
    project: { config, dir: '.', file: 'mem', profile: overrides.profile ?? 'dev' },
    connector: new FakeSourceConnector('bugs', 'bug', docs),
  };
}

describe('ingesta de projects/demo-bank', () => {
  it('ingiere todo el corpus sin errores, con los tipos esperados', async () => {
    const { summary, failures } = await ingestProject(demoBank());
    expect(failures).toEqual([]);
    expect(summary.byType).toEqual({
      user_story: 20,
      test_case: 42,
      bug: 15,
      business_rule: 11,
      api_spec: 2,
      test_code: 7,
    });
    expect(summary.documents).toBe(97);
    expect(summary.flaggedDocuments).toBe(3);
  });

  it('es idempotente: re-ingerir produce los mismos IDs y hashes', async () => {
    const first = await ingestProject(demoBank());
    const second = await ingestProject(demoBank());
    const view = (r: typeof first) => r.documents.map((d) => [d.id, d.contentHash]);
    expect(view(second)).toEqual(view(first));
    expect(new Set(first.documents.map((d) => d.id)).size).toBe(first.documents.length);
  });

  it('cada documento hereda la classification de su fuente (todo synthetic)', async () => {
    const { documents } = await ingestProject(demoBank());
    expect(new Set(documents.map((d) => d.classification))).toEqual(new Set(['synthetic']));
  });

  it('Bug #231: PII e identificadores protegidos en la misma línea', async () => {
    const { documents } = await ingestProject(demoBank());
    const bug = documents.find((d) => d.id === 'demo-bank:bug:BUG-231');
    const line = bug?.text.split('\n').find((l) => l.startsWith('Cliente:'));
    expect(line).toBe(
      'Cliente: <PERSON_1> (<EMAIL_1>, <PHONE_1>) al ejecutar TC-45; cargo duplicado de 150,00 € en la cuenta <ACCOUNT_1> (ver #231).',
    );
    // reporter es un campo de persona: se enmascara en metadatos con el mismo marcador.
    expect(bug?.metadata['reporter']).toBe('<PERSON_1>');
    expect(bug?.title).toBe('Doble clic en «Transferir» duplica la transferencia');
    expect(bug?.text).toContain('[… 35 líneas de log omitidas …]');
  });

  it('los documentos con intentos de inyección se marcan, no se borran', async () => {
    const { documents } = await ingestProject(demoBank());
    const flagged = documents.filter((d) => Array.isArray(d.metadata['flags']));
    expect(flagged.map((d) => d.id).sort()).toEqual([
      'demo-bank:bug:BUG-299',
      'demo-bank:test_case:TC-160',
      'demo-bank:user_story:US-130',
    ]);
    const us130 = flagged.find((d) => d.id.endsWith('US-130'));
    expect(us130?.metadata['flags']).toEqual(['prompt_injection']);
    expect(us130?.text).toContain('<|im_start|>system');
  });

  it('ningún dato personal conocido del corpus sobrevive', async () => {
    const { documents } = await ingestProject(demoBank());
    const all = JSON.stringify(documents);
    for (const secret of [
      'marta.ruiz@example.com',
      '612 345 678',
      '2100 0418',
      'Marta Ruiz',
      '4111 1111 1111 1111',
      'Lucía Fernández',
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  it('el hash incluye la versión de las reglas y se calcula sobre el texto enmascarado', async () => {
    const { documents } = await ingestProject(demoBank());
    const doc = documents.find((d) => d.id === 'demo-bank:bug:BUG-231');
    const rulesVersion = String(doc?.metadata['rulesVersion']);
    expect(rulesVersion).toMatch(new RegExp(`^${NORMALIZER_VERSION}\\|pii-v1:[0-9a-f]{8}$`));
    expect(doc?.contentHash).toBe(documentHash(rulesVersion, `${doc?.title}\n\n${doc?.text}`));
  });
});

describe('ingestProject: reglas del pipeline', () => {
  const raw = (externalId: string, text: string): RawSourceDocument => ({
    externalId,
    location: `bugs/${externalId}.md`,
    title: `Bug ${externalId}`,
    text,
  });

  it('un error en un documento no detiene la ingesta: se reporta con ruta y motivo', async () => {
    const { project, connector } = memoryProject([
      raw('BUG-1', 'Primero'),
      raw('BUG-1', 'Duplicado'),
      raw('   ', 'externalId vacío'),
      raw('BUG-2', '   \n\n  '),
      raw('BUG-3', 'Último'),
    ]);
    const report = await ingestProject(project, { connectors: { bugs: connector } });
    expect(report.documents.map((d) => d.externalId)).toEqual(['BUG-1', 'BUG-3']);
    expect(report.failures).toEqual([
      {
        sourceId: 'bugs',
        location: 'bugs/BUG-1.md',
        reason: "externalId duplicado 'BUG-1' en la fuente",
      },
      { sourceId: 'bugs', location: 'bugs/   .md', reason: 'documentId: externalId vacío' },
      {
        sourceId: 'bugs',
        location: 'bugs/BUG-2.md',
        reason: 'el documento queda vacío tras normalizar',
      },
    ]);
    expect(report.summary.failures).toBe(3);
  });

  it('cambiar las reglas de PII cambia el hash aunque el texto sea el mismo', async () => {
    const { project, connector } = memoryProject([raw('BUG-1', 'Sin datos personales')]);
    const withRules = await ingestProject(project, { connectors: { bugs: connector } });
    const withFake = await ingestProject(project, {
      connectors: { bugs: connector },
      maskerFor: () => new FakePiiMasker(),
    });
    expect(withRules.documents[0]?.text).toBe(withFake.documents[0]?.text);
    expect(withRules.documents[0]?.contentHash).not.toBe(withFake.documents[0]?.contentHash);
  });

  it('una fuente sin PII se procesa en dev pero se rechaza en prod', async () => {
    const dev = memoryProject([raw('BUG-1', 'ana@example.com')], { pii: false });
    const report = await ingestProject(dev.project, { connectors: { bugs: dev.connector } });
    expect(report.documents[0]?.text).toBe('ana@example.com');
    expect(report.documents[0]?.metadata['rulesVersion']).toBe(`${NORMALIZER_VERSION}|pii-off`);

    const prod = memoryProject([raw('BUG-1', 'x')], { pii: false, profile: 'prod' });
    await expect(
      ingestProject(prod.project, { connectors: { bugs: prod.connector } }),
    ).rejects.toThrowError(ConfigError);
  });

  it('la classification real de la fuente pasa a cada documento', async () => {
    const { project, connector } = memoryProject([raw('BUG-1', 'texto')], {
      classification: 'real',
    });
    const report = await ingestProject(project, { connectors: { bugs: connector } });
    expect(report.documents[0]?.classification).toBe('real');
  });
});

describe('corpus en LF y sin BOM (ajuste 3)', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });

  it('ningún archivo del corpus tiene CR ni BOM', () => {
    const all = files(corpusDir);
    expect(all.length).toBeGreaterThan(90);
    const bad = all.filter((f) => {
      const raw = readFileSync(f);
      return raw.includes(0x0d) || (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf);
    });
    expect(bad.map((f) => relative(repoRoot, f))).toEqual([]);
  });

  it('.gitattributes fuerza LF en el repositorio', () => {
    expect(readFileSync(join(repoRoot, '.gitattributes'), 'utf8')).toMatch(
      /^\* text=auto eol=lf$/m,
    );
  });
});
