package com.dropzyy.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.android.gms.common.api.ResolvableApiException;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.LocationSettingsRequest;
import com.google.android.gms.location.Priority;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Android LocationManager + Play Services SettingsClient plugin so Dropzyy:
 * 1. Requests runtime location permission even when the phone's Location toggle starts OFF.
 * 2. Shows Android's native 1-tap "Turn on device location" dialog automatically after permission is granted.
 * 3. Resolves location reliably across Coarse/Approximate and Fine permissions.
 */
@CapacitorPlugin(
    name = "DropzyyLocation",
    permissions = {
        @Permission(
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            },
            alias = "location"
        )
    }
)
public class DropzyyLocationPlugin extends Plugin {

    private static final long DEFAULT_TIMEOUT_MS = 8000L;
    private static final long FRESH_CACHE_AGE_MS = 60_000L;
    private static final long MAX_BACKUP_CACHE_AGE_MS = 1_800_000L;

    private ActivityResultLauncher<IntentSenderRequest> locationSettingsLauncher;
    private PluginCall pendingEnableCall;

    @Override
    public void load() {
        super.load();
        locationSettingsLauncher = bridge.registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                PluginCall call = pendingEnableCall;
                pendingEnableCall = null;
                if (call == null) return;
                boolean enabledNow = isSystemLocationEnabled(getContext());
                JSObject ret = new JSObject();
                ret.put("enabled", enabledNow);
                ret.put("turnedOnNow", enabledNow && result.getResultCode() == Activity.RESULT_OK);
                ret.put("cancelled", !enabledNow);
                call.resolve(ret);
            }
        );
    }

    @PluginMethod
    public void checkStatus(PluginCall call) {
        call.resolve(buildStatusObject(getContext()));
    }

    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        Context ctx = getContext();
        if (hasPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
            || hasPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION)) {
            call.resolve(buildStatusObject(ctx));
            return;
        }
        requestPermissionForAlias("location", call, "onLocationPermissionResult");
    }

    @PermissionCallback
    private void onLocationPermissionResult(PluginCall call) {
        call.resolve(buildStatusObject(getContext()));
    }

    @PluginMethod
    public void promptEnableLocation(PluginCall call) {
        Context ctx = getContext();
        if (isSystemLocationEnabled(ctx)) {
            JSObject alreadyOn = new JSObject();
            alreadyOn.put("enabled", true);
            alreadyOn.put("turnedOnNow", false);
            alreadyOn.put("cancelled", false);
            call.resolve(alreadyOn);
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable to turn on location", "LOCATION_DISABLED");
            return;
        }

        int priority = hasPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
            ? Priority.PRIORITY_HIGH_ACCURACY
            : Priority.PRIORITY_BALANCED_POWER_ACCURACY;
        LocationRequest locReq = new LocationRequest.Builder(priority, 10_000L).build();
        LocationSettingsRequest settingsReq = new LocationSettingsRequest.Builder()
            .addLocationRequest(locReq)
            .setAlwaysShow(true)
            .build();

        LocationServices.getSettingsClient(activity)
            .checkLocationSettings(settingsReq)
            .addOnSuccessListener(response -> {
                boolean enabledNow = isSystemLocationEnabled(getContext());
                JSObject res = new JSObject();
                res.put("enabled", enabledNow);
                res.put("turnedOnNow", false);
                res.put("cancelled", !enabledNow);
                call.resolve(res);
            })
            .addOnFailureListener(ex -> {
                if (ex instanceof ResolvableApiException && locationSettingsLauncher != null) {
                    try {
                        if (pendingEnableCall != null) {
                            pendingEnableCall.reject("Replaced by a newer location request", "CANCELLED");
                        }
                        pendingEnableCall = call;
                        IntentSenderRequest senderReq = new IntentSenderRequest.Builder(
                            ((ResolvableApiException) ex).getResolution()
                        ).build();
                        locationSettingsLauncher.launch(senderReq);
                        return;
                    } catch (Exception launchErr) {
                        pendingEnableCall = null;
                    }
                }
                // Fallback for devices without Play Services resolution UI: open Android Location Settings directly
                try {
                    Intent settingsIntent = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
                    startActivityForResult(call, settingsIntent, "onLocationSettingsFallbackResult");
                } catch (Exception settingsErr) {
                    call.reject("Unable to prompt system location dialog", "LOCATION_DISABLED");
                }
            });
    }

    @ActivityCallback
    private void onLocationSettingsFallbackResult(PluginCall call, ActivityResult result) {
        boolean enabledNow = isSystemLocationEnabled(getContext());
        JSObject ret = new JSObject();
        ret.put("enabled", enabledNow);
        ret.put("turnedOnNow", enabledNow);
        ret.put("cancelled", !enabledNow);
        call.resolve(ret);
    }

    private static JSObject buildStatusObject(Context ctx) {
        boolean fine = hasPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = hasPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION);
        boolean enabled = isSystemLocationEnabled(ctx);
        JSObject ret = new JSObject();
        ret.put("fineGranted", fine);
        ret.put("coarseGranted", coarse);
        ret.put("hasAnyPermission", fine || coarse);
        ret.put("locationEnabled", enabled);
        return ret;
    }

    private static boolean isSystemLocationEnabled(Context ctx) {
        if (ctx == null) return false;
        LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        return lm != null && LocationManagerCompat.isLocationEnabled(lm);
    }

    @PluginMethod
    public void getLocation(PluginCall call) {
        Context ctx = getContext();
        boolean fine = hasPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = hasPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION);
        if (!fine && !coarse) {
            call.reject("Location permission not granted", "PERMISSION_DENIED");
            return;
        }

        LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null || !LocationManagerCompat.isLocationEnabled(lm)) {
            call.reject("Phone Location services are turned off", "LOCATION_DISABLED");
            return;
        }

        long reqTimeout = call.getLong("timeoutMs", DEFAULT_TIMEOUT_MS);
        long timeoutMs = Math.max(2500L, Math.min(15_000L, reqTimeout));

        List<String> providers = buildCandidateProviders(lm, fine);
        Location bestCached = findBestLastKnown(lm, providers);
        long now = System.currentTimeMillis();
        if (bestCached != null && isValidCoords(bestCached)) {
            long ageMs = Math.max(0L, now - bestCached.getTime());
            if (bestCached.getTime() > 0 && ageMs <= FRESH_CACHE_AGE_MS) {
                call.resolve(toResultJson(bestCached, "cached-" + bestCached.getProvider()));
                return;
            }
        }

        if (providers.isEmpty()) {
            if (bestCached != null && isUsableBackup(bestCached, now)) {
                call.resolve(toResultJson(bestCached, "backup-" + bestCached.getProvider()));
            } else {
                call.reject("No active location providers available", "POSITION_UNAVAILABLE");
            }
            return;
        }

        final AtomicBoolean settled = new AtomicBoolean(false);
        final CancellationSignal cancelSignal = new CancellationSignal();
        final Handler mainHandler = new Handler(Looper.getMainLooper());
        final Runnable timeoutTask = () -> {
            if (settled.compareAndSet(false, true)) {
                cancelSignal.cancel();
                if (bestCached != null && isUsableBackup(bestCached, System.currentTimeMillis())) {
                    call.resolve(toResultJson(bestCached, "backup-" + bestCached.getProvider()));
                } else {
                    call.reject("Android LocationManager timed out", "TIMEOUT");
                }
            }
        };
        mainHandler.postDelayed(timeoutTask, timeoutMs);

        tryNextProvider(lm, providers, 0, cancelSignal, bestCached, settled, mainHandler, timeoutTask, call);
    }

    private void tryNextProvider(
        LocationManager lm,
        List<String> providers,
        int index,
        CancellationSignal cancelSignal,
        Location bestCached,
        AtomicBoolean settled,
        Handler mainHandler,
        Runnable timeoutTask,
        PluginCall call
    ) {
        if (settled.get()) return;
        if (index >= providers.size()) {
            if (settled.compareAndSet(false, true)) {
                mainHandler.removeCallbacks(timeoutTask);
                if (bestCached != null && isUsableBackup(bestCached, System.currentTimeMillis())) {
                    call.resolve(toResultJson(bestCached, "backup-" + bestCached.getProvider()));
                } else {
                    call.reject("Unable to obtain location from device providers", "POSITION_UNAVAILABLE");
                }
            }
            return;
        }

        Context ctx = getContext();
        if (ctx == null || settled.get()) return;
        String provider = providers.get(index);
        try {
            LocationManagerCompat.getCurrentLocation(
                lm,
                provider,
                cancelSignal,
                ContextCompat.getMainExecutor(ctx),
                location -> {
                    if (settled.get()) return;
                    if (location != null && isValidCoords(location)) {
                        if (settled.compareAndSet(false, true)) {
                            mainHandler.removeCallbacks(timeoutTask);
                            call.resolve(toResultJson(location, "native-" + provider));
                        }
                    } else {
                        tryNextProvider(lm, providers, index + 1, cancelSignal, bestCached, settled, mainHandler, timeoutTask, call);
                    }
                }
            );
        } catch (SecurityException secEx) {
            if (settled.compareAndSet(false, true)) {
                mainHandler.removeCallbacks(timeoutTask);
                call.reject("Location permission denied by OS", "PERMISSION_DENIED");
            }
        } catch (Exception ex) {
            tryNextProvider(lm, providers, index + 1, cancelSignal, bestCached, settled, mainHandler, timeoutTask, call);
        }
    }

    private static List<String> buildCandidateProviders(LocationManager lm, boolean fineGranted) {
        List<String> out = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            addIfEnabled(lm, LocationManager.FUSED_PROVIDER, out);
        }
        addIfEnabled(lm, LocationManager.NETWORK_PROVIDER, out);
        if (fineGranted) {
            addIfEnabled(lm, LocationManager.GPS_PROVIDER, out);
        }
        addIfEnabled(lm, LocationManager.PASSIVE_PROVIDER, out);
        return out;
    }

    private static void addIfEnabled(LocationManager lm, String provider, List<String> out) {
        try {
            if (lm.getAllProviders().contains(provider) && lm.isProviderEnabled(provider) && !out.contains(provider)) {
                out.add(provider);
            }
        } catch (Exception ignored) {}
    }

    private Location findBestLastKnown(LocationManager lm, List<String> providers) {
        Location best = null;
        for (String p : providers) {
            try {
                Location loc = lm.getLastKnownLocation(p);
                if (loc != null && isValidCoords(loc)) {
                    if (best == null || loc.getTime() > best.getTime()) {
                        best = loc;
                    }
                }
            } catch (SecurityException ignored) {}
        }
        return best;
    }

    private static boolean isValidCoords(Location loc) {
        double lat = loc.getLatitude();
        double lng = loc.getLongitude();
        return !Double.isNaN(lat) && !Double.isNaN(lng) && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001);
    }

    private static boolean isUsableBackup(Location loc, long now) {
        if (!isValidCoords(loc) || loc.getTime() <= 0) return false;
        return Math.max(0L, now - loc.getTime()) <= MAX_BACKUP_CACHE_AGE_MS;
    }

    private static boolean hasPermission(Context ctx, String perm) {
        return ContextCompat.checkSelfPermission(ctx, perm) == PackageManager.PERMISSION_GRANTED;
    }

    private static JSObject toResultJson(Location loc, String sourceTag) {
        JSObject res = new JSObject();
        res.put("latitude", loc.getLatitude());
        res.put("longitude", loc.getLongitude());
        res.put("accuracy", loc.hasAccuracy() ? loc.getAccuracy() : 0);
        res.put("provider", sourceTag);
        return res;
    }
}
