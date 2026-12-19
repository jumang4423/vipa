package os.vipa.life;

import android.content.ContextWrapper;
import android.content.SharedPreferences;
import android.content.res.AssetManager;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

// The probe's only code is this test and Tls.java.
// It never loads the application's Activity, service, settings or credentials.
final class MainActivity {
    static String SERVER;
}

public final class HttpsProbe {
    private static final class ProbeContext extends ContextWrapper {
        private final AssetManager assets;

        ProbeContext(String path) throws Exception {
            super(null);
            // KYF39 runs API 22. A standalone app_process has no installed assets.
            assets = AssetManager.class.newInstance();
            int cookie = (Integer) AssetManager.class.getMethod("addAssetPath", String.class)
                .invoke(assets, path);
            if (cookie == 0) throw new IllegalStateException("Cannot open test assets");
        }

        @Override public AssetManager getAssets() {
            return assets;
        }

        @Override public SharedPreferences getSharedPreferences(String name, int mode) {
            return (SharedPreferences) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[]{SharedPreferences.class},
                (proxy, method, args) -> {
                    if (method.getName().equals("getString")) return "";
                    throw new UnsupportedOperationException();
                });
        }
    }

    private static void probe(String archive, String origin) throws Exception {
        MainActivity.SERVER = origin;
        Tls.ctx = new ProbeContext(archive);

        // Construct the production TLS client without opening any API connection.
        HttpsURLConnection template = (HttpsURLConnection) new URL(origin + "/api/health").openConnection();
        Tls.configure(template);
        String agent = template.getRequestProperty("User-Agent");
        HttpsURLConnection request = (HttpsURLConnection)
            new URL(origin + "/.well-known/oauth-authorization-server").openConnection();
        request.setSSLSocketFactory(template.getSSLSocketFactory());
        request.setInstanceFollowRedirects(false);
        request.setRequestProperty("User-Agent", agent);
        request.setRequestProperty("ngrok-skip-browser-warning",
            template.getRequestProperty("ngrok-skip-browser-warning"));
        request.setUseCaches(false);
        request.setConnectTimeout(15000);
        request.setReadTimeout(20000);
        if (request.getRequestProperty("Authorization") != null)
            throw new SecurityException("Unexpected authorization");
        try {
            int code = request.getResponseCode();
            System.out.println("HTTP " + code + " agent=" + agent);
            if (code != 200) throw new IllegalStateException("Metadata request failed");
            System.out.println("TLS cipher=" + request.getCipherSuite());
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            try (InputStream in = request.getInputStream()) {
                byte[] chunk = new byte[1024];
                int n;
                while ((n = in.read(chunk)) != -1) {
                    if (bytes.size() + n > 16384) throw new IllegalStateException("Metadata too large");
                    bytes.write(chunk, 0, n);
                }
            }
            JSONObject metadata = new JSONObject(bytes.toString("UTF-8"));
            if (!origin.equals(metadata.optString("issuer"))
                || !(origin + "/authorize").equals(metadata.optString("authorization_endpoint")))
                throw new IllegalStateException("Unexpected OAuth metadata");
        } finally {
            request.disconnect();
        }
    }

    public static void main(String[] args) {
        try {
            probe(args[0], args[1]);
            System.out.println("VIPA_HTTPS_OK");
        } catch (Throwable error) {
            // Report only the failure type and reason, never HTTP response bodies.
            for (Throwable t = error; t != null; t = t.getCause()) {
                boolean known = t instanceof java.io.IOException || t instanceof IllegalStateException;
                System.err.println(t.getClass().getName() + (known ? ": " + t.getMessage() : ""));
                if (t.getStackTrace().length > 0) System.err.println(t.getStackTrace()[0]);
            }
            System.exit(1);
        }
    }
}
