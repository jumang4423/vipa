package os.vipa.life;

import android.media.MediaRecorder;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;

/** Voice messages and short photo captions use the same low-bandwidth AAC format. */
final class VoiceRecorder {
    static final int MIN_BYTES = 1200;

    private MediaRecorder recorder;
    volatile boolean recording;

    void start(File output) throws IOException {
        recorder = new MediaRecorder();
        recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
        recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
        recorder.setAudioSamplingRate(16000);
        recorder.setAudioEncodingBitRate(16000);
        recorder.setAudioChannels(1);
        recorder.setOutputFile(output.getAbsolutePath());
        recorder.prepare();
        recorder.start();
        recording = true;
    }

    void stop() {
        recording = false;
        if (recorder == null) return;
        try {
            recorder.stop();
        } catch (Throwable ignored) {
            // A very short take can fail to stop. Always release the microphone.
        } finally {
            release();
        }
    }

    void release() {
        recording = false;
        if (recorder == null) return;
        try {
            recorder.release();
        } catch (Throwable ignored) {
        } finally {
            recorder = null;
        }
    }

    static byte[] readMessage(File audio) throws IOException {
        if (audio.length() < MIN_BYTES) throw new IOException("Recording too short");
        try (FileInputStream in = new FileInputStream(audio)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }
}
