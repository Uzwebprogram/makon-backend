import { Fail } from './errors.ts';

/** Service-to-service call over the internal network, authenticated with the shared internal token. */
export async function callService<T>(baseUrl: string, path: string, o: { method?: string; body?: unknown; token: string; requestId?: string; timeoutMs?: number; lang?: string }): Promise<T> {
  if (!baseUrl) throw new Fail('SERVICE_UNAVAILABLE', { upstream: path });
  let res: Response;
  try {
    res = await fetch(baseUrl + path, {
      method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
      headers: { 'x-internal-token': o.token, 'content-type': 'application/json', ...(o.requestId ? { 'x-request-id': o.requestId } : {}), ...(o.lang ? { 'accept-language': o.lang } : {}) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
    });
  } catch {
    throw new Fail('SERVICE_UNAVAILABLE', { upstream: path });
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => null) as T & { error?: { code?: string } };
  if (!res.ok) {
    if (res.status === 404) throw new Fail('NOT_FOUND');
    throw new Fail(res.status >= 500 ? 'SERVICE_UNAVAILABLE' : 'VALIDATION_ERROR', { upstream: path, status: res.status, code: json?.error?.code });
  }
  return json;
}
