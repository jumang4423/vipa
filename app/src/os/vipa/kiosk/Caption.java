package os.vipa.life;

import android.content.Context;
import java.io.File;
import java.io.FileInputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONObject;

/** A short-lived dictation. It never enters the message outbox. */
final class Caption {
    private final MainActivity.MediaRecorderHolder recorder = new MainActivity.MediaRecorderHolder();
    private final File audio;

    Caption(Context context) throws Exception {
        audio = File.createTempFile("caption-", ".m4a", context.getCacheDir());
        try {
            recorder.start(audio);
        } catch (Exception e) {
            recorder.release();
            audio.delete();
            throw e;
        }
    }

    String finish(boolean discard) {
        recorder.stop();
        HttpURLConnection c = null;
        try {
            if (discard || audio.length() < 1200 || audio.length() > 128000) return null;
            c = (HttpURLConnection) new URL(MainActivity.SERVER + "/api/caption").openConnection();
            Tls.configure(c);
            c.setConnectTimeout(15000);
            c.setReadTimeout(105000);
            c.setRequestMethod("POST");
            c.setRequestProperty("Content-Type", "audio/mp4");
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode((int) audio.length());
            try (FileInputStream in = new FileInputStream(audio);
                 OutputStream out = c.getOutputStream()) {
                byte[] buffer = new byte[8192];
                int n;
                while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
            }
            if (c.getResponseCode() != 200) return null;
            return new JSONObject(Box.read(c.getInputStream())).getString("text").trim();
        } catch (Exception e) {
            return null;
        } finally {
            audio.delete();
            if (c != null) c.disconnect();
        }
    }
}
