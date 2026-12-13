// The `engine` command's client and launcher: the engine's reply reaches the UI as it is, a silent
// engine times out, and an engine that is not running is started from engine.json, once, detached
// from the host. Every engine here is a fake on an ephemeral port: no test touches 9882.

#include "Test.h"

#include "FakeHttp.h"

#include "../src/engine/EngineClient.h"

#include <unistd.h>

using namespace st::engine;
using namespace enginetest;

namespace
{
    double nowMs() { return juce::Time::getMillisecondCounterHiRes(); }

    std::string show (const juce::var& v) { return juce::JSON::toString (v, true).toStdString(); }

    std::string errorOf (const EngineClient::Result& r)
    {
        const auto* e = std::get_if<std::string> (&r);
        return e != nullptr ? *e : "<a reply, status " + std::to_string (std::get<EngineClient::Reply> (r).status) + ">";
    }

    EngineClient::Reply replyOf (const EngineClient::Result& r)
    {
        if (const auto* reply = std::get_if<EngineClient::Reply> (&r))
            return *reply;
        sttest::fail (__FILE__, __LINE__, "no reply: " + errorOf (r));
        return {};
    }

    /** A home of the test's own, under the scratch home TestMain set. */
    juce::File freshHome()
    {
        auto home = juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("engine-" + juce::Uuid().toString().substring (0, 8));
        home.getChildFile ("Library/Application Support/Stemista").createDirectory();
        return home;
    }

    juce::File python3()
    {
        for (const auto& dir : juce::StringArray::fromTokens (juce::SystemStats::getEnvironmentVariable ("PATH", "/usr/bin"), ":", {}))
            if (const auto f = juce::File (dir).getChildFile ("python3"); juce::File::isAbsolutePath (dir) && f.existsAsFile())
                return f;
        return juce::File ("/usr/bin/python3");
    }

    /** A stub engine: `serve` answers /health, /whoami (its pid, parent and session) and POST /quit;
        `die` says why and exits at once. It never outlives a test run by more than 30 s. */
    const char* const kStub = R"PY(
import http.server, json, os, sys, threading, time
port, mode = int(sys.argv[1]), sys.argv[2]
print(f"stub engine {mode} on {port}", flush=True)
if mode == "die":
    print("boom: no model", flush=True)
    sys.exit(1)

class Handler(http.server.BaseHTTPRequestHandler):
    def send(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.path == "/whoami":
            self.send({"pid": os.getpid(), "ppid": os.getppid(), "sid": os.getsid(0), "envPort": os.environ.get("STEMISTA_PORT", "")})
        else:
            self.send({"version": "stub"})
    def do_POST(self):
        self.send({"ok": True})
        if self.path == "/quit":
            threading.Thread(target=lambda: (time.sleep(0.05), os._exit(0))).start()
    def log_message(self, *args):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
threading.Timer(30, lambda: os._exit(0)).start()
server.serve_forever()
)PY";

    /** engine.json in `home` that starts the stub in `mode` on `port`. */
    void writeStubConfig (const juce::File& home, int port, const char* mode)
    {
        const auto stub = home.getChildFile ("stub_engine.py");
        stub.replaceWithText (kStub);
        auto* o = new juce::DynamicObject();
        o->setProperty ("python", python3().getFullPathName());
        o->setProperty ("args", juce::Array<juce::var> { "-I", stub.getFullPathName(), juce::String (port), mode });
        o->setProperty ("port", port);
        home.getChildFile ("Library/Application Support/Stemista/engine.json").replaceWithText (juce::JSON::toString (juce::var (o)));
    }

    EngineClient::Options options (const juce::File& home, int port)
    {
        EngineClient::Options o;
        o.home = home;
        o.port = port;
        o.startTimeoutMs = 20000;
        o.requestTimeoutMs = 5000;
        return o;
    }
}

TEST_CASE ("engine: the engine's reply reaches the UI as it is, status and JSON, after one /health check")
{
    FakeHttp engine ([] (const Request& r) -> std::optional<std::string>
    {
        if (r.path == "/health")
            return reply (200, R"({"version":"0.1.0"})");
        if (r.path == "/jobs")
            return reply (422, R"({"error":"No YouTube link in the text","fix":"Paste a watch, youtu.be or shorts link"})");
        if (r.path == "/songs")   // chunked, as uvicorn may send it
            return std::string ("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"song\r\n7\r\ns\":[]}\r\n0\r\n\r\n");
        return std::string ("HTTP/1.1 204 No Content\r\n\r\n");
    });
    EngineClient client (options (freshHome(), engine.port));

    const auto job = replyOf (client.call ("POST", "/jobs", juce::JSON::parse (R"({"text":"hello","layout":4,"quality":"fast"})"), {}));
    CHECK_EQ (job.status, 422);
    CHECK_EQ (show (job.json), show (juce::JSON::parse (R"({"error":"No YouTube link in the text","fix":"Paste a watch, youtu.be or shorts link"})")));

    const auto songs = replyOf (client.call ("GET", "/songs", {}, {}));
    CHECK_EQ (songs.status, 200);
    CHECK_EQ (show (songs.json), show (juce::JSON::parse (R"({"songs":[]})")));

    const auto removed = replyOf (client.call ("DELETE", "/jobs/j1", {}, {}));
    CHECK_EQ (removed.status, 204);
    CHECK (removed.json.isVoid());

    const auto got = engine.received();
    CHECK_EQ (got.size(), (size_t) 4);
    if (got.size() == 4)
    {
        CHECK_EQ (got[0].path, std::string ("/health"));
        CHECK_EQ (got[1].method + " " + got[1].path, std::string ("POST /jobs"));
        CHECK_EQ (show (juce::JSON::parse (got[1].body)), show (juce::JSON::parse (R"({"text":"hello","layout":4,"quality":"fast"})")));
        CHECK_EQ (got[3].method + " " + got[3].path, std::string ("DELETE /jobs/j1"));
    }
    CHECK_EQ (client.launches(), 0);
}

TEST_CASE ("engine: a request the engine never answers fails at the timeout, and starts no engine")
{
    FakeHttp engine ([] (const Request& r) -> std::optional<std::string>
    {
        if (r.path == "/health")
            return reply (200, "{}");
        return std::nullopt;
    });
    auto o = options (freshHome(), engine.port);
    o.requestTimeoutMs = 400;
    EngineClient client (o);

    const auto start = nowMs();
    CHECK_EQ (errorOf (client.call ("GET", "/jobs", {}, {})), std::string ("The engine did not answer GET /jobs within 0.4 s."));
    const auto took = nowMs() - start;
    CHECK (took >= 380 && took < 2000);
    CHECK_EQ (client.launches(), 0);

    // A request in flight stops when its caller goes (the plugin closing).
    o.requestTimeoutMs = 60000;
    EngineClient patient (o);
    const auto cancelAt = nowMs() + 200;
    const auto cancelledStart = nowMs();
    CHECK_EQ (errorOf (patient.call ("GET", "/jobs", {}, [&] { return nowMs() > cancelAt; })), std::string ("Cancelled"));
    CHECK (nowMs() - cancelledStart < 1500);
}

TEST_CASE ("engine: with nothing on the port and no engine.json, it fails at once and says how to fix it")
{
    const auto home = freshHome();
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    const auto error = errorOf (client.call ("GET", "/health", {}, {}));
    CHECK_EQ (error, "Stemista's engine is not set up: " + home.getChildFile ("Library/Application Support/Stemista/engine.json").getFullPathName().toStdString()
                         + " is missing. Run the Stemista installer again, with this Mac online.");
    CHECK (nowMs() - start < 1000);
    CHECK_EQ (client.launches(), 0);
    CHECK (! client.starting());
}

TEST_CASE ("engine: nothing on the port starts the engine of engine.json once for every waiting request, detached from the host, and again when it stops")
{
    const auto home = freshHome();
    const int port = deadPort();
    writeStubConfig (home, port, "serve");
    EngineClient client (options (home, deadPort()));   // engine.json's port wins

    std::atomic<bool> done { false }, sawStarting { false };
    std::thread watch ([&] {
        while (! done)
        {
            sawStarting = sawStarting || client.starting();
            std::this_thread::sleep_for (std::chrono::milliseconds (5));
        }
    });
    std::vector<EngineClient::Result> results (3);
    std::vector<std::thread> callers;
    for (auto& r : results)
        callers.emplace_back ([&client, &r] { r = client.call ("GET", "/health", {}, {}); });
    for (auto& t : callers)
        t.join();
    done = true;
    watch.join();

    for (const auto& r : results)
    {
        CHECK_EQ (replyOf (r).status, 200);
        CHECK_EQ (replyOf (r).json["version"].toString(), juce::String ("stub"));
    }
    CHECK_EQ (client.launches(), 1);
    CHECK (sawStarting.load());
    CHECK (! client.starting());

    // Detached: launchd's child, not the host's, in a session of its own.
    const auto me = replyOf (client.call ("GET", "/whoami", {}, {})).json;
    CHECK_EQ ((int) me["ppid"], 1);
    CHECK ((int) me["sid"] != (int) ::getsid (0));
    // The engine is told the port engine.json names, the one this client asks.
    CHECK_EQ (me["envPort"].toString(), juce::String (port));
    const auto log = home.getChildFile ("Library/Logs/Stemista/engine.log").loadFileAsString();
    CHECK (log.contains ("Stemista starts the engine on port " + juce::String (port)));
    CHECK (log.contains ("stub engine serve on " + juce::String (port)));

    // It stops; the next request starts it again.
    CHECK_EQ (replyOf (client.call ("POST", "/quit", {}, {})).status, 200);
    std::this_thread::sleep_for (std::chrono::milliseconds (300));
    CHECK_EQ (replyOf (client.call ("GET", "/health", {}, {})).status, 200);
    CHECK_EQ (client.launches(), 2);
    client.call ("POST", "/quit", {}, {});
}

TEST_CASE ("engine: an engine that dies as it starts fails the request at once with its last words")
{
    const auto home = freshHome();
    writeStubConfig (home, deadPort(), "die");
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    const auto error = errorOf (client.call ("GET", "/health", {}, {}));
    CHECK_EQ (error, "The engine stopped while it started: boom: no model. Its log: "
                         + home.getChildFile ("Library/Logs/Stemista/engine.log").getFullPathName().toStdString());
    CHECK (nowMs() - start < 5000);
    CHECK_EQ (client.launches(), 1);
    CHECK (! client.starting());
}

TEST_CASE ("engine: an engine.json the installer left with an error says it at once, as it is, and starts nothing")
{
    const auto home = freshHome();
    const auto why = std::string ("Stemista's engine needs a Mac with Apple silicon and macOS 15 or later.");
    home.getChildFile ("Library/Application Support/Stemista/engine.json").replaceWithText (R"({"error": ")" + juce::String (why) + R"("})");
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    CHECK_EQ (errorOf (client.call ("GET", "/health", {}, {})), why);
    CHECK (nowMs() - start < 1000);
    CHECK_EQ (client.launches(), 0);
    CHECK (! client.starting());

    // engine.json whose Python is gone (a venv removed by hand): the same, with the way out.
    auto* o = new juce::DynamicObject();
    o->setProperty ("python", home.getChildFile ("Library/Application Support/Stemista/engine-venv/bin/python").getFullPathName());
    o->setProperty ("args", juce::Array<juce::var> { "-m", "stemista_engine" });
    home.getChildFile ("Library/Application Support/Stemista/engine.json").replaceWithText (juce::JSON::toString (juce::var (o)));
    CHECK (errorOf (client.call ("GET", "/health", {}, {})).find ("The engine's Python is missing") == 0);
}
