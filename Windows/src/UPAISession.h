#pragma once

#include <atomic>
#include <functional>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "UPHttpClient.h"
#include "json.hpp"

namespace up {

struct AISessionHost {
    std::function<void(const nlohmann::json& event)> emitEvent;
    std::function<std::string()> getPatchCode;    // as the editor shows it, with edits the user hasn't saved
    std::function<std::string()> getLibraryCode;  // the same
    std::function<bool(const std::string& file)> hasUnsavedEdits;
    // Edits the agent hasn't read yet, so replacing the whole file would lose them.
    std::function<bool(const std::string& file)> hasUnreadEdits;
    std::function<void(const std::string& file, const std::string& code)> noteRead;
    std::function<void()> forgetReads;
    std::function<nlohmann::json()> getFileContext;
    std::function<bool()> isLibraryEditable;
    std::function<bool()> isEngineAlive;
    std::function<std::string(const std::string& name)> readNamedPatch;
    std::function<std::string(const std::string& file)> snapshotFile; // returns snapshot path

    // Async/safe apply & edit callbacks (background worker threads only, never UI thread)
    std::function<nlohmann::json(const std::string& file, const std::string& code)> applyAndSave;
    std::function<nlohmann::json(const std::string& file, const std::string& oldText, const std::string& newText)> editAndSave;
    // Fast non-blocking revert for UI thread
    std::function<std::string(const std::string& file, const std::string& code)> quickRevert;

    // Optional Studio / live hardware tool hooks (on-demand, zero context bloat)
    std::function<nlohmann::json(const nlohmann::json& cmd)> canvasAct;
    std::function<nlohmann::json(const nlohmann::json& body)> setParam;
    std::function<nlohmann::json(const nlohmann::json& body)> sendMidi;
    std::function<nlohmann::json()> getProbes;
    std::function<nlohmann::json()> listMedia;

    std::function<void(const std::string& persistedJson)> persistState;
};

// Built-in AI assistant session over WinHTTP supporting BOTH:
//   - Anthropic Claude Messages API (https://api.anthropic.com/v1/messages)
//   - Google Gemini GenerateContent API (https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse, key via x-goog-api-key header)
class AISession {
public:
    AISession(AISessionHost host, const std::string& guideText, const std::string& runtimeText);
    ~AISession();

    void restoreState(const std::string& persistedJson);
    void sendPrompt(const std::string& userText);
    void cancel();
    bool cancelled() const { return cancelToken_.isCancelled(); } // only signals, so it's safe on the UI thread while canvas_act waits for it
    void stop();
    void clear();
    void revertFile(const std::string& file, const std::string& code);

    void setSettings(const std::string& model, const std::string& effort, bool showThinking);
    // Stores key (DPAPI-encrypted) and auto-switches model provider if active provider had no key
    bool saveKeyAndSyncModel(const std::string& rawKey);

    nlohmann::json stateForPage() const;
    nlohmann::json historyForPage() const;
    bool busy() const { return busy_.load(); }

    static bool isGeminiModel(const std::string& model);
    static std::string loadApiKey(bool gemini);
    static bool storeApiKey(const std::string& key, const std::string& activeModel, bool* storedAsGemini = nullptr);
    static bool deleteApiKey(bool gemini);
    // The request fields effort and thinking give, apart from the rest of the request. Effort is sent on every
    // request, whether or not thinking is shown; `withEffort` false once the API has refused `output_config`
    // for this model and effort.
    static nlohmann::json claudeRequestOptions(const std::string& model, const std::string& effort, bool showThinking,
                                               bool withEffort = true);
    // Whether a request was answered with a 400 about effort: a whole answer, not one cut short by Stop or the network.
    static bool refusesEffort(const HttpSSEResult& http);
    static nlohmann::json geminiThinkingConfig(const std::string& effort, bool showThinking);

private:
    void workerTurn(std::string userText, std::string model, std::string effort, bool showThinking);
    bool runClaudeRound(const std::string& apiKey, const std::string& model, const std::string& effort,
                        bool showThinking, int round, std::vector<nlohmann::json>& outBlocks,
                        std::string& outStopReason, std::string& outError, bool& outNeedsKey);
    bool runGeminiRound(const std::string& apiKey, const std::string& model, const std::string& effort,
                        bool showThinking, int round, std::vector<nlohmann::json>& outBlocks,
                        std::string& outStopReason, std::string& outError, bool& outNeedsKey);
    nlohmann::json executeTool(const std::string& toolId, const std::string& name, const nlohmann::json& input);
    std::string buildSystemPrompt() const;
    std::string buildContextBlock() const;
    void persistLocked();
    // Whether the turn still belongs to the conversation that is loaded. Not after restoreState().
    bool turnIsCurrentLocked() const { return turnConversation_ == conversation_; }
    void noteWrite(const std::string& toolId, nlohmann::json note);
    // Gives the page an event of the turn, unless restoreState() has loaded another conversation since the
    // turn began. False then.
    bool emitForTurn(const nlohmann::json& event);

    AISessionHost host_;
    std::string guide_;
    std::string runtime_;

    mutable std::mutex mu_;
    std::string model_ = "gemini-4-neon";
    std::string effort_ = "high";
    bool showThinking_ = true;
    std::vector<nlohmann::json> messages_;
    nlohmann::json meta_ = nlohmann::json::object();
    uint64_t conversation_ = 0;
    uint64_t turnConversation_ = 0;

    std::function<void(const nlohmann::json& event)> pageEvent_;  // the host's emitEvent
    std::mutex emitMu_;  // held while an event of a turn is given, and while restoreState() changes the conversation

    std::atomic<bool> busy_{false};
    // The model and effort pairs the Anthropic API answered 400 to `output_config` for: sent without it from then
    // on. Another model or effort is asked with it again. Under mu_.
    std::set<std::string> effortRefusedFor_;
    HttpCancelToken cancelToken_;
    std::thread worker_;
};

} // namespace up
