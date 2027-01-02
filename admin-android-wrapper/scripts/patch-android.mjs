import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const target = resolve('android/app/src/main/java/com/artistlevelup/admin/MainActivity.java');
mkdirSync(dirname(target), { recursive: true });
const source = `package com.artistlevelup.admin;

import android.view.autofill.AutofillManager;
import android.os.Build;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final float PULL_TO_REFRESH_DP = 120f;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;

        // Keep Android Autofill enabled for the V101 username/password login form.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_YES);
        }
        webView.getSettings().setSaveFormData(true);
        webView.addJavascriptInterface(new AdminAutofillBridge(), "ALUAdminNative");

        // Native pull-to-refresh for the remote V101 page hosted inside this WebView.
        final float[] startY = {0f};
        final boolean[] startedAtTop = {false};
        final float threshold = PULL_TO_REFRESH_DP * getResources().getDisplayMetrics().density;
        webView.setOnTouchListener((view, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    startY[0] = event.getY();
                    startedAtTop[0] = webView.getScrollY() <= 0 && !webView.canScrollVertically(-1);
                    break;
                case MotionEvent.ACTION_UP:
                    float distance = event.getY() - startY[0];
                    boolean refresh = startedAtTop[0] && distance >= threshold
                            && webView.getScrollY() <= 0 && !webView.canScrollVertically(-1);
                    startedAtTop[0] = false;
                    if (refresh) webView.reload();
                    break;
                case MotionEvent.ACTION_CANCEL:
                    startedAtTop[0] = false;
                    break;
                default:
                    break;
            }
            return false;
        });
    }

    private final class AdminAutofillBridge {
        @JavascriptInterface
        public void loginSucceeded() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                runOnUiThread(() -> {
                    AutofillManager manager = getSystemService(AutofillManager.class);
                    if (manager != null) manager.commit();
                });
            }
        }
    }
}
`;
writeFileSync(target, source, 'utf8');
console.log('Installed native pull-to-refresh and successful-login Autofill commit in generated Admin APK MainActivity.');
