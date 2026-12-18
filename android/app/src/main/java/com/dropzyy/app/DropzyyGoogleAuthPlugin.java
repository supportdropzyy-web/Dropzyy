package com.dropzyy.app;

import android.app.Activity;
import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;

/**
 * Native Capacitor bridge for 1-Tap Google Sign-In inside the Dropzyy Android APK
 * so users get Google Play Services' native account picker instead of WebView 403 errors.
 */
@CapacitorPlugin(name = "DropzyyGoogleAuth")
public class DropzyyGoogleAuthPlugin extends Plugin {

    private GoogleSignInClient buildClient(Activity activity, String webClientId) {
        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
            .requestIdToken(webClientId)
            .requestEmail()
            .requestProfile()
            .build();
        return GoogleSignIn.getClient(activity, gso);
    }

    @PluginMethod
    public void signIn(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable for Google Sign-In.", "UNAVAILABLE");
            return;
        }
        String webClientId = call.getString("webClientId", "").trim();
        if (webClientId.isEmpty()) {
            call.reject("Google Web Client ID is not configured.", "CONFIG_MISSING");
            return;
        }

        try {
            GoogleSignInClient client = buildClient(activity, webClientId);
            // Sign out previous Google SignInClient selection so user always sees the clean account picker
            client.signOut().addOnCompleteListener(activity, ignored -> {
                try {
                    Intent signInIntent = client.getSignInIntent();
                    startActivityForResult(call, signInIntent, "handleGoogleSignInResult");
                } catch (Exception launchErr) {
                    call.reject("Could not launch Google account picker: " + launchErr.getMessage(), "LAUNCH_FAILED");
                }
            });
        } catch (Exception e) {
            call.reject("Failed starting Google Sign-In: " + e.getMessage(), "INIT_FAILED");
        }
    }

    @ActivityCallback
    private void handleGoogleSignInResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Intent data = result != null ? result.getData() : null;
        if (result == null || (result.getResultCode() == Activity.RESULT_CANCELED && data == null)) {
            call.reject("Google sign-in cancelled.", "CANCELLED");
            return;
        }

        Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(data);
        try {
            GoogleSignInAccount account = task.getResult(ApiException.class);
            if (account == null || account.getIdToken() == null || account.getIdToken().trim().isEmpty()) {
                call.reject("Google account did not return an ID token.", "NO_TOKEN");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("idToken", account.getIdToken());
            ret.put("email", account.getEmail() != null ? account.getEmail() : "");
            ret.put("displayName", account.getDisplayName() != null ? account.getDisplayName() : "");
            call.resolve(ret);
        } catch (ApiException apiEx) {
            int code = apiEx.getStatusCode();
            if (code == 12501 || code == 16) {
                call.reject("Google sign-in cancelled.", "CANCELLED");
            } else if (code == 10) {
                call.reject(
                    "Firebase Android SHA-1 fingerprint is not registered yet for com.dropzyy.app (Play Services Error 10).",
                    "DEVELOPER_ERROR"
                );
            } else if (code == 7) {
                call.reject("Network error during Google Sign-In. Please check your internet connection.", "NETWORK_ERROR");
            } else {
                call.reject("Google Sign-In error code " + code + ".", "API_ERROR_" + code);
            }
        } catch (Exception ex) {
            call.reject("Google Sign-In failed: " + ex.getMessage(), "UNKNOWN");
        }
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        Activity activity = getActivity();
        String webClientId = call.getString("webClientId", "").trim();
        if (activity == null || webClientId.isEmpty()) {
            call.resolve();
            return;
        }
        try {
            buildClient(activity, webClientId).signOut().addOnCompleteListener(activity, ignored -> call.resolve());
        } catch (Exception e) {
            call.resolve();
        }
    }
}
