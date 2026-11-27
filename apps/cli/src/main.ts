#!/usr/bin/env node
/**
 * Punto de entrada de la CLI `qakb`. En la etapa 1 solo existe `doctor`, que valida el entorno.
 * Los comandos init, ingest, search y eval llegan en etapas posteriores.
 */
import { existsSync } from 'node:fs';

import { run } from './run.js';

// Si hay un .env en el directorio actual, se carga (las variables ya definidas en el entorno ganan).
if (existsSync('.env')) process.loadEnvFile('.env');

process.exitCode = await run(process.argv.slice(2), process.env);
