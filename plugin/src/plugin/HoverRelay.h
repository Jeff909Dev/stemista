#pragma once

#include <limits>
#include <optional>

/** When the editor tells the page where the mouse is (st_hover, shared/contract.ts EVENT_HOVER).

    WebKit hands a page no mouse move without a button while its window is not the key one
    (WebFrame.cpp: an inactive page passes them to its scrollbars only), so the page gets no
    pointerover and no :hover. In Live the plugin window often is not key: the user works in Live,
    then points at the plugin. AppKit still reports those moves to a tracking area that is active always
    (PlatformSupport.h WebHoverWatch), and the editor passes them on for the page's tooltips.

    It runs on the message thread, which in a plugin is the host's, so it stays cheap. A move only
    replaces `latest`. At each tick of the editor's 30 Hz timer, tick() sends where the mouse is, and
    only when the window is not key, the mouse moved since the last message, and kMinIntervalMs
    passed since then. A mouse that leaves the web view sends one "left". */
class HoverRelay
{
public:
    /** A point of the web view in its CSS pixels, as the page's clientX and clientY. */
    struct Point
    {
        float x = 0, y = 0;
        friend bool operator== (const Point&, const Point&) = default;
    };

    /** Where the mouse is over the web view; nullopt when it is off it, over the strip or out of the window. */
    using Hover = std::optional<Point>;

    static constexpr double kMinIntervalMs = 30.0;

    void mouse (Hover at) noexcept { latest = at; }

    /** Calls `send` with where the mouse is, when the page must hear it now. */
    template <typename Send>
    void tick (bool windowIsKey, double nowMs, Send&& send)
    {
        if (windowIsKey)
        {
            // WebKit gives the page its hover. Once the window is not key, the page hears the mouse again.
            told = std::nullopt;
            return;
        }
        if (latest == told || nowMs - toldAt < kMinIntervalMs)
            return;
        told = latest;
        toldAt = nowMs;
        send (latest);
    }

private:
    Hover latest, told;
    double toldAt = -std::numeric_limits<double>::infinity();
};
