#pragma once

// A minimal HTTP/1.1 client for the engine on 127.0.0.1: one request per connection
// (Connection: close), a JSON body or none, and a reply read whole. It runs on the caller's thread,
// which is never the message thread or the audio thread, and checks `cancelled` every 100 ms.

#include <functional>
#include <string>
#include <variant>

namespace st::http
{

struct Response
{
    int status = 0;
    std::string body;
};

enum class Failure
{
    /** Nothing listens on the port: the connection was refused or never made. */
    refused,
    /** Connected, but no whole reply before the deadline. */
    timeout,
    cancelled,
    /** Connected, but what came back is not an HTTP reply. */
    protocol
};

struct Error
{
    Failure kind;
    std::string detail;
};

using Result = std::variant<Response, Error>;
using Cancelled = std::function<bool()>;

/** One request to 127.0.0.1:port. `body` goes as application/json when it is not empty. */
Result request (int port, const std::string& method, const std::string& path, const std::string& body,
                int timeoutMs, const Cancelled& cancelled);

} // namespace st::http
