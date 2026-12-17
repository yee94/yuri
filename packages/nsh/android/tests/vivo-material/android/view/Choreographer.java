package android.view;

public class Choreographer {
    public interface FrameCallback { void doFrame(long time); }
    private static final Choreographer instance = new Choreographer();
    public static Choreographer getInstance() { return instance; }
    public FrameCallback pending;
    public void postFrameCallback(FrameCallback callback) {
        if (pending != null) throw new AssertionError("duplicate frame callback");
        pending = callback;
    }
    public void removeFrameCallback(FrameCallback callback) { if (pending == callback) pending = null; }
    public void step(long time) {
        FrameCallback work = pending;
        pending = null;
        if (work != null) work.doFrame(time * 1_000_000L);
    }
}
