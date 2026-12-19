package os.vipa.life;
import android.content.Context;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import javax.net.ssl.*;

final class Tls {
    static Context ctx;
    static SSLSocketFactory factory;
    static synchronized void configure(HttpURLConnection c) throws Exception {
        if (!(c instanceof HttpsURLConnection)
            || !c.getURL().toString().startsWith(MainActivity.SERVER + "/api/"))
            throw new SecurityException();
        if (factory == null) {
            KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
            store.load(null, null);
            try (InputStream stream = ctx.getAssets().open("roots.pem")) {
                int i = 0;
                for (java.security.cert.Certificate cert :
                    CertificateFactory.getInstance("X.509").generateCertificates(stream))
                    store.setCertificateEntry("root" + i++, cert);
            }
            TrustManagerFactory managers =
                TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            managers.init(store);
            SSLContext ssl = SSLContext.getInstance("TLSv1.2");
            ssl.init(null, managers.getTrustManagers(), null);
            factory = ssl.getSocketFactory();
        }
        ((HttpsURLConnection) c).setSSLSocketFactory(factory);
        c.setInstanceFollowRedirects(false);
        c.setRequestProperty("User-Agent", "VIPA-KYF39/3.0");
        c.setRequestProperty(
            "Authorization", "Bearer " + ctx.getSharedPreferences("vipa", 0).getString("auth", ""));
        c.setRequestProperty("ngrok-skip-browser-warning", "1");
    }
}
