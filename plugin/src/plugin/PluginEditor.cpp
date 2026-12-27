#include "PluginEditor.h"

#include "../bridge/Contract.h"
#include "PlatformSupport.h"

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#endif

namespace
{
    const char* mimeFor (const juce::String& path)
    {
        const auto ext = path.fromLastOccurrenceOf (".", false, false).toLowerCase();
        if (ext == "html") return "text/html";
        if (ext == "js" || ext == "mjs") return "text/javascript";
        if (ext == "css") return "text/css";
        if (ext == "json" || ext == "map") return "application/json";
        if (ext == "svg") return "image/svg+xml";
        if (ext == "png") return "image/png";
        if (ext == "jpg" || ext == "jpeg") return "image/jpeg";
        if (ext == "woff2") return "font/woff2";
        if (ext == "woff") return "font/woff";
        if (ext == "ttf") return "font/ttf";
        if (ext == "ico") return "image/x-icon";
        if (ext == "wasm") return "application/wasm";
        return "text/plain";
    }

    /** This binary's own file: the plugin's DLL inside the host's process, the Standalone's exe, the
        test binary. On Windows resolved from an address inside this binary, never from the host's
        executable (the family's lesson in FL Studio): WebView2Loader.dll and the webapp are found
        next to it. */
    juce::File thisModule()
    {
       #if JUCE_WINDOWS
        static int anchor = 0;
        HMODULE module = nullptr;
        if (GetModuleHandleExW (GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                reinterpret_cast<LPCWSTR> (&anchor), &module) != 0 && module != nullptr)
        {
            std::vector<wchar_t> path (32768);
            const auto length = GetModuleFileNameW (module, path.data(), (DWORD) path.size());
            if (length != 0 && length < path.size())
                return juce::File (juce::String (path.data(), (size_t) length));
        }
       #endif
        return juce::File::getSpecialLocation (juce::File::currentApplicationFile);
    }

    /** The webapp build-plugin.mjs copied next to this binary: Contents/Resources/webapp of the bundle
        it lives in (.vst3, .component or .app; on Windows Stemista.vst3/Contents/x86_64-win/Stemista.vst3
        is inside the bundle too), or, for the Windows Standalone, the webapp folder beside its exe. */
    juce::File findWebRoot()
    {
        auto f = thisModule();
       #if JUCE_WINDOWS
        if (auto beside = f.getSiblingFile ("webapp"); beside.isDirectory())
            return beside;
       #endif
        for (int i = 0; i < 6 && f != f.getParentDirectory(); ++i, f = f.getParentDirectory())
            if (auto root = f.getChildFile ("Contents/Resources/webapp"); root.isDirectory())
                return root;
        return {};
    }
}

StemistaEditor::StemistaEditor (StemistaProcessor& p)
    : AudioProcessorEditor (&p), owner (p), webRoot (findWebRoot())
{
    setResizable (false, false);
    setSize (kWebWidth, kWebHeight + DragStrip::kHeight);

    if (! webRoot.isDirectory())
        owner.log ("editor: webapp not found next to " + thisModule().getFullPathName());

    juce::Component::SafePointer<StemistaEditor> safe (this);
    const auto root = webRoot;
   #if JUCE_MAC
    // The verification hook hides its window, which only macOS can do here: elsewhere it never runs.
    const bool standalone = p.wrapperType == juce::AudioProcessor::wrapperType_Standalone;
    if (const auto steps = juce::SystemStats::getEnvironmentVariable ("STEMISTA_STEPS", {}); standalone && steps.isNotEmpty())
    {
        stepsFile = juce::File (steps);
        keepTestAppInBackground();
    }
   #endif

   #if JUCE_WINDOWS
    // WebView2 keeps its profile here; made up front, so creating its environment never fails on a
    // folder that is not there.
    const auto webViewData = st::paths::support (st::paths::home()).getChildFile ("WebView2");
    webViewData.createDirectory();
   #endif
    auto options = juce::WebBrowserComponent::Options {}
       #if JUCE_WINDOWS
        // Loaded at run time through the WebView2Loader.dll beside this binary: the statically linked
        // loader cannot find the Edge runtime inside some hosts, and JUCE then falls back to Internet
        // Explorer, whose page stays blank.
        .withBackend (juce::WebBrowserComponent::Options::Backend::webview2)
        .withWinWebView2Options (juce::WebBrowserComponent::Options::WinWebView2 {}
                                     .withDLLLocation (thisModule().getSiblingFile ("WebView2Loader.dll"))
                                     .withUserDataFolder (webViewData)
                                     .withStatusBarDisabled()
                                     .withBuiltInErrorPageDisabled()
                                     .withBackgroundColour (juce::Colour (0xff0e0e10)))
       #endif
        .withKeepPageLoadedWhenBrowserIsHidden()
        .withNativeIntegrationEnabled (true)
        .withInitialisationData ("pluginVersion", JucePlugin_VersionString)
        .withInitialisationData ("pluginBuild", StemistaProcessor::buildLabel())
        .withInitialisationData ("wrapper", juce::AudioProcessor::getWrapperTypeDescription (p.wrapperType))
        .withResourceProvider ([root] (const juce::String& url) -> std::optional<juce::WebBrowserComponent::Resource>
        {
            const auto path = url.isEmpty() || url == "/" ? juce::String ("/index.html") : url.upToFirstOccurrenceOf ("?", false, false);
            const auto file = root.getChildFile (path.substring (1));
            // getChildFile resolves "..": serve only what is inside the webapp folder.
            if (! file.isAChildOf (root) || ! file.existsAsFile())
                return std::nullopt;
            juce::MemoryBlock mb;
            file.loadFileAsData (mb);
            std::vector<std::byte> bytes (mb.getSize());
            std::memcpy (bytes.data(), mb.getData(), mb.getSize());
            return juce::WebBrowserComponent::Resource { std::move (bytes), mimeFor (path) };
        })
        .withNativeFunction (st::kNativeCommand, [safe] (const juce::Array<juce::var>& args, Completion done)
        {
            if (auto* self = safe.getComponent())
                self->handleCommand (args.isEmpty() ? juce::var() : args[0], std::move (done));
            else
                done (st::bridge::failure ("Editor closed"));
        });
    if (stepsFile != juce::File())
        options = options.withNativeFunction ("st_test", [safe] (const juce::Array<juce::var>& args, Completion done)
        {
            if (auto* self = safe.getComponent())
                self->handleTest (args.isEmpty() ? juce::var() : args[0], std::move (done));
            else
                done (st::bridge::failure ("Editor closed"));
        });

    web = std::make_unique<juce::WebBrowserComponent> (options);
    addAndMakeVisible (*web);

    strip.log = [this] (const juce::String& line) { owner.log (line); };
    strip.onEnter = [this]
    {
        if (web != nullptr && uiReady)
            web->emitEventIfBrowserIsVisible (st::kEventStrip, juce::var());
    };
    // The chips' WAVs are the engine's renders, already on disk: a drag carries them as they are.
    strip.prepareFiles = [this] (const std::vector<std::string>& ids, juce::String& error)
    {
        juce::Array<juce::File> files;
        for (const auto& id : ids)
            for (const auto& item : owner.dragItems)
                if (item.id == id)
                {
                    if (! item.file.existsAsFile())
                    {
                        error = "missing " + item.file.getFullPathName();
                        return juce::Array<juce::File>();
                    }
                    files.add (item.file);
                }
        return files;
    };
    showDragItems();
    addAndMakeVisible (strip);

    const auto url = juce::WebBrowserComponent::getResourceProviderRoot();
    resized();
    web->goToURL (url);
    owner.log ("editor: open " + url);
    startTimerHz (30);
}

StemistaEditor::~StemistaEditor()
{
    stopTimer();
}

void StemistaEditor::paint (juce::Graphics& g)
{
    g.fillAll (juce::Colour (0xff0e0e10));
}

void StemistaEditor::resized()
{
    auto area = getLocalBounds();
    strip.setBounds (area.removeFromBottom (DragStrip::kHeight));
    if (web != nullptr)
        web->setBounds (area);
}

void StemistaEditor::timerCallback()
{
    if (web == nullptr)
        return;
    web->emitEventIfBrowserIsVisible (st::kEventTransport, st::bridge::toVar (owner.transportTick()));
    if (! uiReady)
        return;
    sendState();
    relayHover();
}

void StemistaEditor::relayHover()
{
    if (hoverWatch == nullptr)
        hoverWatch = WebHoverWatch::start (*this, [this] (HoverRelay::Hover at) { hover.mouse (at); });
    if (hoverWatch == nullptr)
        return;
    // For the page's tooltips, and for the loop it cuts as the mouse comes to a way out: CSS :hover follows WebKit alone, so in a window that is not key
    // no control lights up under the mouse.
    hover.tick (hoverWatch->windowIsKey(), juce::Time::getMillisecondCounterHiRes(), [this] (HoverRelay::Hover at)
    {
        juce::var point;   // null: the mouse left the web view
        if (at)
        {
            auto* o = new juce::DynamicObject();
            o->setProperty ("x", (double) at->x);
            o->setProperty ("y", (double) at->y);
            point = juce::var (o);
        }
        web->emitEventIfBrowserIsVisible (st::kEventHover, point);
    });
}

void StemistaEditor::sendState (bool always)
{
    auto state = owner.pluginState();
    if (! always && state == sentState)
        return;
    if (web != nullptr)
        web->emitEventIfBrowserIsVisible (st::kEventState, st::bridge::toVar (state));
    sentState = std::move (state);
}

void StemistaEditor::showDragItems()
{
    std::vector<DragStrip::Chip> chips;
    for (const auto& item : owner.dragItems)
        chips.push_back ({ item.id, item.label, item.file.existsAsFile(), item.toMake() });
    strip.setChips (std::move (chips));
}

void StemistaEditor::handleCommand (const juce::var& value, Completion done)
{
    auto parsed = st::bridge::parseCommand (value);
    if (auto* error = std::get_if<std::string> (&parsed))
    {
        done (st::bridge::failure (*error));
        return;
    }

    std::visit ([&] (const auto& command)
    {
        using C = std::decay_t<decltype (command)>;
        if constexpr (std::is_same_v<C, st::cmd::UiReady>)
        {
            uiReady = true;
            sendState (true);
            done (st::bridge::ok());
            maybeRunSteps();
        }
        else if constexpr (std::is_same_v<C, st::cmd::Engine>)
        {
            owner.engineRequest (command, later (std::move (done)));
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsLoad>)
        {
            owner.loadStems (command, later (std::move (done)));
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsUnload>)
        {
            owner.unloadStems();
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsPlay>)
        {
            const auto problem = owner.playStems (command);
            done (problem ? st::bridge::failure (*problem) : st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsStop>)
        {
            owner.stopStems();
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsMix>)
        {
            owner.mixStem (command);
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsLoop>)
        {
            owner.setLoop (command.loop);
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::StemsFollow>)
        {
            owner.setFollow (command.follow);
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::DragSet>)
        {
            owner.dragItems = command.items;
            showDragItems();
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::DragStart>)
        {
            juce::StringArray paths;
            for (const auto& f : command.files)
            {
                if (! f.existsAsFile())
                    return done (st::bridge::failure ("Not found: " + f.getFullPathName().toStdString()));
                paths.add (f.getFullPathName());
            }
            juce::String why;
            const int eventType = currentEventType();
            const bool started = startFileDrag (*this, paths, [safe = juce::Component::SafePointer<StemistaEditor> (this)]
            {
                if (safe != nullptr)
                    safe->owner.log ("drag: ended");
            }, why);
            owner.log ("drag: " + juce::String (started ? "started" : "NOT started (" + why + ")") + " from the page, event type "
                       + juce::String (eventType) + ", " + paths.joinIntoString (" | "));
            done (started ? st::bridge::ok() : st::bridge::failure (why.toStdString()));
        }
        else if constexpr (std::is_same_v<C, st::cmd::StateSave>)
        {
            owner.saveUi (juce::JSON::toString (command.ui, true));
            done (st::bridge::ok());
        }
        else if constexpr (std::is_same_v<C, st::cmd::Reveal>)
        {
            if (! command.file.exists())
                return done (st::bridge::failure ("Not found: " + command.file.getFullPathName().toStdString()));
            command.file.revealToUser();
            done (st::bridge::ok());
        }
    }, std::get<st::Command> (parsed));

    // What the command changed reaches the page now, not at the next tick.
    if (uiReady)
        sendState();
}

StemistaProcessor::Reply StemistaEditor::later (Completion completion)
{
    // The page that asked is gone with its editor: nobody to answer.
    return [safe = juce::Component::SafePointer<StemistaEditor> (this), done = std::move (completion)] (const juce::var& result)
    {
        if (safe != nullptr)
        {
            done (result);
            if (safe->uiReady)
                safe->sendState();
        }
    };
}

// --- STEMISTA_STEPS ---------------------------------------------------------------------------------

void StemistaEditor::parentHierarchyChanged()
{
    // In the Standalone's window, before it first shows: a run never shows the user a window.
    if (stepsFile != juce::File())
        hideTestWindow (*this);
}

void StemistaEditor::maybeRunSteps()
{
    if (stepsStarted || stepsFile == juce::File() || ! uiReady)
        return;
    stepsStarted = true;
    owner.log ("steps: running " + stepsFile.getFullPathName());
    // Hidden again, now that the web view is in the window: its occlusion must not stop WebKit.
    hideTestWindow (*this);
    ignoreSystemMouse();
    web->evaluateJavascript (stepsFile.loadFileAsString(), [safe = juce::Component::SafePointer<StemistaEditor> (this)] (juce::WebBrowserComponent::EvaluationResult r)
    {
        if (auto* self = safe.getComponent(); self != nullptr && r.getError() != nullptr)
            self->owner.log ("steps: the file did not run: " + r.getError()->message);
    });
}

void StemistaEditor::writeSnapshot (const juce::File& file, std::function<void (bool)> done)
{
    juce::Component::SafePointer<StemistaEditor> safe (this);
    snapshotWebView (*this, [safe, file, done = std::move (done)] (juce::Image webImage)
    {
        auto* self = safe.getComponent();
        if (self == nullptr)
            return done (false);
        if (! webImage.isValid())
        {
            self->owner.log ("snapshot: no web view image");
            return done (false);
        }
        const float scale = (float) webImage.getWidth() / (float) std::max (1, self->web->getWidth());
        juce::Image shot (juce::Image::ARGB, juce::roundToInt ((float) self->getWidth() * scale), juce::roundToInt ((float) self->getHeight() * scale), true);
        {
            juce::Graphics g (shot);
            g.drawImageAt (webImage, 0, 0);
            g.addTransform (juce::AffineTransform::scale (scale).translated (0.0f, (float) self->strip.getY() * scale));
            g.reduceClipRegion (self->strip.getLocalBounds());   // the strip's fillAll must not cover the page
            self->strip.paintEntireComponent (g, true);
        }
        file.deleteFile();
        juce::FileOutputStream out (file);
        const bool ok = out.openedOk() && juce::PNGImageFormat().writeImageToStream (shot, out);
        self->owner.log ("snapshot: " + juce::String (ok ? "wrote " : "FAILED ") + file.getFullPathName() + " ("
                         + juce::String (shot.getWidth()) + "x" + juce::String (shot.getHeight()) + ")");
        done (ok);
    });
}

void StemistaEditor::handleTest (const juce::var& request, Completion done)
{
    const auto op = request["op"].toString();
    if (op == "snapshot")
    {
        // A plain name only: the picture lands next to the steps file and nowhere else.
        const auto name = request["name"].toString();
        if (name.isEmpty() || ! name.containsOnly ("abcdefghijklmnopqrstuvwxyz0123456789-"))
            return done (st::bridge::failure ("snapshot: bad name " + name.toStdString()));
        writeSnapshot (stepsFile.getSiblingFile (name + ".png"), [done] (bool ok)
        {
            done (ok ? st::bridge::ok() : st::bridge::failure ("snapshot: not written"));
        });
    }
    else if (op == "audio")
    {
        // The audio thread these runs lack (they open no device), for `seconds`, in real time.
        juce::Component::SafePointer<StemistaEditor> safe (this);
        if (! owner.playWithoutDevice ((double) request["seconds"], [safe, done] { if (safe != nullptr) done (st::bridge::ok()); }))
            done (st::bridge::failure ("audio: already playing"));
    }
    else if (op == "log")
    {
        owner.log ("steps: " + request["line"].toString());
        done (st::bridge::ok());
    }
    else if (op == "quit")
    {
        stepsFile.getSiblingFile ("report.json").replaceWithText (juce::JSON::toString (request["report"]));
        owner.log ("steps: done, " + juce::String (systemMouseIgnored()) + " mouse events from macOS ignored");
        done (st::bridge::ok());
        // As if the user quit with Cmd-Q: the Standalone saves its settings and state the way it always does.
        juce::MessageManager::callAsync ([]
        {
            if (auto* app = juce::JUCEApplicationBase::getInstance())
                app->systemRequestedQuit();
        });
    }
    else
    {
        done (st::bridge::failure ("st_test: unknown op " + op.toStdString()));
    }
}
