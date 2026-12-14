#pragma once

// A stand-in for stemista-engine: HTTP on an ephemeral port of 127.0.0.1, one thread per
// connection. No test touches 9882, where the real engine listens.

#include <juce_core/juce_core.h>

#include <atomic>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace enginetest
{

struct Request
{
    std::string method, path, body;
};

/** A port nobody listens on. */
inline int deadPort()
{
    juce::StreamingSocket s;
    s.createListener (0, "127.0.0.1");
    const int port = s.getBoundPort();
    s.close();
    return port;
}

/** A whole HTTP reply with a JSON body. */
inline std::string reply (int status, const std::string& json)
{
    return "HTTP/1.1 " + std::to_string (status) + " X\r\nContent-Type: application/json\r\nContent-Length: "
         + std::to_string (json.size()) + "\r\nConnection: close\r\n\r\n" + json;
}

class FakeHttp
{
public:
    /** The raw reply to send, or nullopt to say nothing until the server goes. */
    using Handler = std::function<std::optional<std::string> (const Request&)>;

    /** On an ephemeral port, or on `listenPort` (the fake engine's); `port` is -1 when it is taken. */
    explicit FakeHttp (Handler h, int listenPort = 0) : handler (std::move (h))
    {
        listener.createListener (listenPort, "127.0.0.1");
        port = listener.getBoundPort();
        acceptor = std::thread ([this] { acceptLoop(); });
    }

    ~FakeHttp()
    {
        quit = true;
        acceptor.join();
        listener.close();
        std::vector<std::thread> threads;
        {
            const std::lock_guard<std::mutex> g (lock);
            threads.swap (clients);
        }
        for (auto& t : threads)
            t.join();
    }

    std::vector<Request> received() const
    {
        const std::lock_guard<std::mutex> g (lock);
        return requests;
    }

    int port = 0;

private:
    void acceptLoop()
    {
        while (! quit)
        {
            if (listener.waitUntilReady (true, 50) <= 0)
                continue;
            std::unique_ptr<juce::StreamingSocket> client (listener.waitForNextConnection());
            if (client == nullptr)
                continue;
            const std::lock_guard<std::mutex> g (lock);
            clients.emplace_back ([this, c = std::shared_ptr<juce::StreamingSocket> (std::move (client))] { serve (*c); });
        }
    }

    void serve (juce::StreamingSocket& socket)
    {
        std::string raw;
        char buffer[4096];
        size_t headEnd = std::string::npos, want = 0;
        while (! quit)
        {
            if (socket.waitUntilReady (true, 50) <= 0)
                continue;
            const int n = socket.read (buffer, sizeof (buffer), false);
            if (n <= 0)
                return;
            raw.append (buffer, (size_t) n);
            if (headEnd == std::string::npos && (headEnd = raw.find ("\r\n\r\n")) != std::string::npos)
                if (const auto at = raw.find ("Content-Length: "); at != std::string::npos && at < headEnd)
                    want = (size_t) std::stoul (raw.substr (at + 16));
            if (headEnd != std::string::npos && raw.size() >= headEnd + 4 + want)
                break;
        }
        if (quit)
            return;
        const auto line = raw.substr (0, raw.find ("\r\n"));
        const auto space = line.find (' ');
        Request request { line.substr (0, space), line.substr (space + 1, line.rfind (' ') - space - 1), raw.substr (headEnd + 4, want) };
        {
            const std::lock_guard<std::mutex> g (lock);
            requests.push_back (request);
        }
        if (const auto out = handler (request))
            socket.write (out->data(), (int) out->size());
        else
            while (! quit)
                std::this_thread::sleep_for (std::chrono::milliseconds (20));
    }

    Handler handler;
    juce::StreamingSocket listener;
    std::atomic<bool> quit { false };
    mutable std::mutex lock;
    std::vector<std::thread> clients;
    std::vector<Request> requests;
    std::thread acceptor;
};

} // namespace enginetest
