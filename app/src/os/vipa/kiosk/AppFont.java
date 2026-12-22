package os.vipa.life;

import android.content.Context;
import android.graphics.Typeface;
import android.widget.TextView;
import android.widget.Toast;

/** Shared local font for native controls and the KYF39 softkey guide. */
final class AppFont {
    private static Typeface face;

    static synchronized Typeface get(Context context) {
        if (face == null)
            face = Typeface.createFromAsset(context.getAssets(), "DotGothic16-Regular.ttf");
        return face;
    }

    static void toast(Context context, String message, int duration) {
        Toast toast = Toast.makeText(context, message, duration);
        TextView text = (TextView) toast.getView().findViewById(android.R.id.message);
        if (text != null) {
            text.setTypeface(get(context));
            text.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, text.getTextSize() * 1.125f);
        }
        toast.show();
    }
}
