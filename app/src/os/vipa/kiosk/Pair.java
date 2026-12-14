package os.vipa.life;
import android.content.*;

public final class Pair extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String base = i.getStringExtra("base"), token = i.getStringExtra("token");
        if (base == null || token == null || !base.matches("https://[a-z0-9.-]+")
            || token.length() < 48)
            return;
        SharedPreferences sp = c.getSharedPreferences("vipa", 0);
        boolean changed =
            !base.equals(sp.getString("base", "")) || !token.equals(sp.getString("auth", ""));
        // A token rotation can also mean a different owner on the same domain.
        if (changed && Outbox.files(c).length > 0) {
            setResultCode(2);
            return;
        }
        if (sp.edit().putString("base", base).putString("auth", token).commit()) {
            if (changed) {
                sp.edit().remove("lastSeq").commit();
                c.getSharedPreferences("vipa-plan", 0).edit().clear().commit();
                PhonePlan.apply(c, null);
            }
            MainActivity.initServer(c);
            setResultCode(1);
        }
    }
}
