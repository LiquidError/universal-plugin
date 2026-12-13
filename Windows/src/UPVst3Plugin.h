#pragma once

#include "public.sdk/source/vst/vstsinglecomponenteffect.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"

#include "JSEngineWin.h"
#include "UPFileSyncWin.h"
#include "UPMidiBlock.h"
#include "UPUnsavedEdits.h"
#include "UPControlServer.h"
#include "UPAISession.h"

#include <atomic>
#include <thread>
#include <deque>
#include <condition_variable>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace up {

enum class PluginKind {
    Instrument,   // aumu: MIDI in, stereo out, no audio in
    MidiEffect,   // aumf: MIDI in, stereo audio in, stereo audio out
    AudioEffect,  // aufx: stereo audio in, stereo audio out, no MIDI
};

// Thread-safe async bridge for driving @ui-sdk agent operations on the WebView UI thread
// without ever holding obsMu_ across a UI-thread roundtrip (deadlock-free on view close).
struct UiAgentChannel {
    std::function<nlohmann::json(const std::string& op, const nlohmann::json& payload, int timeoutMs)> invoke;
};

// Decoupled observer interface so UPVst3Plugin never calls raw JS/DOM functions directly.
class IPluginViewObserver {
public:
    virtual ~IPluginViewObserver() = default;
    virtual void onCodeChanged(const std::string& code, bool fromFile, bool undoableReplace) = 0;
    virtual void onLibraryCodeChanged(const std::string& code, bool fromFile) = 0;
    virtual void onPatchFilesChanged() = 0;
    virtual void onLibraryFilesChanged() = 0;
    virtual void onMediaFilesChanged() = 0;
    virtual void onMediaFileModified(const std::string& name) = 0;
    // gen: the name's mediaGeneration() when the decode began. An error is only still news while it is the same.
    virtual void onMediaDecoded(const std::string& name, const std::string& err, uint64_t gen) = 0;
    virtual void onParamDeclsChanged() = 0;
    virtual void onHostLog(const std::string& line) = 0;
    // These two only from the main thread (pollEngineMaintenance): the view uses them without posting.
    virtual void onEngineLog(const std::string& text) = 0;
    virtual void onEngineStatus(const std::string& status, bool isError, const std::string& libraryError) = 0;
    virtual void onChatEvent(const nlohmann::json& ev) = 0;
    virtual std::shared_ptr<UiAgentChannel> uiAgentChannel() { return nullptr; }
};

struct SavePatchOptions {
    bool resetState = false;
    bool resetParams = false;
    bool writeIfLinked = true;
    // Save As: link this file (just written with this code) in the same step as the code goes in, so no
    // other save lands between the two. Implies not writing it again.
    std::optional<std::string> linkAs;
    bool stampLibrary = false;
    // An agent: nothing is saved if the user has typed something it hasn't read.
    std::optional<UnsavedEdits::Reader> writer;
    // The code an agent's edit was made to, as the editor showed it. Nothing is saved if it's another now.
    std::optional<std::string> editOf;
};

// Stable VST3 component UIDs for the 3 Universal Plug-In variants
extern const Steinberg::FUID kUPInstrumentUID;
extern const Steinberg::FUID kUPMidiEffectUID;
extern const Steinberg::FUID kUPAudioEffectUID;

// Hidden parameter ID range for VST3 IMidiMapping (16 channels * 131 controllers)
constexpr Steinberg::Vst::ParamID kMidiParamBase = 10000;
constexpr int kMidiControllersPerChannel = 131; // 0..127 CC, 128 AfterTouch, 129 PitchBend, 130 ProgramChange

class UPVst3Plugin : public Steinberg::Vst::SingleComponentEffect,
                     public Steinberg::Vst::IMidiMapping {
public:
    explicit UPVst3Plugin(PluginKind kind);
    ~UPVst3Plugin() override;

    OBJ_METHODS(UPVst3Plugin, Steinberg::Vst::SingleComponentEffect)
    DEFINE_INTERFACES
        DEF_INTERFACE(Steinberg::Vst::IMidiMapping)
    END_DEFINE_INTERFACES(Steinberg::Vst::SingleComponentEffect)
    REFCOUNT_METHODS(Steinberg::Vst::SingleComponentEffect)

    // IComponent / IAudioProcessor
    Steinberg::tresult PLUGIN_API initialize(Steinberg::FUnknown* context) override;
    Steinberg::tresult PLUGIN_API terminate() override;
    Steinberg::tresult PLUGIN_API setBusArrangements(
        Steinberg::Vst::SpeakerArrangement* inputs, Steinberg::int32 numIns,
        Steinberg::Vst::SpeakerArrangement* outputs, Steinberg::int32 numOuts) override;
    Steinberg::tresult PLUGIN_API setupProcessing(Steinberg::Vst::ProcessSetup& newSetup) override;
    Steinberg::tresult PLUGIN_API setActive(Steinberg::TBool state) override;
    Steinberg::tresult PLUGIN_API process(Steinberg::Vst::ProcessData& data) override;
    Steinberg::tresult PLUGIN_API canProcessSampleSize(Steinberg::int32 symbolicSampleSize) override;
    Steinberg::tresult PLUGIN_API setState(Steinberg::IBStream* state) override;
    Steinberg::tresult PLUGIN_API getState(Steinberg::IBStream* state) override;
    Steinberg::tresult PLUGIN_API setEditorState(Steinberg::IBStream* /*state*/) override { return Steinberg::kResultOk; }
    Steinberg::tresult PLUGIN_API getEditorState(Steinberg::IBStream* /*state*/) override { return Steinberg::kResultOk; }

    // IEditController
    Steinberg::IPlugView* PLUGIN_API createView(Steinberg::FIDString name) override;
    Steinberg::tresult PLUGIN_API setParamNormalized(Steinberg::Vst::ParamID tag, Steinberg::Vst::ParamValue value) override;
    Steinberg::tresult PLUGIN_API getParamStringByValue(Steinberg::Vst::ParamID tag, Steinberg::Vst::ParamValue valueNormalized, Steinberg::Vst::String128 string) override;
    Steinberg::tresult PLUGIN_API getParamValueByString(Steinberg::Vst::ParamID tag, Steinberg::Vst::TChar* string, Steinberg::Vst::ParamValue& valueNormalized) override;

    // IMidiMapping
    Steinberg::tresult PLUGIN_API getMidiControllerAssignment(
        Steinberg::int32 busIndex, Steinberg::int16 channel,
        Steinberg::Vst::CtrlNumber midiControllerNumber,
        Steinberg::Vst::ParamID& id) override;

    // Accessors
    PluginKind kind() const { return kind_; }
    std::string componentFourCC() const;
    std::string componentKindDescription() const;
    std::string instanceId() const { return instanceId_; }
    std::filesystem::path resourcesDir() const { return resourcesDir_; }
    double sampleRate() const { return sampleRate_; }
    uint32_t inputChannels() const { return inChans_; }
    uint32_t outputChannels() const { return outChans_; }
    int instanceListedParamCount() const { return listedParams_; }

    JSEngine* engine() const { return engine_; }
    FileSyncWin* files() const { return files_.get(); }
    AISession* aiSession() const { return ai_.get(); }

    void attachObserver(IPluginViewObserver* obs);
    void detachObserver(IPluginViewObserver* obs);

    // Unified patch & library workflows (shared by UI, ControlServer MCP, and AISession)
    std::string currentSourceCode() const;
    std::string currentLibraryCode() const;
    // What the user has typed and not saved, and the code as the editor shows it: that, or the saved code.
    void setUnsavedCode(bool library, const std::string& code, const std::string& base);
    std::optional<std::string> unsavedCode(bool library) const;
    std::string editorCode(bool library) const;
    // The patch a new instrument starts with, which Studio may replace with the canvas while it's
    // unchanged. Empty when a replacement could take something from the user: an instance restored
    // from a project, a patch linked to a file, or a knob that has been moved. Empty for the effects.
    std::string replaceableStarterCode() const;
    // Whether the code came with the plug-in, unchanged: what a new instance starts with, or an
    // example. Nothing of the user's is lost when another patch takes its place.
    bool isShippedPatch(const std::string& code) const;
    // Returns what went wrong, or "". With a syntax error the code is saved all the same. If the linked
    // file can't be written nothing is saved, and the code is kept as edits that aren't saved.
    std::string savePatchCode(const std::string& code, const SavePatchOptions& opts = {});
    // Before another patch takes the place of one the user made: `current` is that patch as the page
    // holds it, kept in a file and unlinked. False, with the reason, if it must not be replaced.
    bool setPatchAside(const std::string& current, std::string& err);
    // setPatchAside, then links the file `name` (link) or loads the example. If that fails, the link set aside
    // is put back unless something has linked, loaded or saved a patch since. False, with the reason, if
    // nothing was replaced.
    bool replaceWithNamedPatch(const std::string& current, bool link, const std::string& name,
                               const std::string& libraryId, std::string& err);
    std::string saveLibraryCode(const std::string& code, bool reload, std::optional<UnsavedEdits::Reader> writer = {},
                                const std::optional<std::string>& editOf = {});
    void switchToSourceCode(const std::string& code);
    std::string newPatchSource(const std::string& name, const std::string& kind) const;
    std::string initialSource() const;  // what a new instance starts with
    bool linkPatchFile(const std::string& name, bool notifyView = true);
    bool loadExamplePatch(const std::string& name, const std::string& libraryId, bool notifyView = true);
    void applyLibrarySwitch(const LibraryRef& ref, bool notifyView = true);
    void applyLibraryToEngine();

    // Parameters & MIDI
    float setParamFromUI(uint32_t index, float realValue, const std::string& gesture);  // the value it got
    bool queueMidi(uint8_t status, uint8_t d1, uint8_t d2);  // false: there was no room
    std::string paramDeclsJSON() const;
    nlohmann::json paramDeclsArray() const;
    uint64_t paramDeclsGeneration() const { return declsGen_.load(); }
    std::string formatParamValue(uint32_t index, float realValue) const;

    // Status, load, heartbeat, logs, media
    double secondsSinceLastRender() const;
    void pollEngineMaintenance();  // main thread
    void serviceMediaRequests();
    void recordEngineLog(const std::string& line);
    void pushHostLog(const std::string& line);
    std::vector<std::string> recentLogs() const;
    std::string lastStatus() const;
    bool lastIsError() const;
    std::string lastLibraryError() const;

    // Preferences
    static std::string loadThemePref();
    static void saveThemePref(const std::string& theme);
    static int loadListedParamCount();
    static void saveListedParamCount(int count);
    static std::string loadSampleFolderPref();
    static void saveSampleFolderPref(const std::string& folder);

    // Media helpers for UI realm + real-time sample audition through DAW audio out
    // null while the sample is being decoded: onMediaDecoded() tells when to ask again.
    nlohmann::json mediaDataForUI(const std::string& name);
    // Bumped when an import or a change on disk puts other audio under the name.
    uint64_t mediaGeneration(const std::string& name);
    bool writeMediaFromBase64(const std::string& name, const std::vector<std::string>& b64Channels, double sr);
    void cacheAndDeliverMedia(const std::string& name, const MediaBuffer& mb);
    void triggerPreviewAudio(const MediaBuffer& mb);
    void stopPreviewAudio();

    // Factory helpers
    static Steinberg::FUnknown* createInstrument(void*) { return static_cast<Steinberg::Vst::IAudioProcessor*>(new UPVst3Plugin(PluginKind::Instrument)); }
    static Steinberg::FUnknown* createMidiEffect(void*) { return static_cast<Steinberg::Vst::IAudioProcessor*>(new UPVst3Plugin(PluginKind::MidiEffect)); }
    static Steinberg::FUnknown* createAudioEffect(void*) { return static_cast<Steinberg::Vst::IAudioProcessor*>(new UPVst3Plugin(PluginKind::AudioEffect)); }

private:
    void resolveResourcesDir();
    void setupFileSyncCallbacks();
    void setupControlServer();
    void setupAISession();
    void updateScalesFromDecls();
    void invalidateAndRedeliverMedia(const std::string& name);
    void queueMediaDecodeLocked(const std::string& name, bool changed = false);  // with mediaMu_ held
    void stopMediaWorker();
    void mediaWorkerLoop();
    void processIncomingEvents(Steinberg::Vst::ProcessData& data, uint32_t scaleSlot);
    void processAudioChunks(Steinberg::Vst::ProcessData& data, uint32_t totalFrames);
    uint64_t requestMark() const;  // before a save: see waitForCompileResult
    nlohmann::json waitForCompileResult(int waitMs, bool forLibrary, uint64_t before);  // of that save's request; not on the main thread
    nlohmann::json sendMidiFromAgent(const nlohmann::json& body);
    void startMaintenanceTimer();
    void stopMaintenanceTimer();
    static void onMaintenanceTimer(uintptr_t id);
    void notifyObserver(const std::function<void(IPluginViewObserver*)>& fn);
    void setSourceLocked(const std::string& code);  // with stateMu_ held
    void switchToSourceLocked(const std::string& code);  // with stateMu_ held
    void applyLibraryToEngineLocked();  // with stateMu_ held
    // With stateMu_ held, so a save picks its @library line and writes in one step with the patch that goes in
    // with this library. False (nothing changes) for no library or the one in use.
    bool switchLibraryLocked(const LibraryRef& ref);
    void notifyLibrarySwitched();  // after switchLibraryLocked, without stateMu_
    void noteRead(UnsavedEdits::Reader who, bool library, const std::string& code);
    bool hasUnreadEdits(UnsavedEdits::Reader who, bool library) const;

    PluginKind kind_;
    std::string instanceId_;
    std::filesystem::path resourcesDir_;

    JSEngine* engine_ = nullptr;
    std::unique_ptr<FileSyncWin> files_;
    std::unique_ptr<AISession> ai_;

    double sampleRate_ = 48000.0;
    uint32_t maxFrames_ = 512;
    uint32_t inChans_ = 2;
    uint32_t outChans_ = 2;
    int listedParams_ = 16;

    struct ParamScale {
        std::atomic<float> min{0.0f}, max{1.0f}, step{0.0f};
        std::atomic<uint8_t> used{0}, curve{0};
    };
    ParamScale scales_[2][JSE_MAX_PARAMS];
    std::atomic<uint32_t> scalesInUse_{0};

    std::atomic<uint64_t> lastRenderTickMs_{0};
    std::atomic<uint64_t> declsGen_{0};
    std::atomic<uint64_t> compileNoted_{0};  // the engine's newest finished compile whose results are here
    std::atomic<bool> closing_{false};
    uintptr_t maintenanceTimer_ = 0;
    MidiBlock midiBlock_;  // audio thread

    mutable std::mutex stateMu_;
    std::string sourceCode_;
    UnsavedEdits patchEdits_, libraryEdits_;
    std::string starterCode_;  // set once in initialize()
    bool restored_ = false;    // setState() gave this instance its patch
    bool restoring_ = false;   // setState() is at work: agents can't save
    JSEParamDecl decls_[JSE_MAX_PARAMS]{};
    std::string declsJSON_ = "[]";
    std::string lastStatus_ = "Waiting for first render\u2026";
    bool lastIsError_ = false;
    std::string lastLibraryError_;
    std::string chatStateJSON_;
    std::vector<std::string> recentLogs_;

    std::mutex mediaMu_;
    std::unordered_map<std::string, MediaBuffer> mediaCache_;
    // Per name, +1 when its audio is replaced (an import) or dropped (the file changed): a decode begun
    // before that is not published.
    std::unordered_map<std::string, uint64_t> mediaGen_;
    std::vector<std::string> mediaRequested_;
    // Samples are decoded on a thread of their own: a long one takes seconds, and the DAW's window would stop.
    std::thread mediaWorker_;
    std::condition_variable mediaJobsCv_;
    std::deque<std::string> mediaJobs_;  // these three with mediaMu_ held
    std::string mediaDecoding_;
    bool mediaStop_ = false;

    struct PreviewClip {
        std::vector<float> left;
        std::vector<float> right;
        uint32_t frames = 0;
    };
    std::mutex loadMu_;     // a project restore against a patch link or example load: taken before any other lock
    std::mutex previewMu_;
    std::shared_ptr<PreviewClip> pendingPreview_;
    // Every clip handed to the audio thread, so that its last reference is never dropped there.
    std::vector<std::shared_ptr<PreviewClip>> handedPreviews_;
    void takeFreePreviewsLocked(std::vector<std::shared_ptr<PreviewClip>>& out);
    std::shared_ptr<PreviewClip> activePreview_; // owned by audio thread
    uint32_t previewCursor_ = 0;
    uint64_t seenPreviewGen_ = 0;
    uint64_t seenStopGen_ = 0;
    std::atomic<uint64_t> previewGen_{0};
    std::atomic<uint64_t> previewStopGen_{0};

    std::mutex obsMu_;
    IPluginViewObserver* observer_ = nullptr;
};

} // namespace up
