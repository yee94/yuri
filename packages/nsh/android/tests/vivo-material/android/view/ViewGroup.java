package android.view;

import java.util.ArrayList;
import java.util.List;

public class ViewGroup extends View {
    public final List<View> children = new ArrayList<>();
    public boolean clipChildren = true, clipToPadding = true;

    public boolean getClipChildren() { return clipChildren; }
    public void setClipChildren(boolean clip) { clipChildren = clip; }
    public boolean getClipToPadding() { return clipToPadding; }
    public void setClipToPadding(boolean clip) { clipToPadding = clip; }

    public int getChildCount() { return children.size(); }
    public View getChildAt(int index) { return children.get(index); }
    public int indexOfChild(View child) { return children.indexOf(child); }

    public void addView(View child, int index) {
        child.parent = this;
        child.attached = attached;
        if (index < 0 || index >= children.size()) children.add(child);
        else children.add(index, child);
    }

    public void removeView(View child) {
        if (children.remove(child)) {
            child.attached = false;
            child.onDetachedFromWindow();
            child.parent = null;
        }
    }
}
