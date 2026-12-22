package os.vipa.life;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.util.Log;

/** A single bounded sync. Re-arm first so process death cannot break future delivery. */
public class PollReceiver extends BroadcastReceiver {
    static void schedule(Context context, long delayMs) {
        try {
            AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            Intent intent = new Intent(context, PollReceiver.class);
            PendingIntent poll = PendingIntent.getBroadcast(context, 0, intent, 0);
            alarms.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + delayMs, poll);
            Log.i("VIPA", "next poll in " + delayMs + "ms");
        } catch (Throwable t) {
            Log.i("VIPA", "alarm FAIL " + t);
        }
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        schedule(c, PollTiming.FALLBACK_MS);
        if (!MainActivity.inForeground(c))
            SyncService.start(c);
    }
}
