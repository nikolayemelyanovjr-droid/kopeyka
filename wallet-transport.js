const APP_ORIGIN = 'https://appassets.androidplatform.net';
const REQUEST = 'kopeyka:wallet-http:v1';
const CANCEL = 'kopeyka:wallet-cancel:v1';
const REPLY = 'kopeyka:wallet-http-result:v1';
const REFRESH = '/auth/v1/token?grant_type=refresh_token';
const READ_RPCS = new Set([
  'rpc/read_account_wallet_part', 'rpc/read_account_wallet_slice',
  'rpc/family_state_part', 'rpc/family_state_slice',
  'rpc/family_head', 'rpc/family_transfers', 'rpc/family_member_transfers'
]);

// Android starts with its native HTTPS transport. A second read can use
// WebView's network stack instead when the first one cannot finish.
export function walletFetch(url, options, retryRead = false) {
  if (globalThis.location?.origin !== APP_ORIGIN) return fetch(url, options);
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const refresh = target.pathname + target.search === REFRESH;
    if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
        (refresh ? options.method !== 'POST' || options.headers.Authorization :
          !target.pathname.startsWith('/rest/v1/') || target.pathname.startsWith('/rest/v1//'))) {
      throw new TypeError('Wallet transport unavailable');
    }
    const path = refresh ? REFRESH : target.pathname.slice('/rest/v1/'.length) + target.search;
    const read = (options.method === 'GET' && !path.startsWith('rpc/')) ||
      (options.method === 'POST' && READ_RPCS.has(path));
    const signal = options.signal;
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    if (retryRead === true && read) { resolve(fetch(url, options)); return; }
    const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
    const id = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    const callback = '__kopeykaRefresh_' + id;
    let started = false;
    function cleanup() {
      if (refresh) delete window[callback];
      else window.removeEventListener(REPLY, receive);
      signal?.removeEventListener('abort', abort);
    }
    function abort() {
      cleanup();
      if (started) { try { window.prompt(CANCEL, id); } catch { /* Android will time out. */ } }
      reject(new DOMException('Aborted', 'AbortError'));
    }
    function receive(event) { finish(event.detail); }
    function finish(result) {
      if (result?.id !== id) return;
      cleanup();
      if (result.error) {
        const error = new TypeError('Wallet transport failed');
        if (result.readingBody === true) error.readingBody = true;
        if (result.timeout === true) error.timeout = true;
        reject(error);
        return;
      }
      resolve({status: result.status, ok: result.status >= 200 && result.status < 300,
        headers: {get: () => null}, text: async () => result.body, json: async () => JSON.parse(result.body)});
    }
    // Session credentials must never be broadcast as wallet events.
    if (refresh) Object.defineProperty(window, callback, {value:finish, configurable:true});
    else window.addEventListener(REPLY, receive);
    signal?.addEventListener('abort', abort, {once:true});
    try {
      const state = window.prompt(REQUEST, JSON.stringify({
        id, path, method: options.method, token: refresh ? undefined : options.headers.Authorization.slice(7),
        key: options.headers.apikey, body: options.body
      }));
      // A cancelled prompt or an unanswered native POST may already have
      // reached the server. Only this explicit response rules that out.
      if (state === 'not-started') {
        cleanup();
        if (signal?.aborted) reject(new DOMException('Aborted', 'AbortError'));
        else resolve(fetch(url, options));
        return;
      }
      if (state !== 'accepted') throw new TypeError('Wallet transport unavailable');
      started = true;
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
