package os.vipa.life;

public class PollTimingTest {
    public static void main(String[] args) {
        assert PollTiming.nextDelayMs(600_000, false, false) == 600_000;
        assert PollTiming.nextDelayMs(47_000, false, false) == 47_000;
        assert PollTiming.nextDelayMs(1, false, false) == 30_000;
        assert PollTiming.nextDelayMs(0, false, false) == 1_800_000;
        assert PollTiming.nextDelayMs(-1, false, false) == 1_800_000;
        assert PollTiming.nextDelayMs(Long.MAX_VALUE, false, false) == 1_800_000;
        assert PollTiming.nextDelayMs(600_000, false, true) == 60_000;
        assert PollTiming.nextDelayMs(600_000, true, false) == 265_000;
        assert PollTiming.nextDelayMs(600_000, true, true) == 265_000;
        assert PollTiming.retryDelayMs(false, 1) == 300_000;
        assert PollTiming.retryDelayMs(false, 2) == 900_000;
        assert PollTiming.retryDelayMs(false, 3) == 1_800_000;
        assert PollTiming.retryDelayMs(true, 3) == 60_000;
    }
}
