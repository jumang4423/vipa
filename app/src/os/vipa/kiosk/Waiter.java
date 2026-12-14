package os.vipa.life;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import org.json.JSONObject;

/** サーバーに新着が届くまで1本の接続で応答を待ち、定期的な問い合わせによる電池消費を抑える。 */
final class Waiter {
    private static final String TAG = "VIPA";
    private static final long STALE = 20 * 60 * 1000L;

    private static final long RETRY_MIN = 5000L;
    private static final long RETRY_MAX = 300000L;

    private static Thread thread;
    private static volatile long lastOk = 0L;
    private static volatile boolean nudge = false;

    private Waiter() {}

    /** 回線変更時は待機中の接続を破棄し、新しい回線で受信を再開する。 */
    static synchronized void wake() {
        nudge = true;
        Waiter.class.notifyAll();
        Box.abort();
    }

    /** 受信が正常な間は予備のアラームから通信しない。 */
    static boolean fresh() {
        return System.currentTimeMillis() - lastOk < STALE;
    }

    static void ensure(Context c) {
        synchronized (Waiter.class) {
            if (thread != null && thread.isAlive())
                return;
            MainActivity.initServer(c);
            Outbox.kick(c);
            final Context app = c.getApplicationContext();
            thread = new Thread(new Runnable() {
                public void run() {
                    loop(app);
                }
            }, "vipa-wait");
            thread.setDaemon(true);
            thread.start();
            Log.i(TAG, "受信待ちを開始");
        }
    }

    private static void loop(Context app) {
        long backoff = 0;
        while (true) {
            if (nudge) { backoff = 0; nudge = false; }
            // 接続状態の変更を取りこぼしてもWi-Fiのロックが残らないようにする。
            MainActivity.updateWifiLock(app);
            // 画面を表示している間は画面側に受信を任せ、二重の通信を避ける。
            if (MainActivity.visible) {
                sleep(60000);
                continue;
            }
            try {
                SharedPreferences sp = app.getSharedPreferences("vipa", 0);
                int last = sp.getInt("lastSeq", 0);
                int hold = MainActivity.holdSeconds();
                long t0 = System.currentTimeMillis();
                Log.i(TAG, "受信位置=" + last + " 待機時間=" + hold + "s");
                JSONObject o =
                    Box.get("/api/wait?since=" + last + "&timeout=" + hold, 12000, (hold + 30) * 1000);
                Log.i(TAG, "受信待ち終了 " + (System.currentTimeMillis() - t0) + "ms");
                if (o == null) { // トンネルが一時的に利用できないときは再試行の間隔を空ける。
                    throw new java.io.IOException("接続できません");
                }
                lastOk = System.currentTimeMillis();
                backoff = 0;
                Box.consume(app, o);
            } catch (Throwable t) {
                backoff = backoff == 0 ? RETRY_MIN : Math.min(backoff * 2, RETRY_MAX);
                Log.i(TAG, "受信待ちに失敗 " + t + " 再試行まで" + backoff + "ms");
                sleep(backoff);
            }
        }
    }

    private static synchronized void sleep(long ms) {
        try {
            if (!nudge) Waiter.class.wait(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
