#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPControlServer.h"
#include "UPFileSyncWin.h"
#include "UPWinUtils.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#pragma comment(lib, "ws2_32.lib")

#include <filesystem>
#include <sstream>
#include <vector>

using json = nlohmann::json;
namespace fs = std::filesystem;

namespace up {

static constexpr size_t kMaxHttpHeaderBytes = 16 * 1024;
static constexpr size_t kMaxHttpBodyBytes = 4 * 1024 * 1024;
static constexpr ULONGLONG kRequestMs = 5000;  // for a whole request to arrive, however slowly it is sent

static bool constantTimeEquals(const std::string& a, const std::string& b) {
    if (a.size() != b.size() || a.empty()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < a.size(); i++) {
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    }
    return diff == 0;
}

static std::string toLowerAscii(std::string s) {
    for (auto& c : s) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
    return s;
}

ControlServer& ControlServer::instance() {
    static ControlServer s;
    return s;
}

ControlServer::~ControlServer() {
    std::unique_lock<std::mutex> lk(mu_);
    stopLocked(lk);
}

std::string ControlServer::authToken() const {
    std::lock_guard<std::mutex> lk(mu_);
    return authToken_;
}

void ControlServer::registerTarget(const std::string& id, ControlTarget target) {
    std::unique_lock<std::mutex> lk(mu_);
    cv_.wait(lk, [this]() { return !transitioning_; });
    target.id = id;
    auto entry = std::make_shared<TargetEntry>();
    entry->target = std::move(target);
    targets_[id] = std::move(entry);
    if (!running_.load()) startLocked(lk);
}

void ControlServer::unregisterTarget(const std::string& id) {
    std::unique_lock<std::mutex> lk(mu_);
    std::shared_ptr<TargetEntry> removed;
    auto it = targets_.find(id);
    if (it != targets_.end()) {
        removed = it->second;
        removed->removing = true;
        targets_.erase(it);
    }
    // Wait until all in-flight HTTP handlers using this target finish (prevents UAF on plugin unload)
    if (removed) {
        cv_.wait(lk, [&]() { return removed->inFlight == 0; });
    }
    cv_.wait(lk, [this]() { return !transitioning_; });
    if (targets_.empty() && running_.load()) {
        stopLocked(lk);
    }
}

// Gone = Windows says no process has that id, or the one that has it has exited (an ended process stays
// openable while anything holds a handle to it). A process this one may not open (another user's, a
// protected one) counts as running, so its file stays. Without SYNCHRONIZE the wait fails, and every
// process would look running.
static bool processIsGone(DWORD pid) {
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!h) return GetLastError() == ERROR_INVALID_PARAMETER;
    const bool exited = WaitForSingleObject(h, 0) == WAIT_OBJECT_0;
    CloseHandle(h);
    return exited;
}

int ControlServer::removeDeadPortFiles(const fs::path& dir) {
    int removed = 0;
    std::error_code ec;
    for (fs::directory_iterator it(dir, ec), end; !ec && it != end; it.increment(ec)) {
        const std::wstring name = it->path().filename().wstring();
        if (name.size() <= 12 || name.compare(0, 7, L"server-") != 0 || name.compare(name.size() - 5, 5, L".json") != 0) continue;
        const std::wstring digits = name.substr(7, name.size() - 12);
        // Only the form writePortFile() writes: no leading zero, at most 10 digits.
        if (digits.size() > 10 || digits[0] == L'0' || digits.find_first_not_of(L"0123456789") != std::wstring::npos) continue;
        const unsigned long long pid = std::stoull(digits);
        if (pid == 0 || pid > 0xFFFFFFFFull || pid == GetCurrentProcessId() || !processIsGone(static_cast<DWORD>(pid))) continue;
        std::error_code rmErr;
        if (it->symlink_status(rmErr).type() != fs::file_type::regular) continue;  // only files the plug-in wrote
        if (fs::remove(it->path(), rmErr)) removed++;
    }
    return removed;
}

bool ControlServer::writePortFile(uint16_t port, const std::string& token) {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return false;
    removeDeadPortFiles(dir);
    fs::path f = dir / ("server-" + std::to_string(GetCurrentProcessId()) + ".json");
    json j = {
        {"pid", GetCurrentProcessId()},
        {"host", "127.0.0.1"},
        {"port", port},
        {"token", token}
    };
    return FileSyncWin::writeTextFile(f, j.dump());
}

void ControlServer::removePortFile() {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return;
    std::error_code ec;
    fs::remove(dir / ("server-" + std::to_string(GetCurrentProcessId()) + ".json"), ec);
}

void ControlServer::startLocked(std::unique_lock<std::mutex>& lk) {
    static std::once_flag wsaOnce;
    std::call_once(wsaOnce, []() {
        WSADATA wsa{};
        WSAStartup(MAKEWORD(2, 2), &wsa);
    });

    std::string token = generateRandomHexToken(32);
    if (token.empty()) return; // fail-closed if OS CSPRNG fails

    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return;

    // SO_EXCLUSIVEADDRUSE prevents local port hijacking on Windows and ensures multi-DAW port scanning works
    BOOL excl = TRUE;
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&excl), sizeof(excl));

    uint16_t boundPort = 0;
    for (uint16_t p = 47290; p <= 47310; p++) {
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_port = htons(p);
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
        if (bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0) {
            boundPort = p;
            break;
        }
    }
    if (boundPort == 0 || listen(s, 8) != 0) {
        closesocket(s);
        return;
    }

    // Nobody can find or use the server without the file. The next plug-in added tries again.
    if (!writePortFile(boundPort, token)) {
        closesocket(s);
        return;
    }

    authToken_ = token;
    port_.store(boundPort);
    running_.store(true);
    try {
        thread_ = std::thread([this, s]() { serverLoop(static_cast<uintptr_t>(s)); });
    } catch (const std::system_error&) {
        // Nothing serves the port: the next plug-in added tries again.
        running_.store(false);
        closesocket(s);
        removePortFile();
        port_.store(0);
        authToken_.clear();
    }
    (void)lk;
}

void ControlServer::stopLocked(std::unique_lock<std::mutex>& lk) {
    transitioning_ = true;
    running_.store(false);
    std::thread toJoin = std::move(thread_);
    lk.unlock();
    if (toJoin.joinable()) toJoin.join();
    lk.lock();
    removePortFile();
    port_.store(0);
    authToken_.clear();
    transitioning_ = false;
    cv_.notify_all();
}

// Waits for something to read or accept, no longer than 100 ms, so a stop is never held up by a client.
static bool readable(SOCKET s) {
    fd_set ready;
    FD_ZERO(&ready);
    FD_SET(s, &ready);
    timeval wait{0, 100 * 1000};
    const int n = select(0, &ready, nullptr, nullptr, &wait);
    if (n == SOCKET_ERROR) Sleep(100);
    return n > 0;
}

void ControlServer::serverLoop(uintptr_t listenSock) {
    const SOCKET ls = static_cast<SOCKET>(listenSock);
    // Not blocking, as a client can be gone between select() and accept().
    u_long nonBlocking = 1, blocking = 0;
    ioctlsocket(ls, FIONBIO, &nonBlocking);
    while (running_.load()) {
        if (!readable(ls)) continue;
        SOCKET c = accept(ls, nullptr, nullptr);
        if (c == INVALID_SOCKET) continue;
        ioctlsocket(c, FIONBIO, &blocking);
        try { handleClient(static_cast<uintptr_t>(c)); } catch (...) {}  // nothing a client sends may end the DAW
        closesocket(c);
    }
    closesocket(ls);
}

static void sendHttp(SOCKET c, int code, const char* statusText, const std::string& body) {
    std::ostringstream oss;
    oss << "HTTP/1.1 " << code << " " << statusText << "\r\n"
        << "Content-Type: application/json; charset=utf-8\r\n"
        << "Cache-Control: no-store\r\n"
        << "X-Content-Type-Options: nosniff\r\n"
        << "Content-Length: " << body.size() << "\r\n"
        << "Connection: close\r\n\r\n"
        << body;
    std::string resp = oss.str();
    size_t sent = 0;
    while (sent < resp.size()) {
        int n = send(c, resp.data() + sent, static_cast<int>(resp.size() - sent), 0);
        if (n <= 0) break;
        sent += static_cast<size_t>(n);
    }
}

static bool parseStrictSize(const std::string& s, size_t maxVal, size_t& out) {
    std::string t = trimStr(s);
    if (t.empty()) return false;
    size_t v = 0;
    for (unsigned char ch : t) {
        if (ch < '0' || ch > '9') return false;
        size_t d = static_cast<size_t>(ch - '0');
        if (v > (maxVal - d) / 10) return false;
        v = v * 10 + d;
    }
    out = v;
    return true;
}

bool ControlServer::parseHttpRequest(const std::string& raw, size_t maxBodyBytes,
                                     HttpRequest& out, int& errCode, std::string& errMsg) {
    size_t headerEnd = raw.find("\r\n\r\n");
    if (headerEnd == std::string::npos || headerEnd > kMaxHttpHeaderBytes) {
        errCode = 400;
        errMsg = "malformed or oversized http headers";
        return false;
    }

    std::string hdr = raw.substr(0, headerEnd);
    std::istringstream hs(hdr);
    std::string firstLine;
    if (!std::getline(hs, firstLine)) {
        errCode = 400;
        errMsg = "empty request";
        return false;
    }
    if (!firstLine.empty() && firstLine.back() == '\r') firstLine.pop_back();
    std::istringstream fl(firstLine);
    if (!(fl >> out.method >> out.path)) {
        errCode = 400;
        errMsg = "malformed request line";
        return false;
    }

    size_t contentLen = 0;
    bool hasContentLen = false;
    std::string line;
    while (std::getline(hs, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        auto colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string key = toLowerAscii(trimStr(line.substr(0, colon)));
        std::string val = trimStr(line.substr(colon + 1));
        if (key == "content-length") {
            if (!parseStrictSize(val, maxBodyBytes, contentLen)) {
                errCode = 413;
                errMsg = "invalid or oversized Content-Length";
                return false;
            }
            hasContentLen = true;
        } else if (key == "host") {
            out.host = toLowerAscii(val);
        } else if (key == "origin") {
            out.origin = val;
        } else if (key == "authorization") {
            out.auth = val;
        } else if (key == "content-type") {
            out.contentType = toLowerAscii(val);
        }
    }

    if (raw.size() < headerEnd + 4 + contentLen) {
        errCode = 400;
        errMsg = "incomplete request body";
        return false;
    }
    out.body = hasContentLen ? raw.substr(headerEnd + 4, contentLen) : "";
    return true;
}

bool ControlServer::validateSecurityHeaders(const HttpRequest& req, uint16_t port,
                                            const std::string& expectedToken,
                                            int& errCode, std::string& errMsg) {
    // 1. Fail-closed Bearer authentication
    if (expectedToken.empty()) {
        errCode = 503;
        errMsg = "control server token unavailable";
        return false;
    }
    const std::string bearerPrefix = "Bearer ";
    if (req.auth.rfind(bearerPrefix, 0) != 0 ||
        !constantTimeEquals(req.auth.substr(bearerPrefix.size()), expectedToken)) {
        errCode = 401;
        errMsg = "unauthorized";
        return false;
    }
    // 2. Reject browser cross-origin CSRF requests
    if (!req.origin.empty()) {
        errCode = 403;
        errMsg = "browser Origin header rejected";
        return false;
    }
    // 3. Reject DNS rebinding via Host header check
    std::string pStr = std::to_string(port);
    if (req.host != ("127.0.0.1:" + pStr) && req.host != ("localhost:" + pStr)) {
        errCode = 403;
        errMsg = "invalid Host header";
        return false;
    }
    // 4. Require JSON Content-Type on POST
    // The media type itself, not a parameter that mentions it
    if (req.method == "POST" && trimStr(req.contentType.substr(0, req.contentType.find(';'))) != "application/json") {
        errCode = 415;
        errMsg = "POST requires Content-Type: application/json";
        return false;
    }
    return true;
}

void ControlServer::handleClient(uintptr_t sock) {
    SOCKET c = static_cast<SOCKET>(sock);
    DWORD timeoutMs = 4000;
    const ULONGLONG deadline = GetTickCount64() + kRequestMs;
    setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));

    std::string raw;
    char buf[4096];
    size_t headerEnd = std::string::npos;
    size_t expectedBody = 0;

    while (raw.size() <= kMaxHttpHeaderBytes + kMaxHttpBodyBytes) {
        if (!running_.load() || GetTickCount64() >= deadline) break;
        if (!readable(c)) continue;
        int n = recv(c, buf, sizeof(buf), 0);
        if (n <= 0) break;
        raw.append(buf, n);
        if (headerEnd == std::string::npos) {
            headerEnd = raw.find("\r\n\r\n");
            if (headerEnd == std::string::npos && raw.size() > kMaxHttpHeaderBytes) {
                sendHttp(c, 431, "Headers Too Large", R"({"error":"headers too large"})");
                return;
            }
            if (headerEnd != std::string::npos) {
                std::istringstream hs(raw.substr(0, headerEnd));
                std::string line;
                while (std::getline(hs, line)) {
                    auto colon = line.find(':');
                    if (colon == std::string::npos) continue;
                    if (toLowerAscii(trimStr(line.substr(0, colon))) == "content-length") {
                        if (!parseStrictSize(line.substr(colon + 1), kMaxHttpBodyBytes, expectedBody)) {
                            sendHttp(c, 413, "Payload Too Large", R"({"error":"invalid or oversized Content-Length"})");
                            return;
                        }
                    }
                }
            }
        }
        if (headerEnd != std::string::npos && raw.size() >= headerEnd + 4 + expectedBody) break;
    }

    HttpRequest req;
    int errCode = 400;
    std::string errMsg;
    if (!parseHttpRequest(raw, kMaxHttpBodyBytes, req, errCode, errMsg)) {
        sendHttp(c, errCode, "Bad Request", json({{"error", errMsg}}).dump());
        return;
    }

    std::string token = authToken();
    if (!validateSecurityHeaders(req, port_.load(), token, errCode, errMsg)) {
        sendHttp(c, errCode, errCode == 401 ? "Unauthorized" : "Forbidden", json({{"error", errMsg}}).dump());
        return;
    }

    routeRequest(sock, req);
}

void ControlServer::routeRequest(uintptr_t sock, const HttpRequest& req) {
    SOCKET c = static_cast<SOCKET>(sock);
    json body = json::object();
    if (!req.body.empty()) {
        try {
            body = json::parse(req.body);
            if (!body.is_object()) {
                sendHttp(c, 400, "Bad Request", R"({"error":"json body must be an object"})");
                return;
            }
        } catch (...) {
            sendHttp(c, 400, "Bad Request", R"({"error":"invalid json body"})");
            return;
        }
    }

    if (req.method == "GET" && req.path == "/health") {
        sendHttp(c, 200, "OK", json({{"ok", true}, {"port", port_.load()}, {"pid", GetCurrentProcessId()}}).dump());
        return;
    }

    if (req.method == "GET" && req.path == "/instances") {
        std::vector<std::shared_ptr<TargetEntry>> entries;
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (auto& kv : targets_) {
                if (!kv.second->removing) {
                    kv.second->inFlight++;
                    entries.push_back(kv.second);
                }
            }
        }
        json arr = json::array();
        for (auto& entry : entries) {
            if (entry->target.getSummary) {
                try { arr.push_back(entry->target.getSummary()); } catch (...) {}
            }
            {
                std::lock_guard<std::mutex> lk(mu_);
                entry->inFlight--;
            }
            cv_.notify_all();
        }
        sendHttp(c, 200, "OK", json({{"instances", arr}}).dump());
        return;
    }

    const std::string prefix = "/instance/";
    if (req.path.rfind(prefix, 0) == 0) {
        std::string rest = req.path.substr(prefix.size());
        auto slash = rest.find('/');
        if (slash != std::string::npos) {
            std::string id = rest.substr(0, slash);
            std::string action = rest.substr(slash + 1);
            std::shared_ptr<TargetEntry> entry;
            {
                std::lock_guard<std::mutex> lk(mu_);
                auto it = targets_.find(id);
                if (it != targets_.end() && !it->second->removing) {
                    entry = it->second;
                    entry->inFlight++;
                }
            }
            if (!entry) {
                sendHttp(c, 404, "Not Found", R"({"error":"instance not found"})");
                return;
            }
            struct Guard {
                ControlServer* srv;
                std::shared_ptr<TargetEntry> e;
                ~Guard() {
                    {
                        std::lock_guard<std::mutex> lk(srv->mu_);
                        e->inFlight--;
                    }
                    srv->cv_.notify_all();
                }
            } guard{this, entry};

            try {
                const auto& t = entry->target;
                if (req.method == "GET" && action == "state" && t.getState) {
                    sendHttp(c, 200, "OK", t.getState().dump()); return;
                }
                if (req.method == "GET" && action == "probes" && t.getProbes) {
                    sendHttp(c, 200, "OK", t.getProbes().dump()); return;
                }
                if (req.method == "POST" && action == "patch" && t.setPatch) {
                    sendHttp(c, 200, "OK", t.setPatch(body).dump()); return;
                }
                if (req.method == "POST" && action == "edit_patch" && t.editPatch) {
                    sendHttp(c, 200, "OK", t.editPatch(body).dump()); return;
                }
                if (req.method == "POST" && action == "library" && t.setLibrary) {
                    sendHttp(c, 200, "OK", t.setLibrary(body).dump()); return;
                }
                if (req.method == "POST" && action == "param" && t.setParam) {
                    sendHttp(c, 200, "OK", t.setParam(body).dump()); return;
                }
                if (req.method == "POST" && action == "midi" && t.sendMidi) {
                    sendHttp(c, 200, "OK", t.sendMidi(body).dump()); return;
                }
                if (req.method == "POST" && action == "load_example" && t.loadExample) {
                    sendHttp(c, 200, "OK", t.loadExample(body).dump()); return;
                }
                if (req.method == "POST" && action == "link_patch" && t.linkPatch) {
                    sendHttp(c, 200, "OK", t.linkPatch(body).dump()); return;
                }
                if (req.method == "POST" && action == "ui_agent" && t.uiAgent) {
                    sendHttp(c, 200, "OK", t.uiAgent(body).dump()); return;
                }
            } catch (const std::exception& ex) {
                sendHttp(c, 500, "Internal Server Error", json({{"error", ex.what()}}).dump());
                return;
            }
        }
    }

    sendHttp(c, 404, "Not Found", R"({"error":"unknown endpoint"})");
}

} // namespace up
