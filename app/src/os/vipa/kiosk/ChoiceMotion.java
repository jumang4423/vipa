package os.vipa.life;

/** One step per KYF39 pointer gesture, even with a long stream of hover events. */
final class ChoiceMotion {
    private static final int REST_MS = 180;
    private static final int STEP_MS = 300;
    private long lastMotion, nextStep;
    private float distance;
    private boolean stepped;

    void reset(long now) {
        lastMotion = now;
        nextStep = now;
        distance = 0;
        stepped = false;
    }

    int key(long now, int direction) {
        if (now < nextStep) return 0;
        stepped = true;
        lastMotion = now;
        nextStep = now + STEP_MS;
        return direction;
    }

    int move(long now, float dy, int threshold) {
        if (dy == 0) return 0;
        if (now - lastMotion >= REST_MS) {
            stepped = false;
            distance = 0;
        }
        lastMotion = now;
        if (stepped || now < nextStep) return 0;
        distance += dy;
        if (Math.abs(distance) < threshold) return 0;
        return key(now, distance > 0 ? 1 : -1);
    }
}
