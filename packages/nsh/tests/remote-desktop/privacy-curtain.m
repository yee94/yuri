#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

// Exercise the AppKit window without ever covering the desktop or changing user preferences.
@interface OffscreenWindow : NSWindow @end
@implementation OffscreenWindow
- (void)orderFrontRegardless {}
@end

static BOOL reduceMotion;
@implementation NSWorkspace (CurtainProbe)
- (BOOL)yuriTestReduceMotion { return reduceMotion; }
@end

#define NSWindow OffscreenWindow
#define accessibilityDisplayShouldReduceMotion yuriTestReduceMotion
#import "../../desktop/native/macos_remote_desktop.m"
#undef accessibilityDisplayShouldReduceMotion
#undef NSWindow

static void setReducedMotion(BOOL enabled) {
    reduceMotion = enabled;
    [NSWorkspace.sharedWorkspace.notificationCenter postNotificationName:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
}

// Sample the compositor's actual motion without relying on timer or display refresh rates.
static void samplePhase(CALayer *layer, NSString *key, double phase) {
    CAAnimation *animation = [[layer animationForKey:key] copy];
    animation.speed = 0;
    animation.timeOffset = phase * animation.duration;
    [layer addAnimation:animation forKey:key];
    [CATransaction flush];
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        YuriRdCurtainController *curtain = [[YuriRdCurtainController alloc] initWithLogicalSize:CGSizeMake(1280, 720)];
        NSWindow *window = [curtain valueForKey:@"window"];
        NSView *stage = [curtain valueForKey:@"stageView"];
        NSView *exit = [curtain valueForKey:@"exitPill"];
        CALayer *pulse = [curtain valueForKey:@"pulseLayer"];
        NSView *pointer = [curtain valueForKey:@"pointerView"];
        NSView *screen = [curtain valueForKey:@"screenLightView"];
        NSView *click = [curtain valueForKey:@"clickView"];
        assert(window.opaque && !window.visible && window.sharingType == NSWindowSharingNone);
        for (NSImageView *view in stage.subviews) assert(view.image.valid);
        CAAnimation *signal = [pulse animationForKey:@"incomingSignal"];
        assert(signal && pulse.contents && [pointer.layer animationForKey:@"remotePointer"]);
        assert([screen.layer animationForKey:@"screenLight"] && [click.layer animationForKey:@"remoteClick"]);

        for (NSValue *size in @[[NSValue valueWithSize:NSMakeSize(800, 1280)], [NSValue valueWithSize:NSMakeSize(320, 320)]]) {
            [curtain updateForLogicalSize:size.sizeValue];
            for (NSView *view in window.contentView.subviews) assert(NSContainsRect(window.contentView.bounds, view.frame));
            NSRect target = exit.frame;
            target.origin.y = size.sizeValue.height - NSMaxY(target);
            assert(CGRectEqualToRect(curtain.exitButtonQuartzRect, target));
            assert([pulse animationForKey:@"incomingSignal"] == signal);
            assert(NSContainsRect(stage.bounds, pointer.frame) && NSContainsRect(stage.bounds, screen.frame));
        }

        samplePhase(pulse, @"incomingSignal", 0.1);
        CGPoint origin = pulse.presentationLayer.position;
        assert(hypot(origin.x - 96, origin.y - (stage.bounds.size.height - 51)) < 1);
        CGFloat startWidth = NSWidth(pulse.presentationLayer.frame);
        samplePhase(pulse, @"incomingSignal", 0.35);
        assert(pulse.presentationLayer.position.x > origin.x && pulse.presentationLayer.position.y > origin.y);
        assert(NSWidth(pulse.presentationLayer.frame) > startWidth);
        samplePhase(pulse, @"incomingSignal", 0.49);
        CGPoint end = pulse.presentationLayer.position;
        assert(hypot(end.x - 258, end.y - (stage.bounds.size.height - 58)) < 1 && pulse.presentationLayer.opacity == 0);
        samplePhase(screen.layer, @"screenLight", 0.51);
        samplePhase(click.layer, @"remoteClick", 0.51);
        assert(screen.layer.presentationLayer.opacity > 0.95 && click.layer.presentationLayer.opacity == 0);
        samplePhase(click.layer, @"remoteClick", 0.71);
        assert(click.layer.presentationLayer.opacity > 0.95);

        setReducedMotion(YES);
        assert(!pulse.animationKeys.count && !pointer.layer.animationKeys.count);
        assert(!screen.layer.animationKeys.count && !click.layer.animationKeys.count);
        assert(pulse.opacity == 0 && pointer.layer.opacity == 1);
        assert(screen.layer.opacity == 0 && click.layer.opacity == 0);
        setReducedMotion(NO);
        assert(pulse.animationKeys.count == 1 && pointer.layer.animationKeys.count == 1);
        assert(screen.layer.animationKeys.count == 1 && click.layer.animationKeys.count == 1);

        NSTextField *hint = [curtain valueForKey:@"subtitleLabel"];
        NSString *initial = hint.stringValue;
        [curtain showEscArmedHint];
        assert(![initial isEqualToString:hint.stringValue]);
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:YURI_RD_LOCAL_ESCAPE_INTERVAL + 0.1]];
        assert([initial isEqualToString:hint.stringValue]);
        [curtain closeCurtain];
        assert(curtain.windowID == kCGNullWindowID);
        assert(!pulse.animationKeys.count && !pointer.layer.animationKeys.count);
        assert(!screen.layer.animationKeys.count && !click.layer.animationKeys.count);
    }
    return 0;
}
