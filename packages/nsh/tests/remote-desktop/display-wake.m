#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

// Run the real session without requesting permissions, capturing pixels, waking a Mac or posting input.
static BOOL trusted, awake, awakeAtCapture, failWake;
static int wakes, sleepReleases, wakeReleases, posts, captures;
static const IOPMAssertionID sleepID = 41, wakeID = 42;

static IOReturn declareActivity(CFStringRef name, IOPMUserActiveType type, IOPMAssertionID *identifier) {
    assert(name && type == kIOPMUserActiveLocal);
    assert(*identifier == (wakes ? wakeID : kIOPMNullAssertionID));
    if (failWake) return kIOReturnError;
    *identifier = wakeID;
    wakes++;
    awake = YES;
    return kIOReturnSuccess;
}

static void releaseAssertion(IOPMAssertionID identifier) {
    assert(identifier == sleepID || identifier == wakeID);
    if (identifier == sleepID) sleepReleases++;
    else wakeReleases++;
}

@interface CaptureProbe : NSObject
@property(nonatomic, readonly) NSArray<SCDisplay *> *displays;
@property(nonatomic, readonly) NSArray<SCWindow *> *windows;
@end
@implementation CaptureProbe
+ (void)getShareableContentExcludingDesktopWindows:(BOOL)exclude onScreenWindowsOnly:(BOOL)only
                               completionHandler:(void (^)(CaptureProbe *, NSError *))completion {
    captures++;
    awakeAtCapture = awake;
}
@end

#define SCShareableContent CaptureProbe
#define CGPreflightScreenCaptureAccess() true
#define AXIsProcessTrusted() trusted
#define CGDisplayIsActive(display) awake
#define CGDisplayIsAsleep(display) (!awake)
static int clickStates[4], clicks;
static void recordPost(CGEventRef event) {
    posts++;
    if (CGEventGetType(event) == kCGEventLeftMouseDown || CGEventGetType(event) == kCGEventLeftMouseUp) {
        assert(clicks < 4);
        clickStates[clicks++] = (int)CGEventGetIntegerValueField(event, kCGMouseEventClickState);
    }
}
#define CGEventPost(tap, event) recordPost(event)
#define IOPMAssertionCreateWithName(type, level, name, id) (*(id) = sleepID, kIOReturnSuccess)
#define IOPMAssertionDeclareUserActivity declareActivity
#define IOPMAssertionRelease releaseAssertion
#define CMSampleBufferIsValid(sample) true
#define CMSampleBufferGetSampleAttachmentsArray(sample, create) ((CFArrayRef)(sample))
#define CMSampleBufferGetImageBuffer(sample) NULL
#import "../../desktop/native/macos_remote_desktop.m"

static void blankScreen(YuriRemoteDesktopSession *session) {
    NSArray *metadata = @[@{SCStreamFrameInfoStatus: @(SCFrameStatusBlank)}];
    [session stream:session->_stream didOutputSampleBuffer:(__bridge CMSampleBufferRef)metadata ofType:SCStreamOutputTypeScreen];
    dispatch_sync(session->_inputQueue, ^{});
}

int main(void) {
    @autoreleasepool {
        void *denied = yuri_rd_session_start(0, 0, 0, 0, 0, 1440, 900, 0, 1440, 900, NULL, NULL, NULL, NULL, NULL);
        yuri_rd_session_stop(denied);
        assert(!captures && !wakes && !sleepReleases && !wakeReleases);

        trusted = YES;
        void *handle = yuri_rd_session_start(0, 0, 0, 0, 0, 1440, 900, 0, 1440, 900, NULL, NULL, NULL, NULL, NULL);
        YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
        assert(captures == 1 && awakeAtCapture && wakes == 1 && !posts);
        awake = NO;
        [session injectPointerAction:3 x:0.5 y:0.5 button:0 modifiers:0];
        dispatch_sync(session->_inputQueue, ^{});
        assert(awake && wakes == 2 && !posts);
        [session injectKeyCode:36];
        dispatch_sync(session->_inputQueue, ^{});
        assert(posts == 2 && wakes == 2);
        yuri_rd_session_stop(handle);
        assert(sleepReleases == 1 && wakeReleases == 1);

        // An unsuccessful power request must not leak an assertion or prevent a later blank-frame wake.
        wakes = 0;
        failWake = YES;
        handle = yuri_rd_session_start(0, 0, 0, 0, 0, 1440, 900, 0, 1440, 900, NULL, NULL, NULL, NULL, NULL);
        session = (__bridge YuriRemoteDesktopSession *)handle;
        assert(captures == 2 && !wakes);
        failWake = NO;
        awake = NO;
        blankScreen(session);
        assert(awake && wakes == 1 && posts == 2);
        for (int i = 0; i < 2; i++) {
            [session injectPointerAction:1 x:0.5 y:0.5 button:0 modifiers:0];
            [session injectPointerAction:2 x:0.5 y:0.5 button:0 modifiers:0];
        }
        dispatch_sync(session->_inputQueue, ^{});
        assert(clicks == 4 && clickStates[0] == 1 && clickStates[1] == 1);
        assert(clickStates[2] == 2 && clickStates[3] == 2);
        clicks = 0;
        dispatch_sync(session->_inputQueue, ^{ session->_lastClickTime -= [NSEvent doubleClickInterval] + 1; });
        [session injectPointerAction:1 x:0.5 y:0.5 button:0 modifiers:0];
        [session injectPointerAction:2 x:0.5 y:0.5 button:0 modifiers:0];
        [session injectPointerAction:3 x:0.5 y:0.5 button:0 modifiers:0];
        dispatch_sync(session->_inputQueue, ^{});
        assert(clicks == 4 && clickStates[0] == 1 && clickStates[1] == 1);
        assert(clickStates[2] == 2 && clickStates[3] == 2);
        yuri_rd_session_stop(handle);
        assert(sleepReleases == 2 && wakeReleases == 2);
    }
}
