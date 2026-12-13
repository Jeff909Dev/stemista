#include "Test.h"

#include "../src/plugin/HoverRelay.h"

namespace
{
    constexpr HoverRelay::Point kKeep { 38.5f, 112 };
    constexpr HoverRelay::Point kDice { 120, 112 };

    /** What one tick of the editor's timer sends the page: "nothing", "left", or the point as "x,y". */
    std::string tick (HoverRelay& relay, bool windowIsKey, double nowMs)
    {
        std::string sent = "nothing";
        relay.tick (windowIsKey, nowMs, [&] (HoverRelay::Hover at)
        {
            std::ostringstream s;
            if (at)
                s << at->x << "," << at->y;
            else
                s << "left";
            sent = s.str();
        });
        return sent;
    }
}

TEST_CASE ("hoverRelay: while the window is not key, a move goes to the page at the next tick, and a still mouse sends nothing")
{
    HoverRelay relay;
    CHECK_EQ (tick (relay, false, 0), "nothing");   // the mouse never came over the web view
    relay.mouse (kKeep);
    CHECK_EQ (tick (relay, false, 100), "38.5,112");
    CHECK_EQ (tick (relay, false, 200), "nothing");
    relay.mouse (kKeep);   // AppKit again, the mouse where it was
    CHECK_EQ (tick (relay, false, 300), "nothing");
}

TEST_CASE ("hoverRelay: while the window is key nothing goes, WebKit gives the page its hover; once it is not, the page hears where the mouse is")
{
    HoverRelay relay;
    relay.mouse (kKeep);
    CHECK_EQ (tick (relay, true, 0), "nothing");
    CHECK_EQ (tick (relay, true, 100), "nothing");
    CHECK_EQ (tick (relay, false, 200), "38.5,112");

    // Key again and back, the mouse still on KEEP: the page hears it again, as WebKit may have moved it meanwhile.
    CHECK_EQ (tick (relay, true, 300), "nothing");
    CHECK_EQ (tick (relay, false, 400), "38.5,112");
}

TEST_CASE ("hoverRelay: at most one message per kMinIntervalMs, the latest point")
{
    HoverRelay relay;
    relay.mouse (kKeep);
    CHECK_EQ (tick (relay, false, 1000), "38.5,112");
    relay.mouse (HoverRelay::Point { 80, 112 });
    relay.mouse (kDice);
    CHECK_EQ (tick (relay, false, 1000 + HoverRelay::kMinIntervalMs - 1), "nothing");
    CHECK_EQ (tick (relay, false, 1000 + HoverRelay::kMinIntervalMs), "120,112");
}

TEST_CASE ("hoverRelay: the mouse leaving the web view or the window sends one left")
{
    HoverRelay relay;
    relay.mouse (kKeep);
    CHECK_EQ (tick (relay, false, 0), "38.5,112");
    relay.mouse (std::nullopt);
    CHECK_EQ (tick (relay, false, 100), "left");
    CHECK_EQ (tick (relay, false, 200), "nothing");
    CHECK_EQ (tick (relay, false, 300), "nothing");
}
