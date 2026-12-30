#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <assert.h>

static int lockCalls = 0;
static int lockPolls = 0;
static BOOL screenLocked = NO;
static BOOL curtainClosed = NO;
static BOOL curtainClosedAtLock = NO;
static BOOL curtainClosedAtFinalPoll = NO;

static BOOL probeScreenIsLocked(void) {
    lockPolls++;
    if (lockCalls > 0 && lockPolls >= 3) {
        screenLocked = YES;
        curtainClosedAtFinalPoll = curtainClosed;
    }
    return screenLocked;
}

static void probeLockImmediate(CGEventSourceRef source) {
    (void)source;
    lockCalls++;
    curtainClosedAtLock = curtainClosed;
}

@interface MockCurtain : NSObject
- (void)closeCurtain;
@end
@implementation MockCurtain
- (void)closeCurtain {
    curtainClosed = YES;
}
@end

#define YURI_RD_SCREEN_IS_LOCKED() probeScreenIsLocked()
#define YURI_RD_LOCK_SCREEN_IMMEDIATE(src) probeLockImmediate(src)
#import "../../desktop/native/macos_remote_desktop.m"
#undef YURI_RD_LOCK_SCREEN_IMMEDIATE
#undef YURI_RD_SCREEN_IS_LOCKED

static void resetProbe(void) {
    lockCalls = 0;
    lockPolls = 0;
    screenLocked = NO;
    curtainClosed = NO;
    curtainClosedAtLock = NO;
    curtainClosedAtFinalPoll = NO;
}

static YuriRemoteDesktopSession *makeSession(void) {
    return [[YuriRemoteDesktopSession alloc] initWithZoomed:NO
                                         virtualDisplayMode:0
                                                 preferH264:YES
                                                 cursorMode:0
                                              qualityPreset:YURI_RD_QUALITY_AUTO
                                                   logicalW:1440
                                                   logicalH:900
                                                      hiDPI:NO
                                                  maxPixelW:2560
                                                  maxPixelH:1440
                                                    readyCb:NULL
                                                    frameCb:NULL
                                                    videoCb:NULL
                                                    endedCb:NULL
                                                   userData:NULL];
}

int main(void) {
    @autoreleasepool {
        // 1) Active streaming session with lockOnDisconnect=YES locks while curtain is still up.
        resetProbe();
        YuriRemoteDesktopSession *s1 = makeSession();
        [s1 setLockOnDisconnect:YES];
        s1->_streaming = YES;
        s1->_curtainController = (YuriRdCurtainController *)[[MockCurtain alloc] init];
        [s1 stop];
        assert(lockCalls == 1);
        assert(!curtainClosedAtLock);
        assert(!curtainClosedAtFinalPoll);
        assert(screenLocked);
        assert(curtainClosed);

        // 2) Active streaming session with lockOnDisconnect=NO does not lock.
        resetProbe();
        YuriRemoteDesktopSession *s2 = makeSession();
        [s2 setLockOnDisconnect:NO];
        s2->_streaming = YES;
        s2->_curtainController = (YuriRdCurtainController *)[[MockCurtain alloc] init];
        [s2 stop];
        assert(lockCalls == 0);
        assert(curtainClosed);

        // 3) Non-streaming (failed/aborted) session with lockOnDisconnect=YES does not lock.
        resetProbe();
        YuriRemoteDesktopSession *s3 = makeSession();
        [s3 setLockOnDisconnect:YES];
        s3->_streaming = NO;
        [s3 stop];
        assert(lockCalls == 0);

        // 4) Adaptive bitrate rateScale responds to link drain delay on QUALITY_AUTO.
        resetProbe();
        YuriRemoteDesktopSession *s4 = makeSession();
        s4->_streaming = YES;
        s4->_useH264 = YES;
        assert([s4 ensureVtSessionForWidth:1280 height:720 quality:YURI_RD_QUALITY_AUTO]);
        double initial = s4->_rateScale;
        assert(initial == 1.0);
        [s4 setVideoPending:NO delay:0.08];
        dispatch_sync(s4->_encodeQueue, ^{});
        assert(s4->_rateScale < initial);
        double lowered = s4->_rateScale;
        [s4 setVideoPending:NO delay:0.005];
        dispatch_sync(s4->_encodeQueue, ^{});
        assert(s4->_rateScale > lowered);

        // 5) Relay mode uses end-to-end RTT thresholds (>120ms cut, <70ms recover) so normal 80ms relay RTT stays steady.
        [s4 setRelayVideo:YES];
        double beforeRelay = s4->_rateScale;
        [s4 setVideoPending:NO delay:0.09];
        dispatch_sync(s4->_encodeQueue, ^{});
        assert(s4->_rateScale == beforeRelay);
        [s4 setVideoPending:NO delay:0.15];
        dispatch_sync(s4->_encodeQueue, ^{});
        assert(s4->_rateScale < beforeRelay);
        double afterCut = s4->_rateScale;
        [s4 setVideoPending:NO delay:0.04];
        dispatch_sync(s4->_encodeQueue, ^{});
        assert(s4->_rateScale > afterCut);

        // 6) Relay mode widens H.264 GOP interval to 6s and switching back to direct restores 1s.
        CFTypeRef gopDur = NULL;
        assert(VTSessionCopyProperty(s4->_vtSession, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, kCFAllocatorDefault, &gopDur) == noErr && gopDur != NULL);
        assert([(__bridge NSNumber *)gopDur intValue] == 6);
        CFRelease(gopDur);
        [s4 setRelayVideo:NO];
        dispatch_sync(s4->_encodeQueue, ^{});
        gopDur = NULL;
        assert(VTSessionCopyProperty(s4->_vtSession, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, kCFAllocatorDefault, &gopDur) == noErr && gopDur != NULL);
        assert([(__bridge NSNumber *)gopDur intValue] == 1);
        CFRelease(gopDur);

        // 7) Keyboard event synthesis explicitly clears modifier flags when modifiers == 0,
        // and Space routes through kCGSessionEventTap to bypass HID dual-role Space remappers.
        assert(yuri_rd_key_tap(0) == kCGHIDEventTap);
        assert(yuri_rd_key_tap(49) == kCGSessionEventTap);
        CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
        assert(source != NULL);
        CGEventRef cmdDown = yuri_rd_keyboard_event(source, YES, 55, 8, NO);
        assert(cmdDown != NULL);
        assert((CGEventGetFlags(cmdDown) & kCGEventFlagMaskCommand) != 0);
        assert(CGEventGetIntegerValueField(cmdDown, kCGEventSourceUserData) == YURI_RD_INJECTED_EVENT_TAG);
        CFRelease(cmdDown);

        CGEventRef spaceDown = yuri_rd_keyboard_event(source, YES, 49, 0, YES);
        assert(spaceDown != NULL);
        assert(CGEventGetType(spaceDown) == kCGEventKeyDown);
        assert(CGEventGetIntegerValueField(spaceDown, kCGKeyboardEventKeycode) == 49);
        assert(CGEventGetFlags(spaceDown) == 0);
        assert(CGEventGetIntegerValueField(spaceDown, kCGKeyboardEventAutorepeat) == 1);
        assert(CGEventGetIntegerValueField(spaceDown, kCGEventSourceUserData) == YURI_RD_INJECTED_EVENT_TAG);
        CFRelease(spaceDown);

        CGEventRef spaceUp = yuri_rd_keyboard_event(source, NO, 49, 0, NO);
        assert(spaceUp != NULL);
        assert(CGEventGetType(spaceUp) == kCGEventKeyUp);
        assert(CGEventGetFlags(spaceUp) == 0);
        CFRelease(spaceUp);
        CFRelease(source);

        // 8) H.264 SEI caret codec round-trips v1 and v2 payloads and rejects malformed buffers.
        uint8_t sei[YURI_RD_CARET_LINE_SIZE + 5] = {0};
        uint32_t pt = 0;
        uint16_t lh = 0;
        yuri_rd_write_caret(sei, 0x40008000u);
        assert(yuri_rd_parse_caret(sei, YURI_RD_CARET_SIZE, &pt, &lh) == 0);
        assert(yuri_rd_parse_caret(sei, sizeof(sei), &pt, &lh) == (size_t)YURI_RD_CARET_SIZE);
        assert(pt == 0x40008000u && lh == 0);
        yuri_rd_write_caret_line(sei, 0xc0004000u, 2048u);
        assert(yuri_rd_parse_caret(sei, sizeof(sei), &pt, &lh) == (size_t)YURI_RD_CARET_LINE_SIZE);
        assert(pt == 0xc0004000u && lh == 2048u);

        [s4 stop];
    }
    return 0;
}
