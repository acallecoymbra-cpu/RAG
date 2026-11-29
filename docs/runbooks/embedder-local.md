# Runbook: embedder real local (Ollama + bge-m3)

Sirve para comprobar la recuperación con un embedder **real** sin claves ni APIs externas. Es el
criterio de aceptación «con embedder real» de la etapa 6 (ADR 0009). También sirve para trabajar en
local sin Voyage.

## Qué se usa (verificado el 2026-11-29)

| Pieza     | Valor                                                                                  | Fuente                                   |
| --------- | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| Imagen    | `ollama/ollama:0.40.17` (estable más reciente con al menos 2 semanas)                  | github.com/ollama/ollama/releases        |
| Modelo    | `bge-m3`: multilingüe (más de 100 idiomas), 8K de contexto, **1,2 GB**                 | ollama.com/library/bge-m3                |
| Dimensión | **1024** (`hidden_size` de `BAAI/bge-m3`; el test lo comprueba en tiempo de ejecución) | huggingface.co/BAAI/bge-m3               |
| API       | `POST /v1/embeddings` compatible con OpenAI (`{ model, input[] }`)                     | docs.ollama.com/api/openai-compatibility |

Alternativa más ligera para equipos lentos: `granite-embedding:278m`. Pesa **563 MB**, tiene
**768** dimensiones, incluye español y tiene 512 tokens de contexto. Exporta
`QAKB_LIVE_OLLAMA_MODEL=granite-embedding:278m` y `QAKB_LIVE_OLLAMA_DIMENSIONS=768`.

## 1. Arrancar Ollama y descargar el modelo

Necesitas Docker Desktop en marcha.

```sh
docker run -d --name qakb-ollama -v qakb-ollama:/root/.ollama -p 11434:11434 ollama/ollama:0.40.17
curl http://localhost:11434/api/version
docker exec qakb-ollama ollama pull bge-m3
```

La primera vez descarga la imagen y unos **1,2 GB** de modelo. El volumen `qakb-ollama` conserva el
modelo entre ejecuciones.

## 2. Ejecutar el test en vivo

```sh
QAKB_LIVE_OLLAMA_URL=http://localhost:11434 pnpm exec vitest run --project live apps/cli/src/search.live.test.ts
```

En PowerShell:

```powershell
$env:QAKB_LIVE_OLLAMA_URL = 'http://localhost:11434'; pnpm exec vitest run --project live apps/cli/src/search.live.test.ts
```

Qué hace el test:

1. Comprueba que la dimensión real del modelo es la configurada.
2. Indexa una copia de demo-bank (proyecto `live-demo`) en un Postgres propio levantado con
   testcontainers.
3. Busca la story de transferencia **sin IDs**, para que la vía por ID no ayude, y exige RN-001,
   BUG-231 y TC-45 en el resultado.

Sin `QAKB_LIVE_OLLAMA_URL`, el test se **omite** y el nombre del test lo indica.

## 3. Usarlo en un proyecto

```yaml
embedder:
  provider: local
  baseUrl: http://localhost:11434
  model: bge-m3
  dimensions: 1024
  batchSize: 16
```

Cambiar de modelo exige `qakb ingest --project <id> --reindex`: no se mezclan modelos en un índice.

## 4. En CI

`.github/workflows/live-retrieval.yml` se lanza en tres casos: a mano (workflow_dispatch), cada
lunes, y en los PR que tocan `packages/retrieval`, `packages/embeddings` o `packages/store`.

El modelo se guarda en caché con `actions/cache` (clave: imagen + modelo). Tiempo estimado: unos
**5-8 min** la primera vez y **3-4 min** con la caché.

## 5. Limpiar

```sh
docker rm -f qakb-ollama
docker volume rm qakb-ollama   # borra también el modelo descargado
```

## Problemas frecuentes

- **`connect ECONNREFUSED 127.0.0.1:11434`:** Ollama no está arrancado. Repite el paso 1.
- **`model "bge-m3" not found`:** falta `ollama pull bge-m3`.
- **La dimensión no coincide:** el modelo no es el esperado. Revisa
  `QAKB_LIVE_OLLAMA_DIMENSIONS`.
- **Muy lento en CPU:** la primera indexación de demo-bank (unos 100 chunks) tarda unos minutos.
  Usa `granite-embedding:278m`.
