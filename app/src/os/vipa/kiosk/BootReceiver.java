package os.vipa.life;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Restore offline alarms even without connectivity after a reboot or APK update. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        PhonePlan.apply(c, null);
        MainActivity.scheduleAlarm(c, 60000);
        if (Intent.ACTION_BOOT_COMPLETED.equals(i.getAction())) {
            Intent open = new Intent(c, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(open);
        }
    }
}
