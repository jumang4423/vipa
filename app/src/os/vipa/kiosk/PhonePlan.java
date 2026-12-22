package os.vipa.life;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import java.text.SimpleDateFormat;
import java.util.HashSet;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;

/** Private offline plan. Local alarms have a different identity from network wakes. */
final class PhonePlan {
    private static final String TAG = "VIPA";

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("vipa-plan", 0);
    }

    static String revision(Context c) {
        return prefs(c).getString("revision", "");
    }

    private static JSONObject read(SharedPreferences sp, String key) {
        try {
            return new JSONObject(sp.getString(key, "{}"));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    static JSONObject today(Context c) {
        SimpleDateFormat day = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        day.setTimeZone(TimeZone.getTimeZone("Asia/Tokyo"));
        return read(prefs(c), "days").optJSONObject(day.format(new java.util.Date()));
    }

    private static PendingIntent alarm(Context c) {
        return PendingIntent.getBroadcast(c, 1, new Intent(c, LocalReceiver.class), 0);
    }

    static void restore(Context c) {
        String local = apply(c, null);
        if (!local.isEmpty()) Box.notify(c, local, false);
    }

    // Return any offline alerts due with this response so Box can post them in one batch.
    static synchronized String apply(Context c, JSONObject response) {
        try {
            SharedPreferences sp = prefs(c);
            long now = System.currentTimeMillis();
            if (response != null && !response.has("plan") && !response.has("reminders")
                && response.optJSONArray("messages") != null
                && response.optJSONArray("messages").length() == 0)
                return "";
            JSONObject delivered = read(sp, "delivered");
            SharedPreferences.Editor edit = sp.edit();
            JSONArray alerts = new JSONArray(sp.getString("alerts", "[]"));
            if (response != null) {
                long stamp = response.optLong("server_ms");
                if (stamp > 0 && stamp >= sp.getLong("stamp", 0)) {
                    JSONObject plan = response.optJSONObject("plan");
                    if (plan != null) {
                        alerts = plan.getJSONArray("alerts");
                        edit.putString("days", plan.getJSONObject("days").toString())
                            .putString("revision", response.getString("revision"));
                    } else if (response.has("reminders")) {
                        JSONArray reminders = response.getJSONArray("reminders");
                        for (int i = 0; i < alerts.length(); i++) {
                            JSONObject a = alerts.getJSONObject(i);
                            if (a.has("until"))
                                reminders.put(a);
                        }
                        alerts = reminders;
                        edit.remove("revision");
                    }
                    edit.putLong("stamp", stamp).putString("alerts", alerts.toString());
                }
                // Suppress a second vibration when the server later delivers the same alert.
                JSONArray messages = response.optJSONArray("messages");
                for (int i = 0; messages != null && i < messages.length(); i++) {
                    JSONObject m = messages.getJSONObject(i);
                    String id = m.optString("alert_id", "");
                    if (id.length() == 0)
                        continue;
                    // /thread does not mark moved or expired calendar history quiet.
                    if (delivered.has(id) || (m.optBoolean("calendar") && !active(alerts, id, now)))
                        m.put("quiet", true);
                    delivered.put(id, now);
                }
            }
            long next = Long.MAX_VALUE;
            StringBuilder due = new StringBuilder();
            HashSet<String> scheduled = new HashSet<>();
            for (int i = 0; i < alerts.length(); i++) {
                JSONObject a = alerts.getJSONObject(i);
                String id = a.getString("id");
                scheduled.add(id);
                long at = a.getLong("at");
                if (delivered.has(id) || a.optLong("until", Long.MAX_VALUE) <= now)
                    continue;
                if (at > now) {
                    next = Math.min(next, at);
                    continue;
                }
                if (due.length() > 0)
                    due.append("\n");
                due.append(a.getString("text"));
                delivered.put(id, now);
            }
            // Match delayed server copies before pruning. An offline reminder can remain
            // in the saved plan for more than a week without a successful sync.
            JSONArray names = delivered.names();
            for (int i = 0; names != null && i < names.length(); i++) {
                String key = names.getString(i);
                if (delivered.optLong(key) < now - 7 * 86400000L && !scheduled.contains(key))
                    delivered.remove(key);
            }
            edit.putString("delivered", delivered.toString()).commit();
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            if (next == Long.MAX_VALUE)
                am.cancel(alarm(c));
            else
                am.setExact(AlarmManager.RTC_WAKEUP, next, alarm(c));
            if (due.length() > 0) Log.i(TAG, "Local reminder due");
            return due.toString();
        } catch (Exception e) {
            Log.w(TAG, "Plan unavailable: " + e.getClass().getSimpleName());
            return "";
        }
    }

    private static boolean active(JSONArray alerts, String id, long now) {
        for (int i = 0; i < alerts.length(); i++) {
            JSONObject a = alerts.optJSONObject(i);
            if (a != null && id.equals(a.optString("id")) && a.optLong("until") > now)
                return true;
        }
        return false;
    }
}
