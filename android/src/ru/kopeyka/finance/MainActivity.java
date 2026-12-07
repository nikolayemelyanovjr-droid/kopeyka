package ru.kopeyka.finance;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.AssetManager;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String API_HOST = "api.github.com";
    private static final String CONTENT_POLICY = "default-src 'self'; script-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://"
        + API_HOST + AccountBackend.CONNECTION_SOURCES + "; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    private static final String HOME_URL = "https://" + HOST + "/index.html";
    private WebView web;

    @Override
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        web = new WebView(this);
        web.setBackgroundColor(getColor(R.color.app_background));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new AssetClient(getAssets()));
        setContentView(web);
        if (savedState == null || web.restoreState(savedState) == null) {
            web.loadUrl(HOME_URL);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript(
            "(function(){var d=document.querySelector('dialog[open]');" +
            "if(d){if(d.dispatchEvent(new Event('cancel',{cancelable:true})))d.close();return true;}" +
            "var menu=document.querySelector('.period-button[aria-expanded=true]');" +
            "if(menu){menu.click();return true;}return false;})()",
            new ValueCallback<String>() {
                @Override public void onReceiveValue(String closed) {
                    if ("true".equals(closed)) return;
                    if (web.canGoBack()) web.goBack();
                    else finish();
                }
            }
        );
    }

    private static final class AssetClient extends WebViewClient {
        private final AssetManager assets;

        AssetClient(AssetManager assets) {
            this.assets = assets;
        }

        private static boolean hasOrigin(Uri uri, String host) {
            return "https".equals(uri.getScheme()) && host.equals(uri.getEncodedAuthority());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (hasOrigin(uri, HOST)) return false;
            if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect()
                    && (isGitHubSetupLink(uri) || isAccountPage(uri))) {
                Intent browser = new Intent(Intent.ACTION_VIEW, uri);
                browser.addCategory(Intent.CATEGORY_BROWSABLE);
                browser.setSelector(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_APP_BROWSER));
                try {
                    view.getContext().startActivity(browser);
                } catch (ActivityNotFoundException | SecurityException error) {
                    Toast.makeText(view.getContext(),
                        "Не удалось открыть ссылку. Проверьте, что на телефоне установлен браузер.",
                        Toast.LENGTH_LONG).show();
                }
            }
            return true;
        }

        private static boolean isAccountPage(Uri uri) {
            String fragment = uri.getEncodedFragment();
            return hasOrigin(uri, "nikolayemelyanovjr-droid.github.io")
                && "/kopeyka/".equals(uri.getEncodedPath()) && uri.getEncodedQuery() == null
                && (fragment == null || "account".equals(fragment));
        }

        private static boolean isAccountConnection(Uri uri) {
            return !AccountBackend.HOST.isEmpty()
                && AccountBackend.HOST.equals(uri.getEncodedAuthority())
                && ("https".equals(uri.getScheme()) || "wss".equals(uri.getScheme()));
        }

        private static boolean isGitHubSetupLink(Uri uri) {
            if (!hasOrigin(uri, "github.com") || uri.getEncodedFragment() != null) return false;
            String path = uri.getEncodedPath();
            if ("/settings/personal-access-tokens/new".equals(path)) return true;
            if ("/new".equals(path)) return "name=kopeyka-sync-private".equals(uri.getEncodedQuery());
            return "/nikolayemelyanovjr-droid/kopeyka-sync-private".equals(path)
                && uri.getEncodedQuery() == null;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!request.isForMainFrame() && (hasOrigin(uri, API_HOST) || isAccountConnection(uri))) {
                // The page's CSP limits these hosts to connections. Let WebView enforce CORS.
                return null;
            }
            if (!hasOrigin(uri, HOST) || !"GET".equals(request.getMethod())) return missing();
            String path = uri.getPath();
            if (path == null || !path.startsWith("/") || path.contains("..") || path.contains("\\")) {
                return missing();
            }
            String file = path.equals("/") ? "index.html" : path.substring(1);
            try {
                InputStream data = assets.open("site/" + file, AssetManager.ACCESS_STREAMING);
                String type = contentType(file);
                String encoding = type.startsWith("text/") || type.contains("json") ? "UTF-8" : null;
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-cache");
                if (type.equals("text/html")) headers.put("Content-Security-Policy", CONTENT_POLICY);
                return new WebResourceResponse(type, encoding, 200, "OK", headers, data);
            } catch (IOException error) {
                return missing();
            }
        }

        private static WebResourceResponse missing() {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                Collections.emptyMap(), null);
        }

        private static String contentType(String path) {
            String file = path.toLowerCase(Locale.ROOT);
            if (file.endsWith(".html")) return "text/html";
            if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript";
            if (file.endsWith(".css")) return "text/css";
            if (file.endsWith(".svg")) return "image/svg+xml";
            if (file.endsWith(".png")) return "image/png";
            if (file.endsWith(".woff2")) return "font/woff2";
            if (file.endsWith(".woff")) return "font/woff";
            if (file.endsWith(".ttf")) return "font/ttf";
            if (file.endsWith(".webmanifest")) return "application/manifest+json";
            if (file.endsWith(".json")) return "application/json";
            return "application/octet-stream";
        }
    }
}
