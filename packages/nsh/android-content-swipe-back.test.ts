import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
const sdkScriptPath = path.join(root, 'scripts/build-ota-sdk.mjs');
const sdkScript = readFileSync(sdkScriptPath, 'utf8');

function extractMethod(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`Missing method signature: ${signature}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated method body: ${signature}`);
}

describe('Android content-wide interactive swipe-back SDK patch', () => {
  test('declares required StackBox / Mounter gesture coordination and zero-blur layer invariants', () => {
    expect(sdkScript).toContain('boolean hasJsResponder()');
    expect(sdkScript).toContain('public boolean canScrollHorizontally(int direction)');
    expect(sdkScript).toContain('private boolean canContentSwipe()');
    expect(sdkScript).toContain('private boolean blocksContentSwipe(');
    expect(sdkScript).toContain('view.canScrollHorizontally(-1)');
    expect(sdkScript).toContain('view instanceof android.widget.AbsSeekBar');
    expect(sdkScript).toContain('view instanceof android.widget.EditText && view.hasFocus()');
    expect(sdkScript).toContain('((android.widget.TextView) view).hasSelection()');
    expect(sdkScript).toContain('TouchTracker.startsAt(a, box, rawX, rawY, mounter.density)');
    expect(sdkScript).toContain('TouchTracker.mayActivate(a, probe, 0f)');
    expect(sdkScript).toContain('mounter.cancelTouches()');
    expect(sdkScript).toContain('ensureLowerSized(lower)');
    expect(sdkScript).toContain('mounter.hideKeyboardIn(upper)');
    expect(sdkScript).toContain('abortContentSwipe()');
    expect(sdkScript).toContain('protected boolean drawChild(Canvas canvas, View child, long drawingTime)');
    // Transition depth scrim must stay pure solid drawRect without blur or offscreen saveLayer.
    const drawChild = extractMethod(sdkScript, 'protected boolean drawChild(Canvas canvas, View child, long drawingTime)');
    expect(drawChild).not.toMatch(/saveLayer|BlurMaskFilter|RenderEffect|setShadowLayer/);
  });

  test('executes production Java commit and duration heuristics directly via JDK', () => {
    const constants = [
      'private static final float SWIPE_COMMIT_PROGRESS = 0.30f;',
      'private static final float SWIPE_FLING_DP_PER_SEC = 600f;',
      'private static final float SWIPE_CANCEL_FLING_DP_PER_SEC = -400f;',
    ];
    for (const line of constants) expect(sdkScript).toContain(line);
    const shouldCommit = extractMethod(
      sdkScript,
      'static boolean shouldCommitContentSwipe(float width, float dragX, float velocityX, float slop, float density)',
    );
    const popDuration = extractMethod(
      sdkScript,
      'static int swipePopDuration(float width, float progress, float velocityX)',
    );

    const work = mkdtempSync(path.join(tmpdir(), 'nsh-content-swipe-test-'));
    try {
      const driver = `public final class SwipePolicyTest {
  ${constants.join('\n  ')}
  ${shouldCommit}
  ${popDuration}
  private static void check(boolean ok, String label) {
    if (!ok) throw new AssertionError(label);
  }
  public static void main(String[] args) {
    float density = 3.0f;
    float slop = 24f;
    float width = 1080f;

    // Quick rightward flick past slop commits even with short travel.
    check(shouldCommitContentSwipe(width, 60f, 700f * density, slop, density), "quick flick commits");
    // Tiny jitter inside slop does not commit even at high velocity.
    check(!shouldCommitContentSwipe(width, 20f, 900f * density, slop, density), "sub-slop flick rejected");
    // Slow drag past 30% commits.
    check(shouldCommitContentSwipe(width, width * 0.31f, 0f, slop, density), "past 30% commits");
    // Slow drag short of 30% cancels.
    check(!shouldCommitContentSwipe(width, width * 0.28f, 100f * density, slop, density), "below 30% slow cancels");
    // Drag past 50% cancelled when flung sharply back left.
    check(!shouldCommitContentSwipe(width, width * 0.55f, -500f * density, slop, density), "leftward counter-flick cancels");
    // Zero width or zero drag never commits.
    check(!shouldCommitContentSwipe(0f, 100f, 1000f, slop, density), "zero width rejected");
    check(!shouldCommitContentSwipe(width, 0f, 1000f, slop, density), "zero drag rejected");

    // Pop duration stays bounded in [110, 280] and accelerates for faster velocity or larger progress.
    int halfSlow = swipePopDuration(width, 0.5f, 0f);
    int nearEnd = swipePopDuration(width, 0.95f, 0f);
    int startSlow = swipePopDuration(width, 0.0f, 0f);
    int fastFling = swipePopDuration(width, 0.15f, 5000f * density);
    check(halfSlow >= 110 && halfSlow <= 280, "halfSlow bounds: " + halfSlow);
    check(nearEnd == 110, "nearEnd clamped to 110: " + nearEnd);
    check(startSlow == 280, "startSlow clamped to 280: " + startSlow);
    check(fastFling == 110, "fastFling accelerated and clamped: " + fastFling);
    check(halfSlow < startSlow, "more progress finishes faster");
  }
}
`;
      const sourceFile = path.join(work, 'SwipePolicyTest.java');
      writeFileSync(sourceFile, driver);
      execFileSync('javac', ['--release', '17', '-d', work, sourceFile], { stdio: 'pipe' });
      execFileSync('java', ['-cp', work, 'SwipePolicyTest'], { stdio: 'pipe' });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
