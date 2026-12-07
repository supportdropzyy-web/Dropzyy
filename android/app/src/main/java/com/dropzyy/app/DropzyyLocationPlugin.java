package com.dropzyy.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Android LocationManager fallback plugin so location works reliably
 * across Coarse/Approximate permissions and devices where Google Play Services
 * FusedLocationProvider stalls, errors, or rejects accuracy prompts.
 */
@CapacitorPlugin(name = "DropzyyLocation")
public class DropzyyLocationPlugin extends Plugin {

    private static final long DEFAULT_TIMEOUT_MS = 8000L;
    private static final long FRESH_CACHE_AGE_MS = 60_000L;
    private static final long MAX_BACKUP_CACHE_AGE_MS = 1_800_000L;

    @PluginMethod
    public void checkStatus(PluginCall call) {
        Context ctx = getContext();
        boolean fine = hasPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = hasPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION);
        LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        boolean enabled = lm != null && LocationManagerCompat.isLocationEnabled(lm);

        JSObject ret = new JSObject();
        ret.put("fineGranted", fine);
        ret.put("coarseGranted", coarse);
        ret.put("hasAnyPermission", fine || coarse);
        ret.put("locationEnabled", enabled);
        call.resolve(ret);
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
