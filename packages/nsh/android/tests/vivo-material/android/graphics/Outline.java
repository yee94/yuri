package android.graphics;

public class Outline {
    public int left, top, right, bottom;
    public float radius;

    public void setRoundRect(int l, int t, int r, int b, float radius) {
        this.left = l; this.top = t; this.right = r; this.bottom = b; this.radius = radius;
    }
}
