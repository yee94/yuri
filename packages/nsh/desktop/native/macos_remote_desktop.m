#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ImageIO/ImageIO.h>
#import <QuartzCore/QuartzCore.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#import <arpa/inet.h>
#import <dlfcn.h>
#import <ifaddrs.h>
#import <math.h>
#import <net/if.h>
#import <os/lock.h>
#import <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>
#import "remote_desktop_caret.h"

static const size_t YURI_RD_MAX_JPEG_BYTES = 512 * 1024;
static const size_t YURI_RD_MAX_VIDEO_FRAME_BYTES = 1024 * 1024;
static const size_t YURI_RD_MAX_CLIPBOARD_BYTES = 65536;
static const NSTimeInterval YURI_RD_KEEPALIVE_SECONDS = 8.0;
static const NSTimeInterval YURI_RD_STATIC_REFINE_DELAY = 0.30;
static const NSTimeInterval YURI_RD_STATIC_REFINE_CONGESTED_DELAY = 0.50;
static const NSTimeInterval YURI_RD_JPEG_ACK_TIMEOUT = 4.0;

static const uintptr_t YURI_VT_TAG_NORMAL = 0;
static const uintptr_t YURI_VT_TAG_STATIC_REFINE = 1;
static const uintptr_t YURI_VT_TAG_KEEPALIVE = 2;

static const uint8_t YURI_RD_CODEC_H264 = 0x01;
static const uint8_t YURI_RD_CODEC_JPEG = 0x03;

static const uint8_t YURI_RD_QUALITY_AUTO = 0;
static const uint8_t YURI_RD_QUALITY_HIGH = 1;
static const uint8_t YURI_RD_QUALITY_SAVER = 2;

// Virtual display takeover modes passed via `use_virtual_display` in yuri_rd_session_start:
//   0 = physical main display only (no virtual display)
//   1 = virtual display + mirror physical displays + local SVG privacy curtain (default)
//   2 = virtual display + detach physical displays via CGSConfigureDisplayEnabled (auto-fallback to 1)
//   3 = virtual display attached as extended display to the right of physical displays
static const uint8_t YURI_RD_VDISP_NONE = 0;
static const uint8_t YURI_RD_VDISP_CURTAIN = 1;
static const uint8_t YURI_RD_VDISP_BLACKOUT = 2;
static const uint8_t YURI_RD_VDISP_EXTEND = 3;

// Tag stamped onto every remote-injected CGEvent so our local-exit CGEventTap passes them through untouched.
static const int64_t YURI_RD_INJECTED_EVENT_TAG = 0x5955524952443231LL;

typedef struct {
    CGDirectDisplayID displayID;
    int32_t originX;
    int32_t originY;
} YuriRdSavedDisplay;

typedef CGError (*YuriCGSConfigureDisplayEnabledFn)(CGDisplayConfigRef config, CGDirectDisplayID display, bool enabled);

static YuriCGSConfigureDisplayEnabledFn yuri_rd_cgs_configure_display_enabled(void) {
    static YuriCGSConfigureDisplayEnabledFn fn = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        void *handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY | RTLD_LOCAL);
        if (handle) {
            fn = (YuriCGSConfigureDisplayEnabledFn)dlsym(handle, "CGSConfigureDisplayEnabled");
        }
    });
    return fn;
}

static os_unfair_lock g_blackoutRecoveryLock = OS_UNFAIR_LOCK_INIT;
static YuriRdSavedDisplay g_blackoutRecoveryDisplays[16];
static uint32_t g_blackoutRecoveryCount = 0;

static void yuri_rd_restore_blackout_displays_atexit(void) {
    YuriRdSavedDisplay copy[16];
    uint32_t count = 0;
    os_unfair_lock_lock(&g_blackoutRecoveryLock);
    count = g_blackoutRecoveryCount;
    if (count > 16) count = 16;
    if (count > 0) {
        memcpy(copy, g_blackoutRecoveryDisplays, count * sizeof(YuriRdSavedDisplay));
        g_blackoutRecoveryCount = 0;
    }
    os_unfair_lock_unlock(&g_blackoutRecoveryLock);
    if (count == 0) return;

    YuriCGSConfigureDisplayEnabledFn setEnabled = yuri_rd_cgs_configure_display_enabled();
    CGDisplayConfigRef cfg = NULL;
    if (setEnabled && CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
        for (uint32_t i = 0; i < count; i++) {
            setEnabled(cfg, copy[i].displayID, true);
            CGConfigureDisplayOrigin(cfg, copy[i].displayID, copy[i].originX, copy[i].originY);
        }
        CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
    }
}

static void yuri_rd_register_blackout_recovery(const YuriRdSavedDisplay *displays, uint32_t count) {
    static dispatch_once_t atexitOnce;
    dispatch_once(&atexitOnce, ^{
        atexit(yuri_rd_restore_blackout_displays_atexit);
    });
    if (count > 16) count = 16;
    os_unfair_lock_lock(&g_blackoutRecoveryLock);
    g_blackoutRecoveryCount = count;
    if (count > 0 && displays) {
        memcpy(g_blackoutRecoveryDisplays, displays, count * sizeof(YuriRdSavedDisplay));
    }
    os_unfair_lock_unlock(&g_blackoutRecoveryLock);
}

static void yuri_rd_clear_blackout_recovery(void) {
    os_unfair_lock_lock(&g_blackoutRecoveryLock);
    g_blackoutRecoveryCount = 0;
    os_unfair_lock_unlock(&g_blackoutRecoveryLock);
}

static void yuri_rd_run_on_main_sync(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

static BOOL yuri_rd_prefer_zh_locale(void) {
    NSString *lang = [NSLocale preferredLanguages].firstObject;
    return lang && [lang hasPrefix:@"zh"];
}

// ---- Local privacy curtain (excluded from ScreenCaptureKit) ----

static const NSTimeInterval YURI_RD_LOCAL_ESCAPE_INTERVAL = 1.5;

// Use the same mark in the packaged app and the standalone native host.
static const unsigned char yuri_rd_mark_svg[] = {
#embed "../../../../assets/brand/yuri/yuri-b-mark-white.svg"
};

static const unsigned char yuri_rd_scene_svg[] = {
#embed "remote_control.svg"
};
static const CGSize YURI_RD_SCENE_SIZE = {400, 224};
static const CFTimeInterval YURI_RD_SIGNAL_CYCLE = 4.2;

static NSString *const yuri_rd_pointer_svg =
    @"<svg xmlns='http://www.w3.org/2000/svg' width='22' height='24' viewBox='0 0 22 24'>"
     "<path d='M2 2L19 12L12 13L16 20L12 22L8 15L4 20Z' fill='white' stroke='rgb(21,45,37)' stroke-width='2.2' stroke-linejoin='round'/>"
     "</svg>";

static NSString *const yuri_rd_pulse_svg =
    @"<svg xmlns='http://www.w3.org/2000/svg' width='44' height='44' viewBox='-22 -22 44 44'>"
     "<defs><radialGradient id='glow'><stop stop-color='rgb(255,237,151)' stop-opacity='.85'/>"
     "<stop offset='1' stop-color='orange' stop-opacity='0'/></radialGradient></defs>"
     "<circle r='22' fill='url(#glow)'/><ellipse rx='8' ry='17' fill='none' stroke='rgb(255,239,182)' stroke-width='2.6'/>"
     "<path d='M-22 0L0 -3L4 0L0 3Z' fill='rgb(255,222,134)'/><circle r='4' fill='white'/></svg>";

static NSString *const yuri_rd_screen_light_svg =
    @"<svg xmlns='http://www.w3.org/2000/svg' width='184' height='72' viewBox='188 74 184 72'>"
     "<path d='M198 82L278 77Q287 77 287 87V137Q287 147 278 146L198 143Q188 143 188 133V92Q188 83 198 82Z' fill='rgb(169,255,208)' opacity='.32'/>"
     "<path d='M352 84L362 77M355 94L369 93M351 104L359 109' stroke='rgb(129,211,171)' stroke-width='3.5' stroke-linecap='round'/></svg>";

static NSString *const yuri_rd_click_svg =
    @"<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40' viewBox='-20 -20 40 40'>"
     "<circle r='9' fill='rgb(255,193,82)'/>"
     "<path d='M-4 0L-1 3L4 -3M-10 -6L-15 -9M-5 -10L-8 -15M2 -11L3 -16' fill='none' stroke='rgb(27,79,61)' stroke-width='2.4' stroke-linejoin='round' stroke-linecap='round'/></svg>";

static CAKeyframeAnimation *yuri_rd_keyframes(NSString *property, NSArray *values, NSArray<NSNumber *> *times) {
    CAKeyframeAnimation *animation = [CAKeyframeAnimation animationWithKeyPath:property];
    animation.values = values;
    animation.keyTimes = times;
    animation.duration = YURI_RD_SIGNAL_CYCLE;
    return animation;
}

static NSString *yuri_rd_curtain_exit_icon_svg(void) {
    return
        @"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\">"
        "<path d=\"M8 2.4 V7.4\" stroke=\"#141518\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"
        "<path d=\"M4.6 4.2 A5.1 5.1 0 1 0 11.4 4.2\" stroke=\"#141518\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"
        "</svg>";
}

@interface YuriRdCurtainController : NSObject {
    NSWindow *_window;
    NSView *_rootView;
    NSView *_stageView;
    NSImageView *_pointerView;
    CALayer *_pulseLayer;
    NSImageView *_screenLightView;
    NSImageView *_clickView;
    NSTextField *_titleLabel;
    NSTextField *_subtitleLabel;
    NSView *_exitPill;
    NSImageView *_exitIconView;
    NSTextField *_exitLabel;
    NSTextField *_shortcutLabel;
    BOOL _zh;
    BOOL _hovered;
    BOOL _escArmed;
    NSLock *_rectLock;
    CGRect _exitButtonQuartzRect;
    CGSize _logicalSize;
}
- (instancetype)initWithLogicalSize:(CGSize)size;
- (CGWindowID)windowID;
- (CGRect)exitButtonQuartzRect;
- (void)updateForLogicalSize:(CGSize)size;
- (void)setExitButtonHovered:(BOOL)hovered;
- (void)showPromptHint;
- (void)showEscArmedHint;
- (void)closeCurtain;
@end

@implementation YuriRdCurtainController

- (NSImageView *)addSvg:(NSData *)data frame:(NSRect)frame {
    // Author all positions in the top-left coordinate space of remote_control.svg.
    frame.origin.y = YURI_RD_SCENE_SIZE.height - NSMaxY(frame);
    NSImageView *iv = [[NSImageView alloc] initWithFrame:frame];
    iv.wantsLayer = YES;
    iv.image = [[NSImage alloc] initWithData:data];
    iv.imageScaling = NSImageScaleProportionallyUpOrDown;
    [_stageView addSubview:iv];
    return iv;
}

- (void)updateMotion:(NSNotification *)notification {
    [self setMotionEnabled:(_window && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)];
}

- (void)setMotionEnabled:(BOOL)enabled {
    if (!enabled) {
        [_pointerView.layer removeAnimationForKey:@"remotePointer"];
        [_pulseLayer removeAnimationForKey:@"incomingSignal"];
        [_screenLightView.layer removeAnimationForKey:@"screenLight"];
        [_clickView.layer removeAnimationForKey:@"remoteClick"];
        return;
    }
    if ([_pulseLayer animationForKey:@"incomingSignal"]) return;

    // Mirror the SVG path vertically for AppKit, from the distant mark to the display.
    CGAffineTransform flip = CGAffineTransformMake(1, 0, 0, -1, 0, YURI_RD_SCENE_SIZE.height);
    CGMutablePathRef path = CGPathCreateMutable();
    CGPathMoveToPoint(path, &flip, 96, 51);
    CGPathAddQuadCurveToPoint(path, &flip, 177, -15, 258, 58);
    CAKeyframeAnimation *travel = [CAKeyframeAnimation animationWithKeyPath:@"position"];
    travel.path = path;
    CGPathRelease(path);
    travel.rotationMode = kCAAnimationRotateAuto;
    travel.beginTime = 0.1 * YURI_RD_SIGNAL_CYCLE;
    travel.duration = 0.38 * YURI_RD_SIGNAL_CYCLE;
    travel.removedOnCompletion = NO;
    travel.fillMode = kCAFillModeBoth;
    travel.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseIn];
    CAAnimationGroup *signal = [CAAnimationGroup animation];
    signal.animations = @[
        travel,
        yuri_rd_keyframes(@"transform.scale", @[@0.1, @0.22, @0.52, @1, @1], @[@0, @0.1, @0.31, @0.48, @1]),
        yuri_rd_keyframes(@"opacity", @[@0, @1, @1, @0, @0], @[@0, @0.10, @0.445, @0.48, @1]),
    ];
    signal.duration = YURI_RD_SIGNAL_CYCLE;
    signal.repeatCount = HUGE_VALF;
    [_pulseLayer addAnimation:signal forKey:@"incomingSignal"];

    // The screen lights up on arrival, then the pointer selects the in-window control.
    CAKeyframeAnimation *screen = yuri_rd_keyframes(@"opacity", @[@0, @0, @1, @0.26, @0.46, @0, @0],
        @[@0, @0.45, @0.51, @0.65, @0.72, @0.9, @1]);
    screen.repeatCount = HUGE_VALF;
    [_screenLightView.layer addAnimation:screen forKey:@"screenLight"];

    CAMediaTimingFunction *ease = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    NSValue *rest = [NSValue valueWithCATransform3D:CATransform3DMakeTranslation(15, -4, 0)];
    NSValue *contact = [NSValue valueWithCATransform3D:CATransform3DIdentity];
    NSValue *pressed = [NSValue valueWithCATransform3D:CATransform3DMakeScale(0.8, 0.8, 1)];
    CAKeyframeAnimation *pointer = yuri_rd_keyframes(@"transform", @[rest, rest, contact, pressed, contact, contact, rest],
        @[@0, @0.48, @0.64, @0.68, @0.72, @0.81, @1]);
    pointer.timingFunctions = @[ease, ease, ease, ease, ease, ease];
    pointer.repeatCount = HUGE_VALF;
    [_pointerView.layer addAnimation:pointer forKey:@"remotePointer"];

    CAKeyframeAnimation *click = yuri_rd_keyframes(@"opacity", @[@0, @0, @1, @1, @0, @0], @[@0, @0.67, @0.71, @0.87, @0.96, @1]);
    click.repeatCount = HUGE_VALF;
    [_clickView.layer addAnimation:click forKey:@"remoteClick"];
}

- (instancetype)initWithLogicalSize:(CGSize)size {
    self = [super init];
    if (!self) return nil;

    _zh = yuri_rd_prefer_zh_locale();
    _rectLock = [[NSLock alloc] init];
    CGFloat w = size.width > 100 ? size.width : 1280;
    CGFloat h = size.height > 100 ? size.height : 760;
    _logicalSize = CGSizeMake(w, h);

    NSRect frame = NSMakeRect(0, 0, w, h);
    NSColor *bgColor = [NSColor colorWithSRGBRed:0.071 green:0.075 blue:0.086 alpha:1.0]; // Warm charcoal #121316
    _window = [[NSWindow alloc] initWithContentRect:frame
                                          styleMask:NSWindowStyleMaskBorderless
                                            backing:NSBackingStoreBuffered
                                              defer:NO];
    _window.backgroundColor = bgColor;
    _window.opaque = YES;
    _window.hasShadow = NO;
    _window.releasedWhenClosed = NO;
    _window.level = NSScreenSaverWindowLevel;
    _window.ignoresMouseEvents = YES;
    _window.sharingType = NSWindowSharingNone;
    _window.collectionBehavior =
        NSWindowCollectionBehaviorCanJoinAllSpaces |
        NSWindowCollectionBehaviorFullScreenAuxiliary |
        NSWindowCollectionBehaviorStationary |
        NSWindowCollectionBehaviorIgnoresCycle;

    _rootView = [[NSView alloc] initWithFrame:frame];
    _rootView.wantsLayer = YES;
    _rootView.layer.backgroundColor = bgColor.CGColor;
    _window.contentView = _rootView;

    _stageView = [[NSView alloc] initWithFrame:(NSRect){NSZeroPoint, YURI_RD_SCENE_SIZE}];
    _stageView.wantsLayer = YES;
    _stageView.autoresizesSubviews = NO;
    [_rootView addSubview:_stageView];

    NSData *mark = [NSData dataWithBytes:yuri_rd_mark_svg length:sizeof(yuri_rd_mark_svg)];
    NSData *scene = [NSData dataWithBytes:yuri_rd_scene_svg length:sizeof(yuri_rd_scene_svg)];
    [self addSvg:scene frame:_stageView.bounds];
    [self addSvg:mark frame:NSMakeRect(36.5, 32, 70, 70)].alphaValue = 0.58;
    _screenLightView = [self addSvg:[yuri_rd_screen_light_svg dataUsingEncoding:NSUTF8StringEncoding] frame:NSMakeRect(188, 74, 184, 72)];
    _clickView = [self addSvg:[yuri_rd_click_svg dataUsingEncoding:NSUTF8StringEncoding] frame:NSMakeRect(231, 97.5, 40, 40)];
    _pointerView = [self addSvg:[yuri_rd_pointer_svg dataUsingEncoding:NSUTF8StringEncoding] frame:NSMakeRect(252, 118, 18, 20)];
    _screenLightView.layer.opacity = 0;
    _clickView.layer.opacity = 0;

    // A standalone layer keeps its center anchor while AppKit lays out the views.
    NSImage *pulse = [[NSImage alloc] initWithData:[yuri_rd_pulse_svg dataUsingEncoding:NSUTF8StringEncoding]];
    _pulseLayer = [CALayer layer];
    _pulseLayer.bounds = (CGRect){CGPointZero, pulse.size};
    _pulseLayer.position = CGPointMake(258, YURI_RD_SCENE_SIZE.height - 58);
    _pulseLayer.zPosition = 1;
    _pulseLayer.contentsScale = 2;
    _pulseLayer.contents = [pulse layerContentsForContentsScale:_pulseLayer.contentsScale];
    _pulseLayer.opacity = 0;
    [_stageView.layer addSublayer:_pulseLayer];

    _titleLabel = [NSTextField labelWithString:_zh ? @"远程控制中" : @"Remote control is active"];
    _titleLabel.font = [NSFont systemFontOfSize:20.0 weight:NSFontWeightMedium];
    _titleLabel.textColor = [NSColor colorWithSRGBRed:0.953 green:0.945 blue:0.925 alpha:1.0];
    _titleLabel.alignment = NSTextAlignmentCenter;
    [_rootView addSubview:_titleLabel];

    _subtitleLabel = [NSTextField labelWithString:@""];
    _subtitleLabel.font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightRegular];
    [self resetHint];
    _subtitleLabel.alignment = NSTextAlignmentCenter;
    [_rootView addSubview:_subtitleLabel];

    // Clean warm off-white manual-exit pill button
    _exitPill = [[NSView alloc] initWithFrame:NSZeroRect];
    _exitPill.wantsLayer = YES;
    _exitPill.layer.backgroundColor = [NSColor colorWithSRGBRed:0.953 green:0.945 blue:0.925 alpha:1.0].CGColor;
    _exitPill.layer.cornerRadius = 20.0;
    [_rootView addSubview:_exitPill];

    NSData *iconData = [yuri_rd_curtain_exit_icon_svg() dataUsingEncoding:NSUTF8StringEncoding];
    NSImage *iconImg = [[NSImage alloc] initWithData:iconData];
    _exitIconView = [[NSImageView alloc] initWithFrame:NSMakeRect(0, 0, 15, 15)];
    _exitIconView.image = iconImg;
    _exitIconView.imageScaling = NSImageScaleProportionallyUpOrDown;
    [_exitPill addSubview:_exitIconView];

    _exitLabel = [NSTextField labelWithString:_zh ? @"退出远程控制" : @"Disconnect"];
    _exitLabel.font = [NSFont systemFontOfSize:13.5 weight:NSFontWeightSemibold];
    _exitLabel.textColor = [NSColor colorWithSRGBRed:0.078 green:0.082 blue:0.094 alpha:1.0];
    [_exitLabel sizeToFit];
    [_exitPill addSubview:_exitLabel];

    // Quiet shortcut footnote
    _shortcutLabel = [NSTextField labelWithString:_zh ? @"连按两次 Esc 或按 ⌃⌥Esc" : @"Press Esc twice or ⌃⌥Esc"];
    _shortcutLabel.font = [NSFont systemFontOfSize:12.0 weight:NSFontWeightRegular];
    _shortcutLabel.textColor = _subtitleLabel.textColor;
    _shortcutLabel.alignment = NSTextAlignmentCenter;
    [_rootView addSubview:_shortcutLabel];

    [self layoutForLogicalSize:_logicalSize];
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(updateMotion:)
        name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
    [self updateMotion:nil];
    [_window orderFrontRegardless];
    return self;
}

- (CGWindowID)windowID {
    return _window ? (CGWindowID)_window.windowNumber : kCGNullWindowID;
}

- (CGRect)exitButtonQuartzRect {
    [_rectLock lock];
    CGRect r = _exitButtonQuartzRect;
    [_rectLock unlock];
    return r;
}

- (void)layoutForLogicalSize:(CGSize)size {
    CGFloat w = fmax(320.0, size.width);
    CGFloat h = fmax(320.0, size.height);
    _logicalSize = CGSizeMake(w, h);

    NSRect frame = NSMakeRect(0, 0, w, h);
    [_window setFrame:frame display:YES];
    _rootView.frame = frame;

    CGFloat scale = fmin(1, fmin((w - 16) / YURI_RD_SCENE_SIZE.width, h / 480));
    CGFloat heroH = YURI_RD_SCENE_SIZE.height * scale;
    CGFloat heroW = YURI_RD_SCENE_SIZE.width * scale;

    CGFloat titleH = 26.0;
    CGFloat subtitleMaxW = fmin(460.0, w - 32.0);
    CGFloat subtitleH = 22.0;

    [_exitLabel sizeToFit];
    CGFloat exitContentW = 15.0 + 8.0 + ceil(_exitLabel.frame.size.width);
    CGFloat exitW = fmax(148.0, exitContentW + 44.0);
    CGFloat exitH = 40.0;
    CGFloat shortcutH = 18.0;

    BOOL compact = h < 380;
    CGFloat gap1 = compact ? 8.0 : 22.0;  // illustration -> title
    CGFloat gap2 = 4.0;                   // title -> subtitle
    CGFloat gap3 = compact ? 14.0 : 28.0; // subtitle -> button
    CGFloat gap4 = compact ? 8.0 : 12.0;  // button -> shortcut

    // 1. Keep the signal in the same phase across display resizes.
    CGFloat totalH = heroH + gap1 + titleH + gap2 + subtitleH + gap3 + exitH + gap4 + shortcutH;
    CGFloat y = floor((h + totalH) * 0.5) - heroH;
    _stageView.frame = NSMakeRect(floor((w - heroW) * 0.5), y, heroW, heroH);
    _stageView.bounds = (NSRect){NSZeroPoint, YURI_RD_SCENE_SIZE};

    // 2. Title
    y -= (gap1 + titleH);
    _titleLabel.frame = NSMakeRect(floor((w - subtitleMaxW) * 0.5), y, subtitleMaxW, titleH);

    // 3. Subtitle
    y -= (gap2 + subtitleH);
    _subtitleLabel.frame = NSMakeRect(floor((w - subtitleMaxW) * 0.5), y, subtitleMaxW, subtitleH);

    // 4. Exit pill button
    y -= (gap3 + exitH);
    NSRect exitRect = NSMakeRect(floor((w - exitW) * 0.5), y, exitW, exitH);
    _exitPill.frame = exitRect;
    CGFloat innerX = floor((exitW - exitContentW) * 0.5);
    _exitIconView.frame = NSMakeRect(innerX, floor((exitH - 15.0) * 0.5), 15.0, 15.0);
    _exitLabel.frame = NSMakeRect(innerX + 23.0, floor((exitH - _exitLabel.frame.size.height) * 0.5),
                                  ceil(_exitLabel.frame.size.width), ceil(_exitLabel.frame.size.height));

    // Convert AppKit bottom-left button rect to Quartz top-left global screen coordinates (display at 0,0)
    CGRect quartzRect = CGRectMake(exitRect.origin.x, h - (exitRect.origin.y + exitRect.size.height),
                                   exitRect.size.width, exitRect.size.height);
    [_rectLock lock];
    _exitButtonQuartzRect = quartzRect;
    [_rectLock unlock];

    // 5. Shortcut micro-hint
    y -= (gap4 + shortcutH);
    _shortcutLabel.frame = NSMakeRect(floor((w - subtitleMaxW) * 0.5), y, subtitleMaxW, shortcutH);
}

- (void)updateForLogicalSize:(CGSize)size {
    [self layoutForLogicalSize:size];
    [_window orderFrontRegardless];
}

- (void)setExitButtonHovered:(BOOL)hovered {
    if (_hovered == hovered) return;
    _hovered = hovered;
    if (hovered) {
        _exitPill.layer.backgroundColor = [NSColor whiteColor].CGColor;
        _exitPill.layer.shadowColor = [NSColor colorWithSRGBRed:0.95 green:0.90 blue:0.82 alpha:1.0].CGColor;
        _exitPill.layer.shadowOpacity = 0.22f;
        _exitPill.layer.shadowRadius = 12.0;
        _exitPill.layer.shadowOffset = CGSizeZero;
    } else {
        _exitPill.layer.backgroundColor = [NSColor colorWithSRGBRed:0.953 green:0.945 blue:0.925 alpha:1.0].CGColor;
        _exitPill.layer.shadowOpacity = 0.0f;
    }
}

- (void)resetHint {
    _escArmed = NO;
    _subtitleLabel.stringValue = _zh ? @"此画面仅本机可见" : @"This screen is visible only on this Mac";
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.553 green:0.569 blue:0.604 alpha:1.0];
}

- (void)showPromptHint {
    if (_escArmed) return;
    _subtitleLabel.stringValue = _zh
        ? @"点击下方按钮即可收回控制权"
        : @"Click Disconnect to regain control";
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.80 green:0.79 blue:0.76 alpha:1.0];
}

- (void)showEscArmedHint {
    _escArmed = YES;
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(resetHint) object:nil];
    [self performSelector:@selector(resetHint) withObject:nil afterDelay:YURI_RD_LOCAL_ESCAPE_INTERVAL];
    _subtitleLabel.stringValue = _zh
        ? @"再按一次 Esc 即可退出"
        : @"Press Esc again to disconnect";
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.961 green:0.725 blue:0.443 alpha:1.0];
}

- (void)closeCurtain {
    if (_window) {
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
        [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(resetHint) object:nil];
        [self setMotionEnabled:NO];
        [_window orderOut:nil];
        [_window close];
        _window = nil;
    }
}

@end

typedef void (*YuriRdReadyCb)(
    void *user_data,
    uint32_t width,
    uint32_t height,
    uint32_t logical_width,
    uint32_t logical_height,
    double scale_factor,
    uint8_t codec,
    uint8_t virtual_display
);
typedef void (*YuriRdFrameCb)(void *user_data, const uint8_t *bytes, size_t len);
typedef void (*YuriRdVideoCb)(void *user_data, const uint8_t *bytes, size_t len);
typedef void (*YuriRdEndedCb)(void *user_data, const char *code);

// ---- Clean-Room CoreGraphics CGVirtualDisplay Runtime Interfaces (Zero Kext) ----

@protocol YuriCGVirtualDisplayDescriptor <NSObject>
@property (nonatomic, copy) NSString *name;
@property (nonatomic) unsigned int maxPixelsWide;
@property (nonatomic) unsigned int maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) unsigned int productID;
@property (nonatomic) unsigned int vendorID;
@property (nonatomic) unsigned int serialNum;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, copy) void (^terminationHandler)(id, id);
@property (nonatomic) CGPoint redPrimary;
@property (nonatomic) CGPoint greenPrimary;
@property (nonatomic) CGPoint bluePrimary;
@property (nonatomic) CGPoint whitePoint;
@end

@protocol YuriCGVirtualDisplayMode <NSObject>
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height refreshRate:(double)refreshRate;
@end

@protocol YuriCGVirtualDisplaySettings <NSObject>
@property (nonatomic) unsigned int hiDPI;
@property (nonatomic, copy) NSArray *modes;
@end

@protocol YuriCGVirtualDisplay <NSObject>
- (instancetype)initWithDescriptor:(id)descriptor;
@property (nonatomic, readonly) CGDirectDisplayID displayID;
- (BOOL)applySettings:(id)settings;
@end

static BOOL yuri_rd_virtual_display_classes_available(void) {
    return NSClassFromString(@"CGVirtualDisplayDescriptor") != Nil &&
           NSClassFromString(@"CGVirtualDisplayMode") != Nil &&
           NSClassFromString(@"CGVirtualDisplaySettings") != Nil &&
           NSClassFromString(@"CGVirtualDisplay") != Nil;
}

// ---- Permissions, LAN Enumeration & Clipboard ----

void yuri_rd_check_permissions(uint8_t *out_screen, uint8_t *out_accessibility) {
    @autoreleasepool {
        if (out_screen) {
            *out_screen = CGPreflightScreenCaptureAccess() ? 1 : 0;
        }
        if (out_accessibility) {
            *out_accessibility = AXIsProcessTrusted() ? 1 : 0;
        }
    }
}

uint8_t yuri_rd_has_virtual_display_driver(void) {
    @autoreleasepool {
        return yuri_rd_virtual_display_classes_available() ? 1 : 0;
    }
}

void yuri_rd_request_permission(uint32_t kind) {
    @autoreleasepool {
        if (kind == 0) {
            // Screen Recording
            if (!CGPreflightScreenCaptureAccess()) {
                CGRequestScreenCaptureAccess();
            }
            NSURL *url = [NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"];
            if (url) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [[NSWorkspace sharedWorkspace] openURL:url];
                });
            }
        } else if (kind == 1) {
            // Accessibility
            NSDictionary *opts = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt : @YES};
            AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
            NSURL *url = [NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"];
            if (url) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [[NSWorkspace sharedWorkspace] openURL:url];
                });
            }
        }
    }
}

uint8_t *yuri_rd_local_ipv4_addrs(size_t *out_len) {
    if (out_len) *out_len = 0;
    struct ifaddrs *ifaddr = NULL;
    if (getifaddrs(&ifaddr) != 0 || !ifaddr) {
        return NULL;
    }
    NSMutableString *result = [NSMutableString string];
    NSMutableSet<NSString *> *seen = [NSMutableSet set];
    for (struct ifaddrs *ifa = ifaddr; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) continue;
        unsigned int flags = ifa->ifa_flags;
        if (!(flags & IFF_UP) || !(flags & IFF_RUNNING) || (flags & IFF_LOOPBACK)) continue;
        struct sockaddr_in *sin = (struct sockaddr_in *)ifa->ifa_addr;
        uint32_t ip = ntohl(sin->sin_addr.s_addr);
        uint8_t a = (uint8_t)((ip >> 24) & 0xFF);
        uint8_t b = (uint8_t)((ip >> 16) & 0xFF);
        // Skip loopback (127.0.0.0/8) and link-local (169.254.0.0/16)
        if (a == 127 || (a == 169 && b == 254) || a == 0) continue;
        char buf[INET_ADDRSTRLEN];
        if (inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf))) {
            NSString *addr = [NSString stringWithUTF8String:buf];
            if (addr && ![seen containsObject:addr]) {
                [seen addObject:addr];
                if (result.length > 0) [result appendString:@"\n"];
                [result appendString:addr];
            }
        }
    }
    freeifaddrs(ifaddr);
    if (result.length == 0) return NULL;
    NSData *utf8 = [result dataUsingEncoding:NSUTF8StringEncoding];
    if (!utf8 || utf8.length == 0) return NULL;
    uint8_t *copy = (uint8_t *)malloc(utf8.length);
    if (!copy) return NULL;
    memcpy(copy, utf8.bytes, utf8.length);
    if (out_len) *out_len = utf8.length;
    return copy;
}

static void yuri_rd_pasteboard(void (^work)(NSPasteboard *)) {
    if ([NSThread isMainThread]) work([NSPasteboard generalPasteboard]);
    else dispatch_sync(dispatch_get_main_queue(), ^{ work([NSPasteboard generalPasteboard]); });
}

uint64_t yuri_rd_clipboard_revision(void) {
    __block NSInteger revision = 0;
    yuri_rd_pasteboard(^(NSPasteboard *pb) { revision = pb.changeCount; });
    return (uint64_t)revision;
}

uint8_t *yuri_rd_clipboard_png(size_t *out_len) {
    @autoreleasepool {
        __block NSData *png = nil, *tiff = nil;
        yuri_rd_pasteboard(^(NSPasteboard *pb) {
            png = [pb dataForType:NSPasteboardTypePNG];
            if (!png) tiff = [pb dataForType:NSPasteboardTypeTIFF];
        });
        if (!png && tiff) {
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithData:tiff];
            png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        }
        if (!png.length || png.length > 8 * 1024 * 1024) return NULL;
        uint8_t *copy = malloc(png.length);
        if (!copy) return NULL;
        memcpy(copy, png.bytes, png.length);
        *out_len = png.length;
        return copy;
    }
}

bool yuri_rd_clipboard_set_png(const uint8_t *bytes, size_t len) {
    @autoreleasepool {
        NSData *png = [NSData dataWithBytes:bytes length:len];
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithData:png];
        if (!rep) return false;
        NSData *tiff = rep.TIFFRepresentation;
        __block BOOL ok = NO;
        yuri_rd_pasteboard(^(NSPasteboard *pb) {
            [pb clearContents];
            ok = [pb setData:png forType:NSPasteboardTypePNG];
            if (ok && tiff) [pb setData:tiff forType:NSPasteboardTypeTIFF];
        });
        return ok;
    }
}

uint8_t *yuri_rd_clipboard_get(size_t *out_len) {
    if (out_len) *out_len = 0;
    @autoreleasepool {
        __block NSString *str = nil;
        yuri_rd_pasteboard(^(NSPasteboard *pb) { str = [pb stringForType:NSPasteboardTypeString]; });
        if (!str || str.length == 0) return NULL;
        NSData *utf8 = [str dataUsingEncoding:NSUTF8StringEncoding];
        if (!utf8 || utf8.length == 0) return NULL;
        if (utf8.length > YURI_RD_MAX_CLIPBOARD_BYTES) return NULL;
        size_t len = utf8.length;
        uint8_t *copy = (uint8_t *)malloc(len);
        if (!copy) return NULL;
        memcpy(copy, utf8.bytes, len);
        if (out_len) *out_len = len;
        return copy;
    }
}

bool yuri_rd_clipboard_set(const uint8_t *utf8, size_t len) {
    if (!utf8 || len > YURI_RD_MAX_CLIPBOARD_BYTES) return false;
    @autoreleasepool {
        NSString *str = [[NSString alloc] initWithBytes:utf8 length:len encoding:NSUTF8StringEncoding];
        if (!str) return false;
        __block BOOL ok = NO;
        yuri_rd_pasteboard(^(NSPasteboard *pb) {
            [pb clearContents];
            ok = [pb setString:str forType:NSPasteboardTypeString];
        });
        return ok;
    }
}

void yuri_rd_free_bytes(void *ptr) {
    if (ptr) free(ptr);
}

// ---- Display Target Geometry ----

static void yuri_rd_target_dimensions_v1(size_t src_w, size_t src_h, BOOL zoomed, size_t *out_w, size_t *out_h) {
    if (src_w == 0 || src_h == 0) {
        *out_w = 1280;
        *out_h = 720;
        return;
    }
    double max_w = zoomed ? 2560.0 : 1440.0;
    double max_h = zoomed ? 1440.0 : 900.0;
    double scale = fmin(1.0, fmin(max_w / (double)src_w, max_h / (double)src_h));
    size_t w = (size_t)llround((double)src_w * scale);
    size_t h = (size_t)llround((double)src_h * scale);
    // Keep dimensions even and within client decode limits (<= 2560x1440).
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    w &= ~(size_t)1;
    h &= ~(size_t)1;
    if (w > 2560) w = 2560;
    if (h > 2560) h = 2560;
    while ((uint64_t)w * (uint64_t)h > (uint64_t)2560 * 1440 && w > 2 && h > 2) {
        w = (w - 2) & ~(size_t)1;
        h = (h - 2) & ~(size_t)1;
    }
    *out_w = w;
    *out_h = h;
}

static void yuri_rd_target_dimensions_v2(
    size_t src_w,
    size_t src_h,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h,
    size_t *out_w,
    size_t *out_h
) {
    if (src_w == 0 || src_h == 0) {
        *out_w = 1280;
        *out_h = 720;
        return;
    }
    size_t cap_w = max_pixel_w > 0 ? (size_t)max_pixel_w : 2560;
    size_t cap_h = max_pixel_h > 0 ? (size_t)max_pixel_h : 1440;
    double scale = fmin(1.0, fmin((double)cap_w / (double)src_w, (double)cap_h / (double)src_h));
    size_t w = (size_t)llround((double)src_w * scale);
    size_t h = (size_t)llround((double)src_h * scale);
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    w &= ~(size_t)1;
    h &= ~(size_t)1;
    if (w > cap_w) w = cap_w & ~(size_t)1;
    if (h > cap_h) h = cap_h & ~(size_t)1;
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    *out_w = w;
    *out_h = h;
}

static CGEventFlags yuri_rd_modifier_flags(uint8_t modifiers) {
    CGEventFlags flags = 0;
    if (modifiers & 1) flags |= kCGEventFlagMaskShift;
    if (modifiers & 2) flags |= kCGEventFlagMaskControl;
    if (modifiers & 4) flags |= kCGEventFlagMaskAlternate;
    if (modifiers & 8) flags |= kCGEventFlagMaskCommand;
    if (modifiers & 16) flags |= kCGEventFlagMaskAlphaShift;
    return flags;
}

static int32_t yuri_rd_fps_for_quality(uint8_t quality) {
    switch (quality) {
        case YURI_RD_QUALITY_HIGH: return 60;
        case YURI_RD_QUALITY_SAVER: return 30;
        default: return 60;
    }
}

static int32_t yuri_rd_bitrate_for_quality(uint8_t quality, size_t w, size_t h) {
    double pixels = (double)w * (double)h;
    double ratio = fmax(0.5, fmin(2.5, pixels / (1920.0 * 1080.0)));
    double base = 10000000.0;
    if (quality == YURI_RD_QUALITY_HIGH) {
        base = 20000000.0;
    } else if (quality == YURI_RD_QUALITY_SAVER) {
        base = 2000000.0;
    }
    return (int32_t)llround(base * ratio);
}

// ---- High-Performance ScreenCaptureKit + CGVirtualDisplay + VideoToolbox H.264 / Metal JPEG + Quartz Input Session ----

@class YuriRemoteDesktopSession;
static void yuri_rd_vt_output_cb(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
);

API_AVAILABLE(macos(12.3))
@interface YuriRemoteDesktopSession : NSObject <SCStreamOutput, SCStreamDelegate> {
@public
    void *_userData;
    YuriRdReadyCb _readyCb;
    YuriRdFrameCb _frameCb;
    YuriRdVideoCb _videoCb;
    YuriRdEndedCb _endedCb;

    dispatch_queue_t _captureQueue;
    dispatch_queue_t _encodeQueue;
    dispatch_queue_t _inputQueue;
    dispatch_queue_t _virtualDisplayQueue;
    dispatch_source_t _keepaliveTimer;
    dispatch_source_t _staticRefineTimer;

    NSLock *_stateLock;
    NSLock *_callbackLock;
    BOOL _stopped;
    BOOL _endedNotified;
    BOOL _streaming;
    BOOL _useH264;
    BOOL _preferH264;
    BOOL _lockOnDisconnect;
    uint8_t _virtualDisplayMode; // 0=none, 1=curtain, 2=blackout, 3=extend
    BOOL _useVirtualDisplay;
    BOOL _virtualDisplayActive;
    BOOL _mirrorActive;
    BOOL _blackoutActive;
    YuriRdSavedDisplay _savedDisplays[16];
    uint32_t _savedDisplayCount;
    YuriRdCurtainController *_curtainController;
    CGWindowID _curtainWindowID;
    CFMachPortRef _eventTap;
    CFRunLoopSourceRef _eventTapSource;
    CFRunLoopRef _eventTapRunLoop;
    NSThread *_eventTapThread;
    NSTimeInterval _lastLocalEscTime;
    BOOL _localExitTriggered;
    BOOL _lastCurtainHovered;
    BOOL _zoomed;
    uint8_t _cursorMode;     // 0 = host, 1 = local
    uint8_t _qualityPreset;  // 0 = auto, 1 = high, 2 = saver
    uint32_t _requestedLogicalW;
    uint32_t _requestedLogicalH;
    BOOL _requestedHiDPI;
    uint32_t _maxPixelW;
    uint32_t _maxPixelH;

    BOOL _awaitingAck;
    BOOL _encoding;
    BOOL _videoPending;
    double _rateScale;
    uint64_t _viewRevision;

    // Single-slot latest-frame-wins mailbox (prevents queue buildup & redundant encoding).
    CVPixelBufferRef _latestBuffer;
    uint64_t _latestBufferRevision;
    // Retained last encoded buffer so forceKeyframe works immediately even on a static screen.
    CVPixelBufferRef _lastEncodedBuffer;

    // VideoToolbox H.264 encoder state (owned exclusively on _encodeQueue).
    VTCompressionSessionRef _vtSession;
    size_t _vtWidth;
    size_t _vtHeight;
    uint32_t _videoSeq;
    int64_t _vtFrameIndex;
    BOOL _forceNextKeyframe;
    BOOL _needsVideoSync;
    NSTimeInterval _lastVideoTime;
    BOOL _staticRefinePending;
    BOOL _relayVideo;
    NSTimeInterval _lastTypingTime;
    BOOL _hadRecoveryBlur;
    uint64_t _contentSeq;
    uint64_t _refineContentSeq;
    uint8_t _refineQpBackoff;
    int _staticRefineRetries;

    // Bounded single-frame cache for exact duplicate skip & silent-screen keepalive (v1 JPEG).
    NSData *_lastSentJpeg;
    NSTimeInterval _lastSentTime;
    double _emaRttMs;
    BOOL _hasRtt;
    double _zoomQualityHint;
    BOOL _forceFullJpeg;
    BOOL _jpegRefinePending;
    uint8_t *_jpegRefPixels;
    size_t _jpegRefW;
    size_t _jpegRefH;
    uint64_t _jpegRefRevision;
    BOOL _jpegRefValid;

    // Virtual display & capture metadata.
    id<YuriCGVirtualDisplay> _virtualDisplay;
    CGDirectDisplayID _displayID;
    size_t _sourceWidth;
    size_t _sourceHeight;
    uint32_t _logicalWidth;
    uint32_t _logicalHeight;
    double _scaleFactor;
    size_t _streamWidth;
    size_t _streamHeight;
    SCStream *_stream;
    CIContext *_ciContext;
    CGColorSpaceRef _srgbColorSpace;
    IOPMAssertionID _sleepAssertion;
    BOOL _hasSleepAssertion;
    IOPMAssertionID _wakeAssertion;
    NSTimeInterval _nextWakeAttempt;
    NSTimeInterval _nextCaretSample;
    atomic_bool _samplingCaret;
    atomic_uint_fast64_t _hostCaret;
    BOOL _displayBlank; // Owned by _captureQueue.

    // Quartz input state (owned exclusively on _inputQueue).
    CGEventSourceRef _eventSource;
    BOOL _leftHeld;
    BOOL _rightHeld;
    BOOL _middleHeld;
    NSMutableSet<NSNumber *> *_heldKeyCodes;
    CGPoint _cursorPoint;
    NSTimeInterval _lastClickTime;
    CGPoint _lastClickPoint;
    int64_t _clickCount;
    int64_t _mouseEventNumber;
}

- (instancetype)initWithZoomed:(BOOL)zoomed
            virtualDisplayMode:(uint8_t)virtualDisplayMode
                    preferH264:(BOOL)preferH264
                    cursorMode:(uint8_t)cursorMode
                 qualityPreset:(uint8_t)qualityPreset
                      logicalW:(uint32_t)logicalW
                      logicalH:(uint32_t)logicalH
                         hiDPI:(BOOL)hiDPI
                     maxPixelW:(uint32_t)maxPixelW
                     maxPixelH:(uint32_t)maxPixelH
                       readyCb:(YuriRdReadyCb)readyCb
                       frameCb:(YuriRdFrameCb)frameCb
                       videoCb:(YuriRdVideoCb)videoCb
                       endedCb:(YuriRdEndedCb)endedCb
                      userData:(void *)userData;
- (void)start;
- (void)beginStreamingWithH264:(BOOL)useH264;
- (void)configureV2PreferH264:(BOOL)preferH264
                   cursorMode:(uint8_t)cursorMode
                qualityPreset:(uint8_t)qualityPreset
                     logicalW:(uint32_t)logicalW
                     logicalH:(uint32_t)logicalH
                        hiDPI:(BOOL)hiDPI
                    maxPixelW:(uint32_t)maxPixelW
                    maxPixelH:(uint32_t)maxPixelH;
- (void)resizeLogicalW:(uint32_t)logicalW
              logicalH:(uint32_t)logicalH
                 hiDPI:(BOOL)hiDPI
             maxPixelW:(uint32_t)maxPixelW
             maxPixelH:(uint32_t)maxPixelH;
- (void)setCursorMode:(uint8_t)cursorMode;
- (void)setQualityPreset:(uint8_t)qualityPreset maxPixelW:(uint32_t)maxPixelW maxPixelH:(uint32_t)maxPixelH;
- (void)setVideoPending:(BOOL)pending delay:(double)delay;
- (void)setRelayVideo:(BOOL)relay;
- (void)setLockOnDisconnect:(BOOL)enabled;
- (void)forceKeyframe;
- (void)setZoomed:(BOOL)zoomed;
- (void)ackWithRttMs:(double)rttMs;
- (void)injectPointerAction:(uint32_t)action x:(double)x y:(double)y button:(uint8_t)button modifiers:(uint8_t)modifiers;
- (void)injectScrollDx:(double)dx dy:(double)dy hasPos:(BOOL)hasPos x:(double)x y:(double)y modifiers:(uint8_t)modifiers;
- (void)injectKeyCode:(uint16_t)keyCode;
- (void)injectKeyEventDown:(BOOL)down keyCode:(uint16_t)keyCode modifiers:(uint8_t)modifiers repeat:(BOOL)repeat;
- (void)injectUnicodeText:(const uint16_t *)utf16 len:(size_t)len;
- (void)injectRelease;
- (void)stop;
- (void)handleEncodedSampleBuffer:(CMSampleBufferRef)sampleBuffer tag:(uintptr_t)tag wasDropped:(BOOL)wasDropped;

@end

static void yuri_rd_vt_output_cb(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
) {
    if (!outputCallbackRefCon) return;
    if (@available(macOS 12.3, *)) {
        YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)outputCallbackRefCon;
        uintptr_t tag = (uintptr_t)sourceFrameRefCon;
        BOOL wasDropped = ((infoFlags & kVTEncodeInfo_FrameDropped) != 0 && status == noErr);
        if (status != noErr || !sampleBuffer || (infoFlags & kVTEncodeInfo_FrameDropped)) {
            [session handleEncodedSampleBuffer:NULL tag:tag wasDropped:wasDropped];
            return;
        }
        [session handleEncodedSampleBuffer:sampleBuffer tag:tag wasDropped:NO];
    }
}

@implementation YuriRemoteDesktopSession

- (instancetype)initWithZoomed:(BOOL)zoomed
            virtualDisplayMode:(uint8_t)virtualDisplayMode
                    preferH264:(BOOL)preferH264
                    cursorMode:(uint8_t)cursorMode
                 qualityPreset:(uint8_t)qualityPreset
                      logicalW:(uint32_t)logicalW
                      logicalH:(uint32_t)logicalH
                         hiDPI:(BOOL)hiDPI
                     maxPixelW:(uint32_t)maxPixelW
                     maxPixelH:(uint32_t)maxPixelH
                       readyCb:(YuriRdReadyCb)readyCb
                       frameCb:(YuriRdFrameCb)frameCb
                       videoCb:(YuriRdVideoCb)videoCb
                       endedCb:(YuriRdEndedCb)endedCb
                      userData:(void *)userData {
    self = [super init];
    if (!self) return nil;

    _userData = userData;
    _readyCb = readyCb;
    _frameCb = frameCb;
    _videoCb = videoCb;
    _endedCb = endedCb;
    _zoomed = zoomed;
    _rateScale = 1.0;
    _virtualDisplayMode = virtualDisplayMode;
    _useVirtualDisplay = (virtualDisplayMode != YURI_RD_VDISP_NONE);
    _preferH264 = preferH264;
    _useH264 = preferH264;
    _cursorMode = cursorMode;
    _qualityPreset = qualityPreset;
    _requestedLogicalW = logicalW > 0 ? logicalW : 1440;
    _requestedLogicalH = logicalH > 0 ? logicalH : 900;
    _requestedHiDPI = hiDPI;
    _maxPixelW = maxPixelW;
    _maxPixelH = maxPixelH;
    _zoomQualityHint = 0.80;
    _scaleFactor = 1.0;

    _stateLock = [[NSLock alloc] init];
    _callbackLock = [[NSLock alloc] init];
    dispatch_queue_attr_t hiAttr = dispatch_queue_attr_make_with_qos_class(
        DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
    _captureQueue = dispatch_queue_create("com.yee94.yuri.rd.capture", hiAttr);
    _encodeQueue = dispatch_queue_create("com.yee94.yuri.rd.encode", hiAttr);
    _inputQueue = dispatch_queue_create("com.yee94.yuri.rd.input", hiAttr);
    _virtualDisplayQueue = dispatch_queue_create("com.yee94.yuri.rd.vdisplay", DISPATCH_QUEUE_SERIAL);

    // Metal GPU-backed CIContext with no intermediate caching keeps memory tight and JPEG encoding ~1.5-3ms.
    _ciContext = [CIContext contextWithOptions:@{
        kCIContextUseSoftwareRenderer : @NO,
        kCIContextCacheIntermediates : @NO,
    }];
    _srgbColorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    _eventSource = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (_eventSource) {
        CGEventSourceSetUserData(_eventSource, YURI_RD_INJECTED_EVENT_TAG);
        CGEventSourceSetLocalEventsSuppressionInterval(_eventSource, 0.0);
    }
    _heldKeyCodes = [NSMutableSet set];
    _displayID = CGMainDisplayID();
    CGRect bounds = CGDisplayBounds(_displayID);
    _cursorPoint = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
    _lastClickPoint = _cursorPoint;

    return self;
}

- (void)dealloc {
    if (_staticRefineTimer) {
        dispatch_source_cancel(_staticRefineTimer);
        _staticRefineTimer = nil;
    }
    if (_vtSession) {
        VTCompressionSessionInvalidate(_vtSession);
        CFRelease(_vtSession);
        _vtSession = NULL;
    }
    if (_jpegRefPixels) {
        free(_jpegRefPixels);
        _jpegRefPixels = NULL;
    }
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    if (_lastEncodedBuffer) {
        CVPixelBufferRelease(_lastEncodedBuffer);
        _lastEncodedBuffer = NULL;
    }
    if (_srgbColorSpace) {
        CGColorSpaceRelease(_srgbColorSpace);
        _srgbColorSpace = NULL;
    }
    if (_eventSource) {
        CFRelease(_eventSource);
        _eventSource = NULL;
    }
    [self releaseDisplayAssertions];
}

- (void)releaseDisplayAssertions {
    if (_wakeAssertion != kIOPMNullAssertionID) {
        IOPMAssertionRelease(_wakeAssertion);
        _wakeAssertion = kIOPMNullAssertionID;
    }
    if (_hasSleepAssertion) {
        IOPMAssertionRelease(_sleepAssertion);
        _hasSleepAssertion = NO;
    }
}

- (void)invokeReady {
    uint32_t width = 0, height = 0, logicalW = 0, logicalH = 0;
    double scaleFactor = 1.0;
    uint8_t codec = YURI_RD_CODEC_JPEG;
    uint8_t virtualDisplay = 0;

    [_stateLock lock];
    width = (uint32_t)_streamWidth;
    height = (uint32_t)_streamHeight;
    logicalW = _logicalWidth > 0 ? _logicalWidth : width;
    logicalH = _logicalHeight > 0 ? _logicalHeight : height;
    scaleFactor = _scaleFactor > 0.0 ? _scaleFactor : 1.0;
    codec = _useH264 ? YURI_RD_CODEC_H264 : YURI_RD_CODEC_JPEG;
    virtualDisplay = _virtualDisplayActive ? 1 : 0;
    [_stateLock unlock];

    [_callbackLock lock];
    if (_readyCb && _userData) {
        _readyCb(_userData, width, height, logicalW, logicalH, scaleFactor, codec, virtualDisplay);
    }
    [_callbackLock unlock];
}

- (void)invokeFrameBytes:(const uint8_t *)bytes len:(size_t)len {
    [_callbackLock lock];
    if (_frameCb && _userData) {
        _frameCb(_userData, bytes, len);
    }
    [_callbackLock unlock];
}

- (void)invokeVideoBytes:(const uint8_t *)bytes len:(size_t)len {
    [_callbackLock lock];
    if (_videoCb && _userData) {
        _videoCb(_userData, bytes, len);
    }
    [_callbackLock unlock];
}

- (void)notifyEnded:(const char *)code {
    BOOL shouldNotify = NO;
    [_stateLock lock];
    if (!_endedNotified) {
        _endedNotified = YES;
        _stopped = YES;
        shouldNotify = YES;
    }
    [_stateLock unlock];
    if (shouldNotify) {
        [_callbackLock lock];
        if (_endedCb && _userData) {
            _endedCb(_userData, code ? code : "desktop_ended");
        }
        [_callbackLock unlock];
    }
}

// ---- Dedicated HiDPI CGVirtualDisplay Management ----

- (id<YuriCGVirtualDisplaySettings>)makeVirtualDisplaySettingsForLogicalW:(uint32_t)logicalW
                                                                  logicalH:(uint32_t)logicalH
                                                                     hiDPI:(BOOL)hiDPI {
    Class modeClass = NSClassFromString(@"CGVirtualDisplayMode");
    Class settingsClass = NSClassFromString(@"CGVirtualDisplaySettings");
    if (!modeClass || !settingsClass) return nil;

    uint32_t w = logicalW < 640 ? 640 : logicalW;
    uint32_t h = logicalH < 480 ? 480 : logicalH;
    w &= ~(uint32_t)1;
    h &= ~(uint32_t)1;

    // Ensure HiDPI 2x backing stays within descriptor maxPixels (8192x8192).
    BOOL effectiveHiDPI = hiDPI && (w * 2 <= 8192) && (h * 2 <= 8192);

    id<YuriCGVirtualDisplayMode> mode60 = [(id<YuriCGVirtualDisplayMode>)[modeClass alloc]
        initWithWidth:w height:h refreshRate:60.0];
    if (!mode60) return nil;

    id<YuriCGVirtualDisplaySettings> settings = [[settingsClass alloc] init];
    if (!settings) return nil;
    settings.hiDPI = effectiveHiDPI ? 1 : 0;
    settings.modes = @[mode60];
    return settings;
}

- (BOOL)activatePublishedVirtualModeOnDisplay:(CGDirectDisplayID)vid
                                     logicalW:(uint32_t)logicalW
                                     logicalH:(uint32_t)logicalH
                                        hiDPI:(BOOL)hiDPI {
    size_t wantW = (size_t)(logicalW & ~(uint32_t)1);
    size_t wantH = (size_t)(logicalH & ~(uint32_t)1);
    size_t scale = hiDPI ? 2 : 1;
    size_t wantPixW = wantW * scale;
    size_t wantPixH = wantH * scale;
    NSDictionary *opts = @{ (__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes : @YES };

    for (int attempt = 0; attempt < 16; attempt++) {
        if (attempt > 0) {
            usleep(30000);
        }
        CGDisplayModeRef cur = CGDisplayCopyDisplayMode(vid);
        if (cur) {
            BOOL already = (CGDisplayModeGetWidth(cur) == wantW &&
                            CGDisplayModeGetHeight(cur) == wantH &&
                            CGDisplayModeGetPixelWidth(cur) == wantPixW &&
                            CGDisplayModeGetPixelHeight(cur) == wantPixH);
            CGDisplayModeRelease(cur);
            if (already) return YES;
        }
        CFArrayRef modes = CGDisplayCopyAllDisplayModes(vid, (__bridge CFDictionaryRef)opts);
        if (!modes) continue;
        CGDisplayModeRef matched = NULL;
        CFIndex count = CFArrayGetCount(modes);
        for (CFIndex i = 0; i < count; i++) {
            CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
            if (!m) continue;
            if (CGDisplayModeGetWidth(m) == wantW &&
                CGDisplayModeGetHeight(m) == wantH &&
                CGDisplayModeGetPixelWidth(m) == wantPixW &&
                CGDisplayModeGetPixelHeight(m) == wantPixH) {
                matched = m;
                break;
            }
        }
        if (matched) {
            CGError err = CGDisplaySetDisplayMode(vid, matched, NULL);
            CFRelease(modes);
            if (err == kCGErrorSuccess) return YES;
        } else {
            CFRelease(modes);
        }
    }
    return NO;
}

static CGEventRef yuri_rd_local_exit_event_tap_cb(
    CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *userInfo
);

- (void)handleLocalManualExit {
    [_stateLock lock];
    if (_stopped || _localExitTriggered) {
        [_stateLock unlock];
        return;
    }
    _localExitTriggered = YES;
    [_stateLock unlock];

    // Notify host Rust layer asynchronously so it closes the session and calls stop cleanly.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [self notifyEnded:"local_disconnected"];
    });
}

- (CGEventRef)processLocalEventTapType:(CGEventType)type event:(CGEventRef)event {
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (_eventTap) {
            CGEventTapEnable(_eventTap, true);
        }
        return event;
    }
    if (!event) return event;

    // Pass all remote-injected events straight through with zero interference.
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == YURI_RD_INJECTED_EVENT_TAG) {
        return event;
    }

    BOOL curtainMode = NO;
    BOOL blackoutMode = NO;
    YuriRdCurtainController *curtain = nil;
    [_stateLock lock];
    if (_stopped || _localExitTriggered) {
        [_stateLock unlock];
        return event;
    }
    curtainMode = _mirrorActive && (_curtainController != nil);
    blackoutMode = _blackoutActive;
    curtain = _curtainController;
    [_stateLock unlock];

    if (!curtainMode && !blackoutMode) {
        return event;
    }

    if (type == kCGEventMouseMoved) {
        if (curtainMode && curtain) {
            CGPoint loc = CGEventGetLocation(event);
            BOOL hovered = CGRectContainsPoint([curtain exitButtonQuartzRect], loc);
            if (hovered != _lastCurtainHovered) {
                _lastCurtainHovered = hovered;
                dispatch_async(dispatch_get_main_queue(), ^{
                    [curtain setExitButtonHovered:hovered];
                });
            }
        }
        return event;
    }

    if (type == kCGEventLeftMouseDown) {
        if (curtainMode && curtain) {
            CGPoint loc = CGEventGetLocation(event);
            if (CGRectContainsPoint([curtain exitButtonQuartzRect], loc)) {
                [self handleLocalManualExit];
                return NULL;
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                [curtain showPromptHint];
            });
            return NULL;
        }
        return event;
    }

    if (type == kCGEventLeftMouseUp ||
        type == kCGEventRightMouseDown ||
        type == kCGEventRightMouseUp ||
        type == kCGEventOtherMouseDown ||
        type == kCGEventOtherMouseUp ||
        type == kCGEventLeftMouseDragged ||
        type == kCGEventRightMouseDragged ||
        type == kCGEventScrollWheel) {
        if (curtainMode) {
            return NULL;
        }
        return event;
    }

    if (type == kCGEventKeyDown) {
        int64_t keyCode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
        CGEventFlags flags = CGEventGetFlags(event);
        if (keyCode == 53) { // Escape
            BOOL combo = ((flags & kCGEventFlagMaskControl) != 0) && ((flags & kCGEventFlagMaskAlternate) != 0);
            NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
            if (combo || (_lastLocalEscTime > 0.0 && (now - _lastLocalEscTime) <= YURI_RD_LOCAL_ESCAPE_INTERVAL)) {
                _lastLocalEscTime = 0.0;
                [self handleLocalManualExit];
                return NULL;
            }
            _lastLocalEscTime = now;
            if (curtainMode && curtain) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [curtain showEscArmedHint];
                });
            }
            return NULL;
        }
        // Swallow accidental local typing while remote takeover is active.
        return NULL;
    }

    if (type == kCGEventKeyUp) {
        return NULL;
    }

    return event;
}

- (void)startLocalExitEventTap {
    if (!AXIsProcessTrusted()) return;

    dispatch_semaphore_t readySem = dispatch_semaphore_create(0);
    __weak YuriRemoteDesktopSession *weakSelf = self;
    NSThread *thread = [[NSThread alloc] initWithBlock:^{
        @autoreleasepool {
            YuriRemoteDesktopSession *strongSelf = weakSelf;
            if (!strongSelf) {
                dispatch_semaphore_signal(readySem);
                return;
            }
            CGEventMask mask =
                CGEventMaskBit(kCGEventMouseMoved) |
                CGEventMaskBit(kCGEventLeftMouseDown) |
                CGEventMaskBit(kCGEventLeftMouseUp) |
                CGEventMaskBit(kCGEventRightMouseDown) |
                CGEventMaskBit(kCGEventRightMouseUp) |
                CGEventMaskBit(kCGEventOtherMouseDown) |
                CGEventMaskBit(kCGEventOtherMouseUp) |
                CGEventMaskBit(kCGEventLeftMouseDragged) |
                CGEventMaskBit(kCGEventRightMouseDragged) |
                CGEventMaskBit(kCGEventScrollWheel) |
                CGEventMaskBit(kCGEventKeyDown) |
                CGEventMaskBit(kCGEventKeyUp);

            CFMachPortRef tap = CGEventTapCreate(
                kCGSessionEventTap,
                kCGHeadInsertEventTap,
                kCGEventTapOptionDefault,
                mask,
                yuri_rd_local_exit_event_tap_cb,
                (__bridge void *)strongSelf);
            if (!tap) {
                dispatch_semaphore_signal(readySem);
                return;
            }
            CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
            CFRunLoopRef rl = CFRunLoopGetCurrent();
            CFRetain(rl);
            CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);

            [strongSelf->_stateLock lock];
            BOOL alreadyStopped = strongSelf->_stopped;
            if (!alreadyStopped) {
                strongSelf->_eventTap = tap;
                strongSelf->_eventTapSource = source;
                strongSelf->_eventTapRunLoop = rl;
            }
            [strongSelf->_stateLock unlock];

            dispatch_semaphore_signal(readySem);
            if (!alreadyStopped) {
                CFRunLoopRun();
            }

            CGEventTapEnable(tap, false);
            CFRunLoopRemoveSource(rl, source, kCFRunLoopCommonModes);
            CFMachPortInvalidate(tap);
            CFRelease(source);
            CFRelease(tap);
            CFRelease(rl);
        }
    }];
    thread.name = @"com.yee94.yuri.rd.localExitTap";
    [_stateLock lock];
    _eventTapThread = thread;
    [_stateLock unlock];
    [thread start];
    dispatch_semaphore_wait(readySem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(300 * NSEC_PER_MSEC)));
}

- (void)stopLocalExitEventTap {
    CFMachPortRef tap = NULL;
    CFRunLoopRef rl = NULL;
    [_stateLock lock];
    tap = _eventTap;
    rl = _eventTapRunLoop;
    _eventTap = NULL;
    _eventTapSource = NULL;
    _eventTapRunLoop = NULL;
    _eventTapThread = nil;
    [_stateLock unlock];

    if (tap) {
        CGEventTapEnable(tap, false);
    }
    if (rl) {
        CFRunLoopStop(rl);
    }
}

- (void)restorePhysicalDisplays {
    BOOL wasBlackout = NO;
    BOOL wasMirror = NO;
    YuriRdSavedDisplay saved[16];
    uint32_t savedCount = 0;

    [_stateLock lock];
    wasBlackout = _blackoutActive;
    wasMirror = _mirrorActive;
    savedCount = _savedDisplayCount;
    if (savedCount > 16) savedCount = 16;
    if (savedCount > 0) {
        memcpy(saved, _savedDisplays, savedCount * sizeof(YuriRdSavedDisplay));
    }
    _blackoutActive = NO;
    _mirrorActive = NO;
    _savedDisplayCount = 0;
    [_stateLock unlock];

    if (wasBlackout) {
        YuriCGSConfigureDisplayEnabledFn setEnabled = yuri_rd_cgs_configure_display_enabled();
        CGDisplayConfigRef cfg = NULL;
        if (setEnabled && savedCount > 0 && CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
            for (uint32_t i = 0; i < savedCount; i++) {
                setEnabled(cfg, saved[i].displayID, true);
                CGConfigureDisplayMirrorOfDisplay(cfg, saved[i].displayID, kCGNullDirectDisplay);
                CGConfigureDisplayOrigin(cfg, saved[i].displayID, saved[i].originX, saved[i].originY);
            }
            CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
        }
        yuri_rd_clear_blackout_recovery();
        usleep(80000);
    } else if (wasMirror && savedCount > 0) {
        CGDisplayConfigRef cfg = NULL;
        if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
            for (uint32_t i = 0; i < savedCount; i++) {
                CGConfigureDisplayMirrorOfDisplay(cfg, saved[i].displayID, kCGNullDirectDisplay);
                CGConfigureDisplayOrigin(cfg, saved[i].displayID, saved[i].originX, saved[i].originY);
            }
            CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
        }
    }
}

- (BOOL)createVirtualDisplayWithLogicalW:(uint32_t)logicalW
                                logicalH:(uint32_t)logicalH
                                   hiDPI:(BOOL)hiDPI {
    if (!yuri_rd_virtual_display_classes_available()) {
        return NO;
    }

    // Snapshot all active physical displays & their exact origins before creating the virtual display.
    CGDirectDisplayID activeDisplays[16];
    uint32_t displayCount = 0;
    double rightmostX = 0.0;
    YuriRdSavedDisplay saved[16];
    uint32_t savedCount = 0;
    if (CGGetActiveDisplayList(16, activeDisplays, &displayCount) == kCGErrorSuccess) {
        for (uint32_t i = 0; i < displayCount && savedCount < 16; i++) {
            CGRect b = CGDisplayBounds(activeDisplays[i]);
            saved[savedCount].displayID = activeDisplays[i];
            saved[savedCount].originX = (int32_t)llround(b.origin.x);
            saved[savedCount].originY = (int32_t)llround(b.origin.y);
            savedCount++;
            double maxX = CGRectGetMaxX(b);
            if (maxX > rightmostX) rightmostX = maxX;
        }
    }

    Class descClass = NSClassFromString(@"CGVirtualDisplayDescriptor");
    Class displayClass = NSClassFromString(@"CGVirtualDisplay");
    if (!descClass || !displayClass) return NO;

    id<YuriCGVirtualDisplayDescriptor> desc = [[descClass alloc] init];
    if (!desc) return NO;
    desc.name = @"Yuri Virtual Display";
    desc.maxPixelsWide = 8192;
    desc.maxPixelsHigh = 8192;
    double mmW = fmax(200.0, (double)logicalW * 25.4 / 110.0);
    double mmH = fmax(120.0, (double)logicalH * 25.4 / 110.0);
    desc.sizeInMillimeters = CGSizeMake(mmW, mmH);
    desc.vendorID = 0x1E6D;
    desc.productID = 0x5B11;
    desc.serialNum = 0x59555249;
    desc.queue = dispatch_get_main_queue();
    desc.redPrimary = CGPointMake(0.6400, 0.3300);
    desc.greenPrimary = CGPointMake(0.3000, 0.6000);
    desc.bluePrimary = CGPointMake(0.1500, 0.0600);
    desc.whitePoint = CGPointMake(0.3127, 0.3290);
    desc.terminationHandler = ^(__unused id display, __unused id error) {};

    __block id<YuriCGVirtualDisplay> vdisp = nil;
    __block id<YuriCGVirtualDisplaySettings> settings = nil;
    __block BOOL applied = NO;
    yuri_rd_run_on_main_sync(^{
        vdisp = [(id<YuriCGVirtualDisplay>)[displayClass alloc] initWithDescriptor:desc];
        if (!vdisp || vdisp.displayID == kCGNullDirectDisplay) {
            vdisp = nil;
            return;
        }
        settings = [self makeVirtualDisplaySettingsForLogicalW:logicalW
                                                      logicalH:logicalH
                                                         hiDPI:hiDPI];
        if (settings) {
            applied = [vdisp applySettings:settings];
        }
    });
    if (!vdisp || !settings || !applied) {
        return NO;
    }

    CGDirectDisplayID vid = vdisp.displayID;
    BOOL effectiveHiDPI = (settings.hiDPI != 0);
    uint32_t effLogicalW = logicalW & ~(uint32_t)1;
    uint32_t effLogicalH = logicalH & ~(uint32_t)1;

    // Wait briefly for WindowServer to publish the requested HiDPI mode on the new virtual display.
    // Process display reconfiguration notifications before querying the new ID.
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:0.8];
    do {
        if (NSThread.isMainThread) {
            [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.03]];
        } else {
            usleep(30000);
        }
    } while (!CGDisplayIsOnline(vid) && deadline.timeIntervalSinceNow > 0);
    [self activatePublishedVirtualModeOnDisplay:vid logicalW:effLogicalW logicalH:effLogicalH hiDPI:effectiveHiDPI];

    BOOL didBlackout = NO;
    BOOL didMirror = NO;
    uint8_t mode = _virtualDisplayMode;

    // Consolidate all desktop windows onto the virtual display unless explicitly configured as extended.
    if (savedCount > 0 && mode == YURI_RD_VDISP_BLACKOUT) {
        YuriCGSConfigureDisplayEnabledFn setEnabled = yuri_rd_cgs_configure_display_enabled();
        if (setEnabled) {
            CGDisplayConfigRef cfg = NULL;
            if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
                CGConfigureDisplayMirrorOfDisplay(cfg, vid, kCGNullDirectDisplay);
                CGConfigureDisplayOrigin(cfg, vid, 0, 0);
                BOOL allOk = YES;
                for (uint32_t i = 0; i < savedCount; i++) {
                    if (setEnabled(cfg, saved[i].displayID, false) != kCGErrorSuccess) {
                        allOk = NO;
                        break;
                    }
                }
                if (allOk && CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess) {
                    usleep(220000);
                    BOOL anyStillActive = NO;
                    for (uint32_t i = 0; i < savedCount; i++) {
                        if (CGDisplayIsActive(saved[i].displayID)) {
                            anyStillActive = YES;
                            break;
                        }
                    }
                    if (!anyStillActive) {
                        didBlackout = YES;
                        yuri_rd_register_blackout_recovery(saved, savedCount);
                        [self activatePublishedVirtualModeOnDisplay:vid logicalW:effLogicalW logicalH:effLogicalH hiDPI:effectiveHiDPI];
                    } else {
                        // Hardware/macOS ignored disable; re-enable cleanly and fall back to curtain takeover.
                        CGDisplayConfigRef undoCfg = NULL;
                        if (CGBeginDisplayConfiguration(&undoCfg) == kCGErrorSuccess && undoCfg) {
                            for (uint32_t i = 0; i < savedCount; i++) {
                                setEnabled(undoCfg, saved[i].displayID, true);
                                CGConfigureDisplayOrigin(undoCfg, saved[i].displayID, saved[i].originX, saved[i].originY);
                            }
                            CGCompleteDisplayConfiguration(undoCfg, kCGConfigureForSession);
                        }
                    }
                } else {
                    CGCancelDisplayConfiguration(cfg);
                }
            }
        }
        if (!didBlackout) {
            mode = YURI_RD_VDISP_CURTAIN;
        }
    }

    if (savedCount > 0 && mode == YURI_RD_VDISP_CURTAIN) {
        // Mirror all physical displays directly onto the virtual display (without an intermediate extended
        // layout transition) so macOS keeps the exact HiDPI virtual resolution while consolidating 100% of
        // windows, full-screen Spaces, Menu Bar, and Dock onto it.
        CGDisplayConfigRef cfg = NULL;
        if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
            BOOL ok = CGConfigureDisplayMirrorOfDisplay(cfg, vid, kCGNullDirectDisplay) == kCGErrorSuccess &&
                CGConfigureDisplayOrigin(cfg, vid, 0, 0) == kCGErrorSuccess;
            for (uint32_t i = 0; ok && i < savedCount; i++) {
                ok = CGConfigureDisplayMirrorOfDisplay(cfg, saved[i].displayID, vid) == kCGErrorSuccess;
            }
            if (!ok) {
                CGCancelDisplayConfiguration(cfg);
            } else if (CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess) {
                didMirror = YES;
            }
        }
        if (!didMirror) {
            NSLog(@"Yuri: mirror setup failed for virtual display %u", vid);
            return NO;
        }
        usleep(280000);
        [self activatePublishedVirtualModeOnDisplay:vid logicalW:effLogicalW logicalH:effLogicalH hiDPI:effectiveHiDPI];
    } else if (mode == YURI_RD_VDISP_EXTEND || savedCount == 0) {
        CGDisplayConfigRef extCfg = NULL;
        if (CGBeginDisplayConfiguration(&extCfg) == kCGErrorSuccess && extCfg) {
            CGConfigureDisplayMirrorOfDisplay(extCfg, vid, kCGNullDirectDisplay);
            CGConfigureDisplayOrigin(extCfg, vid, (int32_t)llround(rightmostX), 0);
            CGCompleteDisplayConfiguration(extCfg, kCGConfigureForSession);
        }
        usleep(120000);
        [self activatePublishedVirtualModeOnDisplay:vid logicalW:effLogicalW logicalH:effLogicalH hiDPI:effectiveHiDPI];
    }

    [_stateLock lock];
    _virtualDisplay = vdisp;
    _virtualDisplayActive = YES;
    _displayID = vid;
    _logicalWidth = effLogicalW;
    _logicalHeight = effLogicalH;
    _scaleFactor = effectiveHiDPI ? 2.0 : 1.0;
    _sourceWidth = (size_t)_logicalWidth * (effectiveHiDPI ? 2 : 1);
    _sourceHeight = (size_t)_logicalHeight * (effectiveHiDPI ? 2 : 1);
    _savedDisplayCount = savedCount;
    if (savedCount > 0) {
        memcpy(_savedDisplays, saved, savedCount * sizeof(YuriRdSavedDisplay));
    }
    _blackoutActive = didBlackout;
    _mirrorActive = didMirror;
    [_stateLock unlock];

    if (didMirror) {
        __block YuriRdCurtainController *curtain = nil;
        __block CGWindowID curtainWinID = kCGNullWindowID;
        yuri_rd_run_on_main_sync(^{
            curtain = [[YuriRdCurtainController alloc] initWithLogicalSize:CGSizeMake(effLogicalW, effLogicalH)];
            curtainWinID = [curtain windowID];
        });
        [_stateLock lock];
        _curtainController = curtain;
        _curtainWindowID = curtainWinID;
        [_stateLock unlock];
    }

    if (didMirror || didBlackout) {
        [self startLocalExitEventTap];
    }

    return YES;
}

static CGEventRef yuri_rd_local_exit_event_tap_cb(
    __unused CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *userInfo
) {
    YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)userInfo;
    if (!session) return event;
    return [session processLocalEventTapType:type event:event];
}

- (SCStreamConfiguration *)makeCurrentConfiguration {
    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    size_t targetW = 0, targetH = 0;
    if (_useH264 || _maxPixelW > 0 || _maxPixelH > 0) {
        yuri_rd_target_dimensions_v2(_sourceWidth, _sourceHeight, _maxPixelW, _maxPixelH, &targetW, &targetH);
    } else {
        yuri_rd_target_dimensions_v1(_sourceWidth, _sourceHeight, _zoomed, &targetW, &targetH);
    }
    _streamWidth = targetW;
    _streamHeight = targetH;

    cfg.width = targetW;
    cfg.height = targetH;
    cfg.pixelFormat = _useH264 ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
    cfg.showsCursor = (_cursorMode == 0);
    cfg.queueDepth = _useH264 ? 3 : 2;
    cfg.scalesToFit = YES;
    int32_t fps = _useH264 ? yuri_rd_fps_for_quality(_qualityPreset) : (_zoomed ? 15 : 30);
    cfg.minimumFrameInterval = CMTimeMake(1, fps);
    return cfg;
}

// ---- VideoToolbox Hardware H.264 Encoder (Owned on _encodeQueue) ----

- (void)freeJpegRefOnEncodeQueue {
    if (_jpegRefPixels) {
        free(_jpegRefPixels);
        _jpegRefPixels = NULL;
    }
    _jpegRefW = 0;
    _jpegRefH = 0;
    _jpegRefRevision = 0;
    _jpegRefValid = NO;
}

- (void)cancelStaticRefineTimerOnEncodeQueue {
    if (_staticRefineTimer) {
        dispatch_source_cancel(_staticRefineTimer);
        _staticRefineTimer = nil;
    }
}

- (void)applyKeyframeInterval:(VTCompressionSessionRef)session fps:(int32_t)fps {
    [_stateLock lock];
    // Ordered relay delivery does not need a full desktop IDR every 1s.
    // Explicit loss recovery, resize, and viewer refresh still force an IDR.
    int seconds = _relayVideo ? 6 : 1;
    [_stateLock unlock];
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef)@(fps * seconds));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFTypeRef)@(seconds));
}

- (void)armStaticRefineTimerWithDelay:(NSTimeInterval)delay {
    if (delay < 0.05) delay = 0.05;
    [_stateLock lock];
    BOOL active = !_stopped && _streaming;
    // On a relay a full-resolution IDR can occupy several input round trips.
    // Do not enqueue one during every short pause in typing or scrolling.
    if (_relayVideo && _useH264) delay = fmax(delay, 1.2);
    [_stateLock unlock];
    if (!active) return;

    if (!_staticRefineTimer) {
        _staticRefineTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _encodeQueue);
        __weak typeof(self) weakSelf = self;
        dispatch_source_set_event_handler(_staticRefineTimer, ^{
            YuriRemoteDesktopSession *strongSelf = weakSelf;
            if (!strongSelf) return;
            [strongSelf runStaticRefineOnEncodeQueue];
        });
        dispatch_resume(_staticRefineTimer);
    }
    dispatch_source_set_timer(
        _staticRefineTimer,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * (double)NSEC_PER_SEC)),
        DISPATCH_TIME_FOREVER,
        (uint64_t)(30 * NSEC_PER_MSEC));
}

- (void)teardownVtSessionOnEncodeQueue {
    if (_vtSession) {
        VTCompressionSessionCompleteFrames(_vtSession, kCMTimeInvalid);
        VTCompressionSessionInvalidate(_vtSession);
        CFRelease(_vtSession);
        _vtSession = NULL;
    }
    _vtWidth = 0;
    _vtHeight = 0;
}

- (int32_t)normalBitrateForWidth:(size_t)width height:(size_t)height quality:(uint8_t)quality {
    double scale = (quality == YURI_RD_QUALITY_AUTO) ? _rateScale : 1.0;
    int32_t rate = (int32_t)llround((double)yuri_rd_bitrate_for_quality(quality, width, height) * scale);
    if (rate < 300000) rate = 300000;
    return rate;
}

- (int32_t)staticRefineBitrateForWidth:(size_t)width height:(size_t)height quality:(uint8_t)quality {
    int32_t normal = [self normalBitrateForWidth:width height:height quality:quality];
    double pixels = (double)width * (double)height;
    int32_t target = pixels > (1920.0 * 1080.0) ? 24000000 : 16000000;
    if (quality == YURI_RD_QUALITY_SAVER) {
        target = pixels > (1920.0 * 1080.0) ? 20000000 : 12000000;
    }
    return normal > target ? normal : target;
}

- (void)applyNormalVtRateOnEncodeQueueForWidth:(size_t)width height:(size_t)height quality:(uint8_t)quality {
    if (!_vtSession) return;
    int32_t bitrate = [self normalBitrateForWidth:width height:height quality:quality];
    if (@available(macOS 12.0, *)) {
        VTSessionSetProperty(_vtSession, kVTCompressionPropertyKey_MaxAllowedFrameQP, (__bridge CFTypeRef)@51);
    }
    if (@available(macOS 13.0, *)) {
        VTSessionSetProperty(_vtSession, kVTCompressionPropertyKey_MinAllowedFrameQP, (__bridge CFTypeRef)@0);
    }
    VTSessionSetProperty(_vtSession, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(bitrate));
    NSArray *limits = @[@(bitrate / 8), @(1.0)];
    VTSessionSetProperty(_vtSession, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFTypeRef)limits);
}

- (BOOL)ensureVtSessionForWidth:(size_t)width
                         height:(size_t)height
                        quality:(uint8_t)quality
                overrideBitrate:(int32_t)overrideBitrate
                          maxQP:(int)maxQP
                  forceRecreate:(BOOL)forceRecreate {
    if (!forceRecreate && _vtSession && _vtWidth == width && _vtHeight == height) {
        return YES;
    }
    [self teardownVtSessionOnEncodeQueue];

    VTCompressionSessionRef session = NULL;
    BOOL lowLatency = YES;
    for (int attempt = 0; attempt < 2; attempt++) {
        lowLatency = attempt == 0;
        NSDictionary *encoderSpec = @{
            (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder : @YES,
            (__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl : @(lowLatency),
        };
        OSStatus err = VTCompressionSessionCreate(
            kCFAllocatorDefault, (int32_t)width, (int32_t)height, kCMVideoCodecType_H264,
            (__bridge CFDictionaryRef)encoderSpec, NULL, NULL, yuri_rd_vt_output_cb,
            (__bridge void *)self, &session);
        if (err == noErr && session) break;
        if (session) CFRelease(session);
        session = NULL;
    }
    if (!session) return NO;

    int32_t fps = yuri_rd_fps_for_quality(quality);
    int32_t bitrate = overrideBitrate > 0 ? overrideBitrate : [self normalBitrateForWidth:width height:height quality:quality];
    int32_t maxDelay = 1;

    VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel,
        lowLatency ? kVTProfileLevel_H264_High_AutoLevel : kVTProfileLevel_H264_Main_AutoLevel);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef)@(fps));
    [self applyKeyframeInterval:session fps:fps];
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(bitrate));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFTypeRef)@(maxDelay));
    NSArray *limits = @[@(bitrate / 8), @(1.0)];
    VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFTypeRef)limits);
    if (maxQP > 0) {
        if (@available(macOS 12.0, *)) {
            VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxAllowedFrameQP, (__bridge CFTypeRef)@(maxQP));
        }
    }

    OSStatus prepErr = VTCompressionSessionPrepareToEncodeFrames(session);
    if (prepErr != noErr) {
        VTCompressionSessionInvalidate(session);
        CFRelease(session);
        return NO;
    }

    _vtSession = session;
    _vtWidth = width;
    _vtHeight = height;
    _forceNextKeyframe = YES;
    return YES;
}

- (BOOL)ensureVtSessionForWidth:(size_t)width height:(size_t)height quality:(uint8_t)quality {
    return [self ensureVtSessionForWidth:width height:height quality:quality overrideBitrate:0 maxQP:0 forceRecreate:NO];
}

- (void)handleEncodedSampleBuffer:(CMSampleBufferRef)sampleBuffer tag:(uintptr_t)tag wasDropped:(BOOL)wasDropped {
    @autoreleasepool {
        if (!sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) {
            if (tag == YURI_VT_TAG_STATIC_REFINE && wasDropped) {
                dispatch_async(_encodeQueue, ^{
                    if (self->_staticRefineRetries < 2) {
                        self->_staticRefineRetries += 1;
                        [self armStaticRefineTimerWithDelay:0.15];
                    }
                });
                return;
            }
            if (wasDropped) {
                [_stateLock lock];
                BOOL needRecovery = (_videoSeq == 0 || _needsVideoSync);
                if (!needRecovery && !_stopped && _streaming && _useH264) {
                    _staticRefinePending = YES;
                }
                [_stateLock unlock];
                if (needRecovery) {
                    [self recoverVideo];
                } else {
                    dispatch_async(_encodeQueue, ^{
                        [self armStaticRefineTimerWithDelay:YURI_RD_STATIC_REFINE_DELAY];
                    });
                }
                return;
            }
            [self recoverVideo];
            return;
        }

        BOOL isKeyframe = YES;
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
        if (attachments && CFArrayGetCount(attachments) > 0) {
            CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
            if (dict) {
                CFBooleanRef notSync = (CFBooleanRef)CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync);
                if (notSync && CFBooleanGetValue(notSync)) {
                    isKeyframe = NO;
                }
            }
        }

        CMBlockBufferRef dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer);
        if (!dataBuffer) return;

        size_t totalLen = 0;
        char *dataPtr = NULL;
        OSStatus status = CMBlockBufferGetDataPointer(dataBuffer, 0, NULL, &totalLen, &dataPtr);
        if (status != kCMBlockBufferNoErr || !dataPtr || totalLen == 0) return;

        static const uint8_t startCode[4] = {0x00, 0x00, 0x00, 0x01};
        [self sampleCaret];
        uint64_t caret = atomic_load(&_hostCaret);
        NSMutableData *packet = [NSMutableData dataWithCapacity:16 + YURI_RD_CARET_LINE_SIZE + totalLen + 128];
        uint8_t header[16] = {0};
        [packet appendBytes:header length:16];
        if (caret != 0 && 16 + (size_t)YURI_RD_CARET_LINE_SIZE + totalLen <= YURI_RD_MAX_VIDEO_FRAME_BYTES) {
            uint8_t sei[YURI_RD_CARET_LINE_SIZE];
            yuri_rd_write_caret_line(sei, (uint32_t)(caret & 0xffffffffu), (uint16_t)(caret >> 32));
            [packet appendBytes:sei length:sizeof(sei)];
        }

        BOOL hasSpsPps = NO;
        int naluHeaderLen = 4;
        CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
        if (fmt) {
            size_t psCount = 0;
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &psCount, &naluHeaderLen);
            if (naluHeaderLen < 1 || naluHeaderLen > 4) naluHeaderLen = 4;
            if (isKeyframe && psCount >= 2) {
                const uint8_t *sps = NULL;
                size_t spsLen = 0;
                const uint8_t *pps = NULL;
                size_t ppsLen = 0;
                if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, &sps, &spsLen, NULL, NULL) == noErr &&
                    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 1, &pps, &ppsLen, NULL, NULL) == noErr &&
                    sps && spsLen > 0 && pps && ppsLen > 0) {
                    [packet appendBytes:startCode length:4];
                    [packet appendBytes:sps length:spsLen];
                    [packet appendBytes:startCode length:4];
                    [packet appendBytes:pps length:ppsLen];
                    hasSpsPps = YES;
                }
            }
        }

        size_t offset = 0;
        while (offset + (size_t)naluHeaderLen <= totalLen) {
            uint32_t naluLen = 0;
            for (int i = 0; i < naluHeaderLen; i++) {
                naluLen = (naluLen << 8) | (uint8_t)dataPtr[offset + (size_t)i];
            }
            offset += (size_t)naluHeaderLen;
            if (naluLen == 0 || offset + (size_t)naluLen > totalLen) break;
            [packet appendBytes:startCode length:4];
            [packet appendBytes:(dataPtr + offset) length:naluLen];
            offset += (size_t)naluLen;
        }

        if (packet.length <= 16 || packet.length > YURI_RD_MAX_VIDEO_FRAME_BYTES) {
            if (tag == YURI_VT_TAG_STATIC_REFINE) {
                dispatch_async(_encodeQueue, ^{
                    if (self->_refineQpBackoff < 16) self->_refineQpBackoff += 6;
                });
            }
            [self recoverVideo];
            return;
        }

        BOOL vdisp = NO;
        uint16_t frameW = (uint16_t)_vtWidth;
        uint16_t frameH = (uint16_t)_vtHeight;
        [_stateLock lock];
        BOOL stopped = _stopped || !_streaming || !_useH264 || (_needsVideoSync && !isKeyframe);
        BOOL recovered = !stopped && _needsVideoSync;
        if (!stopped) {
            _needsVideoSync = NO;
            _lastVideoTime = NSProcessInfo.processInfo.systemUptime;
            if (tag == YURI_VT_TAG_STATIC_REFINE) {
                if (_contentSeq == _refineContentSeq) {
                    _staticRefinePending = NO;
                }
                _hadRecoveryBlur = NO;
            } else if (recovered) {
                _hadRecoveryBlur = YES;
                _staticRefinePending = YES;
            }
        }
        vdisp = _virtualDisplayActive;
        [_stateLock unlock];
        if (stopped) return;
        if (tag == YURI_VT_TAG_STATIC_REFINE) {
            dispatch_async(_encodeQueue, ^{
                self->_staticRefineRetries = 0;
            });
        }
        if (recovered) {
            dispatch_async(_encodeQueue, ^{
                if (@available(macOS 13.0, *)) {
                    if (self->_vtSession) VTSessionSetProperty(self->_vtSession, kVTCompressionPropertyKey_MinAllowedFrameQP, (__bridge CFTypeRef)@0);
                }
                [self armStaticRefineTimerWithDelay:YURI_RD_STATIC_REFINE_DELAY];
            });
        }

        _videoSeq += 1;
        uint8_t *hdr = (uint8_t *)packet.mutableBytes;
        hdr[0] = 'Y';
        hdr[1] = 'R';
        hdr[2] = 0x01; // version
        hdr[3] = YURI_RD_CODEC_H264;
        hdr[4] = (uint8_t)((isKeyframe ? 0x01 : 0x00) | (hasSpsPps ? 0x02 : 0x00) | (vdisp ? 0x04 : 0x00));
        hdr[5] = 0x00;
        hdr[6] = (uint8_t)((frameW >> 8) & 0xFF);
        hdr[7] = (uint8_t)(frameW & 0xFF);
        hdr[8] = (uint8_t)((frameH >> 8) & 0xFF);
        hdr[9] = (uint8_t)(frameH & 0xFF);
        hdr[10] = (uint8_t)((_videoSeq >> 24) & 0xFF);
        hdr[11] = (uint8_t)((_videoSeq >> 16) & 0xFF);
        hdr[12] = (uint8_t)((_videoSeq >> 8) & 0xFF);
        hdr[13] = (uint8_t)(_videoSeq & 0xFF);
        hdr[14] = 0x00;
        hdr[15] = 0x00;

        [self invokeVideoBytes:(const uint8_t *)packet.bytes len:packet.length];
    }
}

- (void)recoverVideo {
    [_stateLock lock];
    if (_stopped || !_streaming || !_useH264 || _needsVideoSync) {
        [_stateLock unlock];
        return;
    }
    _needsVideoSync = YES;
    [_stateLock unlock];
    // Bound only the replacement IDR after an oversized scene change. Restore
    // normal rate control as soon as a decodable reference is available.
    dispatch_async(_encodeQueue, ^{
        [self->_stateLock lock];
        BOOL retry = self->_needsVideoSync && !self->_stopped && self->_streaming && self->_useH264;
        [self->_stateLock unlock];
        if (!retry) return;
        if (@available(macOS 13.0, *)) {
            if (self->_vtSession) VTSessionSetProperty(self->_vtSession, kVTCompressionPropertyKey_MinAllowedFrameQP, (__bridge CFTypeRef)@48);
        }
        [self forceKeyframe];
    });
}

- (void)startKeepaliveTimer {
    if (_keepaliveTimer) return;
    _keepaliveTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _encodeQueue);
    dispatch_source_set_timer(
        _keepaliveTimer,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)),
        (uint64_t)(2 * NSEC_PER_SEC),
        (uint64_t)(250 * NSEC_PER_MSEC));

    __weak typeof(self) weakSelf = self;
    dispatch_source_set_event_handler(_keepaliveTimer, ^{
        YuriRemoteDesktopSession *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf maybeSendKeepalive];
    });
    dispatch_resume(_keepaliveTimer);
}

- (void)wakeDisplay {
    // The physical display must wake even at the lock screen. A sleep inhibitor alone cannot turn it on.
    IOPMAssertionID activity = _wakeAssertion;
    if (IOPMAssertionDeclareUserActivity(CFSTR("Yuri Remote Desktop"), kIOPMUserActiveLocal, &activity) == kIOReturnSuccess) {
        _wakeAssertion = activity;
    }
}

// After startup all wake requests run on _inputQueue, which stop drains before releasing the assertions.
- (void)wakeSleepingDisplay {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (now < _nextWakeAttempt || !CGDisplayIsAsleep(_displayID)) return;
    [_stateLock lock];
    BOOL stopped = _stopped;
    [_stateLock unlock];
    if (stopped || !CGPreflightScreenCaptureAccess() || !AXIsProcessTrusted()) return;
    _nextWakeAttempt = now + 1.0;
    [self wakeDisplay];
}

- (void)acquireShareableDisplayWithRetries:(int)retriesLeft {
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                               onScreenWindowsOnly:YES
                                                 completionHandler:^(SCShareableContent *content, NSError *error) {
        @autoreleasepool {
            [_stateLock lock];
            BOOL isStopped = _stopped;
            CGDirectDisplayID wantedID = _displayID;
            BOOL wantVirtual = _virtualDisplayActive;
            [_stateLock unlock];
            if (isStopped) return;

            if (error || !content || content.displays.count == 0) {
                const char *code = CGPreflightScreenCaptureAccess() ? "capture_failed" : "permission_required";
                [self notifyEnded:code];
                return;
            }

            SCDisplay *selected = nil;
            for (SCDisplay *d in content.displays) {
                if (d.displayID == wantedID) {
                    selected = d;
                    break;
                }
            }

            // Newly created CGVirtualDisplay can take 50-300ms to appear in SCShareableContent.
            if (!selected && wantVirtual && retriesLeft > 0) {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(100 * NSEC_PER_MSEC)),
                               _virtualDisplayQueue, ^{
                    [self acquireShareableDisplayWithRetries:(retriesLeft - 1)];
                });
                return;
            }

            if (!selected) {
                // Virtual display did not appear; fall back cleanly to main display.
                [_stateLock lock];
                _virtualDisplayActive = NO;
                _virtualDisplay = nil;
                [_stateLock unlock];
                CGDirectDisplayID mainID = CGMainDisplayID();
                for (SCDisplay *d in content.displays) {
                    if (d.displayID == mainID) {
                        selected = d;
                        break;
                    }
                }
                if (!selected) selected = content.displays.firstObject;
            }

            [_stateLock lock];
            CGWindowID curtainWinID = _curtainWindowID;
            BOOL wantCurtain = (_curtainController != nil && curtainWinID != kCGNullWindowID);
            [_stateLock unlock];

            NSMutableArray<SCWindow *> *excludedWindows = [NSMutableArray array];
            if (wantCurtain) {
                for (SCWindow *w in content.windows) {
                    if (w.windowID == curtainWinID) {
                        [excludedWindows addObject:w];
                        break;
                    }
                }
                // Wait briefly for the newly ordered-front curtain window to appear in SCShareableContent
                // so it is guaranteed excluded from every captured frame.
                if (excludedWindows.count == 0 && retriesLeft > 0) {
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(80 * NSEC_PER_MSEC)),
                                   _virtualDisplayQueue, ^{
                        [self acquireShareableDisplayWithRetries:(retriesLeft - 1)];
                    });
                    return;
                }
            }

            [_stateLock lock];
            _displayID = selected.displayID;
            CGRect bounds = CGDisplayBounds(_displayID);
            if (!_virtualDisplayActive) {
                // Use physical backing pixel size (Retina 2x aware) so zoom mode delivers crisp native text.
                CGDisplayModeRef mode = CGDisplayCopyDisplayMode(_displayID);
                size_t pixelW = mode ? CGDisplayModeGetPixelWidth(mode) : (size_t)selected.width;
                size_t pixelH = mode ? CGDisplayModeGetPixelHeight(mode) : (size_t)selected.height;
                if (mode) CGDisplayModeRelease(mode);
                _sourceWidth = pixelW > 0 ? pixelW : (size_t)selected.width;
                _sourceHeight = pixelH > 0 ? pixelH : (size_t)selected.height;
                _logicalWidth = (uint32_t)llround(bounds.size.width);
                _logicalHeight = (uint32_t)llround(bounds.size.height);
                _scaleFactor = (_logicalWidth > 0) ? ((double)_sourceWidth / (double)_logicalWidth) : 1.0;
            }
            SCStreamConfiguration *config = [self makeCurrentConfiguration];
            [_stateLock unlock];

            dispatch_async(_inputQueue, ^{
                self->_cursorPoint = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
                self->_lastClickPoint = self->_cursorPoint;
            });

            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:excludedWindows];
            SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
            NSError *addErr = nil;
            if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_captureQueue error:&addErr]) {
                [self notifyEnded:"capture_failed"];
                return;
            }

            [_stateLock lock];
            if (_stopped) {
                [_stateLock unlock];
                return;
            }
            _stream = stream;
            [_stateLock unlock];

            [stream startCaptureWithCompletionHandler:^(NSError *startErr) {
                @autoreleasepool {
                    [_stateLock lock];
                    BOOL alreadyStopped = _stopped;
                    [_stateLock unlock];
                    if (alreadyStopped) return;

                    if (startErr) {
                        const char *code = CGPreflightScreenCaptureAccess() ? "capture_failed" : "permission_required";
                        [self notifyEnded:code];
                        return;
                    }

                    [self startKeepaliveTimer];
                    [self invokeReady];
                }
            }];
        }
    }];
}

- (BOOL)prepareVirtualDisplayWidth:(uint32_t)w height:(uint32_t)h hiDPI:(BOOL)hiDPI {
    for (int attempt = 0; attempt < 2; ++attempt) {
        @autoreleasepool {
            if ([self createVirtualDisplayWithLogicalW:w logicalH:h hiDPI:hiDPI]) return YES;
        }
        // Only retry a failed creation before takeover. Never tear down an active mirror here.
        if (_virtualDisplayMode != YURI_RD_VDISP_CURTAIN || _virtualDisplayActive || attempt > 0) break;
        usleep(350000);
    }
    return NO;
}

- (void)start {
    if (!CGPreflightScreenCaptureAccess() || !AXIsProcessTrusted()) {
        [self notifyEnded:"permission_required"];
        return;
    }

    [self wakeDisplay];
    IOReturn assertionErr = IOPMAssertionCreateWithName(
        kIOPMAssertPreventUserIdleDisplaySleep,
        kIOPMAssertionLevelOn,
        CFSTR("Yuri Remote Desktop Active"),
        &_sleepAssertion);
    if (assertionErr == kIOReturnSuccess) {
        _hasSleepAssertion = YES;
    }

    if (_useVirtualDisplay) {
        [_stateLock lock];
        uint32_t lw = _requestedLogicalW;
        uint32_t lh = _requestedLogicalH;
        BOOL hiDPI = _requestedHiDPI;
        [_stateLock unlock];
        if (![self prepareVirtualDisplayWidth:lw height:lh hiDPI:hiDPI]) {
            _displayID = CGMainDisplayID();
            _virtualDisplayActive = NO;
        }
    } else {
        _displayID = CGMainDisplayID();
        _virtualDisplayActive = NO;
    }

    [self acquireShareableDisplayWithRetries:10];
}

- (void)beginStreamingWithH264:(BOOL)useH264 {
    BOOL shouldKick = NO;
    BOOL needConfigUpdate = NO;
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;

    [_stateLock lock];
    if (!_stopped) {
        if (_useH264 != useH264) {
            _useH264 = useH264;
            _viewRevision += 1;
            _lastSentJpeg = nil;
            _forceFullJpeg = YES;
            _jpegRefinePending = NO;
            _staticRefinePending = NO;
            _hadRecoveryBlur = NO;
            if (_latestBuffer) {
                CVPixelBufferRelease(_latestBuffer);
                _latestBuffer = NULL;
            }
            stream = _stream;
            if (stream) {
                nextConfig = [self makeCurrentConfiguration];
                needConfigUpdate = YES;
            }
        }
        _streaming = YES;
        _awaitingAck = NO;
        if (!_encoding && _latestBuffer != NULL) {
            _encoding = YES;
            shouldKick = YES;
        }
    }
    [_stateLock unlock];

    if (needConfigUpdate && stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {}];
    }
    if (shouldKick) {
        dispatch_async(_encodeQueue, ^{
            [self encodeAndEmitLatest];
        });
    } else if (useH264) {
        [self forceKeyframe];
    }
}

- (void)configureV2PreferH264:(BOOL)preferH264
                   cursorMode:(uint8_t)cursorMode
                qualityPreset:(uint8_t)qualityPreset
                     logicalW:(uint32_t)logicalW
                     logicalH:(uint32_t)logicalH
                        hiDPI:(BOOL)hiDPI
                    maxPixelW:(uint32_t)maxPixelW
                    maxPixelH:(uint32_t)maxPixelH {
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;
    BOOL hasVirtual = NO;

    [_stateLock lock];
    if (_stopped) {
        [_stateLock unlock];
        return;
    }
    _preferH264 = preferH264;
    _useH264 = preferH264;
    _cursorMode = cursorMode;
    _qualityPreset = qualityPreset;
    if (logicalW > 0 && logicalH > 0) {
        _requestedLogicalW = logicalW & ~(uint32_t)1;
        _requestedLogicalH = logicalH & ~(uint32_t)1;
        _requestedHiDPI = hiDPI;
    }
    _maxPixelW = maxPixelW;
    _maxPixelH = maxPixelH;
    _viewRevision += 1;
    _lastSentJpeg = nil;
    _forceFullJpeg = YES;
    _jpegRefinePending = NO;
    _staticRefinePending = NO;
    _hadRecoveryBlur = NO;
    _streaming = YES;
    _awaitingAck = NO;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    hasVirtual = _virtualDisplayActive && _virtualDisplay != nil;
    id<YuriCGVirtualDisplay> vdispForConfigure = nil;
    id<YuriCGVirtualDisplaySettings> vdispSettingsForConfigure = nil;
    CGDirectDisplayID vidForConfigure = kCGNullDirectDisplay;
    uint32_t cfgLogicalW = _requestedLogicalW;
    uint32_t cfgLogicalH = _requestedLogicalH;
    BOOL cfgHiDPI = NO;
    BOOL sizeChanged = (_logicalWidth != _requestedLogicalW || _logicalHeight != _requestedLogicalH || ((_scaleFactor > 1.5) != _requestedHiDPI));
    if (hasVirtual && logicalW > 0 && logicalH > 0 && sizeChanged) {
        id<YuriCGVirtualDisplaySettings> settings = [self makeVirtualDisplaySettingsForLogicalW:_requestedLogicalW
                                                                                       logicalH:_requestedLogicalH
                                                                                          hiDPI:_requestedHiDPI];
        if (settings) {
            vdispForConfigure = _virtualDisplay;
            vdispSettingsForConfigure = settings;
            vidForConfigure = _displayID;
            cfgHiDPI = (settings.hiDPI != 0);
            _logicalWidth = _requestedLogicalW;
            _logicalHeight = _requestedLogicalH;
            _scaleFactor = cfgHiDPI ? 2.0 : 1.0;
            _sourceWidth = (size_t)_logicalWidth * (cfgHiDPI ? 2 : 1);
            _sourceHeight = (size_t)_logicalHeight * (cfgHiDPI ? 2 : 1);
        }
    }
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    YuriRdCurtainController *curtainForConfigure = _curtainController;
    [_stateLock unlock];

    if (vdispForConfigure && vdispSettingsForConfigure) {
        __block BOOL cfgOk = NO;
        yuri_rd_run_on_main_sync(^{
            cfgOk = [vdispForConfigure applySettings:vdispSettingsForConfigure];
        });
        if (cfgOk) {
            usleep(120000);
            [self activatePublishedVirtualModeOnDisplay:vidForConfigure logicalW:cfgLogicalW logicalH:cfgLogicalH hiDPI:cfgHiDPI];
            if (curtainForConfigure) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [curtainForConfigure updateForLogicalSize:CGSizeMake(cfgLogicalW, cfgLogicalH)];
                });
            }
        }
    }

    dispatch_async(_encodeQueue, ^{
        self->_refineQpBackoff = 0;
        self->_staticRefineRetries = 0;
        [self cancelStaticRefineTimerOnEncodeQueue];
        [self freeJpegRefOnEncodeQueue];
        [self teardownVtSessionOnEncodeQueue];
    });

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            [self invokeReady];
            [self forceKeyframe];
        }];
    } else {
        [self invokeReady];
    }
}

- (void)resizeLogicalW:(uint32_t)logicalW
              logicalH:(uint32_t)logicalH
                 hiDPI:(BOOL)hiDPI
             maxPixelW:(uint32_t)maxPixelW
             maxPixelH:(uint32_t)maxPixelH {
    if (logicalW == 0 || logicalH == 0) return;
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;

    [_stateLock lock];
    if (_stopped || (_requestedLogicalW == logicalW && _requestedLogicalH == logicalH &&
        _requestedHiDPI == hiDPI && _maxPixelW == maxPixelW && _maxPixelH == maxPixelH)) {
        [_stateLock unlock];
        return;
    }
    _requestedLogicalW = logicalW & ~(uint32_t)1;
    _requestedLogicalH = logicalH & ~(uint32_t)1;
    _requestedHiDPI = hiDPI;
    _maxPixelW = maxPixelW;
    _maxPixelH = maxPixelH;
    _viewRevision += 1;
    _lastSentJpeg = nil;
    _forceFullJpeg = YES;
    _jpegRefinePending = NO;
    _staticRefinePending = NO;
    _hadRecoveryBlur = NO;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    id<YuriCGVirtualDisplay> vdispForResize = nil;
    id<YuriCGVirtualDisplaySettings> vdispSettingsForResize = nil;
    CGDirectDisplayID vidForResize = kCGNullDirectDisplay;
    uint32_t resizeW = _requestedLogicalW;
    uint32_t resizeH = _requestedLogicalH;
    BOOL resizeHiDPI = NO;
    BOOL resizeNeeded = (_logicalWidth != _requestedLogicalW || _logicalHeight != _requestedLogicalH || ((_scaleFactor > 1.5) != _requestedHiDPI));
    if (_virtualDisplayActive && _virtualDisplay != nil && resizeNeeded) {
        id<YuriCGVirtualDisplaySettings> settings = [self makeVirtualDisplaySettingsForLogicalW:_requestedLogicalW
                                                                                       logicalH:_requestedLogicalH
                                                                                          hiDPI:_requestedHiDPI];
        if (settings) {
            vdispForResize = _virtualDisplay;
            vdispSettingsForResize = settings;
            vidForResize = _displayID;
            resizeHiDPI = (settings.hiDPI != 0);
            _logicalWidth = _requestedLogicalW;
            _logicalHeight = _requestedLogicalH;
            _scaleFactor = resizeHiDPI ? 2.0 : 1.0;
            _sourceWidth = (size_t)_logicalWidth * (resizeHiDPI ? 2 : 1);
            _sourceHeight = (size_t)_logicalHeight * (resizeHiDPI ? 2 : 1);
        }
    }
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    YuriRdCurtainController *curtainForResize = _curtainController;
    [_stateLock unlock];

    if (vdispForResize && vdispSettingsForResize) {
        __block BOOL resizeOk = NO;
        yuri_rd_run_on_main_sync(^{
            resizeOk = [vdispForResize applySettings:vdispSettingsForResize];
        });
        if (resizeOk) {
            usleep(120000);
            [self activatePublishedVirtualModeOnDisplay:vidForResize logicalW:resizeW logicalH:resizeH hiDPI:resizeHiDPI];
            if (curtainForResize) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [curtainForResize updateForLogicalSize:CGSizeMake(resizeW, resizeH)];
                });
            }
        }
    }

    dispatch_async(_encodeQueue, ^{
        self->_refineQpBackoff = 0;
        self->_staticRefineRetries = 0;
        [self cancelStaticRefineTimerOnEncodeQueue];
        [self freeJpegRefOnEncodeQueue];
        [self teardownVtSessionOnEncodeQueue];
    });

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            [self invokeReady];
            [self forceKeyframe];
        }];
    }
}

- (void)setCursorMode:(uint8_t)cursorMode {
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;
    [_stateLock lock];
    if (_stopped || _cursorMode == cursorMode) {
        [_stateLock unlock];
        return;
    }
    _cursorMode = cursorMode;
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    [_stateLock unlock];

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {}];
    }
}

- (void)setQualityPreset:(uint8_t)qualityPreset maxPixelW:(uint32_t)maxPixelW maxPixelH:(uint32_t)maxPixelH {
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;
    [_stateLock lock];
    if (_stopped || (_qualityPreset == qualityPreset && _maxPixelW == maxPixelW && _maxPixelH == maxPixelH)) {
        [_stateLock unlock];
        return;
    }
    _qualityPreset = qualityPreset;
    if (maxPixelW > 0 && maxPixelH > 0) {
        _maxPixelW = maxPixelW;
        _maxPixelH = maxPixelH;
    }
    _viewRevision += 1;
    _lastSentJpeg = nil;
    _forceFullJpeg = YES;
    _jpegRefinePending = NO;
    _staticRefinePending = NO;
    _hadRecoveryBlur = NO;
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    [_stateLock unlock];

    dispatch_async(_encodeQueue, ^{
        self->_refineQpBackoff = 0;
        self->_staticRefineRetries = 0;
        [self cancelStaticRefineTimerOnEncodeQueue];
        [self freeJpegRefOnEncodeQueue];
        [self teardownVtSessionOnEncodeQueue];
    });

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            [self invokeReady];
            [self forceKeyframe];
        }];
    }
}

- (void)setRelayVideo:(BOOL)relay {
    [_stateLock lock];
    _relayVideo = relay;
    int32_t fps = yuri_rd_fps_for_quality(_qualityPreset);
    [_stateLock unlock];
    dispatch_async(_encodeQueue, ^{
        if (self->_vtSession) {
            [self applyKeyframeInterval:self->_vtSession fps:fps];
        }
    });
}

- (void)setLockOnDisconnect:(BOOL)enabled {
    [_stateLock lock];
    _lockOnDisconnect = enabled;
    [_stateLock unlock];
}

// Keep only the newest unencoded capture while the link drains a frame.
- (void)setVideoPending:(BOOL)pending delay:(double)delay {
    [_stateLock lock];
    _videoPending = pending;
    BOOL relay = _relayVideo;
    BOOL active = !_stopped && _streaming && _useH264 && !pending;
    BOOL kick = active && !_encoding && _latestBuffer != NULL;
    if (kick) _encoding = YES;
    BOOL adapt = active && _qualityPreset == YURI_RD_QUALITY_AUTO;
    BOOL scheduleRefine = active && !kick && !_encoding && _staticRefinePending && !_needsVideoSync && _lastEncodedBuffer != NULL;
    [_stateLock unlock];
    if (!kick && !adapt && !scheduleRefine) return;
    double slowThresh = relay ? 0.120 : 0.045;
    double fastThresh = relay ? 0.070 : 0.012;
    dispatch_async(_encodeQueue, ^{
        if (adapt && self->_vtSession) {
            double next = delay > slowThresh ? fmax(0.16, self->_rateScale * 0.8) :
                          delay < fastThresh ? fmin(1.0, self->_rateScale + 0.004) : self->_rateScale;
            if (next != self->_rateScale) {
                self->_rateScale = next;
                int32_t rate = [self normalBitrateForWidth:self->_vtWidth height:self->_vtHeight quality:YURI_RD_QUALITY_AUTO];
                VTSessionSetProperty(self->_vtSession, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(rate));
                VTSessionSetProperty(self->_vtSession, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFTypeRef)@[@(rate / 8), @(1.0)]);
            }
        }
        if (kick) {
            [self encodeAndEmitLatest];
        } else if (scheduleRefine) {
            NSTimeInterval refineDelay = delay > slowThresh ? YURI_RD_STATIC_REFINE_CONGESTED_DELAY : YURI_RD_STATIC_REFINE_DELAY;
            [self armStaticRefineTimerWithDelay:refineDelay];
        }
    });
}

- (void)forceKeyframe {
    dispatch_async(_encodeQueue, ^{
        self->_forceNextKeyframe = YES;
        CVPixelBufferRef cached = NULL;
        BOOL shouldEncodeH264 = NO;
        BOOL shouldEncodeJpeg = NO;
        BOOL shouldKickLatest = NO;
        BOOL zoomed = NO;
        double rttMs = 0.0;
        BOOL hasRtt = NO;
        uint64_t expectedRevision = 0;
        uint8_t quality = YURI_RD_QUALITY_AUTO;
        NSData *fallbackJpeg = nil;

        [self->_stateLock lock];
        if (!self->_stopped && self->_streaming) {
            if (self->_useH264) {
                if (!self->_latestBuffer &&
                    self->_lastEncodedBuffer &&
                    (self->_streamWidth == 0 || (CVPixelBufferGetWidth(self->_lastEncodedBuffer) == self->_streamWidth &&
                                                 CVPixelBufferGetHeight(self->_lastEncodedBuffer) == self->_streamHeight))) {
                    cached = CVPixelBufferRetain(self->_lastEncodedBuffer);
                    quality = self->_qualityPreset;
                    shouldEncodeH264 = YES;
                }
            } else {
                self->_forceFullJpeg = YES;
                self->_awaitingAck = NO;
                zoomed = self->_zoomed;
                quality = self->_qualityPreset;
                rttMs = self->_emaRttMs;
                hasRtt = self->_hasRtt;
                expectedRevision = self->_viewRevision;
                if (self->_latestBuffer && !self->_encoding) {
                    self->_encoding = YES;
                    shouldKickLatest = YES;
                } else if (!self->_encoding) {
                    shouldEncodeJpeg = YES;
                    fallbackJpeg = self->_lastSentJpeg;
                }
            }
        }
        [self->_stateLock unlock];

        if (shouldEncodeH264 && cached) {
            [self encodeH264BufferOnEncodeQueue:cached quality:quality tag:YURI_VT_TAG_NORMAL];
            CVPixelBufferRelease(cached);
        } else if (shouldKickLatest) {
            [self encodeAndEmitLatest];
        } else if (shouldEncodeJpeg) {
            NSData *jpeg = nil;
            double usedQ = 0.85;
            if (self->_jpegRefValid && self->_jpegRefPixels && self->_jpegRefRevision == expectedRevision) {
                CIImage *img = [self makeCIImageFromJpegRefOnEncodeQueue];
                if (img) {
                    jpeg = [self encodeImage:img zoomed:zoomed quality:quality rttMs:rttMs hasRtt:hasRtt staticRefine:NO outQuality:&usedQ];
                }
            }
            if (!jpeg) jpeg = fallbackJpeg;
            if (jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_JPEG_BYTES) {
                BOOL sendNow = NO;
                NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
                [self->_stateLock lock];
                if (!self->_stopped && self->_streaming && !self->_useH264 && !self->_awaitingAck && expectedRevision == self->_viewRevision) {
                    self->_lastSentJpeg = jpeg;
                    self->_lastSentTime = now;
                    self->_awaitingAck = YES;
                    self->_forceFullJpeg = NO;
                    if (usedQ < 0.85 && self->_jpegRefValid) {
                        self->_jpegRefinePending = YES;
                    }
                    sendNow = YES;
                }
                [self->_stateLock unlock];
                if (sendNow) {
                    [self invokeFrameBytes:(const uint8_t *)jpeg.bytes len:jpeg.length];
                }
            }
        }
    });
}

- (void)setZoomed:(BOOL)zoomed {
    SCStream *stream = nil;
    SCStreamConfiguration *nextConfig = nil;
    [_stateLock lock];
    if (_stopped || _zoomed == zoomed) {
        [_stateLock unlock];
        return;
    }
    _zoomed = zoomed;
    _zoomQualityHint = 0.80;
    _awaitingAck = NO;
    _viewRevision += 1;
    _lastSentJpeg = nil;
    _forceFullJpeg = YES;
    _jpegRefinePending = NO;
    _staticRefinePending = NO;
    _hadRecoveryBlur = NO;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    [_stateLock unlock];

    dispatch_async(_encodeQueue, ^{
        self->_refineQpBackoff = 0;
        self->_staticRefineRetries = 0;
        [self cancelStaticRefineTimerOnEncodeQueue];
        [self freeJpegRefOnEncodeQueue];
    });

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            // If update fails transiently, subsequent frames still stream at previous config.
        }];
    }
}

- (void)ackWithRttMs:(double)rttMs {
    BOOL shouldKick = NO;
    BOOL scheduleJpegRefine = NO;
    [_stateLock lock];
    if (!_stopped) {
        if (isfinite(rttMs) && rttMs >= 0.0 && rttMs < 30000.0) {
            _emaRttMs = _hasRtt ? (_emaRttMs * 0.7 + rttMs * 0.3) : rttMs;
            _hasRtt = YES;
        }
        _awaitingAck = NO;
        if (_streaming && !_encoding && _latestBuffer != NULL) {
            _encoding = YES;
            shouldKick = YES;
        } else if (_streaming && !_useH264 && !_encoding && _jpegRefinePending) {
            scheduleJpegRefine = YES;
        }
    }
    [_stateLock unlock];
    if (shouldKick) {
        dispatch_async(_encodeQueue, ^{
            [self encodeAndEmitLatest];
        });
    } else if (scheduleJpegRefine) {
        dispatch_async(_encodeQueue, ^{
            [self armStaticRefineTimerWithDelay:YURI_RD_STATIC_REFINE_DELAY];
        });
    }
}

- (double)selectBaseJpegQualityForZoomed:(BOOL)zoomed rttMs:(double)rttMs hasRtt:(BOOL)hasRtt {
    if (zoomed) {
        return _zoomQualityHint;
    }
    if (!hasRtt) {
        return 0.72;
    }
    if (rttMs < 50.0) return 0.78;
    if (rttMs < 120.0) return 0.68;
    if (rttMs < 250.0) return 0.56;
    return 0.44;
}

- (CIImage *)makeCIImageFromJpegRefOnEncodeQueue {
    if (!_jpegRefValid || !_jpegRefPixels || _jpegRefW == 0 || _jpegRefH == 0) return nil;
    size_t rowBytes = _jpegRefW * 4;
    size_t totalBytes = rowBytes * _jpegRefH;
    NSData *snapshot = [NSData dataWithBytes:_jpegRefPixels length:totalBytes];
    CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)snapshot);
    if (!provider) return nil;
    CGImageRef cgImg = CGImageCreate(
        _jpegRefW,
        _jpegRefH,
        8,
        32,
        rowBytes,
        _srgbColorSpace,
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little,
        provider,
        NULL,
        false,
        kCGRenderingIntentDefault);
    CGDataProviderRelease(provider);
    if (!cgImg) return nil;
    CIImage *ciImg = [CIImage imageWithCGImage:cgImg];
    CGImageRelease(cgImg);
    return ciImg;
}

- (BOOL)hasPixelDiffInBuffer:(CVPixelBufferRef)buffer width:(size_t)w height:(size_t)h {
    if (!_jpegRefValid || !_jpegRefPixels || _jpegRefW != w || _jpegRefH != h) return YES;
    if (CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_32BGRA) return YES;
    CVPixelBufferLockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
    const uint8_t *srcBase = (const uint8_t *)CVPixelBufferGetBaseAddress(buffer);
    size_t srcStride = CVPixelBufferGetBytesPerRow(buffer);
    size_t rowBytes = w * 4;
    BOOL diff = NO;
    if (!srcBase || srcStride < rowBytes) {
        diff = YES;
    } else {
        for (size_t y = 0; y < h; y++) {
            if (memcmp(srcBase + y * srcStride, _jpegRefPixels + y * rowBytes, rowBytes) != 0) {
                diff = YES;
                break;
            }
        }
    }
    CVPixelBufferUnlockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
    return diff;
}

- (void)updateJpegRefFromBuffer:(CVPixelBufferRef)buffer
                          width:(size_t)w
                         height:(size_t)h
                       revision:(uint64_t)revision {
    if (w == 0 || h == 0 || CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_32BGRA) {
        _jpegRefValid = NO;
        return;
    }
    size_t rowBytes = w * 4;
    size_t totalBytes = rowBytes * h;
    if (!_jpegRefPixels || _jpegRefW != w || _jpegRefH != h || !_jpegRefValid || _jpegRefRevision != revision) {
        uint8_t *buf = (uint8_t *)realloc(_jpegRefPixels, totalBytes);
        if (!buf) {
            [self freeJpegRefOnEncodeQueue];
            return;
        }
        _jpegRefPixels = buf;
        _jpegRefW = w;
        _jpegRefH = h;
        _jpegRefRevision = revision;
    }
    CVPixelBufferLockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
    const uint8_t *srcBase = (const uint8_t *)CVPixelBufferGetBaseAddress(buffer);
    size_t srcStride = CVPixelBufferGetBytesPerRow(buffer);
    if (srcBase && srcStride >= rowBytes) {
        for (size_t y = 0; y < h; y++) {
            memcpy(_jpegRefPixels + y * rowBytes, srcBase + y * srcStride, rowBytes);
        }
        _jpegRefValid = YES;
    } else {
        _jpegRefValid = NO;
    }
    CVPixelBufferUnlockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
}

- (NSData *)encodeImage:(CIImage *)image
                 zoomed:(BOOL)zoomed
                quality:(uint8_t)quality
                  rttMs:(double)rttMs
                 hasRtt:(BOOL)hasRtt
           staticRefine:(BOOL)staticRefine
             outQuality:(double *)outQuality {
    @autoreleasepool {
        if (!image) return nil;

        double ladder[5];
        size_t ladderCount = 0;
        double maxQ = staticRefine ? 0.92 : 0.85;
        if (staticRefine) {
            ladder[0] = 0.90;
            ladder[1] = 0.82;
            ladder[2] = 0.72;
            ladder[3] = 0.58;
            ladder[4] = 0.44;
            ladderCount = 5;
        } else {
            double baseQ = [self selectBaseJpegQualityForZoomed:zoomed rttMs:rttMs hasRtt:hasRtt];
            if (quality == YURI_RD_QUALITY_SAVER) baseQ = fmin(baseQ, 0.42);
            if (quality == YURI_RD_QUALITY_HIGH) baseQ = fmax(baseQ, 0.82);
            if (zoomed) {
                ladder[0] = baseQ;
                ladder[1] = fmin(baseQ - 0.14, 0.65);
                ladder[2] = fmin(baseQ - 0.28, 0.48);
                ladder[3] = 0.34;
                ladder[4] = 0.24;
                ladderCount = 5;
            } else {
                ladder[0] = baseQ;
                ladder[1] = fmin(baseQ, 0.50);
                ladder[2] = 0.32;
                ladderCount = 3;
            }
        }

        double prevQ = -1.0;
        for (size_t i = 0; i < ladderCount; i++) {
            double q = fmax(0.20, fmin(maxQ, ladder[i]));
            if (prevQ > 0.0 && q >= prevQ - 0.01) continue;
            prevQ = q;
            NSDictionary *opts = @{
                (__bridge NSString *)kCGImageDestinationLossyCompressionQuality : @(q),
            };
            NSData *jpeg = [_ciContext JPEGRepresentationOfImage:image
                                                      colorSpace:_srgbColorSpace
                                                         options:opts];
            if (jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_JPEG_BYTES) {
                if (!staticRefine && zoomed) {
                    // Remember the winning quality so dense frames hit <=512 KiB on the first pass,
                    // while gently recovering quality when screen entropy drops.
                    if (jpeg.length < (size_t)(340 * 1024) && q < 0.80) {
                        _zoomQualityHint = fmin(0.80, q + 0.06);
                    } else {
                        _zoomQualityHint = q;
                    }
                }
                if (outQuality) *outQuality = q;
                return jpeg;
            }
        }
        return nil;
    }
}

- (BOOL)encodeH264BufferOnEncodeQueue:(CVPixelBufferRef)buffer quality:(uint8_t)quality tag:(uintptr_t)tag {
    size_t w = CVPixelBufferGetWidth(buffer);
    size_t h = CVPixelBufferGetHeight(buffer);
    if (w < 2 || h < 2) return NO;
    w &= ~(size_t)1;
    h &= ~(size_t)1;

    if (![self ensureVtSessionForWidth:w height:h quality:quality]) {
        return NO;
    }

    NSDictionary *frameProps = nil;
    if (_forceNextKeyframe) {
        _forceNextKeyframe = NO;
        frameProps = @{
            (__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES,
        };
    }

    int32_t fps = yuri_rd_fps_for_quality(quality);
    CMTime pts = CMTimeMake(_vtFrameIndex++, fps);
    CMTime duration = CMTimeMake(1, fps);
    VTEncodeInfoFlags flags = 0;
    OSStatus err = VTCompressionSessionEncodeFrame(
        _vtSession,
        buffer,
        pts,
        duration,
        (__bridge CFDictionaryRef)frameProps,
        (void *)tag,
        &flags);
    return err == noErr;
}

- (void)runStaticRefineOnEncodeQueue {
    @autoreleasepool {
        BOOL useH264 = NO;
        BOOL canH264Refine = NO;
        BOOL canJpegRefine = NO;
        BOOL zoomed = NO;
        uint8_t quality = YURI_RD_QUALITY_AUTO;
        double rttMs = 0.0;
        BOOL hasRtt = NO;
        uint64_t expectedRevision = 0;
        CVPixelBufferRef cached = NULL;

        [_stateLock lock];
        useH264 = _useH264;
        NSTimeInterval quiet = NSProcessInfo.processInfo.systemUptime - _lastTypingTime;
        if (_relayVideo && _lastTypingTime > 0 && quiet < 2.0 && !_needsVideoSync) {
            [_stateLock unlock];
            [self armStaticRefineTimerWithDelay:2.0 - quiet];
            return;
        }
        if (!_stopped && _streaming && !_encoding && _latestBuffer == NULL) {
            if (_useH264) {
                if (_staticRefinePending && !_videoPending && !_needsVideoSync && _lastEncodedBuffer != NULL &&
                    (_streamWidth == 0 || (CVPixelBufferGetWidth(_lastEncodedBuffer) == _streamWidth &&
                                           CVPixelBufferGetHeight(_lastEncodedBuffer) == _streamHeight))) {
                    cached = CVPixelBufferRetain(_lastEncodedBuffer);
                    quality = _qualityPreset;
                    _refineContentSeq = _contentSeq;
                    canH264Refine = YES;
                }
            } else {
                if (_jpegRefinePending && !_awaitingAck) {
                    zoomed = _zoomed;
                    quality = _qualityPreset;
                    rttMs = _emaRttMs;
                    hasRtt = _hasRtt;
                    expectedRevision = _viewRevision;
                    canJpegRefine = YES;
                }
            }
        }
        [_stateLock unlock];

        if (useH264) {
            if (!canH264Refine || !cached) {
                if (cached) CVPixelBufferRelease(cached);
                return;
            }
            size_t w = CVPixelBufferGetWidth(cached) & ~(size_t)1;
            size_t h = CVPixelBufferGetHeight(cached) & ~(size_t)1;
            if (w < 2 || h < 2) {
                CVPixelBufferRelease(cached);
                return;
            }

            int baseQP = (quality == YURI_RD_QUALITY_HIGH) ? 18 :
                         (quality == YURI_RD_QUALITY_SAVER) ? 24 : 20;
            size_t pixels = w * h;
            if (pixels > (size_t)3840 * 1600) baseQP += 4;
            else if (pixels > (size_t)1920 * 1080) baseQP += 2;
            if (_rateScale < 0.45) baseQP += 4;
            int targetQP = baseQP + (int)_refineQpBackoff;
            if (targetQP > 36) targetQP = 36;

            int32_t burstRate = [self staticRefineBitrateForWidth:w height:h quality:quality];
            // Recreate the low-latency VT session with a clean VBV bucket so the single crisp
            // static HD IDR neither drops nor overflows rate control for subsequent motion frames.
            BOOL readyVt = [self ensureVtSessionForWidth:w
                                                  height:h
                                                 quality:quality
                                         overrideBitrate:burstRate
                                                   maxQP:targetQP
                                           forceRecreate:YES];
            if (readyVt && _vtSession) {
                _forceNextKeyframe = NO;
                NSDictionary *frameProps = @{ (__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES };
                int32_t fps = yuri_rd_fps_for_quality(quality);
                CMTime pts = CMTimeMake(_vtFrameIndex++, fps);
                CMTime duration = CMTimeMake(1, fps);
                VTEncodeInfoFlags flags = 0;
                VTCompressionSessionEncodeFrame(
                    _vtSession,
                    cached,
                    pts,
                    duration,
                    (__bridge CFDictionaryRef)frameProps,
                    (void *)YURI_VT_TAG_STATIC_REFINE,
                    &flags);
                // Complete the single refine frame before restoring normal motion rate control.
                VTCompressionSessionCompleteFrames(_vtSession, kCMTimeInvalid);
                [self applyNormalVtRateOnEncodeQueueForWidth:w height:h quality:quality];
            }
            CVPixelBufferRelease(cached);
            return;
        }

        if (!canJpegRefine || !_jpegRefValid || !_jpegRefPixels || _jpegRefRevision != expectedRevision) {
            return;
        }
        CIImage *fullImg = [self makeCIImageFromJpegRefOnEncodeQueue];
        if (!fullImg) return;

        NSData *jpeg = [self encodeImage:fullImg zoomed:zoomed quality:quality rttMs:rttMs hasRtt:hasRtt staticRefine:YES outQuality:NULL];
        if (!jpeg || jpeg.length == 0 || jpeg.length > YURI_RD_MAX_JPEG_BYTES) return;

        BOOL shouldSend = NO;
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        [_stateLock lock];
        if (!_stopped && _streaming && !_useH264 && !_awaitingAck && _latestBuffer == NULL && expectedRevision == _viewRevision) {
            _lastSentJpeg = jpeg;
            _lastSentTime = now;
            _awaitingAck = YES;
            _jpegRefinePending = NO;
            shouldSend = YES;
        }
        [_stateLock unlock];

        if (shouldSend) {
            [self invokeFrameBytes:(const uint8_t *)jpeg.bytes len:jpeg.length];
        }
    }
}

- (void)encodeAndEmitLatest {
    @autoreleasepool {
        CVPixelBufferRef buffer = NULL;
        BOOL zoomed = NO;
        BOOL useH264 = NO;
        uint8_t quality = YURI_RD_QUALITY_AUTO;
        double rttMs = 0.0;
        BOOL hasRtt = NO;
        uint64_t expectedRevision = 0;
        BOOL forceFullJpeg = NO;

        [_stateLock lock];
        if (_stopped || !_streaming || (_useH264 ? _videoPending : _awaitingAck) || _latestBuffer == NULL) {
            _encoding = NO;
            [_stateLock unlock];
            return;
        }
        buffer = _latestBuffer;
        _latestBuffer = NULL; // Take ownership of retained pixel buffer
        zoomed = _zoomed;
        useH264 = _useH264;
        quality = _qualityPreset;
        rttMs = _emaRttMs;
        hasRtt = _hasRtt;
        expectedRevision = _latestBufferRevision;
        forceFullJpeg = _forceFullJpeg;
        [_stateLock unlock];

        if (useH264) {
            BOOL ok = [self encodeH264BufferOnEncodeQueue:buffer quality:quality tag:YURI_VT_TAG_NORMAL];
            if (ok) {
                _refineQpBackoff = 0;
                _staticRefineRetries = 0;
                [_stateLock lock];
                if (_lastEncodedBuffer) {
                    CVPixelBufferRelease(_lastEncodedBuffer);
                }
                _lastEncodedBuffer = CVPixelBufferRetain(buffer);
                _staticRefinePending = YES;
                BOOL shouldLoop = (!_stopped && _streaming && !_videoPending && _latestBuffer != NULL);
                if (!shouldLoop) _encoding = NO;
                [_stateLock unlock];
                CVPixelBufferRelease(buffer);
                if (shouldLoop) {
                    [self cancelStaticRefineTimerOnEncodeQueue];
                    dispatch_async(_encodeQueue, ^{
                        [self encodeAndEmitLatest];
                    });
                } else {
                    [self armStaticRefineTimerWithDelay:YURI_RD_STATIC_REFINE_DELAY];
                }
                return;
            }
            // Hardware H.264 failed — fall back cleanly to JPEG.
            [_stateLock lock];
            _useH264 = NO;
            _forceFullJpeg = YES;
            [_stateLock unlock];
            forceFullJpeg = YES;
            [self invokeReady];
        }

        size_t w = CVPixelBufferGetWidth(buffer);
        size_t h = CVPixelBufferGetHeight(buffer);
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];
        BOOL hasMatchingRef = (_jpegRefValid && _jpegRefPixels != NULL &&
                               _jpegRefW == w && _jpegRefH == h && _jpegRefRevision == expectedRevision);
        BOOL identicalSkip = (hasMatchingRef && !forceFullJpeg && ![self hasPixelDiffInBuffer:buffer width:w height:h]);
        NSData *jpeg = nil;
        double usedQ = 0.85;

        if (!identicalSkip) {
            CIImage *fullImg = [CIImage imageWithCVPixelBuffer:buffer];
            jpeg = [self encodeImage:fullImg zoomed:zoomed quality:quality rttMs:rttMs hasRtt:hasRtt staticRefine:NO outQuality:&usedQ];
        } else {
            [_stateLock lock];
            BOOL keepaliveDue = (now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS;
            NSData *cachedFull = _lastSentJpeg;
            [_stateLock unlock];
            if (keepaliveDue) {
                if (cachedFull) {
                    jpeg = cachedFull;
                } else {
                    CIImage *fullImg = [CIImage imageWithCVPixelBuffer:buffer];
                    jpeg = [self encodeImage:fullImg zoomed:zoomed quality:quality rttMs:rttMs hasRtt:hasRtt staticRefine:NO outQuality:&usedQ];
                }
                identicalSkip = NO;
            }
        }

        BOOL shouldSend = NO;
        BOOL shouldLoop = NO;

        [_stateLock lock];
        if (!identicalSkip && !_stopped && _streaming && !_awaitingAck && jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_JPEG_BYTES && expectedRevision == _viewRevision) {
            BOOL sameAsLast = (!forceFullJpeg && _lastSentJpeg != nil && [_lastSentJpeg isEqualToData:jpeg]);
            if (!sameAsLast || (now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS) {
                _lastSentJpeg = jpeg;
                _lastSentTime = now;
                _awaitingAck = YES;
                _forceFullJpeg = NO;
                shouldSend = YES;
            }
        }
        if (!shouldSend && !_stopped && _streaming && !_awaitingAck && _latestBuffer != NULL) {
            shouldLoop = YES;
        } else {
            _encoding = NO;
        }
        [_stateLock unlock];

        if (shouldSend) {
            [self updateJpegRefFromBuffer:buffer width:w height:h revision:expectedRevision];
            [_stateLock lock];
            _jpegRefinePending = (usedQ < 0.85 && _jpegRefValid);
            [_stateLock unlock];
            CVPixelBufferRelease(buffer);
            [self invokeFrameBytes:(const uint8_t *)jpeg.bytes len:jpeg.length];
        } else {
            CVPixelBufferRelease(buffer);
            if (shouldLoop) {
                dispatch_async(_encodeQueue, ^{
                    [self encodeAndEmitLatest];
                });
            }
        }
    }
}

- (void)maybeSendKeepalive {
    @autoreleasepool {
        NSData *cached = nil;
        BOOL jpegAckTimedOut = NO;
        BOOL forceVideoKey = NO;
        BOOL runVideoRefine = NO;
        BOOL sendVideoKeepalive = NO;
        CVPixelBufferRef keepaliveBuf = NULL;
        uint8_t quality = YURI_RD_QUALITY_AUTO;
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];

        [_stateLock lock];
        if (!_stopped && _streaming && _useH264 && !_encoding && _lastEncodedBuffer) {
            if (_needsVideoSync) {
                forceVideoKey = YES;
            } else if (!_videoPending && now - _lastVideoTime >= 4.0) {
                if (_staticRefinePending) {
                    runVideoRefine = YES;
                } else if (_streamWidth == 0 || (CVPixelBufferGetWidth(_lastEncodedBuffer) == _streamWidth &&
                                                 CVPixelBufferGetHeight(_lastEncodedBuffer) == _streamHeight)) {
                    keepaliveBuf = CVPixelBufferRetain(_lastEncodedBuffer);
                    quality = _qualityPreset;
                    sendVideoKeepalive = YES;
                }
            }
        }
        if (!_stopped && _streaming && !_useH264 && !_encoding) {
            if (_awaitingAck && (now - _lastSentTime) >= YURI_RD_JPEG_ACK_TIMEOUT) {
                jpegAckTimedOut = YES;
            } else if (!_awaitingAck && _lastSentJpeg != nil && (now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS) {
                cached = _lastSentJpeg;
                _lastSentTime = now;
                _awaitingAck = YES;
            }
        }
        [_stateLock unlock];

        if (forceVideoKey) {
            [self forceKeyframe];
        } else if (runVideoRefine) {
            [self runStaticRefineOnEncodeQueue];
        } else if (sendVideoKeepalive && keepaliveBuf) {
            [self encodeH264BufferOnEncodeQueue:keepaliveBuf quality:quality tag:YURI_VT_TAG_KEEPALIVE];
        }
        if (keepaliveBuf) {
            CVPixelBufferRelease(keepaliveBuf);
        }

        if (jpegAckTimedOut) {
            [self forceKeyframe];
            return;
        }
        if (cached) {
            [self invokeFrameBytes:(const uint8_t *)cached.bytes len:cached.length];
        }
    }
}

// ---- SCStreamOutput ----

- (void)stream:(__unused SCStream *)stream
didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
        ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen) return;
    if (!CMSampleBufferIsValid(sampleBuffer)) return;

    // Filter out idle / blank frames reported by ScreenCaptureKit (0% CPU on static screens).
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
        if (dict) {
            CFNumberRef statusNum = (CFNumberRef)CFDictionaryGetValue(dict, (__bridge const void *)SCStreamFrameInfoStatus);
            if (statusNum) {
                NSInteger status = 0;
                if (CFNumberGetValue(statusNum, kCFNumberNSIntegerType, &status)) {
                    if (status == SCFrameStatusBlank && !_displayBlank) {
                        dispatch_async(_inputQueue, ^{ [self wakeSleepingDisplay]; });
                    }
                    _displayBlank = status == SCFrameStatusBlank;
                    if (status != SCFrameStatusComplete) {
                        return;
                    }
                }
            }
        }
    }

    CVImageBufferRef imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!imageBuffer) return;

    BOOL shouldKick = NO;
    [_stateLock lock];
    if (!_stopped) {
        if (_latestBuffer) {
            CVPixelBufferRelease(_latestBuffer);
        }
        _latestBuffer = CVPixelBufferRetain(imageBuffer);
        _latestBufferRevision = _viewRevision;
        _contentSeq += 1;
        if (_streaming && (_useH264 ? !_videoPending : !_awaitingAck) && !_encoding) {
            _encoding = YES;
            shouldKick = YES;
        }
    }
    [_stateLock unlock];

    if (shouldKick) {
        dispatch_async(_encodeQueue, ^{
            [self encodeAndEmitLatest];
        });
    }
}

// ---- SCStreamDelegate ----

- (void)stream:(__unused SCStream *)stream didStopWithError:(__unused NSError *)error {
    const char *code = CGPreflightScreenCaptureAccess() ? "desktop_ended" : "permission_required";
    [self notifyEnded:code];
}

// ---- Quartz Input Injection ----

- (BOOL)canInjectInput {
    [_stateLock lock];
    BOOL stopped = _stopped;
    [_stateLock unlock];
    if (stopped) return NO;
    if (!AXIsProcessTrusted()) return NO;
    if (CGDisplayIsActive(_displayID)) return YES;
    // Never replay a click or keystroke against whatever becomes focused after wake.
    [self wakeSleepingDisplay];
    return NO;
}

- (void)postMouseType:(CGEventType)type button:(CGMouseButton)button clicks:(int64_t)clicks modifiers:(uint8_t)modifiers {
    CGEventRef ev = CGEventCreateMouseEvent(_eventSource, type, _cursorPoint, button);
    if (!ev) return;
    BOOL isDown = (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown);
    BOOL isDrag = (type == kCGEventLeftMouseDragged || type == kCGEventRightMouseDragged || type == kCGEventOtherMouseDragged);
    BOOL isUp = (type == kCGEventLeftMouseUp || type == kCGEventRightMouseUp || type == kCGEventOtherMouseUp);
    if (isDown) {
        _mouseEventNumber += 1;
    }
    int64_t buttonNumber = (button == kCGMouseButtonRight) ? 1 : (button == kCGMouseButtonCenter ? 2 : 0);
    CGEventSetIntegerValueField(ev, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
    CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clicks);
    CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, buttonNumber);
    if (isDown || isDrag || isUp) {
        CGEventSetIntegerValueField(ev, kCGMouseEventNumber, _mouseEventNumber);
        CGEventSetDoubleValueField(ev, kCGMouseEventPressure, (isDown || isDrag) ? 1.0 : 0.0);
    }
    CGEventSetFlags(ev, yuri_rd_modifier_flags(modifiers));
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

// Dual-role Space utilities can replace HID events with untagged events,
// which the privacy curtain must reject. Keep both edges on the session tap.
static CGEventTapLocation yuri_rd_key_tap(uint16_t keyCode) {
    return keyCode == 49 ? kCGSessionEventTap : kCGHIDEventTap;
}

- (void)releaseAllOnInputQueue {
    if (_leftHeld) {
        [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:1 modifiers:0];
        _leftHeld = NO;
    }
    if (_rightHeld) {
        [self postMouseType:kCGEventRightMouseUp button:kCGMouseButtonRight clicks:1 modifiers:0];
        _rightHeld = NO;
    }
    if (_middleHeld) {
        [self postMouseType:kCGEventOtherMouseUp button:kCGMouseButtonCenter clicks:1 modifiers:0];
        _middleHeld = NO;
    }
    if (_heldKeyCodes.count > 0) {
        NSArray<NSNumber *> *keys = [_heldKeyCodes allObjects];
        [_heldKeyCodes removeAllObjects];
        for (NSNumber *num in keys) {
            uint16_t kc = [num unsignedShortValue];
            CGEventRef up = CGEventCreateKeyboardEvent(_eventSource, (CGKeyCode)kc, false);
            if (up) {
                CGEventSetIntegerValueField(up, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
                CGEventSetFlags(up, 0);
                CGEventPost(yuri_rd_key_tap(kc), up);
                CFRelease(up);
            }
        }
    }
}

- (void)beginLeftClick:(uint8_t)modifiers {
    NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];
    double dist = hypot(_cursorPoint.x - _lastClickPoint.x, _cursorPoint.y - _lastClickPoint.y);
    _clickCount = dist <= 5.0 && now - _lastClickTime < [NSEvent doubleClickInterval]
        ? MIN(_clickCount + 1, 3) : 1;
    _lastClickTime = now;
    _lastClickPoint = _cursorPoint;
    [self postMouseType:kCGEventLeftMouseDown button:kCGMouseButtonLeft clicks:_clickCount modifiers:modifiers];
}

- (void)injectPointerAction:(uint32_t)action x:(double)x y:(double)y button:(uint8_t)button modifiers:(uint8_t)modifiers {
    if (!isfinite(x) || !isfinite(y) || x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) return;
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGDirectDisplayID targetDisplay = kCGNullDirectDisplay;
        [self->_stateLock lock];
        targetDisplay = self->_displayID;
        [self->_stateLock unlock];
        CGRect bounds = CGDisplayBounds(targetDisplay);
        double maxW = fmax(0.0, bounds.size.width - 1.0);
        double maxH = fmax(0.0, bounds.size.height - 1.0);
        self->_cursorPoint = CGPointMake(bounds.origin.x + x * maxW, bounds.origin.y + y * maxH);
        if (button != 0 || action == 4 || (self->_leftHeld &&
            hypot(self->_cursorPoint.x - self->_lastClickPoint.x, self->_cursorPoint.y - self->_lastClickPoint.y) > 5.0)) {
            self->_lastClickTime = 0;
        }

        switch (action) {
            case 0: { // move
                CGEventType moveType = kCGEventMouseMoved;
                CGMouseButton moveBtn = kCGMouseButtonLeft;
                if (self->_leftHeld) {
                    moveType = kCGEventLeftMouseDragged;
                    moveBtn = kCGMouseButtonLeft;
                } else if (self->_rightHeld) {
                    moveType = kCGEventRightMouseDragged;
                    moveBtn = kCGMouseButtonRight;
                } else if (self->_middleHeld) {
                    moveType = kCGEventOtherMouseDragged;
                    moveBtn = kCGMouseButtonCenter;
                }
                [self postMouseType:moveType button:moveBtn clicks:1 modifiers:modifiers];
                break;
            }
            case 1: { // down
                [self postMouseType:kCGEventMouseMoved button:kCGMouseButtonLeft clicks:1 modifiers:modifiers];
                usleep(4000);
                if (button == 1) {
                    [self postMouseType:kCGEventOtherMouseDown button:kCGMouseButtonCenter clicks:1 modifiers:modifiers];
                    self->_middleHeld = YES;
                } else if (button == 2) {
                    [self postMouseType:kCGEventRightMouseDown button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                    self->_rightHeld = YES;
                } else {
                    [self beginLeftClick:modifiers];
                    self->_leftHeld = YES;
                }
                break;
            }
            case 2: { // up
                if (button == 1) {
                    if (self->_middleHeld) {
                        [self postMouseType:kCGEventOtherMouseUp button:kCGMouseButtonCenter clicks:1 modifiers:modifiers];
                        self->_middleHeld = NO;
                    }
                } else if (button == 2) {
                    if (self->_rightHeld) {
                        [self postMouseType:kCGEventRightMouseUp button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                        self->_rightHeld = NO;
                    }
                } else {
                    if (self->_leftHeld) {
                        [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:self->_clickCount modifiers:modifiers];
                        self->_leftHeld = NO;
                    }
                }
                break;
            }
            case 3: { // click (with native double/triple-click tracking for left button)
                [self postMouseType:kCGEventMouseMoved button:kCGMouseButtonLeft clicks:1 modifiers:modifiers];
                usleep(6000);
                if (button == 1) {
                    [self postMouseType:kCGEventOtherMouseDown button:kCGMouseButtonCenter clicks:1 modifiers:modifiers];
                    usleep(30000);
                    [self postMouseType:kCGEventOtherMouseUp button:kCGMouseButtonCenter clicks:1 modifiers:modifiers];
                } else if (button == 2) {
                    [self postMouseType:kCGEventRightMouseDown button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                    usleep(30000);
                    [self postMouseType:kCGEventRightMouseUp button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                } else {
                    if (self->_leftHeld) {
                        [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:1 modifiers:0];
                        self->_leftHeld = NO;
                    }
                    [self beginLeftClick:modifiers];
                    usleep(30000);
                    [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:self->_clickCount modifiers:modifiers];
                }
                break;
            }
            case 4: // right
                if (self->_leftHeld) {
                    [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:1 modifiers:0];
                    self->_leftHeld = NO;
                }
                [self postMouseType:kCGEventMouseMoved button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                usleep(6000);
                [self postMouseType:kCGEventRightMouseDown button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                usleep(30000);
                [self postMouseType:kCGEventRightMouseUp button:kCGMouseButtonRight clicks:1 modifiers:modifiers];
                break;
            default:
                break;
        }
    });
}

- (void)injectScrollDx:(double)dx dy:(double)dy hasPos:(BOOL)hasPos x:(double)x y:(double)y modifiers:(uint8_t)modifiers {
    if (!isfinite(dx) || !isfinite(dy)) return;
    int32_t w1 = (int32_t)llround(fmax(-1000.0, fmin(1000.0, -dy)));
    int32_t w2 = (int32_t)llround(fmax(-1000.0, fmin(1000.0, -dx)));
    BOOL validPos = hasPos && isfinite(x) && isfinite(y) && x >= 0.0 && x <= 1.0 && y >= 0.0 && y <= 1.0;
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        if (validPos) {
            CGDirectDisplayID targetDisplay = kCGNullDirectDisplay;
            [self->_stateLock lock];
            targetDisplay = self->_displayID;
            [self->_stateLock unlock];
            CGRect bounds = CGDisplayBounds(targetDisplay);
            double maxW = fmax(0.0, bounds.size.width - 1.0);
            double maxH = fmax(0.0, bounds.size.height - 1.0);
            self->_cursorPoint = CGPointMake(bounds.origin.x + x * maxW, bounds.origin.y + y * maxH);
            [self postMouseType:kCGEventMouseMoved button:kCGMouseButtonLeft clicks:1 modifiers:modifiers];
        }
        CGEventRef ev = CGEventCreateScrollWheelEvent2(self->_eventSource, kCGScrollEventUnitPixel, 2, w1, w2, 0);
        if (ev) {
            CGEventSetIntegerValueField(ev, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
            CGEventSetFlags(ev, yuri_rd_modifier_flags(modifiers));
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
    });
}

static CGEventRef yuri_rd_keyboard_event(CGEventSourceRef source, BOOL down, uint16_t keyCode, uint8_t modifiers, BOOL repeat) {
    CGEventRef ev = CGEventCreateKeyboardEvent(source, (CGKeyCode)keyCode, down ? true : false);
    if (!ev) return NULL;
    CGEventSetIntegerValueField(ev, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
    // Zero is an explicit modifier snapshot, including after focus changes.
    CGEventSetFlags(ev, yuri_rd_modifier_flags(modifiers));
    if (repeat) {
        CGEventSetIntegerValueField(ev, kCGKeyboardEventAutorepeat, 1);
    }
    return ev;
}

- (void)injectKeyCode:(uint16_t)keyCode {
    [_stateLock lock];
    _lastTypingTime = NSProcessInfo.processInfo.systemUptime;
    [_stateLock unlock];
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGEventTapLocation tap = yuri_rd_key_tap(keyCode);
        CGEventRef down = yuri_rd_keyboard_event(self->_eventSource, YES, keyCode, 0, NO);
        if (down) {
            CGEventPost(tap, down);
            CFRelease(down);
        }
        CGEventRef up = yuri_rd_keyboard_event(self->_eventSource, NO, keyCode, 0, NO);
        if (up) {
            CGEventPost(tap, up);
            CFRelease(up);
        }
    });
}

- (void)injectKeyEventDown:(BOOL)down keyCode:(uint16_t)keyCode modifiers:(uint8_t)modifiers repeat:(BOOL)repeat {
    if (down) {
        [_stateLock lock];
        _lastTypingTime = NSProcessInfo.processInfo.systemUptime;
        [_stateLock unlock];
    }
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGEventRef ev = yuri_rd_keyboard_event(self->_eventSource, down, keyCode, modifiers, repeat);
        if (!ev) return;
        CGEventPost(yuri_rd_key_tap(keyCode), ev);
        CFRelease(ev);
        if (down) {
            [self->_heldKeyCodes addObject:@(keyCode)];
        } else {
            [self->_heldKeyCodes removeObject:@(keyCode)];
        }
    });
}

static uint64_t yuri_rd_caret(CGRect screen) {
    if (CGRectIsEmpty(screen)) return 0;
    AXUIElementRef system = AXUIElementCreateSystemWide();
    AXUIElementSetMessagingTimeout(system, 0.06f);
    CFTypeRef focus = NULL, selection = NULL, bounds = NULL;
    CFRange range;
    CGRect rect;
    uint64_t point = 0;
    if (AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute, &focus) == kAXErrorSuccess &&
        focus != NULL && CFGetTypeID(focus) == AXUIElementGetTypeID()) {
        AXUIElementRef element = (AXUIElementRef)focus;
        AXUIElementSetMessagingTimeout(element, 0.06f);
        if (AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute, &selection) == kAXErrorSuccess &&
            selection != NULL && CFGetTypeID(selection) == AXValueGetTypeID() &&
            AXValueGetValue((AXValueRef)selection, kAXValueCFRangeType, &range) && range.length == 0 &&
            AXUIElementCopyParameterizedAttributeValue(element, kAXBoundsForRangeParameterizedAttribute, selection, &bounds) == kAXErrorSuccess &&
            bounds != NULL && CFGetTypeID(bounds) == AXValueGetTypeID() &&
            AXValueGetValue((AXValueRef)bounds, kAXValueCGRectType, &rect) && rect.size.height > 0) {
            CGFloat x = (CGRectGetMinX(rect) - screen.origin.x) / screen.size.width;
            CGFloat y = (CGRectGetMaxY(rect) - screen.origin.y) / screen.size.height;
            CGFloat height = rect.size.height / screen.size.height;
            if (x >= 0.0 && x <= 1.0 && y >= 0.0 && y <= 1.0 && height <= 1.0) {
                point = ((uint64_t)(uint16_t)llround(height * 65535.0) << 32)
                      | ((uint64_t)(uint16_t)llround(x * 65535.0) << 16)
                      | (uint64_t)(uint16_t)llround(y * 65535.0);
            }
        }
    }
    if (bounds) CFRelease(bounds);
    if (selection) CFRelease(selection);
    if (focus) CFRelease(focus);
    CFRelease(system);
    return point;
}

// AX calls may block on the foreground app. Never wait for them on the
// keyboard, capture, or encode queues, and never read document text.
- (void)sampleCaret {
    double now = CACurrentMediaTime();
    if (now < _nextCaretSample || atomic_exchange(&_samplingCaret, true)) return;
    _nextCaretSample = now + 0.12;
    [_stateLock lock];
    BOOL stopped = _stopped;
    CGDirectDisplayID display = _displayID;
    [_stateLock unlock];
    if (stopped) {
        atomic_store(&_samplingCaret, false);
        return;
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        atomic_store(&self->_hostCaret, yuri_rd_caret(CGDisplayBounds(display)));
        atomic_store(&self->_samplingCaret, false);
    });
}

- (void)injectUnicodeText:(const uint16_t *)utf16 len:(size_t)len {
    if (!utf16 || len == 0 || len > 1024) return;
    [_stateLock lock];
    _lastTypingTime = NSProcessInfo.processInfo.systemUptime;
    [_stateLock unlock];
    NSData *copy = [NSData dataWithBytes:utf16 length:len * sizeof(uint16_t)];
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        const UniChar *chars = (const UniChar *)copy.bytes;
        UniCharCount count = (UniCharCount)(copy.length / sizeof(uint16_t));
        CGEventRef down = yuri_rd_keyboard_event(self->_eventSource, YES, 0, 0, NO);
        if (down) {
            CGEventKeyboardSetUnicodeString(down, count, chars);
            CGEventPost(kCGSessionEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = yuri_rd_keyboard_event(self->_eventSource, NO, 0, 0, NO);
        if (up) {
            CGEventKeyboardSetUnicodeString(up, count, chars);
            CGEventPost(kCGSessionEventTap, up);
            CFRelease(up);
        }
    });
}

- (void)injectRelease {
    dispatch_async(_inputQueue, ^{
        [self releaseAllOnInputQueue];
    });
}

#ifndef YURI_RD_SCREEN_IS_LOCKED
static BOOL yuri_rd_screen_is_locked(void) {
    NSDictionary *state = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return [state[@"CGSSessionScreenIsLocked"] boolValue];
}
#define YURI_RD_SCREEN_IS_LOCKED() yuri_rd_screen_is_locked()
#endif

#ifndef YURI_RD_LOCK_SCREEN_IMMEDIATE
static void yuri_rd_lock_screen_immediate(CGEventSourceRef eventSource) {
    static void *login;
    static void (*lockNow)(void);
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        login = dlopen("/System/Library/PrivateFrameworks/login.framework/login", RTLD_LAZY | RTLD_LOCAL);
        if (login) lockNow = dlsym(login, "SACLockScreenImmediate");
    });
    if (lockNow) {
        lockNow();
    } else {
        // Use the system Control-Command-Q shortcut on systems without the login symbol.
        for (int down = 1; down >= 0; down--) {
            CGEventRef key = CGEventCreateKeyboardEvent(eventSource, 12, down != 0);
            if (!key) continue;
            CGEventSetFlags(key, kCGEventFlagMaskControl | kCGEventFlagMaskCommand);
            CGEventPost(kCGHIDEventTap, key);
            CFRelease(key);
        }
    }
}
#define YURI_RD_LOCK_SCREEN_IMMEDIATE(src) yuri_rd_lock_screen_immediate(src)
#endif

- (void)lockOnDisconnect {
    if (YURI_RD_SCREEN_IS_LOCKED()) return;
    YURI_RD_LOCK_SCREEN_IMMEDIATE(_eventSource);
    // Keep the curtain up while loginwindow switches to the lock screen.
    for (int i = 0; i < 30; i++) {
        if (YURI_RD_SCREEN_IS_LOCKED()) return;
        usleep(20000);
    }
    NSLog(@"Yuri: could not confirm screen lock after remote desktop disconnect");
}

- (void)stop {
    SCStream *stream = nil;
    dispatch_source_t timer = nil;
    id<YuriCGVirtualDisplay> vdisp = nil;
    YuriRdCurtainController *curtain = nil;
    BOOL lockHost = NO;

    [_stateLock lock];
    _stopped = YES;
    _endedNotified = YES;
    lockHost = _streaming && _lockOnDisconnect;
    _streaming = NO;
    _lastSentJpeg = nil;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    if (_lastEncodedBuffer) {
        CVPixelBufferRelease(_lastEncodedBuffer);
        _lastEncodedBuffer = NULL;
    }
    stream = _stream;
    _stream = nil;
    timer = _keepaliveTimer;
    _keepaliveTimer = nil;
    vdisp = _virtualDisplay;
    _virtualDisplay = nil;
    _virtualDisplayActive = NO;
    curtain = _curtainController;
    _curtainController = nil;
    _curtainWindowID = kCGNullWindowID;
    [_stateLock unlock];

    [_callbackLock lock];
    _readyCb = NULL;
    _frameCb = NULL;
    _videoCb = NULL;
    _endedCb = NULL;
    _userData = NULL;
    [_callbackLock unlock];

    // Stop local exit tap and release any held keys/buttons before optionally locking the screen
    // while the privacy curtain is still up so the desktop is never exposed briefly.
    [self stopLocalExitEventTap];
    dispatch_sync(_inputQueue, ^{
        [self releaseAllOnInputQueue];
    });
    if (lockHost) {
        [self lockOnDisconnect];
    }
    if (curtain) {
        yuri_rd_run_on_main_sync(^{
            [curtain closeCurtain];
        });
        curtain = nil;
    }

    if (timer) {
        dispatch_source_cancel(timer);
    }
    if (stream) {
        dispatch_semaphore_t stopSem = dispatch_semaphore_create(0);
        [stream stopCaptureWithCompletionHandler:^(__unused NSError *err) {
            dispatch_semaphore_signal(stopSem);
        }];
        dispatch_semaphore_wait(stopSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(500 * NSEC_PER_MSEC)));
        stream = nil;
    }
    dispatch_sync(_encodeQueue, ^{
        [self cancelStaticRefineTimerOnEncodeQueue];
        [self freeJpegRefOnEncodeQueue];
        [self teardownVtSessionOnEncodeQueue];
    });

    // Restore physical displays (re-enable / unmirror + original dual-monitor origins) BEFORE releasing virtual display.
    [self restorePhysicalDisplays];

    // Destroy virtual display cleanly after stream & encoder have stopped.
    @autoreleasepool {
        (void)vdisp;
        vdisp = nil;
    }
    dispatch_sync(_virtualDisplayQueue, ^{});
    [self releaseDisplayAssertions];
}

@end

// ---- Hardware H.264 / JPEG Native Video Surface (AVSampleBufferDisplayLayer + NSImage Fallback) ----

@interface YuriRdSurfaceView : NSView {
    AVSampleBufferDisplayLayer *_displayLayer;
    NSImageView *_jpegView;
    CMVideoFormatDescriptionRef _formatDesc;
    NSData *_cachedSps;
    NSData *_cachedPps;
    BOOL _hasReceivedKeyframe;
    BOOL _active;
    int64_t _ptsIndex;
    NSLock *_decodeLock;
}
- (void)pushH264AnnexB:(NSData *)annexB width:(uint32_t)width height:(uint32_t)height isKeyframe:(BOOL)isKeyframe;
- (void)pushJpegData:(NSData *)jpegData;
- (void)flushSurface;
- (void)setSurfaceActive:(BOOL)active;
@end

static BOOL yuri_rd_is_start_code(const uint8_t *buf, size_t len, size_t pos, size_t *code_len) {
    if (pos + 4 <= len && buf[pos] == 0x00 && buf[pos + 1] == 0x00 && buf[pos + 2] == 0x00 && buf[pos + 3] == 0x01) {
        *code_len = 4;
        return YES;
    }
    if (pos + 3 <= len && buf[pos] == 0x00 && buf[pos + 1] == 0x00 && buf[pos + 2] == 0x01) {
        *code_len = 3;
        return YES;
    }
    return NO;
}

@implementation YuriRdSurfaceView

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    _active = YES;
    _decodeLock = [[NSLock alloc] init];

    self.wantsLayer = YES;
    self.layer.backgroundColor = [NSColor blackColor].CGColor;

    _displayLayer = [[AVSampleBufferDisplayLayer alloc] init];
    _displayLayer.videoGravity = AVLayerVideoGravityResizeAspect;
    _displayLayer.frame = self.bounds;
    _displayLayer.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
    [self.layer addSublayer:_displayLayer];

    _jpegView = [[NSImageView alloc] initWithFrame:self.bounds];
    _jpegView.imageScaling = NSImageScaleProportionallyUpOrDown;
    _jpegView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    _jpegView.hidden = YES;
    [self addSubview:_jpegView];

    return self;
}

- (void)dealloc {
    if (_formatDesc) {
        CFRelease(_formatDesc);
        _formatDesc = NULL;
    }
}

- (void)layout {
    [super layout];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _displayLayer.frame = self.bounds;
    [CATransaction commit];
    _jpegView.frame = self.bounds;
}

- (NSView *)hitTest:(__unused NSPoint)point {
    // Pass all pointer/wheel events through to NSH's layout view handlers.
    return nil;
}

- (BOOL)isAccessibilityElement {
    return NO;
}

- (void)enqueueSampleBufferOnMain:(CMSampleBufferRef)sampleBuffer {
    CFRetain(sampleBuffer);
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self->_active) {
            CFRelease(sampleBuffer);
            return;
        }
        if (!self->_jpegView.hidden) {
            self->_jpegView.hidden = YES;
            self->_jpegView.image = nil;
        }
        if (self->_displayLayer.hidden) {
            self->_displayLayer.hidden = NO;
        }
        if (@available(macOS 14.0, *)) {
            AVSampleBufferVideoRenderer *renderer = self->_displayLayer.sampleBufferRenderer;
            if (renderer.status == AVQueuedSampleBufferRenderingStatusFailed) {
                [renderer flush];
            }
            [renderer enqueueSampleBuffer:sampleBuffer];
        } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            if (self->_displayLayer.status == AVQueuedSampleBufferRenderingStatusFailed) {
                [self->_displayLayer flush];
            }
            [self->_displayLayer enqueueSampleBuffer:sampleBuffer];
#pragma clang diagnostic pop
        }
        CFRelease(sampleBuffer);
    });
}

- (void)pushH264AnnexB:(NSData *)annexB width:(uint32_t)width height:(uint32_t)height isKeyframe:(BOOL)isKeyframe {
    (void)width;
    (void)height;
    const uint8_t *bytes = (const uint8_t *)annexB.bytes;
    size_t len = annexB.length;
    if (!bytes || len < 4) return;

    [_decodeLock lock];
    if (!_active) {
        [_decodeLock unlock];
        return;
    }

    NSData *newSps = nil;
    NSData *newPps = nil;
    NSMutableData *avccPayload = [NSMutableData dataWithCapacity:len + 16];

    size_t pos = 0;
    while (pos < len) {
        size_t scLen = 0;
        if (!yuri_rd_is_start_code(bytes, len, pos, &scLen)) {
            pos++;
            continue;
        }
        size_t nalStart = pos + scLen;
        size_t nalEnd = nalStart;
        while (nalEnd < len) {
            size_t nextSc = 0;
            if (yuri_rd_is_start_code(bytes, len, nalEnd, &nextSc)) {
                break;
            }
            nalEnd++;
        }
        size_t nalLen = nalEnd - nalStart;
        if (nalLen > 0) {
            uint8_t nalType = bytes[nalStart] & 0x1F;
            if (nalType == 7) {
                newSps = [NSData dataWithBytes:(bytes + nalStart) length:nalLen];
            } else if (nalType == 8) {
                newPps = [NSData dataWithBytes:(bytes + nalStart) length:nalLen];
            } else if (nalType != 9 && nalType != 6) {
                uint32_t beLen = CFSwapInt32HostToBig((uint32_t)nalLen);
                [avccPayload appendBytes:&beLen length:4];
                [avccPayload appendBytes:(bytes + nalStart) length:nalLen];
            }
        }
        pos = nalEnd;
    }

    if (newSps && newPps) {
        BOOL changed = !_formatDesc ||
                       !_cachedSps || ![_cachedSps isEqualToData:newSps] ||
                       !_cachedPps || ![_cachedPps isEqualToData:newPps];
        if (changed) {
            const uint8_t *paramSets[2] = {
                (const uint8_t *)newSps.bytes,
                (const uint8_t *)newPps.bytes,
            };
            size_t paramLens[2] = { newSps.length, newPps.length };
            CMVideoFormatDescriptionRef nextDesc = NULL;
            if (CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    kCFAllocatorDefault, 2, paramSets, paramLens, 4, &nextDesc) == noErr && nextDesc) {
                if (_formatDesc) CFRelease(_formatDesc);
                _formatDesc = nextDesc;
                _cachedSps = newSps;
                _cachedPps = newPps;
            }
        }
    }

    if (!_formatDesc || avccPayload.length == 0) {
        [_decodeLock unlock];
        return;
    }
    if (isKeyframe) {
        _hasReceivedKeyframe = YES;
    }
    if (!_hasReceivedKeyframe) {
        [_decodeLock unlock];
        return;
    }

    CMBlockBufferRef blockBuf = NULL;
    OSStatus bbErr = CMBlockBufferCreateWithMemoryBlock(
        kCFAllocatorDefault,
        NULL,
        avccPayload.length,
        kCFAllocatorDefault,
        NULL,
        0,
        avccPayload.length,
        0,
        &blockBuf);
    if (bbErr != kCMBlockBufferNoErr || !blockBuf) {
        [_decodeLock unlock];
        return;
    }
    bbErr = CMBlockBufferReplaceDataBytes(avccPayload.bytes, blockBuf, 0, avccPayload.length);
    if (bbErr != kCMBlockBufferNoErr) {
        CFRelease(blockBuf);
        [_decodeLock unlock];
        return;
    }

    CMSampleTimingInfo timing;
    timing.duration = CMTimeMake(1, 60);
    timing.presentationTimeStamp = CMTimeMake(_ptsIndex++, 60);
    timing.decodeTimeStamp = kCMTimeInvalid;
    size_t sampleSize = avccPayload.length;

    CMSampleBufferRef sampleBuf = NULL;
    OSStatus sbErr = CMSampleBufferCreateReady(
        kCFAllocatorDefault,
        blockBuf,
        _formatDesc,
        1,
        1,
        &timing,
        1,
        &sampleSize,
        &sampleBuf);
    CFRelease(blockBuf);
    [_decodeLock unlock];

    if (sbErr != noErr || !sampleBuf) {
        return;
    }

    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuf, true);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        CFMutableDictionaryRef dict = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
        if (dict) {
            CFDictionarySetValue(dict, kCMSampleAttachmentKey_DisplayImmediately, kCFBooleanTrue);
        }
    }

    [self enqueueSampleBufferOnMain:sampleBuf];
    CFRelease(sampleBuf);
}

- (void)pushJpegData:(NSData *)jpegData {
    if (!jpegData || jpegData.length == 0) return;
    NSImage *image = [[NSImage alloc] initWithData:jpegData];
    if (!image) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self->_active) return;
        self->_displayLayer.hidden = YES;
        self->_jpegView.hidden = NO;
        self->_jpegView.image = image;
    });
}

- (void)flushSurface {
    [_decodeLock lock];
    _hasReceivedKeyframe = NO;
    [_decodeLock unlock];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (@available(macOS 14.0, *)) {
            [self->_displayLayer.sampleBufferRenderer flushWithRemovalOfDisplayedImage:YES completionHandler:nil];
        } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            [self->_displayLayer flushAndRemoveImage];
#pragma clang diagnostic pop
        }
        self->_jpegView.image = nil;
    });
}

- (void)setSurfaceActive:(BOOL)active {
    [_decodeLock lock];
    _active = active;
    if (!active) {
        _hasReceivedKeyframe = NO;
    }
    [_decodeLock unlock];
    if (!active) {
        [self flushSurface];
    }
}

@end

// ---- C-ABI Exports for Rust ----

void *yuri_rd_session_start(
    uint8_t zoomed,
    uint8_t use_virtual_display,
    uint8_t prefer_h264,
    uint8_t cursor_mode,
    uint8_t quality_preset,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h,
    YuriRdReadyCb ready_cb,
    YuriRdFrameCb frame_cb,
    YuriRdVideoCb video_cb,
    YuriRdEndedCb ended_cb,
    void *user_data
) {
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = [[YuriRemoteDesktopSession alloc]
                initWithZoomed:(zoomed != 0)
            virtualDisplayMode:use_virtual_display
                    preferH264:(prefer_h264 != 0)
                    cursorMode:cursor_mode
                 qualityPreset:quality_preset
                      logicalW:logical_w
                      logicalH:logical_h
                         hiDPI:(hi_dpi != 0)
                     maxPixelW:max_pixel_w
                     maxPixelH:max_pixel_h
                       readyCb:ready_cb
                       frameCb:frame_cb
                       videoCb:video_cb
                       endedCb:ended_cb
                      userData:user_data];
            if (!session) return NULL;
            [session start];
            return (__bridge_retained void *)session;
        }
        if (ended_cb) {
            ended_cb(user_data, "unsupported");
        }
        return NULL;
    }
}

void yuri_rd_session_begin_streaming(void *handle, uint8_t use_h264) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session beginStreamingWithH264:(use_h264 != 0)];
        }
    }
}

void yuri_rd_session_configure_v2(
    void *handle,
    uint8_t prefer_h264,
    uint8_t cursor_mode,
    uint8_t quality_preset,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h
) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session configureV2PreferH264:(prefer_h264 != 0)
                                cursorMode:cursor_mode
                             qualityPreset:quality_preset
                                  logicalW:logical_w
                                  logicalH:logical_h
                                     hiDPI:(hi_dpi != 0)
                                 maxPixelW:max_pixel_w
                                 maxPixelH:max_pixel_h];
        }
    }
}

void yuri_rd_session_resize(
    void *handle,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h
) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session resizeLogicalW:logical_w logicalH:logical_h hiDPI:(hi_dpi != 0) maxPixelW:max_pixel_w maxPixelH:max_pixel_h];
        }
    }
}

void yuri_rd_session_set_cursor_mode(void *handle, uint8_t cursor_mode) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setCursorMode:cursor_mode];
        }
    }
}

void yuri_rd_session_set_quality(void *handle, uint8_t quality_preset, uint32_t max_pixel_w, uint32_t max_pixel_h) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setQualityPreset:quality_preset maxPixelW:max_pixel_w maxPixelH:max_pixel_h];
        }
    }
}

void yuri_rd_session_set_video_pending(void *handle, uint8_t pending, double delay) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setVideoPending:(pending != 0) delay:delay];
        }
    }
}

void yuri_rd_session_set_relay_video(void *handle, uint8_t relay) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setRelayVideo:(relay != 0)];
        }
    }
}

void yuri_rd_session_set_lock_on_disconnect(void *handle, uint8_t enabled) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setLockOnDisconnect:(enabled != 0)];
        }
    }
}

void yuri_rd_session_force_keyframe(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session forceKeyframe];
        }
    }
}

void yuri_rd_session_set_zoomed(void *handle, uint8_t zoomed) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session setZoomed:(zoomed != 0)];
        }
    }
}

void yuri_rd_session_ack(void *handle, double rtt_ms) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session ackWithRttMs:rtt_ms];
        }
    }
}

void yuri_rd_session_inject_pointer(void *handle, uint32_t action, double x, double y, uint8_t button, uint8_t modifiers) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectPointerAction:action x:x y:y button:button modifiers:modifiers];
        }
    }
}

void yuri_rd_session_inject_scroll(void *handle, double dx, double dy, uint8_t has_pos, double x, double y, uint8_t modifiers) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectScrollDx:dx dy:dy hasPos:(has_pos != 0) x:x y:y modifiers:modifiers];
        }
    }
}

void yuri_rd_session_inject_key(void *handle, uint16_t key_code) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectKeyCode:key_code];
        }
    }
}

void yuri_rd_session_inject_key_event(void *handle, uint8_t down, uint16_t key_code, uint8_t modifiers, uint8_t repeat) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectKeyEventDown:(down != 0) keyCode:key_code modifiers:modifiers repeat:(repeat != 0)];
        }
    }
}

void yuri_rd_session_inject_text(void *handle, const uint16_t *utf16, size_t len) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectUnicodeText:utf16 len:len];
        }
    }
}

void yuri_rd_session_inject_release(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectRelease];
        }
    }
}

void yuri_rd_session_stop(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge_transfer YuriRemoteDesktopSession *)handle;
            [session stop];
        }
    }
}

// ---- C-ABI Exports for Hardware Video Surface ----

void *yuri_rd_surface_create(void) {
    @autoreleasepool {
        YuriRdSurfaceView *view = [[YuriRdSurfaceView alloc] initWithFrame:NSZeroRect];
        return (__bridge_retained void *)view;
    }
}

void yuri_rd_surface_push_h264(
    void *view_ptr,
    const uint8_t *annex_b,
    size_t len,
    uint32_t width,
    uint32_t height,
    uint8_t is_keyframe
) {
    if (!view_ptr || !annex_b || len == 0) return;
    @autoreleasepool {
        YuriRdSurfaceView *view = (__bridge YuriRdSurfaceView *)view_ptr;
        NSData *copy = [NSData dataWithBytes:annex_b length:len];
        [view pushH264AnnexB:copy width:width height:height isKeyframe:(is_keyframe != 0)];
    }
}

void yuri_rd_surface_push_jpeg(void *view_ptr, const uint8_t *bytes, size_t len) {
    if (!view_ptr || !bytes || len == 0) return;
    @autoreleasepool {
        YuriRdSurfaceView *view = (__bridge YuriRdSurfaceView *)view_ptr;
        NSData *copy = [NSData dataWithBytes:bytes length:len];
        [view pushJpegData:copy];
    }
}

void yuri_rd_surface_flush(void *view_ptr) {
    if (!view_ptr) return;
    @autoreleasepool {
        YuriRdSurfaceView *view = (__bridge YuriRdSurfaceView *)view_ptr;
        [view flushSurface];
    }
}

void yuri_rd_surface_set_active(void *view_ptr, uint8_t active) {
    if (!view_ptr) return;
    @autoreleasepool {
        YuriRdSurfaceView *view = (__bridge YuriRdSurfaceView *)view_ptr;
        [view setSurfaceActive:(active != 0)];
    }
}
