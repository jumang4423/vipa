package os.vipa.life;
import android.content.*;

public final class Pair extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String base = i.getStringExtra("base"), token = i.getStringExtra("token");
        if (base == null || token == null || !base.matches("https://[a-z0-9.-]+") || token.length() < 48)
            return;
        if (c.getSharedPreferences("vipa", 0)
                .edit()
                .putString("base", base)
                .putString("auth", token)
                .commit()) {
            MainActivity.initServer(c);
            setResultCode(1);
        }
    }
}
