package os.vipa.life;

public class InboxBatchTest {
    public static void main(String[] args) {
        InboxBatch history = new InboxBatch(-1, true);
        history.add(9, "assistant", false, "old", false);
        assert history.message("").isEmpty() && history.last == 9;

        InboxBatch empty = new InboxBatch(-1, true);
        assert empty.last == 0;
        InboxBatch first = new InboxBatch(empty.last, false);
        first.add(1, "assistant", false, "first reply", false);
        assert first.message("").equals("first reply");

        // A 3.0.4 handset may have received an empty thread without saving a cursor.
        InboxBatch legacy = new InboxBatch(-1, false);
        legacy.add(1, "assistant", false, "first reply", false);
        assert legacy.message("").equals("first reply");

        InboxBatch resume = new InboxBatch(history.last, true);
        resume.add(9, "assistant", false, "old", false);
        resume.add(10, "user", false, "sent", false);
        resume.add(11, "assistant", true, "muted", false);
        assert resume.message("").isEmpty() && resume.last == 11;
        resume.add(12, "assistant", false, "new", false);
        resume.add(12, "assistant", false, "duplicate", false);
        resume.add(13, "assistant", true, "muted", false);
        resume.add(14, "assistant", false, "", true);
        assert resume.message("").equals("new\nPhoto");
        assert resume.message("reminder").equals("reminder\nnew\nPhoto");

        InboxBatch replay = new InboxBatch(resume.last, false);
        replay.add(12, "assistant", false, "new", false);
        replay.add(14, "assistant", false, "", true);
        assert replay.message("").isEmpty() && replay.last == 14;
        assert replay.message("offline").equals("offline");
        replay.add(15, "assistant", false, "", false);
        assert replay.message("").isEmpty() && replay.last == 15;
    }
}
