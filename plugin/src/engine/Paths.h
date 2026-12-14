#pragma once

// The per-user folders the plugin shares with the engine (engine/src/stemista_engine/paths.py) and
// its installer: engine.json under the support folder, engine.log and the plugin's own log under the
// logs folder.
//
//   macOS     ~/Library/Application Support/Stemista      ~/Library/Logs/Stemista
//   Windows   <home>\AppData\Local\Stemista                 <home>\AppData\Local\Stemista\Logs
//
// On Windows they come from the home folder, not from %LOCALAPPDATA%, as the engine's do.

#include <juce_core/juce_core.h>

namespace st::paths
{

/** `value` is an absolute path as the engine's Python reads one (pathlib's is_absolute): "/…" on
    macOS; on Windows a drive and its root ("C:\…", "C:/…") or a UNC share ("\\server\share…"),
    never "\home\me" nor "C:home", which juce::File::isAbsolutePath takes. */
inline bool isAbsoluteForEngine (const juce::String& value)
{
   #if JUCE_WINDOWS
    const auto isSeparator = [] (juce::juce_wchar c) { return c == '\\' || c == '/'; };
    if (value.length() >= 3 && juce::CharacterFunctions::isLetter (value[0]) && value[1] == ':' && isSeparator (value[2]))
        return true;
    if (value.length() >= 2 && isSeparator (value[0]) && isSeparator (value[1]))
    {
        const auto parts = juce::StringArray::fromTokens (value.substring (2), "\\/", {});
        return parts.size() >= 2 && parts[0].isNotEmpty() && parts[1].isNotEmpty();
    }
    return false;
   #else
    return value.startsWithChar ('/');
   #endif
}

/** STEMISTA_HOME's value as the home folder, read as the engine reads it (paths.py user_home): a
    leading "~" (alone, "~/…" or "~\…") is `realHome` joined with the rest; then the value counts only
    when it is absolute (isAbsoluteForEngine). Anything else (empty, relative, another user's
    "~name") leaves `realHome`. */
inline juce::File homeFrom (const juce::String& value, const juce::File& realHome)
{
    if (value == "~")
        return realHome;
    if (value.startsWith ("~/") || value.startsWith ("~\\"))
    {
        auto home = realHome;
        for (const auto& part : juce::StringArray::fromTokens (value.substring (2), "\\/", {}))
            if (part.isNotEmpty())
                home = home.getChildFile (part);
        return home;
    }
    return isAbsoluteForEngine (value) ? juce::File (value) : realHome;
}

/** The user's home folder. On Windows STEMISTA_HOME stands in for it (homeFrom), as it does for the
    engine, so the tests keep everything under a scratch home (on macOS JUCE takes CFFIXED_USER_HOME
    for that). */
inline juce::File home()
{
    const auto real = juce::File::getSpecialLocation (juce::File::userHomeDirectory);
   #if JUCE_WINDOWS
    return homeFrom (juce::SystemStats::getEnvironmentVariable ("STEMISTA_HOME", {}), real);
   #else
    return real;
   #endif
}

/** engine.json, the engine's settings, jobs, songs, models and venv, and the web view's profile. */
inline juce::File support (const juce::File& home)
{
   #if JUCE_WINDOWS
    return home.getChildFile ("AppData/Local/Stemista");
   #else
    return home.getChildFile ("Library/Application Support/Stemista");
   #endif
}

/** engine.log and stemista.log. */
inline juce::File logs (const juce::File& home)
{
   #if JUCE_WINDOWS
    return support (home).getChildFile ("Logs");
   #else
    return home.getChildFile ("Library/Logs/Stemista");
   #endif
}

/** "~", "~/…" (and on Windows "~\…") in the home folder; any other path as JUCE reads it. On macOS
    JUCE expands "~" itself. */
inline juce::File expandHome (const juce::String& path)
{
   #if JUCE_WINDOWS
    if (path == "~")
        return home();
    if (path.startsWith ("~/") || path.startsWith ("~\\"))
        return home().getChildFile (path.substring (2));
   #endif
    return juce::File (path);
}

/** A path the plugin can open as it is: absolute, or (as the engine's default stems folder,
    "~/Music/Stemista") in the home folder. */
inline bool isAbsoluteOrHome (const juce::String& path)
{
   #if JUCE_WINDOWS
    if (path == "~" || path.startsWith ("~/") || path.startsWith ("~\\"))
        return true;
   #endif
    return juce::File::isAbsolutePath (path);
}

} // namespace st::paths
