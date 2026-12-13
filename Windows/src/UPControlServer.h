#pragma once

#include <atomic>
#include <condition_variable>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>

#include "json.hpp"

namespace up {

// Interface each VST3 plugin instance registers with the process-wide ControlServer.
struct ControlTarget {
    std::string id;
    std::function<nlohmann::json()> getSummary;
    std::function<nlohmann::json()> getState;
    std::function<nlohmann::json(const nlohmann::json& body)> setPatch;
    std::function<nlohmann::json(const nlohmann::json& body)> editPatch;
    std::function<nlohmann::json(const nlohmann::json& body)> setLibrary;
    std::function<nlohmann::json(const nlohmann::json& body)> setParam;
    std::function<nlohmann::json(const nlohmann::json& body)> sendMidi;
    std::function<nlohmann::json(const nlohmann::json& body)> loadExample;
    std::function<nlohmann::json(const nlohmann::json& body)> linkPatch;
    std::function<nlohmann::json()> getProbes;
    std::function<nlohmann::json(const nlohmann::json& body)> uiAgent;
};

struct HttpRequest {
    std::string method;
    std::string path;
    std::string host;
    std::string origin;
    std::string auth;
    std::string contentType;
    std::string body;
};

// Process-wide singleton authenticated HTTP/JSON server bound exclusively to 127.0.0.1 (47290..47310).
// Enforces Bearer token auth, Host validation, and no-Origin anti-CSRF checks.
class ControlServer {
public:
    static ControlServer& instance();

    void registerTarget(const std::string& id, ControlTarget target);
    void unregisterTarget(const std::string& id);
    uint16_t port() const { return port_.load(); }
    std::string authToken() const;

    // Pure helpers exposed for unit testing
    static bool parseHttpRequest(const std::string& raw, size_t maxBodyBytes, HttpRequest& out, int& errCode, std::string& errMsg);
    static bool validateSecurityHeaders(const HttpRequest& req, uint16_t port, const std::string& expectedToken, int& errCode, std::string& errMsg);
    // Deletes the server-<pid>.json files in dir whose process has ended (a crashed or killed DAW never
    // deletes its own). Returns how many it deleted.
    static int removeDeadPortFiles(const std::filesystem::path& dir);

private:
    struct TargetEntry {
        ControlTarget target;
        int inFlight = 0;
        bool removing = false;
    };

    ControlServer() = default;
    ~ControlServer();

    void startLocked(std::unique_lock<std::mutex>& lk);
    void stopLocked(std::unique_lock<std::mutex>& lk);
    void serverLoop(uintptr_t listenSock);  // owns the socket and closes it
    void handleClient(uintptr_t sock);
    void routeRequest(uintptr_t sock, const HttpRequest& req);
    bool writePortFile(uint16_t port, const std::string& token);
    void removePortFile();

    mutable std::mutex mu_;
    std::condition_variable cv_;
    std::unordered_map<std::string, std::shared_ptr<TargetEntry>> targets_;
    std::atomic<bool> running_{false};
    bool transitioning_ = false;
    std::atomic<uint16_t> port_{0};
    std::string authToken_;
    std::thread thread_;
};

} // namespace up
