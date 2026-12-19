package os.vipa.life;

/** Network wakes only. Calendar and reminder alarms use the local PhonePlan. */
final class PollTiming {
    static final int HOLD_SECONDS = 230;
    static final long FALLBACK_MS = 30 * 60_000L;

    private PollTiming() {}

    // Normally the server chooses the interval. Using a delta keeps clock skew
    // between the handset and the server out of elapsed-time alarms.
    static long nextDelayMs(long serverDelayMs, boolean pending, boolean backlog) {
        if (pending) return HOLD_SECONDS * 1000L + 35_000L;
        if (backlog) return 60_000L;
        if (serverDelayMs <= 0) return FALLBACK_MS;
        return Math.max(30_000L, Math.min(serverDelayMs, FALLBACK_MS));
    }

    static long retryDelayMs(boolean pending, int failures) {
        if (pending) return 60_000L;
        if (failures == 1) return 5 * 60_000L;
        if (failures == 2) return 15 * 60_000L;
        return FALLBACK_MS;
    }
}
