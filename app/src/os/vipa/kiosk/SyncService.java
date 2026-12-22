package os.vipa.life;

import android.app.IntentService;
import android.app.Notification;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import android.util.Log;
import org.json.JSONObject;

/** One worker for all background reads. Sleep between checks unless a reply is pending. */
public final class SyncService extends IntentService {
    private static final String TAG = "VIPA";

    public SyncService() {
        super("vipa-sync");
    }

    static void start(Context c) {
        c.startService(new Intent(c, SyncService.class));
    }

    @Override
    protected void onHandleIntent(Intent i) {
        if (MainActivity.inForeground(this))
            return;
        MainActivity.initServer(this);
        startForeground(1,
            new Notification.Builder(this)
                .setSmallIcon(R.drawable.vipa_notice)
                .setContentTitle("VIPA")
                .setOngoing(true)
                .build());
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        PowerManager.WakeLock lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vipa:sync");
        lock.acquire(60000);
        boolean pending = false;
        long end = android.os.SystemClock.elapsedRealtime() + 360000L;
        try {
            Outbox.kick(this);
            while (!MainActivity.inForeground(this)) {
                int last = getSharedPreferences("vipa", 0).getInt("lastSeq", 0);
                int hold = pending ? PollTiming.HOLD_SECONDS : 0;
                String path = "/api/wait?since=" + last + "&timeout=" + hold
                    + "&plan=" + PhonePlan.revision(this);
                JSONObject o = Box.get(path, 12000, (hold + 25) * 1000);
                if (o == null)
                    throw new java.io.IOException();
                getSharedPreferences("vipa", 0).edit().remove("failures").apply();
                Box.consume(this, o);
                if (MainActivity.inForeground(this))
                    return;
                pending = !o.isNull("pending");
                long serverDelay = o.optLong("next_sync_at") - o.optLong("server_ms");
                boolean more = o.getJSONArray("messages").length() >= 100;
                boolean backlog = more || (!pending && Outbox.files(this).length > 0);
                PollReceiver.schedule(this, PollTiming.nextDelayMs(serverDelay, pending, backlog));
                if ((!pending && !more) || android.os.SystemClock.elapsedRealtime() >= end)
                    return;
                // A held socket can sleep. The alarm is a watchdog for pending work.
                if (lock.isHeld())
                    lock.release();
            }
        } catch (Exception e) {
            Log.w(TAG, "Sync failed: " + e.getClass().getSimpleName());
            if (!MainActivity.inForeground(this)) {
                android.content.SharedPreferences sp = getSharedPreferences("vipa", 0);
                int failures = Math.min(3, sp.getInt("failures", 0) + 1);
                sp.edit().putInt("failures", failures).apply();
                PollReceiver.schedule(this, PollTiming.retryDelayMs(pending, failures));
            }
        } finally {
            if (lock.isHeld())
                lock.release();
            stopForeground(true);
        }
    }
}
