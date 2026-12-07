package ru.kopeyka.finance;

import android.app.Activity;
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

import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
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

        private static boolean local(Uri uri) {
            return "https".equals(uri.getScheme()) && HOST.equals(uri.getAuthority());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return !local(request.getUrl());
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!local(uri) || !"GET".equals(request.getMethod())) return missing();
            String path = uri.getPath();
            if (path == null || !path.startsWith("/") || path.contains("..") || path.contains("\\")) {
                return missing();
            }
            String file = path.equals("/") ? "index.html" : path.substring(1);
            try {
                InputStream data = assets.open("site/" + file, AssetManager.ACCESS_STREAMING);
                String type = contentType(file);
                String encoding = type.startsWith("text/") || type.contains("json") ? "UTF-8" : null;
                return new WebResourceResponse(type, encoding, 200, "OK",
                    Collections.singletonMap("Cache-Control", "no-cache"), data);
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
