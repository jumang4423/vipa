package os.vipa.life;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** A single bounded sync. Re-arm first so process death cannot break future delivery. */
public class PollReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        MainActivity.scheduleAlarm(c, PhonePlan.HALF_HOUR);
        if (!MainActivity.visible)
            SyncService.start(c);
    }
}
