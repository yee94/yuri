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
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

static const size_t YURI_RD_MAX_JPEG_BYTES = 512 * 1024;
static const size_t YURI_RD_MAX_VIDEO_FRAME_BYTES = 1024 * 1024;
static const size_t YURI_RD_MAX_CLIPBOARD_BYTES = 65536;
static const NSTimeInterval YURI_RD_KEEPALIVE_SECONDS = 8.0;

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

// ---- Minimal Cozy Cartoon SVG Privacy Screensaver (Excluded from ScreenCaptureKit) ----

static NSString *yuri_rd_curtain_base_svg(void) {
    return
        @"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"340\" height=\"220\" viewBox=\"0 0 340 220\" fill=\"none\">"
        // Soft warm ambient cushion behind the desk scene (no grid, no radar rings)
        "<ellipse cx=\"168\" cy=\"126\" rx=\"118\" ry=\"72\" fill=\"#F5E6D3\" fill-opacity=\"0.045\"/>"

        // Simple rounded desk horizon line
        "<path d=\"M48 186 H292\" stroke=\"#3A3D45\" stroke-width=\"2.5\" stroke-linecap=\"round\"/>"
        "<path d=\"M298 186 H308\" stroke=\"#3A3D45\" stroke-width=\"2.5\" stroke-linecap=\"round\" stroke-opacity=\"0.55\"/>"

        // Little warm ceramic coffee mug on the left
        "<rect x=\"64\" y=\"158\" width=\"24\" height=\"26\" rx=\"6\" fill=\"#262830\" stroke=\"#E8E2D9\" stroke-width=\"2.2\"/>"
        "<path d=\"M88 164 H93 C96.5 164 98.5 166.2 98.5 169.5 C98.5 172.8 96.5 175 93 175 H88\" stroke=\"#E8E2D9\" stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"
        "<path d=\"M70 166 H82\" stroke=\"#E8B87D\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-opacity=\"0.65\"/>"

        // Minimalist rounded cartoon monitor
        "<rect x=\"108\" y=\"78\" width=\"136\" height=\"92\" rx=\"18\" fill=\"#23262E\" stroke=\"#ECE7DF\" stroke-width=\"2.5\"/>"
        "<rect x=\"118\" y=\"88\" width=\"116\" height=\"68\" rx=\"11\" fill=\"#181A20\"/>"
        // Friendly sleeping/relaxed cartoon face inside screen
        "<path d=\"M149 121 Q156 113 163 121\" stroke=\"#ECE7DF\" stroke-width=\"2.6\" stroke-linecap=\"round\"/>"
        "<path d=\"M189 121 Q196 113 203 121\" stroke=\"#ECE7DF\" stroke-width=\"2.6\" stroke-linecap=\"round\"/>"
        "<path d=\"M171 129 Q176 134 181 129\" stroke=\"#ECE7DF\" stroke-width=\"2.3\" stroke-linecap=\"round\"/>"
        // Soft coral rosy cheeks
        "<ellipse cx=\"145\" cy=\"129\" rx=\"5.5\" ry=\"3.2\" fill=\"#F29E8E\" fill-opacity=\"0.55\"/>"
        "<ellipse cx=\"207\" cy=\"129\" rx=\"5.5\" ry=\"3.2\" fill=\"#F29E8E\" fill-opacity=\"0.55\"/>"
        // Tiny warm status dot on chin bezel
        "<circle cx=\"176\" cy=\"163\" r=\"2.2\" fill=\"#7DD3A8\"/>"
        // Cute stubby monitor stand
        "<path d=\"M164 170 L160 185 H192 L188 170\" fill=\"#23262E\" stroke=\"#ECE7DF\" stroke-width=\"2.4\" stroke-linejoin=\"round\"/>"
        "<path d=\"M150 185 H202\" stroke=\"#ECE7DF\" stroke-width=\"2.6\" stroke-linecap=\"round\"/>"

        // Cute curled-up napping cartoon cat resting peacefully on top of the monitor
        "<path d=\"M144 78 C144 59 156 50 174 50 C191 50 202 58 206 72 C207 75 206 78 202 78 Z\" fill=\"#F4EFE6\" stroke=\"#ECE7DF\" stroke-width=\"2.2\" stroke-linejoin=\"round\"/>"
        // Cat ears
        "<path d=\"M150 56 L147 42 L160 51 Z\" fill=\"#F4EFE6\" stroke=\"#ECE7DF\" stroke-width=\"2.2\" stroke-linejoin=\"round\"/>"
        "<path d=\"M164 51 L172 41 L177 52 Z\" fill=\"#F4EFE6\" stroke=\"#ECE7DF\" stroke-width=\"2.2\" stroke-linejoin=\"round\"/>"
        "<path d=\"M151 53 L150 47 L156 51 Z\" fill=\"#F29E8E\" fill-opacity=\"0.65\"/>"
        "<path d=\"M168 50 L172 46 L174 51 Z\" fill=\"#F29E8E\" fill-opacity=\"0.65\"/>"
        // Sleeping cat face (closed eyes + tiny pink nose)
        "<path d=\"M154 63 Q157 66 160 63\" stroke=\"#23262E\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"
        "<path d=\"M166 63 Q169 66 172 63\" stroke=\"#23262E\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"
        "<circle cx=\"163\" cy=\"67\" r=\"1.3\" fill=\"#E88C7D\"/>"
        // Cute curled tail draping lightly over the top-right edge
        "<path d=\"M205 74 C216 74 221 82 216 90\" stroke=\"#F4EFE6\" stroke-width=\"4.5\" stroke-linecap=\"round\"/>"
        "</svg>";
}

static NSString *yuri_rd_curtain_steam_svg(void) {
    return
        @"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"340\" height=\"220\" viewBox=\"0 0 340 220\" fill=\"none\">"
        "<path d=\"M72 151 C69 145 75 141 72 135\" stroke=\"#E8E2D9\" stroke-opacity=\"0.55\" stroke-width=\"2\" stroke-linecap=\"round\"/>"
        "<path d=\"M80 149 C77 143 83 139 80 132\" stroke=\"#E8E2D9\" stroke-opacity=\"0.40\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"
        "</svg>";
}

static NSString *yuri_rd_curtain_buddy_svg(void) {
    return
        @"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"340\" height=\"220\" viewBox=\"0 0 340 220\" fill=\"none\">"
        // Soft dotted trail connecting the monitor to the floating little remote card/paper plane
        "<circle cx=\"252\" cy=\"104\" r=\"2.2\" fill=\"#E8B87D\" fill-opacity=\"0.55\"/>"
        "<circle cx=\"261\" cy=\"97\" r=\"2.4\" fill=\"#E8B87D\" fill-opacity=\"0.72\"/>"
        // Playful floating mini cartoon remote window + tiny pointer
        "<g transform=\"rotate(6 286 84)\">"
        "<rect x=\"264\" y=\"66\" width=\"46\" height=\"36\" rx=\"9\" fill=\"#2A2E38\" stroke=\"#ECE7DF\" stroke-width=\"2.2\"/>"
        "<circle cx=\"273\" cy=\"74\" r=\"1.8\" fill=\"#F29E8E\"/>"
        "<circle cx=\"279\" cy=\"74\" r=\"1.8\" fill=\"#E8B87D\"/>"
        "<circle cx=\"285\" cy=\"74\" r=\"1.8\" fill=\"#7DD3A8\"/>"
        "<rect x=\"272\" y=\"81\" width=\"18\" height=\"3.2\" rx=\"1.6\" fill=\"#ECE7DF\" fill-opacity=\"0.55\"/>"
        "<rect x=\"272\" y=\"88\" width=\"12\" height=\"3.2\" rx=\"1.6\" fill=\"#7DD3A8\" fill-opacity=\"0.70\"/>"
        "<path d=\"M295 82 L295 96 L298.8 92.6 L302 97.6 L304 96.4 L300.8 91.4 L305.2 91 Z\" fill=\"#F4EFE6\" stroke=\"#181A20\" stroke-width=\"1.1\" stroke-linejoin=\"round\"/>"
        "</g>"
        "</svg>";
}

static NSString *yuri_rd_curtain_sparkles_svg(void) {
    return
        @"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"340\" height=\"220\" viewBox=\"0 0 340 220\" fill=\"none\">"
        // Cute soft sleep 'z' above the napping cat + gentle cartoon stars
        "<path d=\"M186 35 H193 L186 43 H193\" stroke=\"#E8B87D\" stroke-opacity=\"0.78\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"
        "<path d=\"M198 25 H203 L198 31 H203\" stroke=\"#E8B87D\" stroke-opacity=\"0.50\" stroke-width=\"1.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"
        "<path d=\"M92 64 q0 4.5-4.5 4.5 q4.5 0 4.5 4.5 q0-4.5 4.5-4.5 q-4.5 0-4.5-4.5 z\" fill=\"#E8B87D\" fill-opacity=\"0.75\"/>"
        "<path d=\"M258 144 q0 3.8-3.8 3.8 q3.8 0 3.8 3.8 q0-3.8 3.8-3.8 q-3.8 0-3.8-3.8 z\" fill=\"#7DD3A8\" fill-opacity=\"0.70\"/>"
        "<circle cx=\"80\" cy=\"92\" r=\"2.1\" fill=\"#F29E8E\" fill-opacity=\"0.55\"/>"
        "</svg>";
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
    NSImageView *_baseView;
    NSImageView *_steamView;
    NSImageView *_buddyView;
    NSImageView *_sparklesView;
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

- (NSImageView *)makeSvgLayer:(NSString *)svg {
    NSData *data = [svg dataUsingEncoding:NSUTF8StringEncoding];
    NSImage *img = [[NSImage alloc] initWithData:data];
    NSImageView *iv = [[NSImageView alloc] initWithFrame:NSZeroRect];
    iv.wantsLayer = YES;
    iv.image = img;
    iv.imageScaling = NSImageScaleProportionallyUpOrDown;
    return iv;
}

- (void)attachGentleAnimations {
    if ([[NSWorkspace sharedWorkspace] accessibilityDisplayShouldReduceMotion]) {
        return;
    }

    // 1. Floating remote mini-window gently bobs up & down
    if (_buddyView.layer) {
        [_buddyView.layer removeAllAnimations];
        CABasicAnimation *bob = [CABasicAnimation animationWithKeyPath:@"transform.translation.y"];
        bob.fromValue = @(-4.5);
        bob.toValue = @(4.5);
        bob.duration = 2.6;
        bob.autoreverses = YES;
        bob.repeatCount = HUGE_VALF;
        bob.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
        [_buddyView.layer addAnimation:bob forKey:@"yuriRdBuddyBob"];
    }

    // 2. Coffee steam drifts gently upward & breathes in opacity
    if (_steamView.layer) {
        [_steamView.layer removeAllAnimations];
        CABasicAnimation *rise = [CABasicAnimation animationWithKeyPath:@"transform.translation.y"];
        rise.fromValue = @(0.0);
        rise.toValue = @(7.0);
        rise.duration = 2.8;
        rise.autoreverses = YES;
        rise.repeatCount = HUGE_VALF;
        rise.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];

        CABasicAnimation *fade = [CABasicAnimation animationWithKeyPath:@"opacity"];
        fade.fromValue = @(0.32);
        fade.toValue = @(0.92);
        fade.duration = 2.8;
        fade.autoreverses = YES;
        fade.repeatCount = HUGE_VALF;
        fade.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];

        [_steamView.layer addAnimation:rise forKey:@"yuriRdSteamRise"];
        [_steamView.layer addAnimation:fade forKey:@"yuriRdSteamFade"];
    }

    // 3. Sleep 'z' & warm cartoon sparkles twinkle and float softly
    if (_sparklesView.layer) {
        [_sparklesView.layer removeAllAnimations];
        CABasicAnimation *drift = [CABasicAnimation animationWithKeyPath:@"transform.translation.y"];
        drift.fromValue = @(-2.0);
        drift.toValue = @(4.0);
        drift.duration = 3.2;
        drift.autoreverses = YES;
        drift.repeatCount = HUGE_VALF;
        drift.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];

        CABasicAnimation *twinkle = [CABasicAnimation animationWithKeyPath:@"opacity"];
        twinkle.fromValue = @(0.42);
        twinkle.toValue = @(1.0);
        twinkle.duration = 2.2;
        twinkle.autoreverses = YES;
        twinkle.repeatCount = HUGE_VALF;
        twinkle.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];

        [_sparklesView.layer addAnimation:drift forKey:@"yuriRdSparkleDrift"];
        [_sparklesView.layer addAnimation:twinkle forKey:@"yuriRdSparkleTwinkle"];
    }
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

    // Layered animated cartoon SVG stage
    _stageView = [[NSView alloc] initWithFrame:NSZeroRect];
    _stageView.wantsLayer = YES;
    [_rootView addSubview:_stageView];

    _baseView = [self makeSvgLayer:yuri_rd_curtain_base_svg()];
    _steamView = [self makeSvgLayer:yuri_rd_curtain_steam_svg()];
    _buddyView = [self makeSvgLayer:yuri_rd_curtain_buddy_svg()];
    _sparklesView = [self makeSvgLayer:yuri_rd_curtain_sparkles_svg()];
    [_stageView addSubview:_baseView];
    [_stageView addSubview:_steamView];
    [_stageView addSubview:_buddyView];
    [_stageView addSubview:_sparklesView];

    // Warm, restrained typography
    _titleLabel = [NSTextField labelWithString:_zh ? @"正在远程使用这台电脑" : @"Remote control is active"];
    _titleLabel.font = [NSFont systemFontOfSize:20.0 weight:NSFontWeightMedium];
    _titleLabel.textColor = [NSColor colorWithSRGBRed:0.953 green:0.945 blue:0.925 alpha:1.0];
    _titleLabel.alignment = NSTextAlignmentCenter;
    [_rootView addSubview:_titleLabel];

    _subtitleLabel = [NSTextField labelWithString:_zh
        ? @"所有窗口已收纳到虚拟桌面，远端看不到此画面"
        : @"All windows are on the virtual desktop; this screen is hidden remotely"];
    _subtitleLabel.font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightRegular];
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.553 green:0.569 blue:0.604 alpha:1.0];
    _subtitleLabel.alignment = NSTextAlignmentCenter;
    _subtitleLabel.maximumNumberOfLines = 2;
    _subtitleLabel.lineBreakMode = NSLineBreakByWordWrapping;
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
    _shortcutLabel = [NSTextField labelWithString:_zh
        ? @"连按两次 Esc 或 ⌃⌥Esc 也可退出"
        : @"Press Esc twice or ⌃⌥Esc to disconnect"];
    _shortcutLabel.font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular];
    _shortcutLabel.textColor = [NSColor colorWithSRGBRed:0.39 green:0.40 blue:0.44 alpha:1.0];
    _shortcutLabel.alignment = NSTextAlignmentCenter;
    [_rootView addSubview:_shortcutLabel];

    [self layoutForLogicalSize:_logicalSize];
    [self attachGentleAnimations];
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

    CGFloat heroMaxW = fmin(340.0, w - 64.0);
    CGFloat heroMaxH = fmin(220.0, h * 0.36);
    CGFloat heroScale = fmin(heroMaxW / 340.0, heroMaxH / 220.0);
    if (heroScale < 0.6) heroScale = 0.6;
    CGFloat heroW = floor(340.0 * heroScale);
    CGFloat heroH = floor(220.0 * heroScale);

    CGFloat titleH = 26.0;
    CGFloat subtitleMaxW = fmin(460.0, w - 64.0);
    CGFloat subtitleH = 22.0;

    [_exitLabel sizeToFit];
    CGFloat exitContentW = 15.0 + 8.0 + ceil(_exitLabel.frame.size.width);
    CGFloat exitW = fmax(168.0, exitContentW + 44.0);
    CGFloat exitH = 40.0;
    CGFloat shortcutH = 18.0;

    CGFloat gap1 = 14.0; // illustration -> title
    CGFloat gap2 = 8.0;  // title -> subtitle
    CGFloat gap3 = 26.0; // subtitle -> button
    CGFloat gap4 = 12.0; // button -> shortcut

    CGFloat totalH = heroH + gap1 + titleH + gap2 + subtitleH + gap3 + exitH + gap4 + shortcutH;
    CGFloat topY = floor((h + totalH) * 0.5) + 8.0;
    if (topY > h - 24.0) topY = h - 24.0;

    CGFloat y = topY;

    // 1. Animated cartoon illustration stage
    y -= heroH;
    _stageView.frame = NSMakeRect(floor((w - heroW) * 0.5), y, heroW, heroH);
    NSRect stageBounds = NSMakeRect(0, 0, heroW, heroH);
    _baseView.frame = stageBounds;
    _steamView.frame = stageBounds;
    _buddyView.frame = stageBounds;
    _sparklesView.frame = stageBounds;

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
    [self attachGentleAnimations];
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

- (void)showPromptHint {
    if (_escArmed) return;
    _subtitleLabel.stringValue = _zh
        ? @"点击下方按钮或连按两次 Esc 即可收回控制权"
        : @"Click Disconnect below or press Esc twice to regain control";
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.80 green:0.79 blue:0.76 alpha:1.0];
}

- (void)showEscArmedHint {
    _escArmed = YES;
    _subtitleLabel.stringValue = _zh
        ? @"再按一次 Esc 立即退出远程控制"
        : @"Press Esc once more to disconnect immediately";
    _subtitleLabel.textColor = [NSColor colorWithSRGBRed:0.961 green:0.725 blue:0.443 alpha:1.0];
}

- (void)closeCurtain {
    if (_window) {
        [_buddyView.layer removeAllAnimations];
        [_steamView.layer removeAllAnimations];
        [_sparklesView.layer removeAllAnimations];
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

uint8_t *yuri_rd_clipboard_get(size_t *out_len) {
    if (out_len) *out_len = 0;
    @autoreleasepool {
        __block NSString *str = nil;
        if ([NSThread isMainThread]) {
            str = [[NSPasteboard generalPasteboard] stringForType:NSPasteboardTypeString];
        } else {
            dispatch_sync(dispatch_get_main_queue(), ^{
                str = [[NSPasteboard generalPasteboard] stringForType:NSPasteboardTypeString];
            });
        }
        if (!str || str.length == 0) return NULL;
        NSData *utf8 = [str dataUsingEncoding:NSUTF8StringEncoding];
        if (!utf8 || utf8.length == 0) return NULL;
        size_t len = utf8.length > YURI_RD_MAX_CLIPBOARD_BYTES ? YURI_RD_MAX_CLIPBOARD_BYTES : utf8.length;
        uint8_t *copy = (uint8_t *)malloc(len);
        if (!copy) return NULL;
        memcpy(copy, utf8.bytes, len);
        if (out_len) *out_len = len;
        return copy;
    }
}

void yuri_rd_clipboard_set(const uint8_t *utf8, size_t len) {
    if (!utf8 || len > YURI_RD_MAX_CLIPBOARD_BYTES) return;
    @autoreleasepool {
        NSString *str = [[NSString alloc] initWithBytes:utf8 length:len encoding:NSUTF8StringEncoding];
        if (!str) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:str forType:NSPasteboardTypeString];
        });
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

    NSLock *_stateLock;
    NSLock *_callbackLock;
    BOOL _stopped;
    BOOL _endedNotified;
    BOOL _streaming;
    BOOL _useH264;
    BOOL _preferH264;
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

    // Bounded single-frame cache for exact duplicate skip & silent-screen keepalive (v1 JPEG).
    NSData *_lastSentJpeg;
    NSTimeInterval _lastSentTime;
    double _emaRttMs;
    BOOL _hasRtt;
    double _zoomQualityHint;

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
- (void)handleEncodedSampleBuffer:(CMSampleBufferRef)sampleBuffer;

@end

static void yuri_rd_vt_output_cb(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
) {
    (void)sourceFrameRefCon;
    if (!outputCallbackRefCon) return;
    if (@available(macOS 12.3, *)) {
        YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)outputCallbackRefCon;
        if (status != noErr || !sampleBuffer || (infoFlags & kVTEncodeInfo_FrameDropped)) {
            [session handleEncodedSampleBuffer:NULL];
            return;
        }
        [session handleEncodedSampleBuffer:sampleBuffer];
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
    if (_vtSession) {
        VTCompressionSessionInvalidate(_vtSession);
        CFRelease(_vtSession);
        _vtSession = NULL;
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
            if (combo || (_lastLocalEscTime > 0.0 && (now - _lastLocalEscTime) <= 1.5)) {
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
    usleep(250000);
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
            CGConfigureDisplayMirrorOfDisplay(cfg, vid, kCGNullDirectDisplay);
            CGConfigureDisplayOrigin(cfg, vid, 0, 0);
            for (uint32_t i = 0; i < savedCount; i++) {
                CGConfigureDisplayMirrorOfDisplay(cfg, saved[i].displayID, vid);
            }
            if (CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess) {
                didMirror = YES;
            }
        }
        if (didMirror) {
            usleep(280000);
            [self activatePublishedVirtualModeOnDisplay:vid logicalW:effLogicalW logicalH:effLogicalH hiDPI:effectiveHiDPI];
        }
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

- (BOOL)ensureVtSessionForWidth:(size_t)width height:(size_t)height quality:(uint8_t)quality {
    if (_vtSession && _vtWidth == width && _vtHeight == height) {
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
    int32_t bitrate = yuri_rd_bitrate_for_quality(quality, width, height);
    int32_t gop = fps;
    double gopDuration = 1.0;
    int32_t maxDelay = 1;

    VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel,
        lowLatency ? kVTProfileLevel_H264_High_AutoLevel : kVTProfileLevel_H264_Main_AutoLevel);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef)@(fps));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef)@(gop));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFTypeRef)@(gopDuration));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(bitrate));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFTypeRef)@(maxDelay));
    NSArray *limits = @[@(bitrate / 8), @(1.0)];
    VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFTypeRef)limits);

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

- (void)handleEncodedSampleBuffer:(CMSampleBufferRef)sampleBuffer {
    @autoreleasepool {
        if (!sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) {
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
        NSMutableData *packet = [NSMutableData dataWithCapacity:16 + totalLen + 128];
        uint8_t header[16] = {0};
        [packet appendBytes:header length:16];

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
        }
        vdisp = _virtualDisplayActive;
        [_stateLock unlock];
        if (stopped) return;
        if (recovered) {
            dispatch_async(_encodeQueue, ^{
                if (@available(macOS 13.0, *)) {
                    if (self->_vtSession) VTSessionSetProperty(self->_vtSession, kVTCompressionPropertyKey_MinAllowedFrameQP, (__bridge CFTypeRef)@0);
                }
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
        if (![self createVirtualDisplayWithLogicalW:lw logicalH:lh hiDPI:hiDPI]) {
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
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    [_stateLock unlock];

    dispatch_async(_encodeQueue, ^{
        [self teardownVtSessionOnEncodeQueue];
    });

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            [self invokeReady];
            [self forceKeyframe];
        }];
    }
}

- (void)forceKeyframe {
    dispatch_async(_encodeQueue, ^{
        self->_forceNextKeyframe = YES;
        CVPixelBufferRef cached = NULL;
        BOOL shouldEncode = NO;
        uint8_t quality = YURI_RD_QUALITY_AUTO;
        [_stateLock lock];
        if (!self->_stopped && self->_streaming && self->_useH264 && !self->_latestBuffer &&
            self->_lastEncodedBuffer && CVPixelBufferGetWidth(self->_lastEncodedBuffer) == self->_streamWidth &&
            CVPixelBufferGetHeight(self->_lastEncodedBuffer) == self->_streamHeight) {
            cached = CVPixelBufferRetain(self->_lastEncodedBuffer);
            quality = self->_qualityPreset;
            shouldEncode = YES;
        }
        [_stateLock unlock];
        if (shouldEncode && cached) {
            [self encodeH264BufferOnEncodeQueue:cached quality:quality];
            CVPixelBufferRelease(cached);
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
    _viewRevision += 1;
    _lastSentJpeg = nil;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    stream = _stream;
    if (stream) {
        nextConfig = [self makeCurrentConfiguration];
    }
    [_stateLock unlock];

    if (stream && nextConfig) {
        [stream updateConfiguration:nextConfig completionHandler:^(__unused NSError *err) {
            // If update fails transiently, subsequent frames still stream at previous config.
        }];
    }
}

- (void)ackWithRttMs:(double)rttMs {
    BOOL shouldKick = NO;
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
        }
    }
    [_stateLock unlock];
    if (shouldKick) {
        dispatch_async(_encodeQueue, ^{
            [self encodeAndEmitLatest];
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

- (NSData *)encodePixelBuffer:(CVPixelBufferRef)pixelBuffer zoomed:(BOOL)zoomed rttMs:(double)rttMs hasRtt:(BOOL)hasRtt {
    @autoreleasepool {
        CIImage *image = [CIImage imageWithCVPixelBuffer:pixelBuffer];
        if (!image) return nil;

        double baseQ = [self selectBaseJpegQualityForZoomed:zoomed rttMs:rttMs hasRtt:hasRtt];
        double ladder[5];
        size_t ladderCount = 0;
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

        double prevQ = -1.0;
        for (size_t i = 0; i < ladderCount; i++) {
            double q = fmax(0.20, fmin(0.85, ladder[i]));
            if (prevQ > 0.0 && q >= prevQ - 0.01) continue;
            prevQ = q;
            NSDictionary *opts = @{
                (__bridge NSString *)kCGImageDestinationLossyCompressionQuality : @(q),
            };
            NSData *jpeg = [_ciContext JPEGRepresentationOfImage:image
                                                      colorSpace:_srgbColorSpace
                                                         options:opts];
            if (jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_JPEG_BYTES) {
                if (zoomed) {
                    // Remember the winning quality so dense frames hit <=512 KiB on the first pass,
                    // while gently recovering quality when screen entropy drops.
                    if (jpeg.length < (size_t)(340 * 1024) && q < 0.80) {
                        _zoomQualityHint = fmin(0.80, q + 0.06);
                    } else {
                        _zoomQualityHint = q;
                    }
                }
                return jpeg;
            }
        }
        return nil;
    }
}

- (BOOL)encodeH264BufferOnEncodeQueue:(CVPixelBufferRef)buffer quality:(uint8_t)quality {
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

    CMTime pts = CMTimeMake(_vtFrameIndex++, 60);
    CMTime duration = CMTimeMake(1, yuri_rd_fps_for_quality(quality));
    VTEncodeInfoFlags flags = 0;
    OSStatus err = VTCompressionSessionEncodeFrame(
        _vtSession,
        buffer,
        pts,
        duration,
        (__bridge CFDictionaryRef)frameProps,
        NULL,
        &flags);
    return err == noErr;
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

        [_stateLock lock];
        if (_stopped || !_streaming || (!_useH264 && _awaitingAck) || _latestBuffer == NULL) {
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
        [_stateLock unlock];

        if (useH264) {
            BOOL ok = [self encodeH264BufferOnEncodeQueue:buffer quality:quality];
            if (ok) {
                [_stateLock lock];
                if (_lastEncodedBuffer) {
                    CVPixelBufferRelease(_lastEncodedBuffer);
                }
                _lastEncodedBuffer = CVPixelBufferRetain(buffer);
                BOOL shouldLoop = (!_stopped && _streaming && _latestBuffer != NULL);
                if (!shouldLoop) _encoding = NO;
                [_stateLock unlock];
                CVPixelBufferRelease(buffer);
                if (shouldLoop) {
                    dispatch_async(_encodeQueue, ^{
                        [self encodeAndEmitLatest];
                    });
                }
                return;
            }
            // Hardware H.264 failed — fall back cleanly to JPEG.
            [_stateLock lock];
            _useH264 = NO;
            [_stateLock unlock];
            [self invokeReady];
        }

        NSData *jpeg = [self encodePixelBuffer:buffer zoomed:zoomed rttMs:rttMs hasRtt:hasRtt];
        CVPixelBufferRelease(buffer);

        BOOL shouldSend = NO;
        BOOL shouldLoop = NO;
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];

        [_stateLock lock];
        if (!_stopped && _streaming && !_awaitingAck && jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_JPEG_BYTES && expectedRevision == _viewRevision) {
            BOOL sameAsLast = (_lastSentJpeg != nil && [_lastSentJpeg isEqualToData:jpeg]);
            if (!sameAsLast || (now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS) {
                _lastSentJpeg = jpeg;
                _lastSentTime = now;
                _awaitingAck = YES;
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
            [self invokeFrameBytes:(const uint8_t *)jpeg.bytes len:jpeg.length];
        } else if (shouldLoop) {
            dispatch_async(_encodeQueue, ^{
                [self encodeAndEmitLatest];
            });
        }
    }
}

- (void)maybeSendKeepalive {
    @autoreleasepool {
        NSData *cached = nil;
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];

        [_stateLock lock];
        BOOL refreshVideo = !_stopped && _streaming && _useH264 && !_encoding && _lastEncodedBuffer &&
            (_needsVideoSync || now - _lastVideoTime >= 4.0);
        if (!_stopped && _streaming && !_useH264 && !_awaitingAck && !_encoding && _lastSentJpeg != nil) {
            if ((now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS) {
                cached = _lastSentJpeg;
                _lastSentTime = now;
                _awaitingAck = YES;
            }
        }
        [_stateLock unlock];

        if (refreshVideo) [self forceKeyframe];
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
        if (_streaming && (_useH264 || !_awaitingAck) && !_encoding) {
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
            CGEventRef up = CGEventCreateKeyboardEvent(_eventSource, (CGKeyCode)[num unsignedShortValue], false);
            if (up) {
                CGEventSetIntegerValueField(up, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
                CGEventPost(kCGHIDEventTap, up);
                CFRelease(up);
            }
        }
    }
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
                    [self postMouseType:kCGEventLeftMouseDown button:kCGMouseButtonLeft clicks:1 modifiers:modifiers];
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
                        [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:1 modifiers:modifiers];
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
                    NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];
                    double dist = hypot(self->_cursorPoint.x - self->_lastClickPoint.x,
                                        self->_cursorPoint.y - self->_lastClickPoint.y);
                    if (dist <= 5.0 && (now - self->_lastClickTime) < [NSEvent doubleClickInterval]) {
                        self->_clickCount = self->_clickCount < 3 ? (self->_clickCount + 1) : 3;
                    } else {
                        self->_clickCount = 1;
                    }
                    self->_lastClickTime = now;
                    self->_lastClickPoint = self->_cursorPoint;
                    [self postMouseType:kCGEventLeftMouseDown button:kCGMouseButtonLeft clicks:self->_clickCount modifiers:modifiers];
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
            if (modifiers != 0) {
                CGEventSetFlags(ev, yuri_rd_modifier_flags(modifiers));
            }
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
    });
}

- (void)injectKeyCode:(uint16_t)keyCode {
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGEventRef down = CGEventCreateKeyboardEvent(self->_eventSource, (CGKeyCode)keyCode, true);
        if (down) {
            CGEventSetIntegerValueField(down, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(self->_eventSource, (CGKeyCode)keyCode, false);
        if (up) {
            CGEventSetIntegerValueField(up, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
    });
}

- (void)injectKeyEventDown:(BOOL)down keyCode:(uint16_t)keyCode modifiers:(uint8_t)modifiers repeat:(BOOL)repeat {
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGEventRef ev = CGEventCreateKeyboardEvent(self->_eventSource, (CGKeyCode)keyCode, down ? true : false);
        if (!ev) return;
        CGEventSetIntegerValueField(ev, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
        if (modifiers != 0) {
            CGEventSetFlags(ev, yuri_rd_modifier_flags(modifiers));
        }
        if (repeat) {
            CGEventSetIntegerValueField(ev, kCGKeyboardEventAutorepeat, 1);
        }
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
        if (down) {
            [self->_heldKeyCodes addObject:@(keyCode)];
        } else {
            [self->_heldKeyCodes removeObject:@(keyCode)];
        }
    });
}

- (void)injectUnicodeText:(const uint16_t *)utf16 len:(size_t)len {
    if (!utf16 || len == 0 || len > 1024) return;
    NSData *copy = [NSData dataWithBytes:utf16 length:len * sizeof(uint16_t)];
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        const UniChar *chars = (const UniChar *)copy.bytes;
        UniCharCount count = (UniCharCount)(copy.length / sizeof(uint16_t));
        CGEventRef down = CGEventCreateKeyboardEvent(self->_eventSource, 0, true);
        if (down) {
            CGEventSetIntegerValueField(down, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
            CGEventKeyboardSetUnicodeString(down, count, chars);
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(self->_eventSource, 0, false);
        if (up) {
            CGEventSetIntegerValueField(up, kCGEventSourceUserData, YURI_RD_INJECTED_EVENT_TAG);
            CGEventKeyboardSetUnicodeString(up, count, chars);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
    });
}

- (void)injectRelease {
    dispatch_async(_inputQueue, ^{
        [self releaseAllOnInputQueue];
    });
}

- (void)stop {
    SCStream *stream = nil;
    dispatch_source_t timer = nil;
    id<YuriCGVirtualDisplay> vdisp = nil;
    YuriRdCurtainController *curtain = nil;

    [_stateLock lock];
    _stopped = YES;
    _endedNotified = YES;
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

    // Stop local exit tap & dismiss local privacy curtain immediately so host user gets their screen back fast.
    [self stopLocalExitEventTap];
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
        [self teardownVtSessionOnEncodeQueue];
    });
    dispatch_sync(_inputQueue, ^{
        [self releaseAllOnInputQueue];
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
