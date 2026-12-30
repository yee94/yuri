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
        [s4 stop];
    }
    return 0;
}
