#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objbase.h>

#include "public.sdk/source/common/pluginview.h"
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#include "WebView2.h"
#include "UPVst3Plugin.h"
#include "json.hpp"

#include <atomic>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <queue>
#include <set>
#include <string>
#include <unordered_map>
#include <vector>

namespace up {

class UPWebView : public Steinberg::CPluginView,
                  public Steinberg::IPlugViewContentScaleSupport,
                  public IPluginViewObserver {
public:
    explicit UPWebView(UPVst3Plugin* plugin);
    ~UPWebView() override;

    OBJ_METHODS(UPWebView, Steinberg::CPluginView)
    DEFINE_INTERFACES
        DEF_INTERFACE(Steinberg::IPlugViewContentScaleSupport)
    END_DEFINE_INTERFACES(Steinberg::CPluginView)
    REFCOUNT_METHODS(Steinberg::CPluginView)

    // IPlugView
    Steinberg::tresult PLUGIN_API isPlatformTypeSupported(Steinberg::FIDString type) override;
    Steinberg::tresult PLUGIN_API attached(void* parent, Steinberg::FIDString type) override;
    Steinberg::tresult PLUGIN_API removed() override;
    Steinberg::tresult PLUGIN_API onSize(Steinberg::ViewRect* newSize) override;
    Steinberg::tresult PLUGIN_API canResize() override { return Steinberg::kResultTrue; }
    Steinberg::tresult PLUGIN_API checkSizeConstraint(Steinberg::ViewRect* rect) override;

    // IPlugViewContentScaleSupport (High-DPI Windows DAWs such as Ableton Live)
    Steinberg::tresult PLUGIN_API setContentScaleFactor(ScaleFactor factor) override;

    // IPluginViewObserver (called from plugin / FileSync / ControlServer / AISession)
    void onCodeChanged(const std::string& code, bool fromFile, bool undoableReplace) override;
    void pushShippedCode(const std::string& code);
    void pushUnsavedPatch();
    void pushMediaData(const std::string& name);
    nlohmann::json unsavedForPage(bool library) const;  // what was typed and not saved, or null
    void onLibraryCodeChanged(const std::string& code, bool fromFile) override;
    void onPatchFilesChanged() override;
    void onLibraryFilesChanged() override;
    void onMediaFilesChanged() override;
    void onMediaFileModified(const std::string& name) override;
    void onMediaDecoded(const std::string& name, const std::string& err, uint64_t gen) override;
    void onParamDeclsChanged() override;
    void onHostLog(const std::string& line) override;
    void onEngineLog(const std::string& text) override;
    void onEngineStatus(const std::string& status, bool isError, const std::string& libraryError) override;
    void onChatEvent(const nlohmann::json& ev) override;
    std::shared_ptr<UiAgentChannel> uiAgentChannel() override;

    // Thread-safe dispatch into the WebView page
    void postUI(std::function<void()> fn);
    void callPageFunction(const std::string& fn, const nlohmann::json& argsArray);
    void callPageString(const std::string& fn, const std::string& str);
    void callPageStringFlag(const std::string& fn, const std::string& str, bool flag);
    void evalJS(const std::string& script, std::function<void(const std::string&)> cb = nullptr);

    void togglePopOut();
    void openPopOut(bool maximized, bool persistPref);
    void popIn(bool clearPref = false);

    static LRESULT CALLBACK hostWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
    static LRESULT CALLBACK popWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);

private:
    void initWebView2();
    void configureWebView(ICoreWebView2Controller* ctrl);
    void onWebMessage(const std::string& jsonMsg);
    void handleBridgeMessage(const nlohmann::json& msg);
    bool handleFileMessage(const std::string& type, const nlohmann::json& msg);
    bool handleLibraryMessage(const std::string& type, const nlohmann::json& msg);
    bool handleChatMessage(const std::string& type, const nlohmann::json& msg);
    bool handleMediaMessage(const std::string& type, const nlohmann::json& msg);

    void pushPatchFiles();
    void pushLibraryFiles();
    void pushMediaFiles();
    void pushParamDecls();
    void pushListedParameters();
    void pushUISources();

    void onTimerStatus();
    void onTimerLive();
    void onTimerLoadAnim();
    void paintLoadingSplash(HWND hwnd);
    HRESULT startupFailed(HRESULT hr);
    void styleHostFrameWindow(HWND root);
    void dedupeHostFrameTitle(HWND root);
    void drainUIQueue();
    void resizeWebView();

    UPVst3Plugin* plugin_ = nullptr;
    HWND parentHwnd_ = nullptr;
    HWND hostHwnd_ = nullptr;
    HWND popHwnd_ = nullptr;
    HWND hiddenHostFrame_ = nullptr;
    HWND placeholderBtn_ = nullptr;
    Steinberg::ViewRect sizeBeforePop_{0, 0, 1060, 620};
    float scaleFactor_ = 1.0f;
    int logicalWidth_ = 1060;
    int logicalHeight_ = 620;

    ICoreWebView2Environment* env_ = nullptr;
    ICoreWebView2Controller* controller_ = nullptr;
    ICoreWebView2* webview_ = nullptr;
    EventRegistrationToken webMsgToken_{};
    EventRegistrationToken navStartToken_{};

    bool pageReady_ = false;
    uint32_t loadAnimFrame_ = 0;
    std::wstring startupError_;
    bool engineAlive_ = false;
    bool engineAlivePushed_ = false;
    uint64_t lastDeclsGen_ = 0;
    bool haveLastValues_ = false;
    float lastValues_[64]{};
    std::vector<float> curProbes_;
    std::vector<float> lastProbes_;
    std::atomic<bool> probePushInFlight_{false};
    int lastRecentPct_ = -1;
    int lastPeakPct_ = -1;
    uint64_t lastLoadTickMs_ = 0;

    // Work for the UI thread. Shared, so a thread that outlives the window can still try to post: after
    // close() nothing is taken, and nothing that was waiting runs.
    struct UiQueue {
        std::mutex mu;
        std::queue<std::function<void()>> work;
        HWND hwnd = nullptr;
        bool post(std::function<void()> fn);
        void open(HWND h);
        void close();
        std::queue<std::function<void()>> take();
    };
    std::shared_ptr<UiQueue> ui_;
    std::vector<std::string> pendingLogs_;
    std::set<std::string> mediaWanted_;  // samples the page waits for while they are decoded

    // Shared lifetime token captured by value in all WebView2 async COM callbacks (prevents UAF on close-during-init)
    std::shared_ptr<std::atomic<bool>> aliveToken_;

    // Thread-safe @ui-sdk agent roundtrip state (shared_ptr so ControlServer never UAFs on view close)
    struct AgentPending {
        std::mutex mu;
        std::condition_variable cv;
        bool done = false;
        nlohmann::json result;
        bool started = false;  // with AgentHub::mu: native began the patch replacement it asked for
    };
    struct AgentHub {
        std::mutex mu;
        std::unordered_map<std::string, std::shared_ptr<AgentPending>> pending;
        std::atomic<uint64_t> seq{1};
    };
    std::shared_ptr<AgentHub> agentHub_;
    std::shared_ptr<UiAgentChannel> agentChannel_;
};

} // namespace up
