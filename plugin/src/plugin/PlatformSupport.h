#pragma once

// What the editor needs from the OS: MacSupport.mm on macOS (AppKit and WebKit), WinSupport.cpp on
// Windows, where WebView2 hands the page its own hover, a drag goes through JUCE's OLE drag and the
// STEMISTA_STEPS hook does not exist.

#include "HoverRelay.h"

#include <juce_gui_basics/juce_gui_basics.h>

#include <functional>
#include <memory>

/** The type of the event AppKit dispatches now, for the log (-1: none, and always on Windows). */
int currentEventType();

/** drag.start: a native drag of `files` out of the WKWebView inside `host`'s window, into Live, as
    the page's lane grips and DRAG ALL start it. The page's message reaches C++ after the mouse
    event that sent it, so AppKit's current event is seldom the press: while the left button is
    still held, the drag starts from an event like it where the mouse is now (as Electron's
    startDrag does). On Windows JUCE's OLE drag carries the files while the primary button is
    held. False with `why` set when no button is held or there is no window. `ended` runs on the
    message thread when the drag ends. */
bool startFileDrag (juce::Component& host, const juce::StringArray& files, std::function<void()> ended, juce::String& why);

/** Where the mouse is over the WKWebView inside `host`'s window, at each move AppKit reports and
    when it leaves, for the editor's HoverRelay. JUCE's own view hears these moves but hands none on
    over the web view: NSViewComponentPeer::redirectMouseMove takes a move only where its view, not
    a subview, is under the mouse. So the watch puts a tracking area of its own on the web view,
    active always as JUCE's is, which AppKit reports to whether the window is key or not. The
    tracking area goes with the watch. On Windows always null: WebView2 hovers by itself. */
class WebHoverWatch
{
public:
    /** Null while `host`'s window holds no web view yet. */
    static std::unique_ptr<WebHoverWatch> start (juce::Component& host, std::function<void (HoverRelay::Hover)> onHover);
    ~WebHoverWatch();

    /** The web view's window is the key one, as WebKit reads it (PageClientImplMac.mm, isViewWindowActive). */
    bool windowIsKey() const;

    struct Native;

private:
    explicit WebHoverWatch (std::unique_ptr<Native>);
    std::unique_ptr<Native> native;

    JUCE_DECLARE_NON_COPYABLE (WebHoverWatch)
};

/** The process never takes the foreground: no Dock icon, no menu bar, nothing activates it. For the
    test binary, whose editors hold a WKWebView, so a run never takes the user's keyboard or windows.
    Nothing on Windows: a console process has no taskbar button, and the editors never get a window. */
void keepProcessInBackground();

// --- STEMISTA_STEPS, the Standalone's verification hook (ui/scripts/e2e-plugin.mjs) ---------------
// The family's. Only a Standalone started with STEMISTA_STEPS calls these, and only on macOS: on
// Windows they do nothing (the snapshot is an invalid image).

/** Renders the WKWebView inside `host`'s window into an image (takeSnapshot: the app's own pixels,
    no Screen Recording permission). Calls back on the message thread with an invalid image when
    there is no web view. */
void snapshotWebView (juce::Component& host, std::function<void (juce::Image)> done);

/** So a run leaves the user their Mac: the app has no Dock icon nor menu bar (activation policy
    accessory) and nothing activates it. Prohibited would be stricter, but macOS then never orders
    the window in and WebKit paints nothing. */
void keepTestAppInBackground();

/** The window, still ordered in for WebKit to paint, made transparent, letting every click through to
    the windows under it, on every Space and out of Mission Control and the window cycle, with
    WebKit's occlusion detection off so it keeps painting. Called before the window first shows. */
void hideTestWindow (juce::Component& host);

/** From now on the app feels no mouse event macOS hands it (the user's mouse crossing the window while
    the steps run): each is dropped before any window sees it. systemMouseIgnored counts them. */
void ignoreSystemMouse();
int systemMouseIgnored();
