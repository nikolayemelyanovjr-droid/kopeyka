// Realtime is only an invalidation hint. Wallet and family data still go
// through the existing authenticated RPCs and encryption.
export function createFamilyRealtime({
  serviceUrl, apiKey, session, enabled, onChange,
  Socket = globalThis.WebSocket, timers = globalThis
}) {
  let current = null, retry = null, delay = 1000;
  const eligible = () => enabled() && Socket && serviceUrl && apiKey && session()?.accessToken;
  function stop() {
    timers.clearTimeout(retry); retry = null;
    const ch = current; current = null;
    if (!ch) return;
    timers.clearTimeout(ch.deadline);
    timers.clearInterval(ch.heartbeat);
    ch.ws.onopen = ch.ws.onmessage = ch.ws.onclose = ch.ws.onerror = null;
    try { ch.ws.close(1000, 'paused'); } catch { /* Already closed. */ }
  }
  function reconnect() {
    stop();
    if (!eligible()) return;
    retry = timers.setTimeout(() => { retry = null; start(); }, delay);
    delay = Math.min(30000, delay * 2);
  }
  function send(ch, topic, event, payload) {
    const ref = String(++ch.seq);
    ch.ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: topic === ch.topic ? ch.joinRef : null }));
    return ref;
  }
  function updateToken(ch, next) {
    if (ch.joined && ch.token !== next) {
      send(ch, ch.topic, 'access_token', { access_token: next });
      ch.token = next;
    }
  }
  function start() {
    if (!eligible()) { stop(); return; }
    const a = session();
    if (current?.uid === a.uid && current?.scope === a.code) {
      try { updateToken(current, a.accessToken); } catch { reconnect(); }
      return;
    }
    if (!current && retry !== null) return;
    stop();
    let ws;
    try {
      const url = new URL('/realtime/v1/websocket', serviceUrl);
      if (url.protocol !== 'https:' || url.username || url.password) return;
      url.protocol = 'wss:';
      url.searchParams.set('apikey', apiKey);
      url.searchParams.set('vsn', '1.0.0');
      ws = new Socket(url.href);
    } catch { reconnect(); return; }
    const ch = { ws, uid: a.uid, scope: a.code, topic: 'realtime:family-notice-' + a.uid,
      seq: 0, joinRef: '1', token: null, ping: null, joined: false };
    current = ch;
    const valid = () => current === ch && eligible() && session().uid === ch.uid && session().code === ch.scope;
    const lost = () => { if (current === ch) reconnect(); };
    ch.deadline = timers.setTimeout(lost, 14000);
    ws.onclose = ws.onerror = lost;
    ws.onopen = () => {
      if (!valid()) return;
      try {
        ch.token = session().accessToken;
        send(ch, ch.topic, 'phx_join', {
          config: { broadcast: { ack: false, self: false }, presence: { key: '' }, private: false,
            postgres_changes: ['INSERT', 'UPDATE'].map(event => ({
              event, schema: 'public', table: 'account_family_notices', filter: 'owner=eq.' + ch.uid
            })) },
          access_token: ch.token
        });
        ch.heartbeat = timers.setInterval(() => {
          if (!valid() || ch.ping) { lost(); return; }
          try { ch.ping = send(ch, 'phoenix', 'heartbeat', {}); } catch { lost(); }
        }, 25000);
      } catch { lost(); }
    };
    ws.onmessage = ({ data: raw }) => {
      if (!valid()) return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.topic === 'phoenix' && msg.event === 'phx_reply' && msg.ref === ch.ping) {
        ch.ping = null; return;
      }
      if (msg.topic !== ch.topic) return;
      if (['phx_error','phx_close'].includes(msg.event)) { lost(); return; }
      if (msg.event === 'phx_reply' && msg.ref === ch.joinRef && !ch.joined) {
        if (msg.payload?.status !== 'ok') { lost(); return; }
        timers.clearTimeout(ch.deadline);
        ch.joined = true; delay = 1000;
        try { updateToken(ch, session().accessToken); } catch { lost(); return; }
        onChange(); // Recheck writes made before the subscription.
        return;
      }
      if (!ch.joined) return;
      if (msg.event === 'system' && msg.payload?.extension === 'postgres_changes') {
        if (msg.payload.status === 'ok') onChange();
        if (msg.payload.status === 'error') lost();
        return;
      }
      const data = msg.payload?.data;
      if (msg.event === 'postgres_changes' && data?.schema === 'public' &&
          data.table === 'account_family_notices' && ['UPDATE','INSERT'].includes(data.type) &&
          data.record?.owner === ch.uid) onChange();
    };
  }
  return { start, stop };
}
