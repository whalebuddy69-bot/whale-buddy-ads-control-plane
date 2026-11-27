export const CREATOR_LINE_ERROR_CODES = Object.freeze([
  'LINE_AUTH_ERROR', 'LINE_PERMISSION_ERROR', 'LINE_RATE_LIMITED', 'LINE_MONTHLY_QUOTA', 'LINE_TRANSPORT_ERROR',
  'LINE_RESPONSE_UNAVAILABLE', 'LINE_REQUEST_REJECTED', 'LINE_PROVIDER_UNAVAILABLE', 'LINE_PROTOCOL_ERROR',
  'LINE_QUOTA_UNAVAILABLE', 'LINE_WORKER_UNAVAILABLE', 'LINE_RECIPIENT_UNAVAILABLE',
]);
export const isCreatorLineErrorCode = value => CREATOR_LINE_ERROR_CODES.includes(value);

export function creatorLineFailure(error) {
  const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : null;
  let code = isCreatorLineErrorCode(error?.lineErrorCode) ? error.lineErrorCode : null;
  if (!code) code = status === 401 ? 'LINE_AUTH_ERROR' : status === 403 ? 'LINE_PERMISSION_ERROR'
    : status === 429 ? 'LINE_RATE_LIMITED' : status !== null && status >= 500 ? 'LINE_PROVIDER_UNAVAILABLE'
      : error?.code === 'LINE_TRANSPORT_ERROR' || error?.name === 'AbortError' || error?.name === 'TimeoutError'
        ? 'LINE_TRANSPORT_ERROR' : status !== null && status >= 400 ? 'LINE_REQUEST_REJECTED' : 'LINE_RESPONSE_UNAVAILABLE';
  return { code, status, retryable: ['LINE_RATE_LIMITED', 'LINE_MONTHLY_QUOTA', 'LINE_TRANSPORT_ERROR',
    'LINE_PROVIDER_UNAVAILABLE', 'LINE_RESPONSE_UNAVAILABLE'].includes(code), quotaHold: code === 'LINE_MONTHLY_QUOTA' };
}

export function creatorLineHttpError(status, body = '') {
  let message;
  try { message = JSON.parse(body)?.message; } catch { /* Never retain provider bodies. */ }
  const monthly = status === 429 && typeof message === 'string' && /monthly limit/i.test(message);
  const error = new Error('LINE request was not accepted');
  error.status = status;
  error.lineErrorCode = monthly ? 'LINE_MONTHLY_QUOTA' : creatorLineFailure({ status }).code;
  // 429 is deferred to the durable queue, never retried immediately.
  error.retryable = status >= 500;
  return error;
}

export async function readSmallLineText(response, maximum = 16_384) {
  if (Number(response.headers.get('content-length')) > maximum || !response.body?.getReader) throw new Error('LINE_RESPONSE_UNAVAILABLE');
  const reader = response.body.getReader(), chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maximum) { void reader.cancel().catch(() => undefined); throw new Error('LINE_RESPONSE_UNAVAILABLE'); }
      chunks.push(Buffer.from(part.value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { reader.releaseLock(); }
}

/** Read-only LINE quota checks share a bounded request and a short cache. */
export function createCreatorLineQuotaReader({ accessToken, fetchImpl, apiBase, now = () => new Date(), timeoutMs = 4500, cacheMs = 60_000 }) {
  let cached = null, inflight = null;
  const unavailable = (code, at) => ({ state: 'UNAVAILABLE', limit: null, used: null, checkedAt: at,
    errorCode: isCreatorLineErrorCode(code) ? code : 'LINE_QUOTA_UNAVAILABLE' });
  async function load() {
    const startedAt = new Date(now()).getTime(), controller = new AbortController();
    let timer;
    const work = async () => {
      async function get(path) {
        let response;
        try { response = await fetchImpl(apiBase + path, { method: 'GET', redirect: 'error', signal: controller.signal,
          headers: { authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Cache-Control': 'no-store' } }); }
        catch (cause) { const error = new Error('LINE quota transport unavailable'); error.lineErrorCode = 'LINE_TRANSPORT_ERROR'; throw error; }
        let text;
        try { text = await readSmallLineText(response); }
        catch { if (!response.ok) throw creatorLineHttpError(response.status); const error = new Error('LINE quota response unavailable'); error.lineErrorCode = 'LINE_RESPONSE_UNAVAILABLE'; throw error; }
        if (!response.ok) throw creatorLineHttpError(response.status, text);
        try { return JSON.parse(text); } catch { const error = new Error('LINE quota protocol unavailable'); error.lineErrorCode = 'LINE_PROTOCOL_ERROR'; throw error; }
      }
      const [quota, consumption] = await Promise.all([get('/quota'), get('/quota/consumption')]);
      const at = new Date(now()).toISOString();
      const used = Number.isSafeInteger(consumption?.totalUsage) && consumption.totalUsage >= 0 ? consumption.totalUsage : null;
      if (used === null) return unavailable('LINE_PROTOCOL_ERROR', at);
      if (quota?.type === 'none') return { state: 'UNLIMITED', limit: null, used, checkedAt: at, errorCode: null };
      if (quota?.type !== 'limited' || !Number.isSafeInteger(quota.value) || quota.value < 0 || used === null) return unavailable('LINE_PROTOCOL_ERROR', at);
      return { state: used >= quota.value ? 'EXHAUSTED' : 'AVAILABLE', limit: quota.value, used, checkedAt: at, errorCode: null };
    };
    const result = await Promise.race([work().catch(error => unavailable(creatorLineFailure(error).code, new Date(now()).toISOString())),
      new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(unavailable('LINE_TRANSPORT_ERROR', new Date(now()).toISOString())); }, timeoutMs); })]);
    clearTimeout(timer);
    cached = { startedAt, at: new Date(now()).getTime(), result };
    return cached;
  }
  return async ({ after = -Infinity } = {}) => {
    const at = new Date(now()).getTime();
    if (cached && at >= cached.at && at - cached.at < cacheMs && cached.startedAt > after) return { ...cached.result };
    if (inflight) {
      const existing = await inflight;
      if (existing.startedAt > after) return { ...existing.result };
    }
    if (!inflight) { inflight = load(); inflight.finally(() => { inflight = null; }); }
    return { ...(await inflight).result };
  };
}
