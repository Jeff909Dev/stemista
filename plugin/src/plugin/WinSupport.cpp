// PlatformSupport.h on Windows. WebView2 hands the page its own mouse moves, so there is no hover
// watch; a drag from the page goes through JUCE's OLE drag (performExternalDragDropOfFiles, the
// strip's own way out), and the STEMISTA_STEPS hook, which hides a window as only macOS can here,
// does nothing.

#include "PlatformSupport.h"

#ifndef NOMINMAX
 #define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
 #define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

int currentEventType()
{
    return -1;
}

namespace
{
    /** The web view's window that holds the press inside `top`: the capture window of `top`'s
        thread (Chromium's, a child window in the browser process that shares this thread's input
        state), else the window under the cursor. Null when neither is inside `top`. */
    HWND pressedWindow (HWND top)
    {
        GUITHREADINFO info {};
        info.cbSize = sizeof (info);
        if (GetGUIThreadInfo (GetWindowThreadProcessId (top, nullptr), &info) != 0 && info.hwndCapture != nullptr && IsChild (top, info.hwndCapture))
            return info.hwndCapture;
        POINT cursor {};
        if (GetCursorPos (&cursor) != 0)
            if (const auto under = WindowFromPoint (cursor); under != nullptr && IsChild (top, under))
                return under;
        return nullptr;
    }
}

bool startFileDrag (juce::Component& host, const juce::StringArray& files, std::function<void()> ended, juce::String& why)
{
    if (files.isEmpty())
    {
        why = "No files to drag";
        return false;
    }
    if (host.getPeer() == nullptr)
    {
        why = "The plugin window is not open";
        return false;
    }
    // The page's message arrives after the press that sent it: the drag starts only while the
    // primary button is still down (the physical right one when the user swapped them), as OLE's
    // drag loop then follows it until it goes up.
    const int primary = GetSystemMetrics (SM_SWAPBUTTON) != 0 ? VK_RBUTTON : VK_LBUTTON;
    if (GetAsyncKeyState (primary) >= 0)
    {
        why = "No mouse button is held: a drag starts from a press on a grip";
        return false;
    }
    // OLE's drag loop takes the button's release: the page hears a pointerdown and never its
    // pointerup or mouseup (it only sees later moves with no button), as WebKit would without
    // MacSupport.mm's mouseUp (tests/DragWindowsTests.cpp shows both on the CI runner). So when the
    // drag ends, the window that held the press, Chromium's, hears a release where the press was:
    // the pressed grip gets its pointerup, mouseup and a click with detail 1, which the UI's grips
    // ignore (they act on a click only from the keyboard, detail 0).
    POINT at {};
    GetCursorPos (&at);
    const auto pressed = pressedWindow ((HWND) host.getPeer()->getNativeHandle());
    if (pressed != nullptr)
        ScreenToClient (pressed, &at);
    auto release = [pressed, at, ended = std::move (ended)]
    {
        if (pressed != nullptr && IsWindow (pressed))
            PostMessageW (pressed, WM_LBUTTONUP, 0, MAKELPARAM ((WORD) (short) at.x, (WORD) (short) at.y));
        if (ended)
            ended();
    };
    if (! juce::DragAndDropContainer::performExternalDragDropOfFiles (files, false, &host, std::move (release)))
    {
        why = "The system refused to start the drag";
        return false;
    }
    return true;
}

struct WebHoverWatch::Native
{
};

std::unique_ptr<WebHoverWatch> WebHoverWatch::start (juce::Component&, std::function<void (HoverRelay::Hover)>)
{
    return nullptr;
}

WebHoverWatch::WebHoverWatch (std::unique_ptr<Native> n) : native (std::move (n)) {}

WebHoverWatch::~WebHoverWatch() = default;

bool WebHoverWatch::windowIsKey() const
{
    return true;
}

void keepProcessInBackground() {}

void snapshotWebView (juce::Component&, std::function<void (juce::Image)> done)
{
    juce::MessageManager::callAsync ([done = std::move (done)] { done ({}); });
}

void keepTestAppInBackground() {}

void hideTestWindow (juce::Component&) {}

void ignoreSystemMouse() {}

int systemMouseIgnored()
{
    return 0;
}
