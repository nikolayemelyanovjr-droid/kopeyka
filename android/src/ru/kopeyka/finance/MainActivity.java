package ru.kopeyka.finance;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.os.Process;
import android.webkit.ValueCallback;
import android.webkit.JsPromptResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String API_HOST = "api.github.com";
    private static final String CONTENT_POLICY = "default-src 'self'; script-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://"
        + API_HOST + AccountBackend.CONNECTION_SOURCES + "; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    private static final String HOME_URL = "https://" + HOST + "/index.html";
    private static final List<String> IMAGE_TYPES = Arrays.asList("image/jpeg", "image/png", "image/webp");
    private WebView web;
    private final WalletTransport walletTransport = new WalletTransport(this);
    private PhotoRequest pendingPhoto;
    private int photoSequence;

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
        photoSequence = savedState == null ? 0 : savedState.getInt("photoSequence");
        web.setWebChromeClient(new PhotoChooser());
        web.setWebViewClient(new AssetClient(getAssets()));
        setContentView(web);
        if (savedState == null || web.restoreState(savedState) == null) {
            web.loadUrl(HOME_URL);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) {
            web.post(() -> {
                if (isAppPage(web)) {
                    web.evaluateJavascript("window.dispatchEvent(new Event('kopeyka:android-resume'))", null);
                }
            });
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
        outState.putInt("photoSequence", photoSequence);
    }

    private static final class PhotoRequest {
        final int requestCode;
        final List<String> types;
        final ValueCallback<Uri[]> callback;

        PhotoRequest(int requestCode, List<String> types, ValueCallback<Uri[]> callback) {
            this.requestCode = requestCode;
            this.types = types;
            this.callback = callback;
        }
    }

    boolean isAppPage(WebView view) {
        if (view == null || view != web || view.getUrl() == null) return false;
        Uri page = Uri.parse(view.getUrl());
        return hasOrigin(page, HOST)
            && ("/index.html".equals(page.getEncodedPath()) || "/".equals(page.getEncodedPath()));
    }

    private static List<String> acceptedPhotoTypes(String[] types) {
        List<String> wanted = new ArrayList<>();
        if (types == null) return wanted;
        for (String group : types) {
            if (group == null) continue;
            for (String part : group.split(",")) {
                String type = part.trim().toLowerCase(Locale.ROOT);
                if ("image/*".equals(type)) return IMAGE_TYPES;
                if (IMAGE_TYPES.contains(type) && !wanted.contains(type)) wanted.add(type);
            }
        }
        return wanted;
    }

    private final class PhotoChooser extends WebChromeClient {
        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String data, JsPromptResult result) {
            if (!WalletTransport.REQUEST.equals(message) && !WalletTransport.CANCEL.equals(message)) {
                return super.onJsPrompt(view, url, message, data, result);
            }
            Uri page = Uri.parse(url == null ? "" : url);
            if (!isAppPage(view) || !hasOrigin(page, HOST)
                || !("/index.html".equals(page.getEncodedPath()) || "/".equals(page.getEncodedPath()))) {
                result.cancel(); return true;
            }
            if (WalletTransport.CANCEL.equals(message)) {
                if (data != null) walletTransport.cancel(data);
                result.confirm("cancelled");
            } else {
                String state = walletTransport.start(view, data);
                if (state == null) result.cancel();
                else result.confirm(state);
            }
            return true;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (!isAppPage(view) || params == null || params.getMode() != FileChooserParams.MODE_OPEN) {
                callback.onReceiveValue(null);
                return true;
            }
            List<String> types = acceptedPhotoTypes(params.getAcceptTypes());
            if (types.isEmpty()) {
                callback.onReceiveValue(null);
                return true;
            }
            if (pendingPhoto != null) {
                finishActivity(pendingPhoto.requestCode);
                completePhoto(pendingPhoto, null);
            }

            // A late result from an earlier picker must not complete the current callback.
            photoSequence = photoSequence % 0x3fff + 1;
            PhotoRequest request = new PhotoRequest(0x4000 + photoSequence, types, callback);
            pendingPhoto = request;
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            picker.addCategory(Intent.CATEGORY_OPENABLE);
            picker.setType(types.size() == 1 ? types.get(0) : "image/*");
            picker.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
            picker.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try {
                startActivityForResult(picker, request.requestCode);
            } catch (ActivityNotFoundException | SecurityException error) {
                completePhoto(request, null);
                Toast.makeText(MainActivity.this, "Не удалось открыть выбор фотографии.", Toast.LENGTH_SHORT).show();
            }
            return true;
        }
    }

    private void completePhoto(PhotoRequest request, Uri uri) {
        if (request != pendingPhoto) return;
        pendingPhoto = null;
        request.callback.onReceiveValue(uri == null ? null : new Uri[]{uri});
    }

    private static Uri pickedUri(Intent result) {
        if (result == null) return null;
        Uri uri = result.getData();
        ClipData clips = result.getClipData();
        if (clips != null) {
            if (clips.getItemCount() != 1) return null;
            Uri item = clips.getItemAt(0).getUri();
            if (uri == null) uri = item;
            else if (!uri.equals(item)) return null;
        }
        return uri != null && ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())
            && uri.getAuthority() != null && !uri.getAuthority().isEmpty() ? uri : null;
    }

    private boolean readableImage(Uri uri, List<String> types) {
        ContentResolver resolver = getContentResolver();
        try {
            if (checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    != PackageManager.PERMISSION_GRANTED) return false;
            String type = resolver.getType(uri);
            if (type != null && !type.isEmpty() && !"application/octet-stream".equals(type)
                    && !"image/*".equals(type) && !types.contains(type.toLowerCase(Locale.ROOT))) return false;
            // Decode only the header, off the UI thread, including for providers with no MIME metadata.
            BitmapFactory.Options info = new BitmapFactory.Options();
            info.inJustDecodeBounds = true;
            try (InputStream stream = resolver.openInputStream(uri)) {
                if (stream == null) return false;
                BitmapFactory.decodeStream(stream, null, info);
                return info.outWidth > 0 && info.outHeight > 0 && types.contains(info.outMimeType);
            }
        } catch (IOException | RuntimeException error) {
            return false;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent result) {
        super.onActivityResult(requestCode, resultCode, result);
        PhotoRequest request = pendingPhoto;
        if (request == null || requestCode != request.requestCode) return;
        Uri uri = resultCode == RESULT_OK ? pickedUri(result) : null;
        if (uri == null || !isAppPage(web)) {
            completePhoto(request, null);
            return;
        }
        new Thread(() -> {
            boolean valid = readableImage(uri, request.types);
            runOnUiThread(() -> {
                if (request != pendingPhoto) return;
                if (!valid) Toast.makeText(this, "Выберите фотографию JPEG, PNG или WebP.", Toast.LENGTH_SHORT).show();
                completePhoto(request, valid && isAppPage(web) ? uri : null);
            });
        }, "kopeyka-photo-header").start();
    }

    @Override
    protected void onDestroy() {
        walletTransport.cancel(null);
        if (pendingPhoto != null) completePhoto(pendingPhoto, null);
        super.onDestroy();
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

    private static boolean hasOrigin(Uri uri, String host) {
        return "https".equals(uri.getScheme()) && host.equals(uri.getEncodedAuthority());
    }

    private static final class AssetClient extends WebViewClient {
        private final AssetManager assets;

        AssetClient(AssetManager assets) {
            this.assets = assets;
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
