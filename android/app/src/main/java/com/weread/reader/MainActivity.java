package com.weread.reader;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.net.Uri;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;
import android.widget.Toast;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;

public class MainActivity extends Activity {
    private static volatile String startUrl, failure;
    private static boolean started;
    private WebView web;
    private TextView status;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private static native int startNode(String home, String[] args);
    private static void copyAssets(AssetManager assets, String path, File dest) throws IOException {
        String[] children = assets.list(path);
        if (children != null && children.length > 0) {
            if (!dest.isDirectory() && !dest.mkdirs()) throw new IOException("Cannot create " + dest);
            for (String child : children) copyAssets(assets, path + "/" + child, new File(dest, child));
        } else {
            try (InputStream in = assets.open(path); OutputStream out = new FileOutputStream(dest)) {
                byte[] buffer = new byte[32768]; int n;
                while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
            }
        }
    }
    private static synchronized void startRuntime(Context context) {
        if (started) return;
        started = true;
        new Thread(() -> {
            try {
                File home = context.getFilesDir().getCanonicalFile();
                File bundle = new File(home, "reader-bundle");
                copyAssets(context.getAssets(), "reader-bundle", bundle);
                File ready = new File(home, "reader-ready.json");
                Files.deleteIfExists(ready.toPath());
                File errorFile = new File(home, "reader-ready.json.error");
                Files.deleteIfExists(errorFile.toPath());
                byte[] bytes = new byte[32]; new SecureRandom().nextBytes(bytes);
                StringBuilder token = new StringBuilder();
                for (byte b : bytes) token.append(String.format("%02x", b & 255));
                final int nativeLoginPort = NativeLogin.start(token.toString());
                System.loadLibrary("node");
                System.loadLibrary("weread_runtime");
                new Thread(() -> {
                    try {
                        int code = startNode(home.getAbsolutePath(), new String[]{"node", new File(bundle, "android/start-reader.mjs").getCanonicalPath(), token.toString(), ready.getAbsolutePath(), String.valueOf(nativeLoginPort)});
                        String detail = errorFile.isFile() ? new String(Files.readAllBytes(errorFile.toPath()), StandardCharsets.UTF_8) : "未检测到启动错误详情";
                        startUrl = null;
                        failure = "阅读服务已退出 (" + code + ")\n" + detail + "\n请在系统设置中强行停止 App 后重试。";
                    } catch (Throwable error) { failure = "启动失败：" + error.getMessage(); }
                }, "weread-node").start();
                for (int i = 0; i < 300 && failure == null; i++) {
                    if (ready.isFile()) {
                        try {
                            org.json.JSONObject obj = new org.json.JSONObject(new String(Files.readAllBytes(ready.toPath()), StandardCharsets.UTF_8));
                            int port = obj.getInt("port");
                            if (port > 0 && port <= 65535) {
                                startUrl = "http://127.0.0.1:" + port + "/" + token + "/";
                                return;
                            }
                        } catch (Exception ignored) {}
                    }
                    Thread.sleep(200);
                }
                if (failure == null) failure = "阅读服务启动超时，请重新打开 App。";
            } catch (Throwable error) { failure = "初始化失败：" + error.getMessage(); }
        }, "weread-setup").start();
    }
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(0xfff5f1e8);
        getWindow().setNavigationBarColor(0xfff5f1e8);
        getWindow().getDecorView().setSystemUiVisibility(android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        status = new TextView(this); status.setGravity(17); status.setText("正在启动微信读书 Reader…"); setContentView(status);
        startRuntime(getApplicationContext());
        handler.post(new Runnable() {
            @Override public void run() {
                if (isFinishing() || isDestroyed()) return;
                if (failure != null) { status.setText(failure); status.setTextIsSelectable(true); status.setPadding(24,24,24,24); return; }
                if (startUrl != null) { openReader(); return; }
                handler.postDelayed(this, 250);
            }
        });
    }
    private void openReader() {
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.addJavascriptInterface(new Bridge(), "AndroidReader");
        web.setWebChromeClient(new android.webkit.WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                return !req.getUrl().toString().startsWith(startUrl);
            }
        });
        setContentView(web); web.loadUrl(startUrl);
    }
    public class Bridge {
        @JavascriptInterface public boolean copy(String text) {
            try {
                ((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("微信读书章节", text));
                return true;
            } catch (RuntimeException error) { return false; }
        }
        @JavascriptInterface public void share(String text) {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_SEND);
                    intent.setType("text/plain"); intent.putExtra(Intent.EXTRA_TEXT, text);
                    startActivity(Intent.createChooser(intent, "分享本章"));
                } catch (RuntimeException error) { Toast.makeText(MainActivity.this, "分享失败，请复制后粘贴", Toast.LENGTH_LONG).show(); }
            });
        }
        @JavascriptInterface public void saveQr(String data) {
            runOnUiThread(() -> {
                if (android.os.Build.VERSION.SDK_INT < 29) { Toast.makeText(MainActivity.this, "请截图后在微信扫一扫中选择相册", Toast.LENGTH_LONG).show(); return; }
                Uri uri = null;
                try {
                    if ((!data.startsWith("data:image/png;base64,") && !data.startsWith("data:image/gif;base64,")) || data.length() > 2000000) throw new IOException("二维码格式无效");
                    byte[] bytes = android.util.Base64.decode(data.substring(data.indexOf(',')+1), android.util.Base64.DEFAULT);
                    android.content.ContentValues values = new android.content.ContentValues();
                    values.put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, "WereadLogin-" + System.currentTimeMillis() + ".png");
                    values.put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/png");
                    values.put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, "Pictures/WereadReader");
                    values.put(android.provider.MediaStore.Images.Media.IS_PENDING, 1);
                    uri = getContentResolver().insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IOException("无法保存");
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) { if (out == null) throw new IOException("无法写入"); android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length); if (bitmap == null) throw new IOException("二维码解码失败"); try { if (!bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)) throw new IOException("二维码保存失败"); } finally { bitmap.recycle(); } }
                    values.clear(); values.put(android.provider.MediaStore.Images.Media.IS_PENDING, 0); getContentResolver().update(uri, values, null, null);
                    Toast.makeText(MainActivity.this, "二维码已保存，请在微信扫一扫中选择相册", Toast.LENGTH_LONG).show();
                } catch (Exception error) { if (uri != null) getContentResolver().delete(uri,null,null); Toast.makeText(MainActivity.this, "请截图后扫码", Toast.LENGTH_LONG).show(); }
            });
        }
    }
    @Override public void onBackPressed() {
        if (web != null) web.evaluateJavascript("window.readerBack && window.readerBack()", value -> { if ("false".equals(value)) finish(); });
        else super.onBackPressed();
    }
    @Override protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (web != null) { web.removeJavascriptInterface("AndroidReader"); web.destroy(); }
        super.onDestroy();
    }
}
