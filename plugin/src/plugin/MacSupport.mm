#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <objc/runtime.h>

// juce::ObjCClass, for classes whose names no other plugin in the host's process can take.
#define JUCE_CORE_INCLUDE_OBJC_HELPERS 1
#include "PlatformSupport.h"

int currentEventType()
{
    NSEvent* e = [NSApp currentEvent];
    return e == nil ? -1 : (int) [e type];
}

static WKWebView* findWebView (NSView* view)
{
    if ([view isKindOfClass: [WKWebView class]])
        return (WKWebView*) view;
    for (NSView* child in [view subviews])
        if (auto* found = findWebView (child))
            return found;
    return nil;
}

static WKWebView* webViewOf (juce::Component& host)
{
    auto* root = (NSView*) host.getWindowHandle();
    return root != nil ? findWebView (root) : nil;
}

namespace
{
    struct DragMembers
    {
        std::function<void()> ended;
        NSView* view = nil;   // not retained: the editor outlives the drags it starts
    };

    /** The dragging source of a drag.start: copies the files, and tells the editor when it ends. */
    struct FileDragSourceClass final : juce::ObjCClass<NSObject<NSDraggingSource>>
    {
        FileDragSourceClass() : ObjCClass ("StemistaFileDragSource_")
        {
            addIvar<DragMembers*> ("members");
            addMethod (@selector (dealloc), [] (id self, SEL)
            {
                delete membersOf (self);
                sendSuperclassMessage<void> (self, @selector (dealloc));
            });
            addMethod (@selector (draggingSession:sourceOperationMaskForDraggingContext:),
                       [] (id, SEL, NSDraggingSession*, NSDraggingContext) -> NSDragOperation { return NSDragOperationCopy; });
            addMethod (@selector (draggingSession:endedAtPoint:operation:), [] (id self, SEL, NSDraggingSession*, NSPoint p, NSDragOperation)
            {
                auto* members = membersOf (self);
                if (members == nullptr)
                    return;
                // The web view never hears the mouse go up once a drag took it: it would keep the
                // page's pointer pressed. It hears one here, where the drag ended.
                if (NSView* view = members->view; view != nil && [view window] != nil)
                {
                    NSWindow* window = [view window];
                    NSEvent* up = [NSEvent mouseEventWithType: NSEventTypeLeftMouseUp
                                                     location: [window convertPointFromScreen: p]
                                                modifierFlags: 0
                                                    timestamp: [[NSProcessInfo processInfo] systemUptime]
                                                 windowNumber: [window windowNumber]
                                                      context: nil
                                                  eventNumber: 0
                                                   clickCount: 1
                                                     pressure: 0];
                    [view mouseUp: up];
                }
                if (members->ended)
                    members->ended();
            });
            addProtocol (@protocol (NSDraggingSource));
            registerClass();
        }

        static DragMembers* membersOf (id self) { return juce::getIvar<DragMembers*> (self, "members"); }
    };

    FileDragSourceClass& fileDragSourceClass()
    {
        static FileDragSourceClass cls;
        return cls;
    }
}

bool startFileDrag (juce::Component& host, const juce::StringArray& files, std::function<void()> ended, juce::String& why)
{
    if (files.isEmpty())
    {
        why = "No files to drag";
        return false;
    }
    NSView* view = webViewOf (host);
    if (view == nil)
        view = (NSView*) host.getWindowHandle();
    NSWindow* window = view != nil ? [view window] : nil;
    if (window == nil)
    {
        why = "The plugin window is not open";
        return false;
    }
    if (([NSEvent pressedMouseButtons] & 1) == 0)
    {
        why = "No mouse button is held: a drag starts from a press on a grip";
        return false;
    }

    JUCE_AUTORELEASEPOOL
    {
        NSEvent* event = [NSApp currentEvent];
        const bool usable = event != nil && [event window] == window
                         && ([event type] == NSEventTypeLeftMouseDown || [event type] == NSEventTypeLeftMouseDragged);
        if (! usable)
            event = [NSEvent mouseEventWithType: NSEventTypeLeftMouseDragged
                                       location: [window convertPointFromScreen: [NSEvent mouseLocation]]
                                  modifierFlags: 0
                                      timestamp: [[NSProcessInfo processInfo] systemUptime]
                                   windowNumber: [window windowNumber]
                                        context: nil
                                    eventNumber: 0
                                     clickCount: 1
                                       pressure: 1.0f];

        NSMutableArray* items = [[[NSMutableArray alloc] init] autorelease];
        const NSPoint at = [view convertPoint: [event locationInWindow] fromView: nil];
        for (const auto& path : files)
        {
            NSString* name = juce::juceStringToNS (path);
            auto* item = [[[NSDraggingItem alloc] initWithPasteboardWriter: [NSURL fileURLWithPath: name]] autorelease];
            [item setDraggingFrame: NSMakeRect (at.x - 16, at.y - 16, 32, 32) contents: [[NSWorkspace sharedWorkspace] iconForFile: name]];
            [items addObject: item];
        }

        id source = [[fileDragSourceClass().createInstance() init] autorelease];
        object_setInstanceVariable (source, "members", new DragMembers { std::move (ended), view });
        NSDraggingSession* session = [view beginDraggingSessionWithItems: items event: event source: source];
        if (session == nil)
        {
            why = "The system refused to start the drag";
            return false;
        }
        session.animatesToStartingPositionsOnCancelOrFail = YES;
        session.draggingFormation = NSDraggingFormationNone;
    }
    return true;
}

struct WebHoverWatch::Native
{
    WKWebView* web = nil;          // retained
    NSTrackingArea* area = nil;    // retained
    id owner = nil;                // retained: a tracking area does not retain its owner
    std::function<void (HoverRelay::Hover)> onHover;
};

namespace
{
    /** The owner of a WebHoverWatch's tracking area: where each move AppKit reports lands on the web view. */
    struct HoverOwnerClass final : juce::ObjCClass<NSObject>
    {
        HoverOwnerClass() : ObjCClass ("StemistaHoverOwner_")
        {
            addIvar<WebHoverWatch::Native*> ("native");
            addMethod (@selector (mouseEntered:), at);
            addMethod (@selector (mouseMoved:), at);
            addMethod (@selector (mouseExited:), [] (id self, SEL, NSEvent*) { nativeOf (self)->onHover (std::nullopt); });
            registerClass();
        }

        static WebHoverWatch::Native* nativeOf (id self) { return juce::getIvar<WebHoverWatch::Native*> (self, "native"); }

        /** In the web view's CSS pixels. */
        static void at (id self, SEL, NSEvent* e)
        {
            auto* native = nativeOf (self);
            WKWebView* web = native->web;
            const NSPoint p = [web convertPoint: [e locationInWindow] fromView: nil];
            native->onHover (HoverRelay::Point { (float) p.x, (float) ([web isFlipped] ? p.y : NSHeight ([web bounds]) - p.y) });
        }
    };

    HoverOwnerClass& hoverOwnerClass()
    {
        static HoverOwnerClass cls;
        return cls;
    }
}

std::unique_ptr<WebHoverWatch> WebHoverWatch::start (juce::Component& host, std::function<void (HoverRelay::Hover)> onHover)
{
    WKWebView* web = webViewOf (host);
    if (web == nil)
        return nullptr;
    auto native = std::make_unique<Native>();
    native->web = [web retain];
    native->onHover = std::move (onHover);
    native->owner = [hoverOwnerClass().createInstance() init];
    object_setInstanceVariable (native->owner, "native", native.get());
    native->area = [[NSTrackingArea alloc] initWithRect: NSZeroRect
                                                options: NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect
                                                  owner: native->owner
                                               userInfo: nil];
    [web addTrackingArea: native->area];
    return std::unique_ptr<WebHoverWatch> (new WebHoverWatch (std::move (native)));
}

WebHoverWatch::WebHoverWatch (std::unique_ptr<Native> n) : native (std::move (n)) {}

WebHoverWatch::~WebHoverWatch()
{
    [native->web removeTrackingArea: native->area];
    [native->area release];
    [native->owner release];
    [native->web release];
}

bool WebHoverWatch::windowIsKey() const
{
    return [[native->web window] isKeyWindow];
}

void keepProcessInBackground()
{
    [NSApp setActivationPolicy: NSApplicationActivationPolicyProhibited];
}

// --- STEMISTA_STEPS ---------------------------------------------------------------------------------

void snapshotWebView (juce::Component& host, std::function<void (juce::Image)> done)
{
    WKWebView* web = webViewOf (host);
    if (web == nil)
    {
        done ({});
        return;
    }

    auto callback = std::make_shared<std::function<void (juce::Image)>> (std::move (done));
    [web takeSnapshotWithConfiguration: [[WKSnapshotConfiguration new] autorelease]
                     completionHandler: ^(NSImage* image, NSError*)
    {
        juce::Image result;
        if (image != nil)
        {
            NSData* tiff = [image TIFFRepresentation];
            NSBitmapImageRep* rep = tiff != nil ? [NSBitmapImageRep imageRepWithData: (NSData* _Nonnull) tiff] : nil;
            NSData* png = [rep representationUsingType: NSBitmapImageFileTypePNG properties: @{}];
            if (png != nil && [png bytes] != nullptr)
                result = juce::ImageFileFormat::loadFrom ((const void*) [png bytes], (size_t) [png length]);
        }
        (*callback) (result);
    }];
}

void keepTestAppInBackground()
{
    [NSApp setActivationPolicy: NSApplicationActivationPolicyAccessory];
}

void hideTestWindow (juce::Component& host)
{
    auto* view = (NSView*) host.getWindowHandle();
    NSWindow* window = [view window];
    if (window == nil)
        return;
    [window setAlphaValue: 0];
    [window setIgnoresMouseEvents: YES];
    [window setCollectionBehavior: NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle];
    // WebKit stops painting a page whose window macOS calls occluded, as a transparent one is.
    WKWebView* web = findWebView (view);
    const SEL occlusion = NSSelectorFromString (@"_setWindowOcclusionDetectionEnabled:");
    if (web != nil && [web respondsToSelector: occlusion])
        ((void (*) (id, SEL, BOOL)) objc_msgSend) (web, occlusion, NO);
}

static int ignoredSystemMouse = 0;

void ignoreSystemMouse()
{
    static id monitor = nil;
    if (monitor != nil)
        return;
    const NSEventMask mouse = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp | NSEventMaskLeftMouseDragged | NSEventMaskRightMouseDown
                            | NSEventMaskRightMouseUp | NSEventMaskRightMouseDragged | NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp
                            | NSEventMaskOtherMouseDragged | NSEventMaskMouseMoved | NSEventMaskMouseEntered | NSEventMaskMouseExited
                            | NSEventMaskCursorUpdate | NSEventMaskScrollWheel | NSEventMaskGesture | NSEventMaskMagnify | NSEventMaskSwipe
                            | NSEventMaskRotate | NSEventMaskBeginGesture | NSEventMaskEndGesture | NSEventMaskSmartMagnify | NSEventMaskPressure;
    monitor = [[NSEvent addLocalMonitorForEventsMatchingMask: mouse handler: ^NSEvent* (NSEvent*)
    {
        ++ignoredSystemMouse;
        return nil;
    }] retain];
}

int systemMouseIgnored()
{
    return ignoredSystemMouse;
}
