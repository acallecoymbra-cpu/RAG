import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { InvalidArgumentError, type KeyValueCache } from '@qakb/core';

/**
 * Caché clave-valor en archivos: `<dir>/<2 primeros caracteres>/<clave>.txt`.
 *
 * - Solo admite claves hexadecimales (hashes): impide rutas como `../x`.
 * - Escritura atómica (archivo temporal + renombrado): una ejecución interrumpida no deja entradas
 *   a medias.
 * - La carpeta por defecto (`.qakb-cache/`) está en `.gitignore`.
 */
export class FileKeyValueCache implements KeyValueCache {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private pathFor(key: string): string {
    if (!/^[0-9a-f]{16,128}$/.test(key)) {
      throw new InvalidArgumentError('FileKeyValueCache: la clave debe ser un hash hexadecimal');
    }
    return join(this.dir, key.slice(0, 2), `${key}.txt`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await readFile(this.pathFor(key), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async set(key: string, value: string): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(join(this.dir, key.slice(0, 2)), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, value, 'utf8');
    await rename(tmp, path);
  }
}
