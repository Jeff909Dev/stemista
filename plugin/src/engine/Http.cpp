#include "Http.h"

#include <juce_core/juce_core.h>

#if ! JUCE_WINDOWS
 #include <sys/socket.h>
#endif

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <optional>

namespace st::http
{

namespace
{
    constexpr int kConnectMs = 1000;
    constexpr int kSliceMs = 100;

    std::string lower (std::string s)
    {
        for (auto& c : s)
            c = (char) std::tolower ((unsigned char) c);
        return s;
    }

    /** The value of header `name` (lower case) in `head`, the reply's lines after the status line. */
    std::optional<std::string> header (const std::string& head, const std::string& name)
    {
        size_t at = head.find ("\r\n");
        while (at != std::string::npos && at + 2 < head.size())
        {
            const size_t start = at + 2;
            const size_t end = head.find ("\r\n", start);
            const auto line = head.substr (start, end == std::string::npos ? std::string::npos : end - start);
            if (const auto colon = line.find (':'); colon != std::string::npos && lower (line.substr (0, colon)) == name)
            {
                auto value = line.substr (colon + 1);
                value.erase (0, value.find_first_not_of (" \t"));
                value.erase (value.find_last_not_of (" \t") + 1);
                return value;
            }
            at = end;
        }
        return std::nullopt;
    }

    /** A chunked body decoded, or nullopt while it is not whole. */
    std::optional<std::string> dechunk (const std::string& raw)
    {
        std::string out;
        size_t at = 0;
        for (;;)
        {
            const auto eol = raw.find ("\r\n", at);
            if (eol == std::string::npos)
                return std::nullopt;
            const auto size = std::strtoul (raw.substr (at, eol - at).c_str(), nullptr, 16);
            at = eol + 2;
            if (size == 0)
                return out;
            if (raw.size() < at + size + 2)
                return std::nullopt;
            out.append (raw, at, size);
            at += size + 2;
        }
    }

    /** The reply in `raw` once it is whole: its head is in, and its body is as long as the head says. */
    std::optional<Response> whole (const std::string& raw, bool closed, std::string& problem)
    {
        const auto headEnd = raw.find ("\r\n\r\n");
        if (headEnd == std::string::npos)
        {
            if (closed)
                problem = raw.empty() ? "the connection closed with no reply" : "the reply has no end of headers";
            return std::nullopt;
        }
        const auto head = raw.substr (0, headEnd);
        int status = 0;
        if (head.rfind ("HTTP/1.", 0) != 0 || std::sscanf (head.c_str() + 8, " %d", &status) != 1 || status < 100 || status > 599)
        {
            problem = "not an HTTP reply: " + head.substr (0, 40);
            return std::nullopt;
        }
        const auto body = raw.substr (headEnd + 4);
        if (lower (header (head, "transfer-encoding").value_or ("")) == "chunked")
        {
            if (auto decoded = dechunk (body))
                return Response { status, *decoded };
            if (closed)
                problem = "the chunked reply ended early";
            return std::nullopt;
        }
        if (const auto length = header (head, "content-length"))
        {
            const auto want = (size_t) std::strtoull (length->c_str(), nullptr, 10);
            if (body.size() >= want)
                return Response { status, body.substr (0, want) };
            if (closed)
                problem = "the reply ended before its Content-Length";
            return std::nullopt;
        }
        // No length: the body runs to the end of the connection.
        if (closed)
            return Response { status, body };
        return std::nullopt;
    }
}

Result request (int port, const std::string& method, const std::string& path, const std::string& body,
                int timeoutMs, const Cancelled& cancelled)
{
    const auto deadline = juce::Time::getMillisecondCounterHiRes() + timeoutMs;
    juce::StreamingSocket socket;
    if (! socket.connect ("127.0.0.1", port, std::min (kConnectMs, timeoutMs)))
        return Error { Failure::refused, "nothing answers on 127.0.0.1:" + std::to_string (port) };
   #ifdef SO_NOSIGPIPE
    // An engine that goes away mid-request must not raise SIGPIPE in the host: send() fails instead.
    // (Windows has no SIGPIPE.)
    const int one = 1;
    ::setsockopt (socket.getRawSocketHandle(), SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof (one));
   #endif

    std::string out = method + " " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string (port)
                    + "\r\nConnection: close\r\nAccept: application/json\r\n";
    if (! body.empty() || method == "POST" || method == "PUT" || method == "PATCH")
        out += "Content-Type: application/json\r\nContent-Length: " + std::to_string (body.size()) + "\r\n";
    out += "\r\n" + body;
    if (socket.write (out.data(), (int) out.size()) != (int) out.size())
        return Error { Failure::protocol, "the request could not be sent" };

    std::string raw;
    char buffer[16384];
    for (;;)
    {
        if (cancelled && cancelled())
            return Error { Failure::cancelled, "cancelled" };
        if (juce::Time::getMillisecondCounterHiRes() > deadline)
            return Error { Failure::timeout, "no reply in time" };
        const int ready = socket.waitUntilReady (true, kSliceMs);
        if (ready < 0)
            return Error { Failure::protocol, "the connection failed" };
        if (ready == 0)
            continue;
        const int n = socket.read (buffer, (int) sizeof (buffer), false);
        if (n < 0)
            return Error { Failure::protocol, "the connection failed" };
        raw.append (buffer, (size_t) std::max (0, n));
        std::string problem;
        if (auto response = whole (raw, n == 0, problem))
            return *response;
        if (! problem.empty())
            return Error { Failure::protocol, problem };
    }
}

} // namespace st::http
