package os.vipa.life;

import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import java.io.*;

final class Photo {
    /** Some cameras return a URI or a thumbnail instead of writing the requested file. */
    static byte[] fromResult(Context ctx, boolean capture, Intent data) throws IOException {
        try {
            if (capture && CaptureProvider.file(ctx).length() > 0)
                return prepare(ctx, CaptureProvider.URI);
            if (data != null && data.getData() != null)
                return prepare(ctx, data.getData());
            Bitmap thumb = capture && data != null ? data.getParcelableExtra("data") : null;
            if (thumb == null) throw new IOException("No image returned");
            return encode(thumb, 1);
        } finally {
            if (capture) CaptureProvider.file(ctx).delete();
        }
    }

    // API 22's ExifInterface needs a path. Only keep the compressed pixels.
    private static byte[] prepare(Context ctx, Uri uri) throws IOException {
        File tmp = File.createTempFile("pick", ".jpg", ctx.getCacheDir());
        try {
            try (InputStream in = ctx.getContentResolver().openInputStream(uri);
                 OutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[8192];
                int total = 0, n;
                while ((n = in.read(buf)) != -1) {
                    if ((total += n) > 16000000) throw new IOException();
                    out.write(buf, 0, n);
                }
            }
            String path = tmp.getPath();
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(path, opts);
            int edge = Math.max(opts.outWidth, opts.outHeight);
            if (edge <= 0 || edge > 16000) throw new IOException();
            opts.inSampleSize = 1;
            while (edge / opts.inSampleSize > 1536) opts.inSampleSize *= 2;
            opts.inJustDecodeBounds = false;
            Bitmap b = BitmapFactory.decodeFile(path, opts);
            if (b == null) throw new IOException();
            int orientation = 1;
            if ("image/jpeg".equals(opts.outMimeType))
                orientation = new ExifInterface(path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1);
            return encode(b, orientation);
        } finally {
            tmp.delete();
        }
    }

    private static byte[] encode(Bitmap b, int orientation) throws IOException {
        Matrix m = new Matrix();
        if (orientation == 3 || orientation == 4) m.setRotate(180);
        if (orientation == 5 || orientation == 6) m.setRotate(90);
        if (orientation == 7 || orientation == 8) m.setRotate(270);
        if (orientation == 2 || orientation == 4 || orientation == 5 || orientation == 7)
            m.postScale(-1, 1);
        for (int limit : new int[] {768, 576, 384, 256}) {
            float scale = Math.min(1f, (float)limit / Math.max(b.getWidth(), b.getHeight()));
            m.postScale(scale, scale);
            Bitmap next = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
            if (b != next) b.recycle();
            b = next;
            m.reset();
            for (int q : new int[] {75, 58, 42}) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                if (b.compress(Bitmap.CompressFormat.JPEG, q, out) && out.size() <= 48000) {
                    b.recycle();
                    return out.toByteArray();
                }
            }
        }
        b.recycle();
        throw new IOException();
    }

    static byte[] pack(byte[] jpeg, String caption) throws IOException {
        byte[] text = caption.getBytes("UTF-8");
        if (text.length > 4000) throw new IOException();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(text.length >> 8);
        out.write(text.length);
        out.write(text);
        out.write(jpeg);
        return out.toByteArray();
    }
}
