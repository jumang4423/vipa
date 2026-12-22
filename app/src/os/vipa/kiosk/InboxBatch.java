package os.vipa.life;

/** One ordered page from /thread or /wait. Both readers share the same delivery cursor. */
final class InboxBatch {
    private final boolean history;
    private final StringBuilder text = new StringBuilder();
    int last;

    InboxBatch(int previous, boolean thread) {
        // On first pairing, even an empty /thread establishes a baseline of zero.
        history = thread && previous < 0;
        last = Math.max(0, previous);
    }

    void add(int seq, String role, boolean quiet, String body, boolean photo) {
        if (seq <= last) return;
        last = seq;
        if (history || quiet || !"assistant".equals(role)) return;
        if (body.isEmpty() && photo) body = "Photo";
        if (body.isEmpty()) return;
        if (text.length() > 0) text.append('\n');
        text.append(body);
    }

    String message(String local) {
        if (local.isEmpty()) return text.toString();
        return text.length() == 0 ? local : local + "\n" + text;
    }
}
