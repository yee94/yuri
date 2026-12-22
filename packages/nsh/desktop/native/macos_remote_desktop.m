#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <math.h>
#import <stdint.h>
#import <string.h>

static const size_t YURI_RD_MAX_FRAME_BYTES = 512 * 1024;
static const NSTimeInterval YURI_RD_KEEPALIVE_SECONDS = 8.0;

typedef void (*YuriRdReadyCb)(void *user_data, uint32_t width, uint32_t height);
typedef void (*YuriRdFrameCb)(void *user_data, const uint8_t *bytes, size_t len);
typedef void (*YuriRdEndedCb)(void *user_data, const char *code);

// ---- Permissions ----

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

// ---- Display Target Geometry ----

static void yuri_rd_target_dimensions(size_t src_w, size_t src_h, BOOL zoomed, size_t *out_w, size_t *out_h) {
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

// ---- High-Performance ScreenCaptureKit + Metal JPEG + Quartz Input Session ----

API_AVAILABLE(macos(12.3))
@interface YuriRemoteDesktopSession : NSObject <SCStreamOutput, SCStreamDelegate> {
@public
    void *_userData;
    YuriRdReadyCb _readyCb;
    YuriRdFrameCb _frameCb;
    YuriRdEndedCb _endedCb;

    dispatch_queue_t _captureQueue;
    dispatch_queue_t _encodeQueue;
    dispatch_queue_t _inputQueue;
    dispatch_source_t _keepaliveTimer;

    NSLock *_stateLock;
    NSLock *_callbackLock;
    BOOL _stopped;
    BOOL _endedNotified;
    BOOL _streaming;
    BOOL _zoomed;
    BOOL _awaitingAck;
    BOOL _encoding;
    uint64_t _viewRevision;

    // Single-slot latest-frame-wins mailbox (prevents queue buildup & redundant encoding).
    CVPixelBufferRef _latestBuffer;
    uint64_t _latestBufferRevision;

    // Bounded single-frame cache for exact duplicate skip & silent-screen keepalive.
    NSData *_lastSentJpeg;
    NSTimeInterval _lastSentTime;
    double _emaRttMs;
    BOOL _hasRtt;
    double _zoomQualityHint;

    // Display & capture metadata.
    CGDirectDisplayID _displayID;
    size_t _sourceWidth;
    size_t _sourceHeight;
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
    BOOL _mouseHeld;
    CGPoint _cursorPoint;
    NSTimeInterval _lastClickTime;
    CGPoint _lastClickPoint;
    int64_t _clickCount;
}

- (instancetype)initWithZoomed:(BOOL)zoomed
                       readyCb:(YuriRdReadyCb)readyCb
                       frameCb:(YuriRdFrameCb)frameCb
                       endedCb:(YuriRdEndedCb)endedCb
                      userData:(void *)userData;
- (void)start;
- (void)beginStreaming;
- (void)setZoomed:(BOOL)zoomed;
- (void)ackWithRttMs:(double)rttMs;
- (void)injectPointerAction:(uint32_t)action x:(double)x y:(double)y;
- (void)injectScrollDx:(double)dx dy:(double)dy;
- (void)injectKeyCode:(uint16_t)keyCode;
- (void)injectUnicodeText:(const uint16_t *)utf16 len:(size_t)len;
- (void)injectRelease;
- (void)stop;

@end

@implementation YuriRemoteDesktopSession

- (instancetype)initWithZoomed:(BOOL)zoomed
                       readyCb:(YuriRdReadyCb)readyCb
                       frameCb:(YuriRdFrameCb)frameCb
                       endedCb:(YuriRdEndedCb)endedCb
                      userData:(void *)userData {
    self = [super init];
    if (!self) return nil;

    _userData = userData;
    _readyCb = readyCb;
    _frameCb = frameCb;
    _endedCb = endedCb;
    _zoomed = zoomed;
    _zoomQualityHint = 0.80;

    _stateLock = [[NSLock alloc] init];
    _callbackLock = [[NSLock alloc] init];
    dispatch_queue_attr_t hiAttr = dispatch_queue_attr_make_with_qos_class(
        DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
    _captureQueue = dispatch_queue_create("com.yee94.yuri.rd.capture", hiAttr);
    _encodeQueue = dispatch_queue_create("com.yee94.yuri.rd.encode", hiAttr);
    _inputQueue = dispatch_queue_create("com.yee94.yuri.rd.input", hiAttr);

    // Metal GPU-backed CIContext with no intermediate caching keeps memory tight and JPEG encoding ~1.5-3ms.
    _ciContext = [CIContext contextWithOptions:@{
        kCIContextUseSoftwareRenderer : @NO,
        kCIContextCacheIntermediates : @NO,
    }];
    _srgbColorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    _eventSource = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    _displayID = CGMainDisplayID();
    CGRect bounds = CGDisplayBounds(_displayID);
    _cursorPoint = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
    _lastClickPoint = _cursorPoint;

    return self;
}

- (void)dealloc {
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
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

- (void)invokeReadyWidth:(uint32_t)width height:(uint32_t)height {
    [_callbackLock lock];
    if (_readyCb && _userData) {
        _readyCb(_userData, width, height);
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

- (SCStreamConfiguration *)makeConfigurationForZoomed:(BOOL)zoomed {
    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    size_t targetW = 0, targetH = 0;
    yuri_rd_target_dimensions(_sourceWidth, _sourceHeight, zoomed, &targetW, &targetH);
    _streamWidth = targetW;
    _streamHeight = targetH;

    cfg.width = targetW;
    cfg.height = targetH;
    cfg.pixelFormat = kCVPixelFormatType_32BGRA;
    cfg.showsCursor = YES;
    cfg.queueDepth = 2;
    cfg.scalesToFit = YES;
    // 30fps in fit mode, 15fps in high-resolution zoom mode (adaptive to client ACK pace).
    cfg.minimumFrameInterval = CMTimeMake(1, zoomed ? 15 : 30);
    return cfg;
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

    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                               onScreenWindowsOnly:YES
                                                 completionHandler:^(SCShareableContent *content, NSError *error) {
        @autoreleasepool {
            [_stateLock lock];
            BOOL isStopped = _stopped;
            [_stateLock unlock];
            if (isStopped) return;

            if (error || !content || content.displays.count == 0) {
                const char *code = CGPreflightScreenCaptureAccess() ? "capture_failed" : "permission_required";
                [self notifyEnded:code];
                return;
            }

            CGDirectDisplayID mainID = CGMainDisplayID();
            SCDisplay *selected = nil;
            for (SCDisplay *d in content.displays) {
                if (d.displayID == mainID) {
                    selected = d;
                    break;
                }
            }
            if (!selected) {
                selected = content.displays.firstObject;
            }

            _displayID = selected.displayID;
            CGRect bounds = CGDisplayBounds(_displayID);
            dispatch_async(_inputQueue, ^{
                self->_cursorPoint = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
                self->_lastClickPoint = self->_cursorPoint;
            });

            // Use physical backing pixel size (Retina 2x aware) so zoom mode delivers crisp native text.
            CGDisplayModeRef mode = CGDisplayCopyDisplayMode(_displayID);
            size_t pixelW = mode ? CGDisplayModeGetPixelWidth(mode) : (size_t)selected.width;
            size_t pixelH = mode ? CGDisplayModeGetPixelHeight(mode) : (size_t)selected.height;
            if (mode) CGDisplayModeRelease(mode);
            _sourceWidth = pixelW > 0 ? pixelW : (size_t)selected.width;
            _sourceHeight = pixelH > 0 ? pixelH : (size_t)selected.height;

            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:@[]];
            [_stateLock lock];
            BOOL initialZoom = _zoomed;
            [_stateLock unlock];
            SCStreamConfiguration *config = [self makeConfigurationForZoomed:initialZoom];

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
                    uint32_t readyW = (uint32_t)_streamWidth;
                    uint32_t readyH = (uint32_t)_streamHeight;
                    [_stateLock unlock];
                    if (alreadyStopped) return;

                    if (startErr) {
                        const char *code = CGPreflightScreenCaptureAccess() ? "capture_failed" : "permission_required";
                        [self notifyEnded:code];
                        return;
                    }

                    [self startKeepaliveTimer];
                    [self invokeReadyWidth:readyW height:readyH];
                }
            }];
        }
    }];
}

- (void)beginStreaming {
    BOOL shouldKick = NO;
    [_stateLock lock];
    if (!_stopped && !_streaming) {
        _streaming = YES;
        if (!_awaitingAck && !_encoding && _latestBuffer != NULL) {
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
        nextConfig = [self makeConfigurationForZoomed:zoomed];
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
            if (jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_FRAME_BYTES) {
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

- (void)encodeAndEmitLatest {
    @autoreleasepool {
        CVPixelBufferRef buffer = NULL;
        BOOL zoomed = NO;
        double rttMs = 0.0;
        BOOL hasRtt = NO;
        uint64_t expectedRevision = 0;

        [_stateLock lock];
        if (_stopped || !_streaming || _awaitingAck || _latestBuffer == NULL) {
            _encoding = NO;
            [_stateLock unlock];
            return;
        }
        buffer = _latestBuffer;
        _latestBuffer = NULL; // Take ownership of retained pixel buffer
        zoomed = _zoomed;
        rttMs = _emaRttMs;
        hasRtt = _hasRtt;
        expectedRevision = _latestBufferRevision;
        [_stateLock unlock];

        NSData *jpeg = [self encodePixelBuffer:buffer zoomed:zoomed rttMs:rttMs hasRtt:hasRtt];
        CVPixelBufferRelease(buffer);

        BOOL shouldSend = NO;
        BOOL shouldLoop = NO;
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];

        [_stateLock lock];
        if (!_stopped && _streaming && !_awaitingAck && jpeg && jpeg.length > 0 && jpeg.length <= YURI_RD_MAX_FRAME_BYTES && expectedRevision == _viewRevision) {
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
        if (!_stopped && _streaming && !_awaitingAck && !_encoding && _lastSentJpeg != nil) {
            if ((now - _lastSentTime) >= YURI_RD_KEEPALIVE_SECONDS) {
                cached = _lastSentJpeg;
                _lastSentTime = now;
                _awaitingAck = YES;
            }
        }
        [_stateLock unlock];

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
        if (_streaming && !_awaitingAck && !_encoding) {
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

- (void)postMouseType:(CGEventType)type button:(CGMouseButton)button clicks:(int64_t)clicks {
    CGEventRef ev = CGEventCreateMouseEvent(_eventSource, type, _cursorPoint, button);
    if (!ev) return;
    CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clicks);
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

- (void)releaseMouseOnInputQueue {
    if (_mouseHeld) {
        [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:1];
        _mouseHeld = NO;
    }
}

- (void)injectPointerAction:(uint32_t)action x:(double)x y:(double)y {
    if (!isfinite(x) || !isfinite(y) || x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) return;
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGRect bounds = CGDisplayBounds(self->_displayID);
        double maxW = fmax(0.0, bounds.size.width - 1.0);
        double maxH = fmax(0.0, bounds.size.height - 1.0);
        self->_cursorPoint = CGPointMake(bounds.origin.x + x * maxW, bounds.origin.y + y * maxH);

        switch (action) {
            case 0: // move
                [self postMouseType:(self->_mouseHeld ? kCGEventLeftMouseDragged : kCGEventMouseMoved)
                             button:kCGMouseButtonLeft
                             clicks:1];
                break;
            case 1: // down
                [self postMouseType:kCGEventLeftMouseDown button:kCGMouseButtonLeft clicks:1];
                self->_mouseHeld = YES;
                break;
            case 2: // up
                [self releaseMouseOnInputQueue];
                break;
            case 3: { // click (with native double/triple-click tracking)
                [self releaseMouseOnInputQueue];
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
                [self postMouseType:kCGEventLeftMouseDown button:kCGMouseButtonLeft clicks:self->_clickCount];
                [self postMouseType:kCGEventLeftMouseUp button:kCGMouseButtonLeft clicks:self->_clickCount];
                break;
            }
            case 4: // right
                [self releaseMouseOnInputQueue];
                [self postMouseType:kCGEventRightMouseDown button:kCGMouseButtonRight clicks:1];
                [self postMouseType:kCGEventRightMouseUp button:kCGMouseButtonRight clicks:1];
                break;
            default:
                break;
        }
    });
}

- (void)injectScrollDx:(double)dx dy:(double)dy {
    if (!isfinite(dx) || !isfinite(dy)) return;
    int32_t w1 = (int32_t)llround(fmax(-1000.0, fmin(1000.0, -dy)));
    int32_t w2 = (int32_t)llround(fmax(-1000.0, fmin(1000.0, -dx)));
    dispatch_async(_inputQueue, ^{
        if (![self canInjectInput]) return;
        CGEventRef ev = CGEventCreateScrollWheelEvent2(self->_eventSource, kCGScrollEventUnitPixel, 2, w1, w2, 0);
        if (ev) {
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
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(self->_eventSource, (CGKeyCode)keyCode, false);
        if (up) {
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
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
            CGEventKeyboardSetUnicodeString(down, count, chars);
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(self->_eventSource, 0, false);
        if (up) {
            CGEventKeyboardSetUnicodeString(up, count, chars);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
    });
}

- (void)injectRelease {
    dispatch_async(_inputQueue, ^{
        [self releaseMouseOnInputQueue];
    });
}

- (void)stop {
    SCStream *stream = nil;
    dispatch_source_t timer = nil;
    [_stateLock lock];
    _stopped = YES;
    _endedNotified = YES;
    _streaming = NO;
    _lastSentJpeg = nil;
    if (_latestBuffer) {
        CVPixelBufferRelease(_latestBuffer);
        _latestBuffer = NULL;
    }
    stream = _stream;
    _stream = nil;
    timer = _keepaliveTimer;
    _keepaliveTimer = nil;
    [_stateLock unlock];

    [_callbackLock lock];
    _readyCb = NULL;
    _frameCb = NULL;
    _endedCb = NULL;
    _userData = NULL;
    [_callbackLock unlock];

    if (timer) {
        dispatch_source_cancel(timer);
    }
    if (stream) {
        [stream stopCaptureWithCompletionHandler:^(__unused NSError *err) {}];
    }
    dispatch_sync(_inputQueue, ^{
        [self releaseMouseOnInputQueue];
    });
    [self releaseDisplayAssertions];
}

@end

// ---- C-ABI Exports for Rust ----

void *yuri_rd_session_start(
    uint8_t zoomed,
    YuriRdReadyCb ready_cb,
    YuriRdFrameCb frame_cb,
    YuriRdEndedCb ended_cb,
    void *user_data
) {
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = [[YuriRemoteDesktopSession alloc] initWithZoomed:(zoomed != 0)
                                                                                         readyCb:ready_cb
                                                                                         frameCb:frame_cb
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

void yuri_rd_session_begin_streaming(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session beginStreaming];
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

void yuri_rd_session_inject_pointer(void *handle, uint32_t action, double x, double y) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectPointerAction:action x:x y:y];
        }
    }
}

void yuri_rd_session_inject_scroll(void *handle, double dx, double dy) {
    if (!handle) return;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            YuriRemoteDesktopSession *session = (__bridge YuriRemoteDesktopSession *)handle;
            [session injectScrollDx:dx dy:dy];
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
