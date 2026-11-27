import { ConfigError, ExternalServiceError } from '@qakb/core';
import { describe, expect, it } from 'vitest';

import { AnthropicLlmClient, createAnthropicLlmClient } from './anthropic.js';

/**
 * Tests del adaptador SIN red: se inyecta un `fetch` falso que devuelve respuestas HTTP como las de
 * la Messages API. Así se prueba el mapeo real del SDK (petición, respuesta, errores y reintentos)
 * sin llamar a la API. La prueba contra la API real está en anthropic.live.test.ts.
 */
interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

function fakeFetch(
  responses: { status: number; body: unknown; headers?: Record<string, string> }[],
) {
  const calls: Captured[] = [];
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const next = responses[Math.min(calls.length, responses.length - 1)];
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    });
    if (!next) throw new Error('sin respuesta configurada');
    return Promise.resolve(
      new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { 'content-type': 'application/json', ...next.headers },
      }),
    );
  };
  return { fn: fn as typeof fetch, calls };
}

const ok = (overrides: Record<string, unknown> = {}) => ({
  status: 200,
  body: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [
      { type: 'thinking', thinking: '', signature: 'x' },
      { type: 'text', text: 'Contexto ' },
      { type: 'text', text: 'breve.' },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 9 },
    ...overrides,
  },
});

const client = (fetchFn: typeof fetch, maxRetries = 0) =>
  new AnthropicLlmClient({
    model: 'claude-haiku-5-5',
    apiKey: 'sk-test-NO-REAL',
    fetch: fetchFn,
    maxRetries,
    timeoutMs: 5_000,
  });

describe('AnthropicLlmClient', () => {
  it('envía la petición esperada y mapea la respuesta', async () => {
    const f = fakeFetch([ok()]);
    const res = await client(f.fn).complete({
      system: 'Eres conciso.',
      messages: [{ role: 'user', content: 'hola' }],
      maxTokens: 512,
      effort: 'low',
    });
    expect(res).toEqual({
      text: 'Contexto breve.',
      model: 'claude-haiku-5-5',
      usage: { inputTokens: 120, outputTokens: 9 },
      stopReason: 'end_turn',
    });
    expect(f.calls[0]?.url).toMatch(/\/v1\/messages$/);
    expect(f.calls[0]?.body).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 512,
      system: 'Eres conciso.',
      messages: [{ role: 'user', content: 'hola' }],
      output_config: { effort: 'low' },
    });
    // SDK 1.14.0: la clave va como Bearer y fija la versión de la API 2026-10-21 (ADR 0006).
    expect(f.calls[0]?.headers.get('authorization')).toBe('Bearer sk-test-NO-REAL');
    expect(f.calls[0]?.headers.get('anthropic-version')).toBe('2026-10-21');
  });

  it('usa el modelo de la petición si lo indica y omite campos opcionales', async () => {
    const f = fakeFetch([ok({ stop_reason: 'refusal', content: [] })]);
    const res = await client(f.fn).complete({
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 10,
    });
    expect(f.calls[0]?.body).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(res.stopReason).toBe('refusal');
    expect(res.text).toBe('');
  });

  it('mapea stop_reason desconocidos a other', async () => {
    const f = fakeFetch([ok({ stop_reason: 'model_context_window_exceeded' })]);
    const res = await client(f.fn).complete({
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 10,
    });
    expect(res.stopReason).toBe('other');
  });

  it('reintenta los 429 y 5xx con el SDK y luego tiene éxito', async () => {
    const f = fakeFetch([
      {
        status: 429,
        body: { type: 'error', error: { type: 'rate_limit_error', message: 'x' } },
        headers: { 'retry-after-ms': '1' },
      },
      {
        status: 529,
        body: { type: 'error', error: { type: 'overloaded_error', message: 'x' } },
        headers: { 'retry-after-ms': '1' },
      },
      ok(),
    ]);
    const res = await client(f.fn, 3).complete({
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 10,
    });
    expect(res.text).toBe('Contexto breve.');
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    [400, 'invalid_request_error', false, 'petición inválida (400)'],
    [401, 'authentication_error', false, 'clave de API inválida (401)'],
    [429, 'rate_limit_error', true, 'límite de peticiones (429)'],
    [500, 'api_error', true, 'error de la API (500)'],
    [404, 'not_found_error', false, 'error de la API (404)'],
  ])(
    'un %i sin reintentos sale como ExternalServiceError',
    async (status, type, retryable, message) => {
      const f = fakeFetch([
        { status, body: { type: 'error', error: { type, message: 'prompt secreto' } } },
      ]);
      const error = await client(f.fn)
        .complete({ messages: [{ role: 'user', content: 'prompt secreto' }], maxTokens: 10 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExternalServiceError);
      expect(error).toMatchObject({
        provider: 'anthropic',
        status,
        retryable,
        message: `anthropic: ${message}`,
      });
      expect((error as Error).message).not.toContain('prompt secreto');
    },
  );

  it('una respuesta con forma inesperada es un error no reintentable', async () => {
    const f = fakeFetch([{ status: 200, body: { hola: 'mundo' } }]);
    await expect(
      client(f.fn).complete({ messages: [{ role: 'user', content: 'x' }], maxTokens: 10 }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_SERVICE_FAILED', retryable: false });
  });

  it('un error de red sale como reintentable', async () => {
    const failing = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    await expect(
      client(failing).complete({ messages: [{ role: 'user', content: 'x' }], maxTokens: 10 }),
    ).rejects.toMatchObject({ retryable: true, message: 'anthropic: error de conexión' });
  });

  it('respeta la cancelación', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fakeFetch([ok()]);
    await expect(
      client(f.fn).complete({
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 10,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });
});

describe('createAnthropicLlmClient', () => {
  const config = {
    model: 'claude-opus-5-5',
    bulkModel: 'claude-haiku-5-5',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  };

  it('exige la variable de entorno y la nombra sin mostrar valores', () => {
    expect(() => createAnthropicLlmClient(config, {})).toThrowError(ConfigError);
    expect(() => createAnthropicLlmClient(config, {})).toThrowError(
      /ANTHROPIC_API_KEY: es obligatoria/,
    );
  });

  it('elige el modelo según el propósito', async () => {
    const f = fakeFetch([ok(), ok()]);
    const env = { ANTHROPIC_API_KEY: 'sk-test' };
    await createAnthropicLlmClient(config, env, 'bulk', { fetch: f.fn, maxRetries: 0 }).complete({
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 5,
    });
    await createAnthropicLlmClient(config, env, 'default', { fetch: f.fn, maxRetries: 0 }).complete(
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 5,
      },
    );
    expect(f.calls.map((c) => c.body['model'])).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
  });
});
