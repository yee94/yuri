#import <AppKit/AppKit.h>

static NSPasteboard *board;
@implementation NSPasteboard (YuriTest)
+ (NSPasteboard *)yuriTestBoard { return board; }
@end
#define generalPasteboard yuriTestBoard
#import "../../desktop/native/macos_remote_desktop.m"

int main(void) {
    @autoreleasepool {
        board = [NSPasteboard pasteboardWithUniqueName];
        uint64_t before = yuri_rd_clipboard_revision();
        NSData *text = [@"跨设备\n🙂" dataUsingEncoding:NSUTF8StringEncoding];
        assert(yuri_rd_clipboard_set(text.bytes, text.length));
        assert(yuri_rd_clipboard_revision() != before);
        size_t len = 0;
        uint8_t *bytes = yuri_rd_clipboard_get(&len);
        assert(bytes && len == text.length && !memcmp(bytes, text.bytes, len));
        yuri_rd_free_bytes(bytes);
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
            pixelsWide:3 pixelsHigh:2 bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
            colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        memset(rep.bitmapData, 255, rep.bytesPerPlane);
        [board clearContents];
        assert([board setData:rep.TIFFRepresentation forType:NSPasteboardTypeTIFF]);
        bytes = yuri_rd_clipboard_png(&len);
        assert(bytes && len > 8 && !memcmp(bytes, "\x89PNG\r\n\x1a\n", 8));
        assert(yuri_rd_clipboard_set_png(bytes, len));
        assert([[board dataForType:NSPasteboardTypePNG] isEqual:[NSData dataWithBytes:bytes length:len]]);
        assert([board dataForType:NSPasteboardTypeTIFF]);
        assert(!yuri_rd_clipboard_get(&len));
        yuri_rd_free_bytes(bytes);
        [board releaseGlobally];
    }
}
