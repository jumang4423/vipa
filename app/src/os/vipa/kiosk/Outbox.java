package os.vipa.life;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;

/** One file per deliberate send. Never retry with a new key after a lost response. */
final class Outbox {
    private static final int CHUNK = 65536;
    private static long delay = 3000;
    private static final AtomicBoolean busy = new AtomicBoolean();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static File dir(Context ctx) {
        return ctx.getDir("outgoing", 0);
    }

    static synchronized void enqueue(Context ctx, byte[] data, boolean voice) throws IOException {
        enqueue(ctx, data, voice ? ".m4a" : ".txt");
    }

    static synchronized void enqueue(Context ctx, byte[] data, String suffix) throws IOException {
        String name = System.currentTimeMillis() + "-" + UUID.randomUUID();
        File tmp = new File(dir(ctx), name + ".tmp");
        try (FileOutputStream stream = new FileOutputStream(tmp)) {
            stream.write(data);
            stream.getFD().sync();
        }
        if (!tmp.renameTo(new File(dir(ctx), name + suffix)))
            throw new IOException("Cannot queue");
        kick(ctx);
    }

    static File[] files(Context ctx) {
        File[] found = dir(ctx).listFiles((dir, name) -> name.endsWith(".m4a") || name.endsWith(".txt") || name.endsWith(".photo"));
        return found == null ? new File[0] : found;
    }

    static void kick(Context ctx) {
        Context app = ctx.getApplicationContext();
        if (files(app).length == 0 || !busy.compareAndSet(false, true))
            return;
        new Thread(() -> {
            boolean retry = false;
            try {
                File[] pending = files(app);
                Arrays.sort(pending);
                for (File file : pending) {
                    int code = send(file);
                    if (code == 202) {
                        delay = 3000;
                        if (!MainActivity.inForeground(app)) SyncService.start(app);
                    }
                    if (code != 202) {
                        if (code == 400 || code == 422 || code == 413 || code == 409) {
                            if (!file.renameTo(new File(file + ".failed")))
                                throw new IOException();
                            main.post(() -> {
                                MainActivity.sendStatus(true);
                                AppFont.toast(app, "Not sent. Please try again.", Toast.LENGTH_LONG);
                            });
                            continue;
                        }
                        throw new IOException("Send failed");
                    }
                    if (!file.delete())
                        throw new IOException();
                }
            } catch (Exception e) {
                retry = true;
                main.post(() -> MainActivity.sendStatus(false));
                android.util.Log.i("VIPA", "Queued for retry: " + e.getClass().getSimpleName());
            } finally {
                long pause = retry ? delay : 0;
                if (retry) delay = Math.min(180000, delay * 2);
                busy.set(false);
                if (files(app).length > 0)
                    main.postDelayed(() -> kick(app), pause);
            }
        }, "vipa-outbox").start();
    }

    private static int send(File f) throws Exception {
        boolean voice = f.getName().endsWith(".m4a");
        boolean photo = f.getName().endsWith(".photo");
        int size = (int) f.length();
        boolean split = voice && size > CHUNK;
        // A lost acknowledgement can replay a part. The server returns its durable offset.
        try (RandomAccessFile in = new RandomAccessFile(f, "r")) {
            byte[] buf = new byte[8192];
            int offset = 0;
            while (offset < size) {
                HttpURLConnection c = (HttpURLConnection) new URL(
                    MainActivity.SERVER + (photo ? "/api/photo" : voice ? "/api/voice" : "/api/in")).openConnection();
                try {
                    Tls.configure(c);
                    c.setRequestProperty("X-Request-Id", f.getName().split("[.]")[0]);
                    c.setRequestProperty("Content-Type", photo ? "application/octet-stream" : voice ? "audio/mp4" : "application/json");
                    c.setConnectTimeout(15000);
                    c.setReadTimeout(voice ? 120000 : 25000);
                    c.setRequestMethod("POST");
                    c.setDoOutput(true);
                    int left = size - offset;
                    if (split) {
                        c.setRequestProperty("X-Upload-Offset", String.valueOf(offset));
                        c.setRequestProperty("X-Upload-Size", String.valueOf(size));
                        left = Math.min(left, CHUNK);
                    }
                    c.setFixedLengthStreamingMode(left);
                    in.seek(offset);
                    try (OutputStream out = c.getOutputStream()) {
                        while (left > 0) {
                            int n = Math.min(left, buf.length);
                            in.readFully(buf, 0, n);
                            out.write(buf, 0, n);
                            left -= n;
                        }
                    }
                    int code = c.getResponseCode();
                    if (code != 200 && code != 202) {
                        c.disconnect();
                        return code;
                    }
                    int next = c.getHeaderFieldInt("X-Upload-Offset", -1);
                    Box.read(c.getInputStream()); // return the TLS socket to the pool
                    if (code == 202) return code;
                    if (!split || next <= offset || next >= size)
                        throw new IOException("Invalid upload offset");
                    offset = next;
                } catch (Exception e) {
                    c.disconnect();
                    throw e;
                }
            }
            throw new IOException("Empty upload");
        }
    }
}
