// @ts-check
/**
 * Regla ESLint `qakb/import-boundaries` (CLAUDE.md §4).
 *
 * Dentro de packages/<x> y apps/<x>:
 *  1. Solo se importan paquetes `@qakb/*` declarados en el package.json del propio paquete.
 *  2. No se importan rutas internas de otro paquete (`@qakb/x/src/...`) salvo subrutas publicadas en su `exports`.
 *  3. Un import relativo no puede salir del directorio del paquete (`../../store/src/...`).
 *  4. Un paquete no se importa a sí mismo por nombre.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SCOPE = '@qakb/';
const WORKSPACE_DIRS = ['packages', 'apps'];

/** @type {Map<string, any>} */
const pkgCache = new Map();

/** @param {string} dir */
function readPkg(dir) {
  if (!pkgCache.has(dir)) {
    const file = join(dir, 'package.json');
    pkgCache.set(dir, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  }
  return pkgCache.get(dir);
}

/**
 * Devuelve { root, workspaceRoot } del paquete que contiene `file`, o null si no está en packages/ ni apps/.
 * @param {string} file
 */
function findPackage(file) {
  const parts = resolve(file).split(sep);
  for (let i = parts.length - 3; i >= 0; i--) {
    if (WORKSPACE_DIRS.includes(parts[i] ?? '')) {
      const root = parts.slice(0, i + 2).join(sep);
      if (readPkg(root)) return { root, workspaceRoot: parts.slice(0, i).join(sep) };
    }
  }
  return null;
}

/** @param {string} workspaceRoot @param {string} name */
function findWorkspacePackageDir(workspaceRoot, name) {
  for (const d of WORKSPACE_DIRS) {
    const dir = join(workspaceRoot, d, name.slice(SCOPE.length));
    if (readPkg(dir)?.name === name) return dir;
  }
  return null;
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Límites de importación entre paquetes del monorepo (CLAUDE.md §4).' },
    schema: [],
    messages: {
      undeclared:
        "'{{target}}' no está declarado en las dependencias de '{{own}}'. Decláralo en su package.json o usa un puerto de @qakb/core.",
      deepImport:
        "'{{source}}' importa una ruta interna de '{{target}}'. Solo se permiten las subrutas publicadas en su campo exports.",
      escapesPackage:
        "El import relativo '{{source}}' sale del paquete '{{own}}'. Importa el paquete por su nombre.",
      selfImport: "'{{own}}' no debe importarse a sí mismo por nombre; usa un import relativo.",
    },
  },
  create(context) {
    const filename = context.filename;
    const pkg = findPackage(filename);
    if (!pkg) return {};
    const ownPkg = readPkg(pkg.root);
    const own = ownPkg.name;
    const declared = new Set([
      ...Object.keys(ownPkg.dependencies ?? {}),
      ...Object.keys(ownPkg.devDependencies ?? {}),
      ...Object.keys(ownPkg.peerDependencies ?? {}),
    ]);

    /** @param {any} node @param {unknown} value */
    function check(node, value) {
      if (typeof value !== 'string') return;
      const source = value;

      if (source.startsWith('.')) {
        const target = resolve(dirname(filename), source);
        const rel = relative(pkg.root, target);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          context.report({ node, messageId: 'escapesPackage', data: { source, own } });
        }
        return;
      }

      if (!source.startsWith(SCOPE)) return;
      const [, name = '', ...rest] = source.split('/');
      const target = `${SCOPE}${name}`;
      const subpath = rest.join('/');

      if (target === own) {
        context.report({ node, messageId: 'selfImport', data: { own } });
        return;
      }
      if (!declared.has(target)) {
        context.report({ node, messageId: 'undeclared', data: { target, own } });
        return;
      }
      if (subpath) {
        const dir = findWorkspacePackageDir(pkg.workspaceRoot, target);
        const exportsField = dir ? readPkg(dir).exports : undefined;
        const allowed =
          exportsField && typeof exportsField === 'object' && `./${subpath}` in exportsField;
        if (!allowed) {
          context.report({ node, messageId: 'deepImport', data: { source, target } });
        }
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source, node.source.value),
      ExportNamedDeclaration: (node) => node.source && check(node.source, node.source.value),
      ExportAllDeclaration: (node) => check(node.source, node.source.value),
      ImportExpression: (node) =>
        node.source.type === 'Literal' && check(node.source, node.source.value),
    };
  },
};

export default { meta: { name: 'qakb' }, rules: { 'import-boundaries': rule } };
