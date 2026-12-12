'use strict';
/* ============================================================
   fetch с повторами. Встроенный fetch (undici) изредка падает с «fetch failed»:
   оборванное keep-alive соединение, сброс на стороне сервера, кратковременный сбой DNS или IPv6.
   Такие ошибки временные, поэтому запрос повторяется с короткой паузой.
   Отмену (AbortSignal) и ответы сервера (4xx) не повторяем; 429 и 5xx повторяем, но только у запросов на чтение.
   ============================================================ */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function causeCode(e) {
  const c = e && e.cause;
  return (c && (c.code || (c.errors && c.errors[0] && c.errors[0].code))) || (e && e.code) || '';
}
/* Понятное сообщение вместо голого «fetch failed» */
function explain(e) {
  const code = causeCode(e);
  const map = {
    ENOTFOUND: 'не удалось найти сервер (DNS)', EAI_AGAIN: 'не удалось найти сервер (DNS)',
    ECONNRESET: 'соединение сброшено', ECONNREFUSED: 'сервер отклонил соединение',
    ETIMEDOUT: 'время ожидания истекло', UND_ERR_CONNECT_TIMEOUT: 'время ожидания соединения истекло',
    UND_ERR_SOCKET: 'соединение оборвано', EPIPE: 'соединение оборвано', ENETUNREACH: 'нет доступа к сети', EHOSTUNREACH: 'нет доступа к серверу'
  };
  return map[code] || (code ? String(code) : '');
}

async function netFetch(url, opts = {}, { retries = 3 } = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const idempotent = method === 'GET' || method === 'HEAD';
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal && opts.signal.aborted) throw opts.signal.reason || new Error('Запрос отменён');
    try {
      const r = await fetch(url, opts);
      if (idempotent && RETRY_STATUS.has(r.status) && attempt < retries) {
        const ra = parseInt(r.headers.get('retry-after'), 10);
        try { await r.arrayBuffer(); } catch { /* тело не нужно */ }
        await sleep(Math.min(Number.isFinite(ra) ? ra * 1000 : 600 * (attempt + 1), 5000));
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;   // отмена или свой таймаут вызывающего кода
      if (opts.signal && opts.signal.aborted) throw e;
      if (attempt >= retries) break;
      await sleep(400 * (attempt + 1) ** 2);   // 0,4 с, 1,6 с, 3,6 с
    }
  }
  const why = explain(lastErr);
  if (lastErr && why && lastErr.message === 'fetch failed') lastErr.message = `Сетевая ошибка: ${why}`;
  throw lastErr;
}

module.exports = { netFetch, explain };
