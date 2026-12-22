package os.vipa.life;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;

/** Match the KYF39 four-key guide. The firmware strips custom fonts from its labels. */
final class SoftkeyBar extends View {
    private final Paint paint = new Paint();
    private String[] labels;
    private static final int[] CENTER = {
        0b00111111100,
        0b01000000010,
        0b10000000001,
        0b10000000001,
        0b10001110001,
        0b10001110001,
        0b10001110001,
        0b10000000001,
        0b10000000001,
        0b01000000010,
        0b00111111100
    };

    SoftkeyBar(Context context) {
        super(context);
        paint.setTypeface(AppFont.get(context));
        paint.setTextAlign(Paint.Align.CENTER);
        setBackgroundColor(0xFF393F41);
    }

    void setLabels(String[] labels) {
        this.labels = labels;
        invalidate();
    }

    private int pressed;
    private float downX, downY;

    // Pointer mode can deliver a click instead of a keypad event. Ignore stale
    // clicks outside the labelled actions and gestures that move between them.
    int photoTap(MotionEvent event) {
        int action = event.getActionMasked();
        float x = event.getX(), y = event.getY();
        int side = Math.round(getWidth() * 175f / 480);
        int key = 0;
        if (y >= getHeight() / 2 && y < getHeight()) {
            if (x >= 0 && x < side) key = KeyEvent.KEYCODE_F3;
            if (x >= getWidth() - side && x < getWidth() && "Send".equals(labels[3]))
                key = KeyEvent.KEYCODE_F4;
        }
        if (action == MotionEvent.ACTION_DOWN) {
            pressed = key;
            downX = x;
            downY = y;
        } else {
            int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
            if (key != pressed || Math.abs(x - downX) > slop || Math.abs(y - downY) > slop
                || event.getPointerCount() != 1 || action == MotionEvent.ACTION_CANCEL)
                pressed = 0;
            if (action == MotionEvent.ACTION_UP) {
                int result = pressed;
                pressed = 0;
                return result;
            }
        }
        return 0;
    }

    @Override protected void onDraw(Canvas canvas) {
        int w = getWidth(), h = getHeight();
        int side = Math.round(w * 175f / 480);
        int line = Math.max(1, Math.round(h / 48f));
        paint.setColor(0xFF929698);
        canvas.drawRect(side-line, 0, side, h, paint);
        canvas.drawRect(w-side, 0, w-side+line, h, paint);
        canvas.drawRect(0, h/2-line, side, h/2, paint);
        canvas.drawRect(w-side, h/2-line, w, h/2, paint);
        int pixel = Math.max(1, h / 32);
        int originX = (w - CENTER.length * pixel) / 2;
        int originY = (h - CENTER.length * pixel) / 2;
        for (int y = 0; y < CENTER.length; y++) {
            for (int x = 0; x < CENTER.length; x++) {
                if ((CENTER[y] & (1 << x)) == 0) continue;
                paint.setColor(x >= 4 && x <= 6 && y >= 4 && y <= 6 ? 0xFFAFF3D8 : 0xFFFFFFFF);
                int left = originX + x * pixel, top = originY + y * pixel;
                canvas.drawRect(left, top, left + pixel, top + pixel, paint);
            }
        }
        paint.setColor(0xFFFFFFFF);
        // Use three quarters of each row, leaving room for the handset text outline.
        paint.setTextSize(Math.round(h * 3f / 8));
        int baseline = Math.round(-(paint.ascent() + paint.descent()) / 2);
        for (int i = 0; i < 4; i++) {
            int x = (i % 2 == 0) ? side/2 : w-side/2;
            int y = (i < 2 ? h/4 : h*3/4) + baseline;
            if (i == 3 && "Send".equals(labels[i])) paint.setColor(0xFFAFF3D8);
            canvas.drawText(labels[i], x, y, paint);
        }
    }
}
