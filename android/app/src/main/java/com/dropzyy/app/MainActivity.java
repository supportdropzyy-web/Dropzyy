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
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DropzyyLocationPlugin.class);
        super.onCreate(savedInstanceState);
        ensureDropzyyNotificationChannels();
    }

    @Override
    public void onStart() {
        super.onStart();
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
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
