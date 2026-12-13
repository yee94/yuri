package android.content.res;

public class Resources {
    public static class Metrics { public float density = 2; }
    public Metrics getDisplayMetrics() { return new Metrics(); }
    public Configuration configuration = new Configuration();

    public Configuration getConfiguration() { return configuration; }
}
