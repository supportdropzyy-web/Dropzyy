package com.dropzyy.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ContentResolver;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private long lastBackPressedAt = 0L;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DropzyyLocationPlugin.class);
        registerPlugin(DropzyyGoogleAuthPlugin.class);
        super.onCreate(savedInstanceState);
        ensureDropzyyNotificationChannels();
        applyDropzyyEdgeToEdgeSafeArea();
        setupDropzyySmartBackNavigation();
    }

    /**
     * Routes Android Back button / predictive gesture through the WebView & Dropzyy SPA
     * history stack first, then shows a 2-second double-back confirmation toast at Home.
     */
    private void setupDropzyySmartBackNavigation() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = (bridge != null) ? bridge.getWebView() : null;
                if (webView == null) {
                    handleRootHomeDoubleBackExit();
                    return;
                }
                webView.evaluateJavascript(
                    "(function(){try{if(!window.DropzyyBackNav||!window.DropzyyBackNav.handleNativeBack)return 'no_nav';return String(Boolean(window.DropzyyBackNav.handleNativeBack()));}catch(e){return 'no_nav';}})()",
                    result -> {
                        String clean = (result == null) ? "" : result.replace("\"", "").trim();
                        if ("true".equals(clean)) {
                            return;
                        }
                        if ("no_nav".equals(clean) && webView.canGoBack()) {
                            webView.goBack();
                            return;
                        }
                        handleRootHomeDoubleBackExit();
                    }
                );
            }
        });
    }

    private void handleRootHomeDoubleBackExit() {
        long now = SystemClock.elapsedRealtime();
        if (now - lastBackPressedAt < 2000L) {
            finish();
        } else {
            lastBackPressedAt = now;
            Toast.makeText(
                MainActivity.this,
                "Press Back again to exit Dropzyy",
                Toast.LENGTH_SHORT
            ).show();
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        applyLightSystemBarAppearance();
        try {
            View contentView = findViewById(android.R.id.content);
            if (contentView != null) {
                ViewCompat.requestApplyInsets(contentView);
            }
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyLightSystemBarAppearance();
        }
    }

    /**
     * Enforces clean safe-area padding for API 35/36 edge-to-edge so camera punch-holes,
     * status icons, and the 3-button / gesture navigation bar never overlap the WebView UI.
     */
    private void applyDropzyyEdgeToEdgeSafeArea() {
        try {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            applyLightSystemBarAppearance();

            View contentView = findViewById(android.R.id.content);
            if (contentView == null) {
                return;
            }
            contentView.setBackgroundColor(Color.WHITE);

            ViewCompat.setOnApplyWindowInsetsListener(contentView, (v, windowInsets) -> {
                Insets sysBars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());

                int bottomPadding = imeVisible
                    ? Math.max(sysBars.bottom, imeInsets.bottom)
                    : sysBars.bottom;

                v.setPadding(sysBars.left, sysBars.top, sysBars.right, bottomPadding);

                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout()
                            | WindowInsetsCompat.Type.ime(),
                        Insets.of(0, 0, 0, 0)
                    )
                    .build();
            });
            ViewCompat.requestApplyInsets(contentView);
        } catch (Exception ignored) {}
    }

    private void applyLightSystemBarAppearance() {
        try {
            if (Build.VERSION.SDK_INT < 35) {
                @SuppressWarnings("deprecation")
                int white = Color.WHITE;
                getWindow().setStatusBarColor(white);
                getWindow().setNavigationBarColor(white);
            }
            View decorView = getWindow().getDecorView();
            decorView.setBackgroundColor(Color.WHITE);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), decorView);
            if (controller != null) {
                controller.setAppearanceLightStatusBars(true);
                controller.setAppearanceLightNavigationBars(true);
            }
        } catch (Exception ignored) {}
    }

    private void ensureDropzyyNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) {
            return;
        }

        SharedPreferences prefs = getSharedPreferences("dropzyy_native_prefs", MODE_PRIVATE);
        if (!prefs.getBoolean("migrated_v3_channels", false)) {
            try { nm.deleteNotificationChannel("dropzyy_alerts"); } catch (Exception ignored) {}
            try { nm.deleteNotificationChannel("dropzyy_order_ring"); } catch (Exception ignored) {}
            try { nm.deleteNotificationChannel("dropzyy_order_ring_v2"); } catch (Exception ignored) {}
            prefs.edit().putBoolean("migrated_v3_channels", true).apply();
        }

        AudioAttributes defaultAttr = new AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .build();
        NotificationChannel alertsChannel = new NotificationChannel(
            "dropzyy_alerts",
            "Dropzyy Alerts & Offers",
            NotificationManager.IMPORTANCE_HIGH
        );
        alertsChannel.setDescription("Order updates, flash deals, and app alerts");
        alertsChannel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), defaultAttr);
        alertsChannel.enableVibration(true);
        alertsChannel.enableLights(true);
        alertsChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(alertsChannel);

        Uri orderRingUri = Uri.parse(ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + getPackageName() + "/" + R.raw.dropzyy_order_ring);
        AudioAttributes ringAttr = new AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .build();
        NotificationChannel orderChannel = new NotificationChannel(
            "dropzyy_order_ring_v3",
            "Dropzyy New Order Bell",
            NotificationManager.IMPORTANCE_HIGH
        );
        orderChannel.setDescription("Loud instant 8.6s bell chime when a new order arrives");
        orderChannel.setSound(orderRingUri, ringAttr);
        orderChannel.enableVibration(true);
        orderChannel.setVibrationPattern(new long[] { 0, 450, 150, 450, 150, 450, 150, 450 });
        orderChannel.enableLights(true);
        orderChannel.setLightColor(Color.parseColor("#E11D48"));
        orderChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(orderChannel);
    }
}
