import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { YAMLParseError, parse as parseYaml } from 'yaml';

import { ProjectIdSchema } from '../domain/types.js';
import type { Profile } from '../env.js';
import { ConfigError, InvalidArgumentError, ProjectNotFoundError } from '../errors.js';
import { formatIssuePath, parseOrThrow } from '../validation.js';
import { ProjectConfigSchema, checkProjectRules, type ProjectConfig } from './project.js';

/**
 * Sustituye `${VAR}` por el valor de la variable de entorno en todos los textos del objeto.
 * Las variables ausentes se devuelven como problemas con la ruta exacta (nunca con valores).
 * `$${VAR}` produce el literal `${VAR}`.
 */
export function interpolateEnv(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
): { value: unknown; issues: string[] } {
  const issues: string[] = [];

  const walk = (node: unknown, path: PropertyKey[]): unknown => {
    if (typeof node === 'string') {
      return node.replace(/\$?\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match: string, name: string) => {
        if (match.startsWith('$$')) return match.slice(1);
        const resolved = env[name];
        if (resolved === undefined) {
          issues.push(`${formatIssuePath(path)}: la variable de entorno ${name} no está definida`);
          return match;
        }
        return resolved;
      });
    }
    if (Array.isArray(node)) return node.map((item, i) => walk(item, [...path, i]));
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, [...path, k])]));
    }
    return node;
  };

  return { value: walk(value, []), issues };
}

export interface LoadProjectOptions {
  readonly projectId: string;
  /** Carpeta que contiene `<id>/project.yaml`. Por defecto, `projects` del directorio actual. */
  readonly projectsDir?: string;
  readonly profile: Profile;
  /** Variables para `${VAR}`. Por defecto, `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedProject {
  readonly config: ProjectConfig;
  /** Ruta absoluta o relativa de la carpeta del proyecto (base de las rutas de los conectores). */
  readonly dir: string;
  readonly file: string;
  readonly profile: Profile;
}

/** Congela un objeto en profundidad: la configuración cargada es inmutable. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * Carga y valida `projects/<id>/project.yaml`.
 *
 * 1. Valida el ID (slug; evita rutas como `../x`).
 * 2. Lee el YAML; un error de sintaxis indica línea y columna.
 * 3. Interpola `${VAR}` con el entorno.
 * 4. Valida la forma con zod (mensajes en español y ruta exacta del campo).
 * 5. Comprueba que `id` coincide con la carpeta y aplica las reglas del perfil.
 *
 * Falla con `ProjectNotFoundError` o `ConfigError`. Ningún mensaje incluye valores.
 */
export function loadProjectConfig(options: LoadProjectOptions): LoadedProject {
  const { projectId, profile } = options;
  if (!ProjectIdSchema.safeParse(projectId).success) {
    throw new InvalidArgumentError(
      `ID de proyecto inválido '${projectId}': usa minúsculas, dígitos y guiones`,
    );
  }
  const dir = join(options.projectsDir ?? 'projects', projectId);
  const file = join(dir, 'project.yaml');
  if (!existsSync(file)) throw new ProjectNotFoundError(projectId, file);

  const header = `Configuración inválida en ${file} (perfil ${profile}):`;
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, 'utf8'), { prettyErrors: true });
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const [line, col] = error.linePos?.[0]
        ? [error.linePos[0].line, error.linePos[0].col]
        : [0, 0];
      const issue = `(yaml) línea ${line}, columna ${col}: ${error.code}`;
      throw new ConfigError(`${header}\n  - ${issue}`, [issue], { cause: error });
    }
    throw error;
  }

  const interpolated = interpolateEnv(raw, options.env ?? process.env);
  if (interpolated.issues.length > 0) {
    throw new ConfigError(
      [header, ...interpolated.issues.map((i) => `  - ${i}`)].join('\n'),
      interpolated.issues,
    );
  }

  const config = parseOrThrow(ProjectConfigSchema, interpolated.value, header);
  const issues = checkProjectRules(config, profile);
  if (config.id !== projectId) {
    issues.unshift(`id: debe coincidir con el nombre de la carpeta ('${projectId}')`);
  }
  if (issues.length > 0) {
    throw new ConfigError([header, ...issues.map((i) => `  - ${i}`)].join('\n'), issues);
  }
  return deepFreeze({ config, dir, file, profile });
}
