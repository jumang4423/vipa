package os.vipa.life;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.util.Log;

/**
 * Keeps the process (and the held request) alive while the phone is folded.
 *
 * The handset moves the task to back and kills it when the lid closes; the 5-minute alarm then
 * restarts the whole app — a cold WebView reload and a fresh TLS handshake each time. A
 * foreground service keeps the process at foreground priority, so the waiter survives the task
 * removal and messages keep arriving while the phone is closed.
 *
 * Android 5.1 requires a notification for a foreground service. It is deliberately empty: the
 * kiosk is fullscreen and the shade is not part of the screen.
 */
public class KeepAliveService extends Service {
    private static final String TAG = "VIPA";
    private static final int ID = 1;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            Notification n = new Notification.Builder(this)
                                 .setSmallIcon(android.R.drawable.ic_dialog_info)
                                 .setContentTitle("vipa")
                                 .setOngoing(true)
                                 .build();
            startForeground(ID, n);
        } catch (Throwable t) {
            Log.i(TAG, "foreground FAIL " + t);
        }
        Waiter.ensure(this);
        MainActivity.scheduleAlarm(this, MainActivity.pollIntervalMs());
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
