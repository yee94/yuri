package android.os;

public class Bundle {
    private final java.util.Map<String, Float> values = new java.util.HashMap<>();
    public void putFloat(String key, float value) { values.put(key, value); }
    public float getFloat(String key) { return values.get(key); }
}
