// Windows only, and only with STEMISTA_GUI_TESTS=1 (the CI runner): it puts the editor in a window
// and moves the real mouse with SendInput, so it never runs on a desktop someone is using.
//
// A drag into another window, as into Live: OLE's DoDragDrop loop takes the button's release. The
// editor hosts a page whose grip starts drag.start on its pointerdown, as the UI's grips do; the
// mouse presses it, moves to a window that takes files and lets go there. The page must then hear
// its button go up (one pointerup, :active gone, a later move with no button), and the other window
// must get the file. The same drag made with JUCE's call alone, without startFileDrag's release,
// is printed, not checked: on the runner (WebView2 on windows-2025) its page heard pointerdown and
// mousedown and nothing after, no pointerup, mouseup, pointercancel or lostpointercapture. The
// native strip's drag must end cleanly too: JUCE hears its capture go and ends its own press.

#include "Test.h"

#ifdef _WIN32

#include "../src/audio/AudioFile.h"
#include "../src/plugin/PlatformSupport.h"
#include "../src/plugin/PluginEditor.h"
#include "../src/plugin/PluginProcessor.h"

#ifndef NOMINMAX
 #define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
 #define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

#include <atomic>
#include <memory>

namespace
{
    void pump (int ms) { juce::MessageManager::getInstance()->runDispatchLoopUntil (ms); }

    bool pumpUntil (const std::function<bool()>& done, int ms)
    {
        for (const auto until = juce::Time::getMillisecondCounterHiRes() + ms; ! done() && juce::Time::getMillisecondCounterHiRes() < until;)
            pump (20);
        return done();
    }

    /** A window that takes any file dropped on it, as Live's arrangement does. */
    struct DropWindow final : juce::Component, juce::FileDragAndDropTarget
    {
        int entered = 0;
        juce::StringArray dropped;
        bool isInterestedInFileDrag (const juce::StringArray&) override { return true; }
        void fileDragEnter (const juce::StringArray&, int, int) override { ++entered; }
        void filesDropped (const juce::StringArray& files, int, int) override { dropped = files; }
        void paint (juce::Graphics& g) override { g.fillAll (juce::Colours::darkgreen); }
    };

    /** Where `local` (in `c`) is on the screen, in the coordinates SendInput and GetCursorPos use. */
    POINT onScreen (const juce::Component& c, juce::Point<int> local)
    {
        auto* top = c.getTopLevelComponent();
        RECT r {};
        GetWindowRect ((HWND) top->getPeer()->getNativeHandle(), &r);
        const auto p = top->getLocalPoint (&c, local);
        return { r.left + (LONG) std::lround (p.x * (double) (r.right - r.left) / top->getWidth()),
                 r.top + (LONG) std::lround (p.y * (double) (r.bottom - r.top) / top->getHeight()) };
    }

    void mouse (DWORD flags, POINT at)
    {
        INPUT in {};
        in.type = INPUT_MOUSE;
        in.mi.dx = MulDiv (at.x, 65535, GetSystemMetrics (SM_CXSCREEN) - 1);
        in.mi.dy = MulDiv (at.y, 65535, GetSystemMetrics (SM_CYSCREEN) - 1);
        in.mi.dwFlags = flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
        SendInput (1, &in, sizeof (INPUT));
    }

    /** The mouse to `to` in steps, the message thread running between them. */
    void glide (POINT from, POINT to, DWORD flags = 0)
    {
        for (int i = 1; i <= 10; ++i)
        {
            mouse (flags, { from.x + (to.x - from.x) * i / 10, from.y + (to.y - from.y) * i / 10 });
            pump (40);
        }
    }

    juce::String className (HWND w)
    {
        wchar_t name[256] = {};
        GetClassNameW (w, name, 256);
        return juce::String (name);
    }

    /** The windows inside `top`, by class, for the log. */
    juce::String windowTree (HWND top)
    {
        juce::StringArray classes;
        EnumChildWindows (top, [] (HWND w, LPARAM out) -> BOOL
        {
            DWORD pid = 0;
            GetWindowThreadProcessId (w, &pid);
            reinterpret_cast<juce::StringArray*> (out)->add (className (w) + (pid == GetCurrentProcessId() ? "" : " (other process)"));
            return TRUE;
        }, reinterpret_cast<LPARAM> (&classes));
        return classes.joinIntoString (", ");
    }

    /** The page's answer to `script`; void when it gives none. */
    juce::var js (juce::WebBrowserComponent& web, const juce::String& script)
    {
        auto answer = std::make_shared<std::optional<juce::var>>();
        web.evaluateJavascript (script, [answer] (juce::WebBrowserComponent::EvaluationResult r)
        {
            *answer = r.getResult() != nullptr ? *r.getResult() : juce::var();
        });
        pumpUntil ([answer] { return answer->has_value(); }, 5000);
        return answer->value_or (juce::var());
    }

    /** The page answered true (a bool, or its text). */
    bool yes (const juce::var& v) { return v.isBool() ? (bool) v : v.toString() == "true"; }

    juce::String logText() { return st::paths::logs (st::paths::home()).getChildFile ("stemista.log").loadFileAsString(); }

    const char* const kPage = R"HTML(<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:#101012}
#grip{position:absolute;left:0;top:0;width:100%;height:100%;border:0;background:#334}
#grip:active{background:#a33}
</style></head><body><button id="grip">GRIP</button><script>
window.__events = [];
window.__mode = 'none';
const grip = document.getElementById('grip');
for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture', 'mousedown', 'mouseup', 'click'])
  window.addEventListener(t, (e) => window.__events.push(e.type + ' buttons=' + e.buttons), true);
window.addEventListener('pointermove', (e) => { window.__lastButtons = e.buttons; }, true);
window.addEventListener('dragover', (e) => e.preventDefault(), true);
window.addEventListener('drop', (e) => e.preventDefault(), true);
grip.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || window.__mode !== 'command') return;
  window.__JUCE__.backend.emitEvent('__juce__invoke', { name: 'st_command', params: [{ type: 'drag.start', files: [window.__file] }], resultId: 7 });
});
window.__JUCE__.backend.addEventListener('__juce__complete', (p) => { window.__reply = JSON.stringify(p.result); });
window.__state = () => JSON.stringify({ events: window.__events, lastButtons: window.__lastButtons === undefined ? null : window.__lastButtons,
                                        active: grip.matches(':active'), reply: window.__reply || null });
window.__ready = true;
</script></body></html>)HTML";

    struct Seen
    {
        juce::var page;
        juce::StringArray dropped;
        bool ended = false;
    };
}

TEST_CASE ("drag (Windows GUI): a drag from the page's grip into another window ends with the page's button up, and the file arrives; the native strip's drag ends cleanly too")
{
    if (juce::SystemStats::getEnvironmentVariable ("STEMISTA_GUI_TESTS", {}) != "1")
    {
        std::cout << "  skipped: it moves the mouse; STEMISTA_GUI_TESTS=1 runs it (CI)\n";
        return;
    }

    // The page next to this binary, where the editor looks for its webapp.
    const auto webapp = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getSiblingFile ("webapp");
    webapp.createDirectory();
    webapp.getChildFile ("index.html").replaceWithText (kPage);
    const struct Remove { juce::File dir; ~Remove() { dir.deleteRecursively(); } } removeWebapp { webapp };

    const auto wav = st::paths::home().getChildFile ("drag/vocals.wav");
    wav.getParentDirectory().createDirectory();
    juce::AudioBuffer<float> one (2, 4800);
    one.clear();
    CHECK (st::writeWav (wav, one, 48000));

    StemistaProcessor p;
    p.prepareToPlay (48000, 512);
    std::unique_ptr<juce::AudioProcessorEditor> base (p.createEditorIfNeeded());
    auto* editor = dynamic_cast<StemistaEditor*> (base.get());
    CHECK (editor != nullptr);
    if (editor == nullptr)
        return;
    // Before `base` goes, whichever way the test ends.
    const struct Close
    {
        StemistaProcessor& p;
        juce::AudioProcessorEditor* editor;
        ~Close() { editor->removeFromDesktop(); p.editorBeingDeleted (editor); }
    } close { p, base.get() };
    juce::WebBrowserComponent* web = nullptr;
    for (auto* child : editor->getChildren())
        if (auto* w = dynamic_cast<juce::WebBrowserComponent*> (child))
            web = w;
    CHECK (web != nullptr);
    if (web == nullptr)
        return;

    // The editor's bottom above the taskbar, its left on the screen's.
    RECT work {};
    SystemParametersInfoW (SPI_GETWORKAREA, 0, &work, 0);
    editor->addToDesktop (0);
    editor->setTopLeftPosition (0, std::min (0, (int) work.bottom - editor->getHeight()));
    editor->setAlwaysOnTop (true);   // over the runner's console window, under the drop window
    editor->setVisible (true);
    editor->toFront (true);
    DropWindow drop;
    drop.setSize (160, 160);
    drop.addToDesktop (0);
    drop.setAlwaysOnTop (true);
    drop.setVisible (true);
    const auto top = (HWND) editor->getPeer()->getNativeHandle();

    CHECK (pumpUntil ([&] { return yes (js (*web, "window.__ready === true")); }, 30000));
    js (*web, "window.__file = " + juce::JSON::toString (juce::var (wav.getFullPathName())));
    std::cout << "  screen " << GetSystemMetrics (SM_CXSCREEN) << " x " << GetSystemMetrics (SM_CYSCREEN) << ", editor at " << editor->getScreenBounds().toString()
              << "\n  inside the editor's window: " << windowTree (top) << "\n";

    // The grip's press point, a little above the strip; the drop window to its right.
    const juce::Point<int> gripAt { 300, editor->getHeight() - DragStrip::kHeight - 150 };
    const auto grip = onScreen (*web, web->getLocalPoint (editor, gripAt));
    drop.setTopLeftPosition (editor->getScreenX() + 650, editor->getScreenY() + gripAt.y - 80);
    pump (200);
    const auto dropAt = onScreen (drop, { 80, 80 });

    mouse (0, grip);
    pump (300);
    POINT cursor {};
    GetCursorPos (&cursor);
    CHECK (cursor.x == grip.x && cursor.y == grip.y);
    if (cursor.x != grip.x || cursor.y != grip.y)
    {
        std::cout << "  the cursor is at " << cursor.x << "," << cursor.y << ", not " << grip.x << "," << grip.y << ": this desktop takes no input\n";
        return;
    }

    /** A press on the grip, a drag to the drop window and a release there; `start` starts the drag
        once the page has seen the press. Then the mouse comes back over the page, buttons up. */
    const auto dragFromPage = [&] (const char* mode, const std::function<bool()>& start, const std::function<bool()>& ended)
    {
        js (*web, juce::String ("window.__events = []; window.__lastButtons = undefined; window.__reply = undefined; window.__mode = '") + mode + "'; true");
        drop.dropped.clear();
        mouse (MOUSEEVENTF_LEFTDOWN, grip);
        const bool pressed = pumpUntil ([&] { return yes (js (*web, "window.__events.includes('pointerdown buttons=1')")); }, 5000);
        GUITHREADINFO info {};
        info.cbSize = sizeof (info);
        GetGUIThreadInfo (GetWindowThreadProcessId (top, nullptr), &info);
        std::cout << "  " << mode << ": the page saw the press " << (pressed ? "yes" : "NO") << ", capture held by "
                  << (info.hwndCapture != nullptr ? className (info.hwndCapture) : juce::String ("nobody")) << "\n";
        const bool started = pressed && start();
        glide (grip, dropAt);
        mouse (MOUSEEVENTF_LEFTUP, dropAt);
        Seen seen;
        seen.ended = started && pumpUntil (ended, 5000);
        pump (500);
        glide (dropAt, { grip.x + 40, grip.y - 40 });
        pump (400);
        seen.page = juce::JSON::parse (js (*web, "window.__state()").toString());
        seen.dropped = drop.dropped;
        std::cout << "  " << mode << ": started " << (started ? "yes" : "NO") << ", ended " << (seen.ended ? "yes" : "NO")
                  << ", dropped " << seen.dropped.joinIntoString (" | ") << ", the page: " << juce::JSON::toString (seen.page, true) << "\n";
        // Whatever the page heard, a click on it leaves it as a fresh page for the next drag.
        mouse (MOUSEEVENTF_LEFTDOWN, grip);
        pump (100);
        mouse (MOUSEEVENTF_LEFTUP, grip);
        pump (300);
        return seen;
    };

    // JUCE's drag alone, without startFileDrag's release: what the page hears from Windows itself.
    std::atomic<bool> rawEnded { false };
    const auto raw = dragFromPage ("raw", [&]
    {
        return juce::DragAndDropContainer::performExternalDragDropOfFiles ({ wav.getFullPathName() }, false, editor, [&] { rawEnded = true; });
    }, [&] { return rawEnded.load(); });
    CHECK (raw.ended);
    CHECK_EQ (raw.dropped.joinIntoString (" | "), wav.getFullPathName());

    // The page's drag.start, as the UI's grips send it.
    const auto before = logText().length();
    const auto fromPage = dragFromPage ("command", [&]
    {
        return pumpUntil ([&] { return logText().substring (before).contains ("drag: started from the page"); }, 5000);
    }, [&] { return logText().substring (before).contains ("drag: ended"); });
    CHECK (fromPage.ended);
    CHECK_EQ (fromPage.dropped.joinIntoString (" | "), wav.getFullPathName());
    juce::StringArray events;
    if (const auto* list = fromPage.page["events"].getArray())
        for (const auto& e : *list)
            events.add (e.toString());
    const auto downAt = events.indexOf ("pointerdown buttons=1");
    CHECK (downAt >= 0);
    int ups = 0;
    for (int i = downAt + 1; i < events.size(); ++i)
        ups += events[i].startsWith ("pointerup") ? 1 : 0;
    CHECK_EQ (ups, 1);
    CHECK ((int) fromPage.page["lastButtons"] == 0 && ! fromPage.page["lastButtons"].isVoid());
    CHECK (! (bool) fromPage.page["active"]);

    // The native strip: a chip pressed, dragged to the drop window and let go there.
    std::shared_ptr<juce::var> reply = std::make_shared<juce::var>();
    editor->handleCommand (juce::JSON::parse (R"({"type":"drag.set","items":[{"id":"vocals","file":)" + juce::JSON::toString (juce::var (wav.getFullPathName()))
                                              + R"(,"label":"VOCALS"}]})"), [reply] (const juce::var& r) { *reply = r; });
    pump (200);
    const auto& strip = editor->dragStrip();
    const auto chip = strip.chipCentre ("VOCALS");
    CHECK (chip.has_value());
    if (! chip)
        return;
    const auto chipAt = onScreen (strip, *chip);
    drop.dropped.clear();
    mouse (0, chipAt);
    pump (200);
    mouse (MOUSEEVENTF_LEFTDOWN, chipAt);
    pump (200);
    glide (chipAt, dropAt);
    mouse (MOUSEEVENTF_LEFTUP, dropAt);
    const bool stripEnded = pumpUntil ([&] { return ! strip.dragInProgress(); }, 5000);
    pump (300);
    const auto& source = juce::Desktop::getInstance().getMainMouseSource();
    std::cout << "  strip: ended " << (stripEnded ? "yes" : "NO") << ", dropped " << drop.dropped.joinIntoString (" | ") << ", JUCE's mouse "
              << (source.isDragging() ? "still dragging" : "not dragging") << (source.getCurrentModifiers().isAnyMouseButtonDown() ? ", a button down" : "") << "\n";
    CHECK (stripEnded);
    CHECK_EQ (drop.dropped.joinIntoString (" | "), wav.getFullPathName());
    CHECK (! source.isDragging());

}

#endif
