package os.vipa.life;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** No network or WebView is needed to deliver a previously synced reminder. */
public class LocalReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        PhonePlan.apply(c, null);
    }
}
