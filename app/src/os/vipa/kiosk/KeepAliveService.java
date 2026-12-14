package os.vipa.life;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.util.Log;

/** 端末を閉じた状態でも受信待ちを続けられるよう、常駐通知を持つフォアグラウンドサービスを使う。 */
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
            Log.i(TAG, "常駐処理の開始に失敗 " + t);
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
