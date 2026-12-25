package ru.kopeyka.finance;

import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.EnumMap;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Private transport restricted to wallet, family sync and session renewal. */
final class WalletTransport {
    static final String REQUEST = "kopeyka:wallet-http:v1";
    static final String CANCEL = "kopeyka:wallet-cancel:v1";
    private static final String EVENT = "kopeyka:wallet-http-result:v1";
    private static final String HOST = AccountBackend.HOST;
    private static final String REFRESH = "/auth/v1/token?grant_type=refresh_token";
    private static final int REFRESH_RESPONSE_LIMIT = 256 * 1024;
    private static final int LIMIT = 4194304 + 16384;
    private static final int SMALL_RPC_LIMIT = 12288;
    // A 1024-character ciphertext slice plus its JSON metadata.
    private static final int UPLOAD_SLICE_LIMIT = 2048;
    private static final String UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
    private final Handler main = new Handler(Looper.getMainLooper());
    private enum Channel { PERSONAL, FAMILY, AUTH }
    // Only the WebView's main thread accesses these slots. A worker owns one Call.
    private final EnumMap<Channel, Call> pending = new EnumMap<>(Channel.class);
    private final MainActivity owner;

    WalletTransport(MainActivity owner) { this.owner = owner; }

    private static final class Call {
        final String id, path, method, token, key, body;
        final Channel channel;
        final boolean smallRpc, slice;
        final int limit;
        volatile HttpsURLConnection connection;
        volatile boolean cancelled;
        Call(JSONObject input) throws Exception {
            id = input.getString("id");
            path = input.getString("path");
            method = input.getString("method");
            key = input.getString("key");
            if (!id.matches(UUID) || !key.matches("[A-Za-z0-9_.-]{1,8192}")) throw new IllegalArgumentException();
            if (REFRESH.equals(path)) {
                // Only an opaque refresh token. Never proxy arbitrary auth paths,
                // login credentials or caller-provided HTTP headers.
                String raw = input.getString("body");
                if (!"POST".equals(method) || input.has("token") || raw.length() > SMALL_RPC_LIMIT)
                    throw new IllegalArgumentException();
                JSONObject parsed = new JSONObject(raw);
                Object value = parsed.get("refresh_token");
                if (parsed.length() != 1 || !(value instanceof String)
                    || !((String) value).matches("[a-zA-Z0-9._~+/=-]{1,8192}")) throw new IllegalArgumentException();
                body = new JSONObject().put("refresh_token", value).toString();
                token = null;
                channel = Channel.AUTH;
                smallRpc = false;
                slice = false;
                limit = REFRESH_RESPONSE_LIMIT;
                return;
            }
            token = input.getString("token");
            body = input.optString("body", null);
            boolean validRead = "GET".equals(method) && body == null
                && (path.matches("account_wallets[?]select=owner%2Crev%2Cdata&owner=eq[.]" + UUID)
                  || path.matches("account_wallet_heads[?]select=owner%2Crev&owner=eq[.]" + UUID));
            // These are exact paths. In particular, family_transfer moves money
            // and must never be treated like the family_transfers history query.
            boolean familyUpload = "rpc/family_publish_slice".equals(path);
            boolean uploadSlice = familyUpload || "rpc/write_account_wallet_slice".equals(path);
            boolean familySlice = familyUpload || "rpc/family_state_slice".equals(path);
            slice = uploadSlice || familySlice || "rpc/read_account_wallet_slice".equals(path);
            boolean family = familySlice || "rpc/family_state_part".equals(path) || "rpc/family_publish_part".equals(path)
                || "rpc/family_head".equals(path) || "rpc/family_transfers".equals(path)
                || "rpc/family_member_transfers".equals(path) || "rpc/family_publish".equals(path);
            channel = family ? Channel.FAMILY : Channel.PERSONAL;
            smallRpc = family || slice || "rpc/read_account_wallet_part".equals(path) || "rpc/write_account_wallet_part".equals(path);
            limit = uploadSlice ? UPLOAD_SLICE_LIMIT : smallRpc ? SMALL_RPC_LIMIT : LIMIT;
            boolean validPost = "POST".equals(method) && (smallRpc || "rpc/write_account_wallet".equals(path))
                && body != null && !body.isEmpty() && body.length() <= limit
                && (!smallRpc || body.getBytes(StandardCharsets.UTF_8).length <= limit);
            if (!(validRead || validPost) || !token.matches("[A-Za-z0-9_.-]{1,8192}")) throw new IllegalArgumentException();
        }
    }

    // Only a valid request known not to have started can switch to WebView fetch.
    String start(WebView web, String payload) {
        if (owner.isFinishing() || owner.isDestroyed()) return null;
        if (HOST.isEmpty() || payload == null || payload.length() > LIMIT + 32768) return null;
        final Call call;
        try { call = new Call(new JSONObject(payload)); } catch (Exception error) { return null; }
        // Never start a second refresh via WebView while one is already in flight.
        if (pending.containsKey(call.channel)) return call.channel == Channel.AUTH ? null : "not-started";
        for (Call other : pending.values()) if (other.id.equals(call.id)) return null;
        pending.put(call.channel, call);
        try {
            new Thread(() -> perform(web, call), "kopeyka-wallet-https").start();
        } catch (SecurityException error) {
            pending.remove(call.channel);
            return "not-started";
        }
        return "accepted";
    }

    void cancel(String id) {
        for (Channel channel : Channel.values()) {
            Call call = pending.get(channel);
            if (call == null || (id != null && !call.id.equals(id))) continue;
            pending.remove(channel);
            call.cancelled = true;
            HttpsURLConnection conn = call.connection;
            if (conn != null) new Thread(conn::disconnect, "kopeyka-wallet-cancel").start();
        }
    }

    private void perform(WebView web, Call call) {
        final boolean refresh = call.channel == Channel.AUTH;
        int status = 0;
        boolean failedReading = false, timedOut = false;
        String body = null;
        HttpsURLConnection conn = null;
        try {
            if (call.cancelled) return;
            String endpoint = refresh ? REFRESH : "/rest/v1/" + call.path;
            conn = (HttpsURLConnection) new URL("https://" + HOST + endpoint).openConnection();
            call.connection = conn;
            if (call.cancelled) return;
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(17000);
            conn.setRequestMethod(call.method);
            if (!refresh) conn.setRequestProperty("Authorization", "Bearer " + call.token);
            conn.setRequestProperty("apikey", call.key);
            conn.setRequestProperty("Accept", "application/json");
            if (call.slice) conn.setRequestProperty("Accept-Encoding", "identity");
            if (call.smallRpc || refresh) conn.setRequestProperty("Connection", "close");
            if (call.body != null) {
                byte[] bytes = call.body.getBytes(StandardCharsets.UTF_8);
                if (bytes.length > call.limit) throw new IllegalArgumentException();
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(bytes.length);
                conn.setRequestProperty("Content-Type", "application/json");
                if (call.cancelled) return;
                try (OutputStream out = conn.getOutputStream()) {
                    if (call.cancelled) return;
                    out.write(bytes);
                }
            }
            if (call.cancelled) return;
            status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                long expected = conn.getContentLengthLong();
                if (expected > call.limit) throw new IllegalStateException();
                try (InputStream in = conn.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        if (call.cancelled || out.size() + n > call.limit) throw new IllegalStateException();
                        out.write(buffer, 0, n);
                    }
                    if (expected >= 0 && out.size() != expected) throw new IllegalStateException();
                    body = new String(out.toByteArray(), StandardCharsets.UTF_8);
                }
            } else {
                body = "";
            }
        } catch (Exception error) {
            // Do not log account credentials, errors from the server, or wallet content.
            failedReading = status >= 200 && status < 300;
            timedOut = error instanceof SocketTimeoutException;
            status = 0;
        } finally {
            if (conn != null) conn.disconnect();
            call.connection = null;
            final int responseStatus = status;
            final String responseBody = body;
            final boolean readingBody = failedReading;
            final boolean timeout = timedOut;
            main.post(() -> {
                if (pending.get(call.channel) != call || call.cancelled) return;
                pending.remove(call.channel);
                if (owner.isFinishing() || owner.isDestroyed() || !owner.isAppPage(web)) return;
                try {
                    JSONObject response = new JSONObject().put("id", call.id);
                    if (responseStatus <= 0) response.put("error", true).put("readingBody", readingBody).put("timeout", timeout);
                    else response.put("status", responseStatus).put("body", responseBody);
                    String serialized = response.toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
                    if (refresh) {
                        // The callback name contains only the validated random request UUID.
                        web.evaluateJavascript("window['__kopeykaRefresh_" + call.id + "']?.(" + serialized + ")", null);
                    } else {
                        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('" + EVENT
                            + "',{detail:" + serialized + "}))", null);
                    }
                } catch (Exception error) { /* The JS request timer remains the fallback. */ }
            });
        }
    }
}
