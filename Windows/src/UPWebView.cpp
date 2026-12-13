#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPWebView.h"
#include "UPWinUtils.h"
#include "UPMediaCodec.h"

#include <commdlg.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>

#include <algorithm>
#include <cmath>
#include <cstring>

using namespace Steinberg;
using json = nlohmann::json;
namespace fs = std::filesystem;

namespace up {

static constexpr UINT WM_UP_DISPATCH = WM_APP + 101;
static constexpr UINT_PTR kTimerStatusId = 1;
static constexpr UINT_PTR kTimerLiveId = 2;
static constexpr UINT_PTR kTimerLoadAnimId = 3;
static constexpr int kPopInBtnId = 2001;

template <typename Interface, typename Arg1, typename Arg2, typename Fn>
class ComCallback2 final : public Interface {
public:
    explicit ComCallback2(Fn fn) : fn_(std::move(fn)) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == __uuidof(Interface)) {
            *ppv = static_cast<Interface*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return (ULONG)InterlockedIncrement(&ref_); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = (ULONG)InterlockedDecrement(&ref_);
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE Invoke(Arg1 a1, Arg2 a2) override {
        return fn_(a1, a2);
    }
private:
    LONG ref_ = 1;
    Fn fn_;
};

template <typename Interface, typename Arg1, typename Arg2, typename Fn>
static Interface* makeCallback2(Fn&& fn) {
    return new ComCallback2<Interface, Arg1, Arg2, std::decay_t<Fn>>(std::forward<Fn>(fn));
}

// Injected on document creation ONLY for https://up.local/:
//  1) Maps window.webkit.messageHandlers.bridge.postMessage -> window.chrome.webview.postMessage
//  2) Adds Google Gemini models alongside Claude models in the Help tab & settings sheet
//  3) Replaces macOS "Show in Finder" wording with "Show in Explorer" on Windows
static const wchar_t* kWindowsBridgeInitScript = LR"JS(
(function () {
  if (!window.location || window.location.origin !== 'https://up.local') return;
  window.webkit = window.webkit || {};
  window.webkit.messageHandlers = window.webkit.messageHandlers || {};
  window.webkit.messageHandlers.bridge = {
    postMessage: function (msg) {
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(msg);
      }
    }
  };

  window.addEventListener('DOMContentLoaded', function () {
    var gemModels = [
      ['gemini-4-neon', 'Gemini 4 Neon', 'Google — flagship fast coding & DSP'],
      ['gemini-4-carbon', 'Gemini 4 Carbon', 'Google — deepest reasoning & sound design'],
      ['gemini-4-argon', 'Gemini 4 Argon', 'Google — efficient frontier reasoning'],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'Google — fast everyday coding']
    ];
    var sel = document.getElementById('chatmodel');
    var list = document.getElementById('models');
    if (sel && list) {
      gemModels.forEach(function (m) {
        if (!sel.querySelector('option[value="' + m[0] + '"]')) {
          var o = document.createElement('option');
          o.value = m[0];
          o.textContent = m[1];
          sel.insertBefore(o, sel.firstChild);
        }
        if (!list.querySelector('button[data-model="' + m[0] + '"]')) {
          var b = document.createElement('button');
          b.className = 'model';
          b.setAttribute('data-model', m[0]);
          b.innerHTML = '<span class="r"></span><span><b>' + m[1] + '</b><span class="w">' + m[2] + '</span></span>';
          b.addEventListener('click', function () {
            sel.value = m[0];
            sel.dispatchEvent(new Event('change'));
          });
          list.insertBefore(b, list.firstChild);
        }
      });
    }
    var keyInput = document.getElementById('chatkey');
    if (keyInput) keyInput.placeholder = 'AIza… (Gemini) or sk-ant-… (Claude)';
    var geminiKey = document.getElementById('geminikey');
    if (geminiKey) geminiKey.hidden = false;
    document.querySelectorAll('.keykinds').forEach(function (el) { el.textContent = 'a Gemini or Anthropic API key'; });

    // Replace macOS "Show in Finder" labels with "Show in Explorer" when menus render
    new MutationObserver(function (mutations) {
      mutations.forEach(function (mut) {
        mut.addedNodes.forEach(function (node) {
          if (node.nodeType === 1 && node.textContent && node.textContent.indexOf('Show in Finder') >= 0) {
            var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, null);
            var t;
            while ((t = walker.nextNode())) {
              if (t.nodeValue.indexOf('Show in Finder') >= 0) {
                t.nodeValue = t.nodeValue.replace(/Show in Finder/g, 'Show in Explorer');
              }
            }
          }
        });
      });
    }).observe(document.body, { childList: true, subtree: true });

    // On Classic UI (/index.html), place a clean text-only "Studio" button right next to the Save column
    if (window.location.pathname === '/index.html' || window.location.pathname === '/') {
      if (!document.getElementById('up-studio-toggle')) {
        var btn = document.createElement('button');
        btn.id = 'up-studio-toggle';
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = 'Studio';
        btn.setAttribute('data-tip', 'Switch to Universal Studio');
        btn.title = 'Switch to Universal Studio';
        btn.style.cssText = 'height:26px;padding:0 11px;border-radius:7px;border:1px solid var(--line-2, rgba(255,255,255,0.16));background:var(--raised, #1e222c);color:var(--ink, #e2e8f0);font:600 11px/1 system-ui,sans-serif;letter-spacing:0.06em;text-transform:uppercase;cursor:pointer;flex:none;';
        btn.addEventListener('click', function () {
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bridge) {
            window.webkit.messageHandlers.bridge.postMessage({ type: 'switchUi', mode: 'studio' });
          }
        });
        var bar = document.getElementById('bar');
        var vsep = bar ? bar.querySelector('.vsep') : null;
        if (bar && vsep) {
          bar.insertBefore(btn, vsep);
        } else if (bar) {
          bar.appendChild(btn);
        } else {
          btn.style.position = 'fixed';
          btn.style.right = '12px';
          btn.style.top = '10px';
          btn.style.zIndex = '9999';
          document.body.appendChild(btn);
        }
      }
    }
  });
})();
)JS";

static HINSTANCE currentModuleInstance() {
    HMODULE hMod = nullptr;
    GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                       reinterpret_cast<LPCWSTR>(&currentModuleInstance), &hMod);
    return (HINSTANCE)hMod;
}

static const wchar_t* kHostClassName = L"UniversalPluginWebViewHost";
static const wchar_t* kPopClassName = L"UniversalPluginPopOutWindow";

static HICON createStudioIcon(int size) {
    BITMAPV5HEADER bi{};
    bi.bV5Size = sizeof(bi);
    bi.bV5Width = size;
    bi.bV5Height = -size; // top-down DIB
    bi.bV5Planes = 1;
    bi.bV5BitCount = 32;
    bi.bV5Compression = BI_BITFIELDS;
    bi.bV5RedMask = 0x00FF0000;
    bi.bV5GreenMask = 0x0000FF00;
    bi.bV5BlueMask = 0x000000FF;
    bi.bV5AlphaMask = 0xFF000000;

    void* bits = nullptr;
    HDC hdc = GetDC(nullptr);
    HBITMAP hColor = CreateDIBSection(hdc, reinterpret_cast<BITMAPINFO*>(&bi), DIB_RGB_COLORS, &bits, nullptr, 0);
    ReleaseDC(nullptr, hdc);
    if (!hColor || !bits) return nullptr;

    auto* px = static_cast<uint32_t*>(bits);
    const float half = (size - 1) * 0.5f;
    const float rad = size * 0.46f;

    auto blendPx = [&](int x, int y, uint8_t r, uint8_t g, uint8_t b, float a) {
        if (x < 0 || x >= size || y < 0 || y >= size || a <= 0.0f) return;
        a = std::clamp(a, 0.0f, 1.0f);
        uint32_t dst = px[y * size + x];
        float da = ((dst >> 24) & 0xFF) / 255.0f;
        float dr = ((dst >> 16) & 0xFF) / 255.0f;
        float dg = ((dst >> 8) & 0xFF) / 255.0f;
        float db = (dst & 0xFF) / 255.0f;
        float oa = a + da * (1.0f - a);
        if (oa <= 1e-4f) return;
        float or_ = (r / 255.0f * a + dr * da * (1.0f - a)) / oa;
        float og_ = (g / 255.0f * a + dg * da * (1.0f - a)) / oa;
        float ob_ = (b / 255.0f * a + db * da * (1.0f - a)) / oa;
        px[y * size + x] =
            (uint32_t(std::lround(oa * 255.0f)) << 24) |
            (uint32_t(std::lround(or_ * 255.0f)) << 16) |
            (uint32_t(std::lround(og_ * 255.0f)) << 8) |
            uint32_t(std::lround(ob_ * 255.0f));
    };

    std::memset(px, 0, size_t(size) * size_t(size) * 4);
    for (int y = 0; y < size; ++y) {
        for (int x = 0; x < size; ++x) {
            float dx = x - half;
            float dy = y - half;
            float d = std::sqrt(dx * dx + dy * dy);
            // Smooth dark studio badge circle + crisp cyan outer ring
            float bodyA = std::clamp(rad - d + 0.6f, 0.0f, 1.0f);
            if (bodyA > 0.0f) {
                blendPx(x, y, 0x16, 0x1a, 0x22, bodyA);
            }
            float ringDist = std::fabs(d - (rad - 1.1f));
            float ringA = std::clamp(1.1f - ringDist, 0.0f, 1.0f) * 0.9f;
            if (ringA > 0.0f) {
                blendPx(x, y, 0x56, 0xcc, 0xf2, ringA);
            }
            // Crisp sine-wave glyph across the center
            float nx = (x - half) / (rad * 0.68f);
            if (std::fabs(nx) <= 1.0f) {
                float wy = half - std::sin(nx * 3.1415926f) * (rad * 0.38f);
                float wd = std::fabs(y - wy);
                float stroke = (size >= 24 ? 1.45f : 1.05f);
                float waveA = std::clamp(stroke - wd + 0.45f, 0.0f, 1.0f);
                if (waveA > 0.0f) {
                    // Warm amber on left crest -> crisp cyan on right crest
                    float t = (nx + 1.0f) * 0.5f;
                    uint8_t wr = uint8_t(0xf5 * (1.0f - t) + 0x56 * t);
                    uint8_t wg = uint8_t(0x9e * (1.0f - t) + 0xcc * t);
                    uint8_t wb = uint8_t(0x0b * (1.0f - t) + 0xf2 * t);
                    blendPx(x, y, wr, wg, wb, waveA);
                }
            }
        }
    }

    HBITMAP hMask = CreateBitmap(size, size, 1, 1, nullptr);
    ICONINFO ii{};
    ii.fIcon = TRUE;
    ii.hbmColor = hColor;
    ii.hbmMask = hMask;
    HICON icon = CreateIconIndirect(&ii);
    DeleteObject(hColor);
    DeleteObject(hMask);
    return icon;
}

static HICON studioIconBig() {
    static HICON icon = createStudioIcon(32);
    return icon;
}
static HICON studioIconSmall() {
    static HICON icon = createStudioIcon(16);
    return icon;
}

static HBRUSH studioDarkBrush() {
    static HBRUSH br = CreateSolidBrush(RGB(0x0f, 0x11, 0x17));
    return br;
}

static void registerWindowClasses() {
    static std::once_flag once;
    std::call_once(once, []() {
        HINSTANCE hInst = currentModuleInstance();
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
        wc.hbrBackground = studioDarkBrush();

        wc.lpszClassName = kHostClassName;
        wc.lpfnWndProc = &UPWebView::hostWndProc;
        RegisterClassExW(&wc);

        wc.lpszClassName = kPopClassName;
        wc.lpfnWndProc = &UPWebView::popWndProc;
        wc.hIcon = studioIconBig();
        wc.hIconSm = studioIconSmall();
        RegisterClassExW(&wc);
    });
}

// Classic until the user presses Studio. The choice is remembered for every instance.
static std::string loadUiModePref() {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return "classic";
    std::string mode;
    if (FileSyncWin::readTextFile(dir / "ui-mode.txt", mode)) {
        mode = trimStr(mode);
        if (mode == "classic" || mode == "studio") return mode;
    }
    return "classic";
}

static void saveUiModePref(const std::string& mode) {
    if (mode != "classic" && mode != "studio") return;
    fs::path dir = localAppDataDir();
    if (dir.empty()) return;
    std::error_code ec;
    fs::create_directories(dir, ec);
    FileSyncWin::writeTextFile(dir / "ui-mode.txt", mode + "\n");
}

static void applyDarkTitlebar(HWND hwnd) {
    if (!hwnd) return;
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (!dwm) return;
    using DwmSetWindowAttributeFn = HRESULT(WINAPI*)(HWND, DWORD, LPCVOID, DWORD);
    auto fn = reinterpret_cast<DwmSetWindowAttributeFn>(GetProcAddress(dwm, "DwmSetWindowAttribute"));
    if (fn) {
        BOOL dark = TRUE;
        fn(hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof(dark));
        fn(hwnd, 19 /* legacy Win10 dark mode */, &dark, sizeof(dark));
        COLORREF captionColor = RGB(0x1a, 0x1d, 0x24); // matches Studio --surface
        COLORREF textColor = RGB(0xf3, 0xf4, 0xf8);
        COLORREF borderColor = RGB(0x2a, 0x2e, 0x38);
        fn(hwnd, 35 /* DWMWA_CAPTION_COLOR */, &captionColor, sizeof(captionColor));
        fn(hwnd, 36 /* DWMWA_TEXT_COLOR */, &textColor, sizeof(textColor));
        fn(hwnd, 34 /* DWMWA_BORDER_COLOR */, &borderColor, sizeof(borderColor));
    }
    FreeLibrary(dwm);
}

UPWebView::UPWebView(UPVst3Plugin* plugin)
    : CPluginView(nullptr),
      plugin_(plugin),
      curProbes_(JSE_MAX_PROBES, 0.0f),
      lastProbes_(JSE_MAX_PROBES, 0.0f),
      aliveToken_(std::make_shared<std::atomic<bool>>(true)),
      ui_(std::make_shared<UiQueue>()),
      agentHub_(std::make_shared<AgentHub>()),
      agentChannel_(std::make_shared<UiAgentChannel>()) {
    // Keep initial ViewRect in logical pixels (1100x660); Ableton scales via setContentScaleFactor()
    // or its own HWND client rect, which resizeWebView() always tracks 1:1.
    scaleFactor_ = 1.0f;
    logicalWidth_ = 1100;
    logicalHeight_ = 660;
    rect = ViewRect(0, 0, logicalWidth_, logicalHeight_);
    sizeBeforePop_ = rect;

    auto token = aliveToken_;
    auto hub = agentHub_;
    auto ui = ui_;
    // Called on an agent's thread. `this` is only for the part that runs on the UI thread.
    agentChannel_->invoke = [this, token, hub, ui](const std::string& op, const json& payload, int timeoutMs) -> json {
        if (!token->load(std::memory_order_acquire)) {
            return {{"ok", false}, {"error", "Plugin editor window is closed"}};
        }
        std::string reqId = "ag-" + std::to_string(hub->seq.fetch_add(1));
        auto pending = std::make_shared<AgentPending>();
        {
            std::lock_guard<std::mutex> lk(hub->mu);
            hub->pending[reqId] = pending;
        }

        json req = {{"id", reqId}, {"op", op}, {"payload", payload}};
        std::string reqStr = req.dump();
        // Once the agent has been told it timed out, the page must not do it after all.
        const int64_t deadline = timeoutMs + std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        const bool posted = ui->post([this, token, hub, reqId, reqStr, deadline]() {
            if (!token->load(std::memory_order_acquire) || !pageReady_) {
                std::shared_ptr<AgentPending> p;
                {
                    std::lock_guard<std::mutex> lk(hub->mu);
                    auto it = hub->pending.find(reqId);
                    if (it != hub->pending.end()) { p = it->second; hub->pending.erase(it); }
                }
                if (p) {
                    std::lock_guard<std::mutex> plk(p->mu);
                    p->result = {{"ok", false}, {"error", "UI page is not ready"}};
                    p->done = true;
                    p->cv.notify_all();
                }
                return;
            }
            {
                std::lock_guard<std::mutex> lk(hub->mu);
                if (!hub->pending.count(reqId)) return;
            }
            std::string script = "if(Date.now()>=" + std::to_string(deadline) + "){}else "
                "if(typeof window.__upAgentDispatch==='function'){window.__upAgentRequest=" + json(reqId).dump() +
                ";try{window.__upAgentDispatch(" + json(reqStr).dump() +
                ");}finally{window.__upAgentRequest=undefined;}}else if(window.chrome&&window.chrome.webview){window.chrome.webview.postMessage({type:'agentResult',id:" +
                json(reqId).dump() +
                ",ok:false,data:{error:'@ui-sdk agent bridge is only available in Studio UI (currently in Classic UI)'}});}";
            evalJS(script);
        });
        if (!posted) {
            std::lock_guard<std::mutex> lk(hub->mu);
            hub->pending.erase(reqId);
            return {{"ok", false}, {"error", "Plugin editor window is closed"}};
        }

        std::unique_lock<std::mutex> plk(pending->mu);
        bool finished = pending->cv.wait_for(plk, std::chrono::milliseconds(timeoutMs), [&]() { return pending->done; });
        if (!finished) {
            bool started = false;
            {
                std::lock_guard<std::mutex> lk(hub->mu);
                started = pending->started;
                if (!started) hub->pending.erase(reqId);  // a replacement it asked for can't begin now
            }
            // Begun: it is done on the UI thread and then answered, so a state read now could run before it.
            if (started) finished = pending->cv.wait_for(plk, std::chrono::seconds(15), [&]() { return pending->done; });
            if (!finished) {
                std::lock_guard<std::mutex> lk(hub->mu);
                hub->pending.erase(reqId);
                if (started) return {{"ok", false}, {"error", "The Studio window began replacing the patch and hasn't answered yet. Read the state in a moment, before trying again."}};
                return {{"ok", false}, {"error", "No answer from the Studio window in time. It may still have been done: read the state before trying again."}};
            }
        }
        return pending->result;
    };
}

std::shared_ptr<UiAgentChannel> UPWebView::uiAgentChannel() {
    return agentChannel_;
}

UPWebView::~UPWebView() {
    aliveToken_->store(false, std::memory_order_release);
    removed();
}

tresult PLUGIN_API UPWebView::isPlatformTypeSupported(FIDString type) {
    return FIDStringsEqual(type, kPlatformTypeHWND) ? kResultTrue : kResultFalse;
}

tresult PLUGIN_API UPWebView::checkSizeConstraint(ViewRect* r) {
    if (!r) return kInvalidArgument;
    int minW = static_cast<int>(std::lround(640 * scaleFactor_));
    int minH = static_cast<int>(std::lround(440 * scaleFactor_));
    if (r->getWidth() < minW) r->right = r->left + minW;
    if (r->getHeight() < minH) r->bottom = r->top + minH;
    return kResultOk;
}

// Measures and creates windows in the DPI mode of `hwnd` while in scope. With Live's "Auto-Scale
// Plug-In Window" the plug-in's window is DPI-unaware, but Live and WebView2 may call us on a thread
// that is per-monitor aware. There the same window measures 1.5 times as large at 150 %, so the page
// was laid out wider than the window, and a pop-out window got a mode the page can't be moved into.
// Never hold it across plugFrame->resizeView(): that runs the host's own code.
class WindowDpiScope {
public:
    explicit WindowDpiScope(HWND hwnd)
        : old_(hwnd ? SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd)) : nullptr) {}
    ~WindowDpiScope() { if (old_) SetThreadDpiAwarenessContext(old_); }
    WindowDpiScope(const WindowDpiScope&) = delete;
    WindowDpiScope& operator=(const WindowDpiScope&) = delete;
private:
    DPI_AWARENESS_CONTEXT old_;
};

static double queryWindowDpiScale(HWND hwnd) {
    if (!hwnd) return 1.0;
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
        auto fn = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(u32, "GetDpiForWindow"));
        if (fn) {
            UINT dpi = fn(hwnd);
            if (dpi >= 72 && dpi <= 480) return static_cast<double>(dpi) / 96.0;
        }
    }
    return 1.0;
}

tresult PLUGIN_API UPWebView::setContentScaleFactor(ScaleFactor factor) {
    if (!std::isfinite(factor) || factor < 0.5f || factor > 4.0f) return kResultFalse;
    scaleFactor_ = factor;
    ViewRect scaled(0, 0,
                    static_cast<int32>(std::lround(logicalWidth_ * scaleFactor_)),
                    static_cast<int32>(std::lround(logicalHeight_ * scaleFactor_)));
    rect = scaled;
    if (plugFrame && hostHwnd_) {
        plugFrame->resizeView(this, &scaled);
    }
    resizeWebView();
    return kResultTrue;
}

tresult PLUGIN_API UPWebView::attached(void* parent, FIDString type) {
    if (!FIDStringsEqual(type, kPlatformTypeHWND) || !parent) return kInvalidArgument;
    registerWindowClasses();

    aliveToken_->store(true, std::memory_order_release);
    parentHwnd_ = static_cast<HWND>(parent);

    // Always match parentHwnd_'s exact client rect so WebView2 NEVER overhangs or crops on open.
    RECT pr{};
    {
        WindowDpiScope dpiScope(parentHwnd_);
        GetClientRect(parentHwnd_, &pr);
    }
    int pw = pr.right - pr.left;
    int ph = pr.bottom - pr.top;
    int w = pw > 0 ? pw : std::max(640, (int)rect.getWidth());
    int h = ph > 0 ? ph : std::max(440, (int)rect.getHeight());

    // If Ableton remembered an old undersized frame, restore full 1100x660 immediately
    if (plugFrame && (w < 640 || h < 440)) {
        ViewRect full(0, 0,
                      static_cast<int32>(std::lround(1100 * scaleFactor_)),
                      static_cast<int32>(std::lround(660 * scaleFactor_)));
        rect = full;
        plugFrame->resizeView(this, &full);
        w = full.getWidth();
        h = full.getHeight();
    }

    WindowDpiScope dpiScope(parentHwnd_);
    hostHwnd_ = CreateWindowExW(
        0, kHostClassName, L"UniversalPluginHost",
        WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
        0, 0, w, h, parentHwnd_, nullptr, currentModuleInstance(), this);
    if (!hostHwnd_) return kInternalError;
    ui_->open(hostHwnd_);

    // Style Ableton's docked VST3 host frame with sleek dark titlebar & centered dark close button
    if (HWND root = GetAncestor(parentHwnd_, GA_ROOT)) {
        styleHostFrameWindow(root);
    }

    plugin_->attachObserver(this);
    SetTimer(hostHwnd_, kTimerStatusId, 50, nullptr);    // 20 Hz
    SetTimer(hostHwnd_, kTimerLiveId, 16, nullptr);      // ~60 Hz
    SetTimer(hostHwnd_, kTimerLoadAnimId, 40, nullptr);  // 25 Hz loading spinner while WebView2 boots

    // Always boot cleanly inside Ableton's own styled dark-titlebar window (zero hidden-window
    // race with Ableton's wrench toggle; users can still pop out on demand via the header button).
    initWebView2();
    return CPluginView::attached(parent, type);
}

tresult PLUGIN_API UPWebView::removed() {
    aliveToken_->store(false, std::memory_order_release);
    ui_->close();
    if (agentHub_) {
        std::unordered_map<std::string, std::shared_ptr<AgentPending>> leftover;
        {
            std::lock_guard<std::mutex> lk(agentHub_->mu);
            std::swap(leftover, agentHub_->pending);
        }
        for (auto& kv : leftover) {
            std::lock_guard<std::mutex> plk(kv.second->mu);
            kv.second->result = {{"ok", false}, {"error", "Plugin editor window closed"}};
            kv.second->done = true;
            kv.second->cv.notify_all();
        }
    }
    popIn();
    if (plugin_) plugin_->detachObserver(this);
    pageReady_ = false;

    if (hostHwnd_) {
        KillTimer(hostHwnd_, kTimerStatusId);
        KillTimer(hostHwnd_, kTimerLiveId);
        KillTimer(hostHwnd_, kTimerLoadAnimId);
    }
    if (webview_) {
        webview_->remove_WebMessageReceived(webMsgToken_);
        webview_->remove_NavigationStarting(navStartToken_);
        webview_->Release();
        webview_ = nullptr;
    }
    if (controller_) {
        controller_->Close();
        controller_->Release();
        controller_ = nullptr;
    }
    if (env_) {
        env_->Release();
        env_ = nullptr;
    }
    if (hostHwnd_) {
        DestroyWindow(hostHwnd_);
        hostHwnd_ = nullptr;
    }
    parentHwnd_ = nullptr;
    return CPluginView::removed();
}

tresult PLUGIN_API UPWebView::onSize(ViewRect* newSize) {
    tresult r = CPluginView::onSize(newSize);
    if (hostHwnd_ && newSize) {
        WindowDpiScope dpiScope(hostHwnd_);
        int w = std::max(1, (int)newSize->getWidth());
        int h = std::max(1, (int)newSize->getHeight());
        if (!popHwnd_) {
            logicalWidth_ = std::max(640, static_cast<int>(std::lround(w / scaleFactor_)));
            logicalHeight_ = std::max(440, static_cast<int>(std::lround(h / scaleFactor_)));
            MoveWindow(hostHwnd_, 0, 0, w, h, TRUE);
            resizeWebView();
        } else if (placeholderBtn_) {
            MoveWindow(placeholderBtn_, (w - 190) / 2, (h - 32) / 2, 190, 32, TRUE);
        }
    }
    return r;
}

static void computeVisibleHostSize(HWND parentHwnd, int& outW, int& outH) {
    outW = 0;
    outH = 0;
    if (!parentHwnd) return;
    RECT pr{};
    if (!GetClientRect(parentHwnd, &pr)) return;
    int pw = pr.right - pr.left;
    int ph = pr.bottom - pr.top;

    // Use parentHwnd's client-area screen origin (below any titlebar/frame border), not outer window rect!
    HWND root = GetAncestor(parentHwnd, GA_ROOT);
    POINT cOrig{0, 0};
    if (ClientToScreen(parentHwnd, &cOrig)) {
        if (root && root != parentHwnd) {
            RECT rcr{};
            if (GetClientRect(root, &rcr)) {
                POINT rb{rcr.right, rcr.bottom};
                ClientToScreen(root, &rb);
                int rootVisW = rb.x - cOrig.x;
                int rootVisH = rb.y - cOrig.y;
                if (rootVisW > 320 && pw > rootVisW) pw = rootVisW;
                if (rootVisH > 240 && ph > rootVisH) ph = rootVisH;
            }
        }
        // When Ableton double-clicks the titlebar to go full-view (its custom tool frame extends
        // behind the Windows taskbar), clamp our client height cleanly to mi.rcWork.bottom - cOrig.y.
        HMONITOR mon = MonitorFromWindow(root ? root : parentHwnd, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        if (mon && GetMonitorInfoW(mon, &mi)) {
            bool nearTop = (cOrig.y <= mi.rcMonitor.top + 100);
            if ((root && IsZoomed(root)) || nearTop) {
                int workVisW = mi.rcWork.right - cOrig.x;
                int workVisH = mi.rcWork.bottom - cOrig.y;
                if (workVisW > 320 && pw > workVisW) pw = workVisW;
                if (workVisH > 240 && ph > workVisH) ph = workVisH;
            }
        }
    }
    outW = pw;
    outH = ph;
}

void UPWebView::resizeWebView() {
    WindowDpiScope dpiScope(hostHwnd_);
    if (!popHwnd_ && parentHwnd_ && hostHwnd_) {
        int pw = 0, ph = 0;
        computeVisibleHostSize(parentHwnd_, pw, ph);
        RECT hr{};
        if (pw > 0 && ph > 0 && GetClientRect(hostHwnd_, &hr)) {
            if (pw != (hr.right - hr.left) || ph != (hr.bottom - hr.top)) {
                MoveWindow(hostHwnd_, 0, 0, pw, ph, TRUE);
            }
        }
    }
    if (!controller_) return;
    HWND container = popHwnd_ ? popHwnd_ : hostHwnd_;
    if (!container) return;

    // Match WebView2's RasterizationScale to this HWND's DPI awareness:
    // - If Ableton's "Auto-Scale Plug-In Window" is ON, GetDpiForWindow returns 96 (1.0):
    //   RasterizationScale=1.0 (or the host's content scale, if it sent one above 1) and
    //   ShouldDetectMonitorScaleChanges=FALSE prevent WebView2 from starting zoomed at 150%
    //   until the user clicks the window border.
    // - If "Auto-Scale Plug-In Window" is OFF (true HiDPI), GetDpiForWindow returns monitor DPI
    //   (e.g. 144 -> 1.5), giving razor-sharp 1:1 native physical pixel rendering.
    double hwndScale = queryWindowDpiScale(container);
    double effectiveScale = (hwndScale > 1.01) ? hwndScale : (scaleFactor_ > 1.01f ? static_cast<double>(scaleFactor_) : 1.0);
    ICoreWebView2Controller3* ctrl3 = nullptr;
    if (SUCCEEDED(controller_->QueryInterface(IID_PPV_ARGS(&ctrl3))) && ctrl3) {
        ctrl3->put_ShouldDetectMonitorScaleChanges(hwndScale > 1.01 ? TRUE : FALSE);
        ctrl3->put_BoundsMode(COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS);
        ctrl3->put_RasterizationScale(effectiveScale);
        ctrl3->Release();
    }

    RECT rc{};
    GetClientRect(container, &rc);
    if (rc.right > rc.left && rc.bottom > rc.top) {
        controller_->put_Bounds(rc);
        controller_->NotifyParentWindowPositionChanged();
    }
}

void UPWebView::initWebView2() {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return;
    fs::path userData = dir / "WebView2";
    std::error_code ec;
    fs::create_directories(userData, ec);

    // Capture aliveToken by value so callbacks NEVER dereference freed `this` if editor closed mid-init
    auto token = aliveToken_;
    auto envCb = makeCallback2<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, HRESULT, ICoreWebView2Environment*>(
        [this, token](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
            if (!token->load(std::memory_order_acquire) || !hostHwnd_) return S_OK;
            if (FAILED(hr) || !env) return startupFailed(hr);
            env_ = env;
            env_->AddRef();
            WindowDpiScope dpiScope(hostHwnd_);

            auto ctrlCb = makeCallback2<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
                [this, token](HRESULT hr2, ICoreWebView2Controller* ctrl) -> HRESULT {
                    if (!token->load(std::memory_order_acquire) || !hostHwnd_) return S_OK;
                    if (FAILED(hr2) || !ctrl) return startupFailed(hr2);
                    configureWebView(ctrl);
                    return S_OK;
                });
            env_->CreateCoreWebView2Controller(hostHwnd_, ctrlCb);
            ctrlCb->Release();
            return S_OK;
        });

    const HRESULT started = CreateCoreWebView2EnvironmentWithOptions(nullptr, userData.c_str(), nullptr, envCb);
    if (FAILED(started)) startupFailed(started);
    envCb->Release();
}

// Instead of "Loading…" for ever.
HRESULT UPWebView::startupFailed(HRESULT hr) {
    wchar_t text[160];
    swprintf_s(text, L"The editor could not start (WebView2 error 0x%08X). Close this window and open it again.", static_cast<unsigned>(hr));
    startupError_ = text;
    if (controller_) controller_->put_IsVisible(FALSE);  // it covers the message
    if (hostHwnd_) InvalidateRect(hostHwnd_, nullptr, FALSE);
    return S_OK;
}

void UPWebView::configureWebView(ICoreWebView2Controller* ctrl) {
    controller_ = ctrl;
    controller_->AddRef();
    controller_->get_CoreWebView2(&webview_);
    if (!webview_) return;

    ICoreWebView2Settings* settings = nullptr;
    if (SUCCEEDED(webview_->get_Settings(&settings)) && settings) {
        settings->put_IsWebMessageEnabled(TRUE);
        settings->put_AreDefaultContextMenusEnabled(TRUE);
#ifdef _DEBUG
        settings->put_AreDevToolsEnabled(TRUE);
#else
        settings->put_AreDevToolsEnabled(FALSE);
#endif
        settings->put_IsStatusBarEnabled(FALSE);
        settings->Release();
    }

    // Map https://up.local/ -> Contents/Resources/ with DENY_CORS
    ICoreWebView2_3* wv3 = nullptr;
    if (SUCCEEDED(webview_->QueryInterface(IID_PPV_ARGS(&wv3))) && wv3) {
        std::wstring resW = plugin_->resourcesDir().wstring();
        wv3->SetVirtualHostNameToFolderMapping(
            L"up.local", resW.c_str(),
            COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY_CORS);
        wv3->Release();
    }

    auto token = aliveToken_;

    // Block navigation away from https://up.local/ (allows sandboxed UI iframe data:/about:blank/blob:)
    auto navCb = makeCallback2<ICoreWebView2NavigationStartingEventHandler, ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs*>(
        [token](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
            if (!token->load(std::memory_order_acquire) || !args) return S_OK;
            LPWSTR uriW = nullptr;
            if (SUCCEEDED(args->get_Uri(&uriW)) && uriW) {
                std::string uri = wideToUtf8(uriW);
                CoTaskMemFree(uriW);
                bool allowed = (uri.rfind("https://up.local/", 0) == 0) ||
                               (uri == "about:blank") ||
                               (uri.rfind("data:", 0) == 0) ||
                               (uri.rfind("blob:", 0) == 0);
                if (!allowed) args->put_Cancel(TRUE);
            }
            return S_OK;
        });
    webview_->add_NavigationStarting(navCb, &navStartToken_);
    navCb->Release();

    // Verify message source origin === https://up.local/ before dispatching to native bridge
    auto msgCb = makeCallback2<ICoreWebView2WebMessageReceivedEventHandler, ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*>(
        [this, token](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
            if (!token->load(std::memory_order_acquire) || !args) return S_OK;
            LPWSTR srcW = nullptr;
            bool originOk = false;
            if (SUCCEEDED(args->get_Source(&srcW)) && srcW) {
                std::string src = wideToUtf8(srcW);
                CoTaskMemFree(srcW);
                originOk = (src.rfind("https://up.local/", 0) == 0);
            }
            if (!originOk) return S_OK;
            LPWSTR rawJson = nullptr;
            if (SUCCEEDED(args->get_WebMessageAsJson(&rawJson)) && rawJson) {
                std::string s = wideToUtf8(rawJson);
                CoTaskMemFree(rawJson);
                onWebMessage(s);
            }
            return S_OK;
        });
    webview_->add_WebMessageReceived(msgCb, &webMsgToken_);
    msgCb->Release();

    // Match Studio dark surface (#0f1117) on WebView2 before first paint (eliminates blank white/black flash)
    ICoreWebView2Controller2* ctrl2 = nullptr;
    if (SUCCEEDED(controller_->QueryInterface(IID_PPV_ARGS(&ctrl2))) && ctrl2) {
        COREWEBVIEW2_COLOR bg{255, 0x0f, 0x11, 0x17};
        ctrl2->put_DefaultBackgroundColor(bg);
        ctrl2->Release();
    }

    resizeWebView();
    controller_->put_IsVisible(TRUE);
    std::error_code ec;
    bool hasStudio = fs::exists(plugin_->resourcesDir() / "studio" / "index.html", ec);
    bool useStudio = hasStudio && loadUiModePref() != "classic";
    const std::wstring start = useStudio ? L"https://up.local/studio/index.html" : L"https://up.local/index.html";
    // The page needs the bridge script from its first line, so it loads once the script is in place.
    auto scriptCb = makeCallback2<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler, HRESULT, LPCWSTR>(
        [this, token, start](HRESULT hr, LPCWSTR) -> HRESULT {
            if (!token->load(std::memory_order_acquire) || !webview_) return S_OK;
            if (FAILED(hr)) return startupFailed(hr);
            webview_->Navigate(start.c_str());
            return S_OK;
        });
    const HRESULT added = webview_->AddScriptToExecuteOnDocumentCreated(kWindowsBridgeInitScript, scriptCb);
    if (FAILED(added)) startupFailed(added);
    scriptCb->Release();
}

// "Universal Plug-In/1-Universal Plug-In" -> "Universal Plug-In" (see up::dedupedHostTitle).
// dedupedHostTitle leaves any title that doesn't start with "Universal Plug-In/" alone, which
// excludes Live's main window ("<set> - Ableton Live") and other hosts' formats.
void UPWebView::dedupeHostFrameTitle(HWND root) {
    if (!root || !IsWindow(root)) return;
    if (GetWindowTextLengthW(root) >= 255) return;  // never write back a truncated title
    wchar_t titleBuf[256]{};
    GetWindowTextW(root, titleBuf, 255);
    if (wcschr(titleBuf, L'/') == nullptr) return;
    std::wstring fixed = up::dedupedHostTitle(titleBuf);
    if (fixed != titleBuf) SetWindowTextW(root, fixed.c_str());
}

void UPWebView::styleHostFrameWindow(HWND root) {
    if (!root || !IsWindow(root)) return;
    wchar_t titleBuf[256]{};
    GetWindowTextW(root, titleBuf, 255);
    // Only restyle Ableton's dedicated floating VST3 wrapper window, never the main DAW window
    if (wcsstr(titleBuf, L"Universal Plug-In") != nullptr) {
        LONG_PTR ex = GetWindowLongPtrW(root, GWL_EXSTYLE);
        if (ex & WS_EX_TOOLWINDOW) {
            // Stripping WS_EX_TOOLWINDOW replaces the legacy red square X tool-caption with
            // a native dark Windows 11 titlebar and centered dark close button matching Pop-Out.
            SetWindowLongPtrW(root, GWL_EXSTYLE, ex & ~WS_EX_TOOLWINDOW);
        }
        LONG_PTR st = GetWindowLongPtrW(root, GWL_STYLE);
        if (!(st & WS_SYSMENU)) {
            SetWindowLongPtrW(root, GWL_STYLE, st | WS_SYSMENU | WS_CAPTION);
        }
        if (HICON big = studioIconBig()) SendMessageW(root, WM_SETICON, ICON_BIG, (LPARAM)big);
        if (HICON sm = studioIconSmall()) SendMessageW(root, WM_SETICON, ICON_SMALL, (LPARAM)sm);
        applyDarkTitlebar(root);
        dedupeHostFrameTitle(root);
        SetWindowPos(root, nullptr, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    } else {
        applyDarkTitlebar(root);
    }
}

void UPWebView::onTimerLoadAnim() {
    if (pageReady_ || !startupError_.empty()) {
        if (hostHwnd_) KillTimer(hostHwnd_, kTimerLoadAnimId);
        return;
    }
    loadAnimFrame_ = (loadAnimFrame_ + 1) % 360;
    HWND target = popHwnd_ ? popHwnd_ : hostHwnd_;
    if (target && IsWindow(target)) {
        InvalidateRect(target, nullptr, FALSE);
    }
}

void UPWebView::paintLoadingSplash(HWND hwnd) {
    PAINTSTRUCT ps{};
    HDC hdc = BeginPaint(hwnd, &ps);
    if (!hdc) return;

    RECT rc{};
    GetClientRect(hwnd, &rc);
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w <= 0 || h <= 0) {
        EndPaint(hwnd, &ps);
        return;
    }

    // Double-buffered GDI paint for flicker-free dark hardware spinner
    HDC memDc = CreateCompatibleDC(hdc);
    HBITMAP memBmp = CreateCompatibleBitmap(hdc, w, h);
    HGDIOBJ oldBmp = SelectObject(memDc, memBmp);

    FillRect(memDc, &rc, studioDarkBrush());

    const int cx = w / 2;
    const int cy = h / 2 - 14;
    const double radius = 20.0;
    const int dots = 12;
    const double baseAngle = (loadAnimFrame_ * 0.22);

    for (int i = 0; i < dots && startupError_.empty(); i++) {
        double a = baseAngle + (i * 6.28318530718 / dots);
        double fade = static_cast<double>(i + 1) / static_cast<double>(dots);
        int r, g, b;
        if (i >= dots - 2) {
            r = 0x38; g = 0xbd; b = 0xf8; // bright cyan lead
        } else if (i == dots - 3) {
            r = 0xf9; g = 0x73; b = 0x16; // pulse orange accent
        } else {
            r = static_cast<int>(0x1e + fade * (0x38 - 0x1e));
            g = static_cast<int>(0x24 + fade * (0x80 - 0x24));
            b = static_cast<int>(0x33 + fade * (0xb5 - 0x33));
        }
        int dx = cx + static_cast<int>(std::lround(std::cos(a) * radius));
        int dy = cy + static_cast<int>(std::lround(std::sin(a) * radius));
        int dr = (i >= dots - 2) ? 3 : 2;
        HBRUSH db = CreateSolidBrush(RGB(r, g, b));
        HPEN dp = CreatePen(PS_SOLID, 1, RGB(r, g, b));
        HGDIOBJ ob = SelectObject(memDc, db);
        HGDIOBJ op = SelectObject(memDc, dp);
        Ellipse(memDc, dx - dr, dy - dr, dx + dr + 1, dy + dr + 1);
        SelectObject(memDc, ob);
        SelectObject(memDc, op);
        DeleteObject(db);
        DeleteObject(dp);
    }

    SetBkMode(memDc, TRANSPARENT);
    HFONT titleFont = CreateFontW(15, 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
                                  DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                  CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");
    HFONT subFont = CreateFontW(13, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                                DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");

    HGDIOBJ oldFont = SelectObject(memDc, titleFont);
    SetTextColor(memDc, RGB(0xe2, 0xe8, 0xf0));
    RECT tr{0, cy + 32, w, cy + 54};
    DrawTextW(memDc, L"U N I V E R S A L   P L U G - I N", -1, &tr, DT_CENTER | DT_SINGLELINE | DT_VCENTER);

    SelectObject(memDc, subFont);
    SetTextColor(memDc, RGB(0x64, 0x74, 0x8b));
    RECT sr{0, cy + 54, w, cy + 74};
    DrawTextW(memDc, startupError_.empty() ? L"Loading\u2026" : startupError_.c_str(), -1, &sr, DT_CENTER | DT_SINGLELINE | DT_VCENTER);

    SelectObject(memDc, oldFont);
    DeleteObject(titleFont);
    DeleteObject(subFont);

    BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
    SelectObject(memDc, oldBmp);
    DeleteObject(memBmp);
    DeleteDC(memDc);
    EndPaint(hwnd, &ps);
}

LRESULT CALLBACK UPWebView::hostWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
        return TRUE;
    }
    auto* self = reinterpret_cast<UPWebView*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!self) return DefWindowProcW(hwnd, msg, wp, lp);

    switch (msg) {
        case WM_GETMINMAXINFO: {
            auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
            double dpi = queryWindowDpiScale(hwnd);
            int minW = static_cast<int>(std::lround(1080.0 * dpi));
            int minH = static_cast<int>(std::lround(640.0 * dpi));
            HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi{};
            mi.cbSize = sizeof(mi);
            if (mon && GetMonitorInfoW(mon, &mi)) {
                minW = std::min(minW, static_cast<int>(mi.rcWork.right - mi.rcWork.left));
                minH = std::min(minH, static_cast<int>(mi.rcWork.bottom - mi.rcWork.top));
            }
            mmi->ptMinTrackSize.x = minW;
            mmi->ptMinTrackSize.y = minH;
            return 0;
        }
        case WM_SIZE:
        case WM_DPICHANGED:
        case WM_DPICHANGED_AFTERPARENT:
            self->resizeWebView();
            return 0;
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT:
            self->paintLoadingSplash(hwnd);
            return 0;
        case WM_TIMER:
            try {
                if (wp == kTimerStatusId) self->onTimerStatus();
                else if (wp == kTimerLiveId) self->onTimerLive();
                else if (wp == kTimerLoadAnimId) self->onTimerLoadAnim();
            } catch (...) {}  // an exception here would end the DAW
            return 0;
        case WM_UP_DISPATCH: self->drainUIQueue(); return 0;
        case WM_COMMAND:
            if (LOWORD(wp) == kPopInBtnId) { self->popIn(true); return 0; }
            break;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

LRESULT CALLBACK UPWebView::popWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
        return TRUE;
    }
    auto* self = reinterpret_cast<UPWebView*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!self) return DefWindowProcW(hwnd, msg, wp, lp);

    switch (msg) {
        case WM_SIZE:
            self->resizeWebView();
            return 0;
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT:
            self->paintLoadingSplash(hwnd);
            return 0;
        case WM_GETMINMAXINFO: {
            auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
            double dpi = queryWindowDpiScale(hwnd);
            int minW = static_cast<int>(std::lround(1080.0 * dpi));
            int minH = static_cast<int>(std::lround(640.0 * dpi));
            HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi{};
            mi.cbSize = sizeof(mi);
            if (mon && GetMonitorInfoW(mon, &mi)) {
                minW = std::min(minW, static_cast<int>(mi.rcWork.right - mi.rcWork.left));
                minH = std::min(minH, static_cast<int>(mi.rcWork.bottom - mi.rcWork.top));
            }
            mmi->ptMinTrackSize.x = minW;
            mmi->ptMinTrackSize.y = minH;
            return 0;
        }
        case WM_DPICHANGED:
            self->resizeWebView();
            return 0;
        case WM_CLOSE: {
            HWND hostToClose = self->hiddenHostFrame_;
            self->popIn(false);
            if (hostToClose && IsWindow(hostToClose)) {
                PostMessageW(hostToClose, WM_CLOSE, 0, 0);
            }
            return 0;
        }
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

void UPWebView::togglePopOut() {
    if (popHwnd_) { popIn(true); return; }
    openPopOut(false, true);
}

void UPWebView::openPopOut(bool maximized, bool persistPref) {
    if (popHwnd_ || !controller_ || !hostHwnd_) return;
    WindowDpiScope dpiScope(hostHwnd_);

    sizeBeforePop_ = ViewRect(
        0, 0,
        std::max<int32>(1100, rect.getWidth()),
        std::max<int32>(660, rect.getHeight()));

    // Compute DPI-aware default Pop-Out size (1240x760 logical CSS px) centered on current monitor,
    // matching/exceeding the docked window so headers, CPU meter, and canvas HUD never crowd or clip.
    double dpi = queryWindowDpiScale(hostHwnd_);
    int popW = static_cast<int>(std::lround(1240.0 * dpi));
    int popH = static_cast<int>(std::lround(760.0 * dpi));
    RECT curHostRc{};
    if (GetClientRect(hostHwnd_, &curHostRc)) {
        popW = std::max(popW, static_cast<int>(curHostRc.right - curHostRc.left) + 16);
        popH = std::max(popH, static_cast<int>(curHostRc.bottom - curHostRc.top) + 40);
    }
    int popX = CW_USEDEFAULT;
    int popY = CW_USEDEFAULT;
    HMONITOR mon = MonitorFromWindow(hostHwnd_, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) {
        int workW = mi.rcWork.right - mi.rcWork.left;
        int workH = mi.rcWork.bottom - mi.rcWork.top;
        popW = std::min(popW, static_cast<int>(std::lround(workW * 0.92)));
        popH = std::min(popH, static_cast<int>(std::lround(workH * 0.92)));
        popX = mi.rcWork.left + std::max(0, (workW - popW) / 2);
        popY = mi.rcWork.top + std::max(0, (workH - popH) / 2);
    }

    popHwnd_ = CreateWindowExW(
        0, kPopClassName, L"Universal Studio",
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        popX, popY, popW, popH,
        nullptr, nullptr, currentModuleInstance(), this);
    if (!popHwnd_) return;

    if (HICON big = studioIconBig()) SendMessageW(popHwnd_, WM_SETICON, ICON_BIG, (LPARAM)big);
    if (HICON sm = studioIconSmall()) SendMessageW(popHwnd_, WM_SETICON, ICON_SMALL, (LPARAM)sm);
    applyDarkTitlebar(popHwnd_);
    SetWindowPos(popHwnd_, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
    ShowWindow(popHwnd_, maximized ? SW_SHOWMAXIMIZED : SW_SHOWNORMAL);
    UpdateWindow(popHwnd_);
    SetForegroundWindow(popHwnd_);
    BringWindowToTop(popHwnd_);
    (void)persistPref;

    if (controller_) {
        controller_->put_ParentWindow(popHwnd_);
        resizeWebView();
    }

    // Hide Ableton's redundant empty floating plugin frame while popped out (only if its title
    // confirms it's our dedicated floating plugin window, never a main DAW window!)
    if (parentHwnd_) {
        HWND root = GetAncestor(parentHwnd_, GA_ROOT);
        if (root && root != popHwnd_) {
            wchar_t titleBuf[256]{};
            GetWindowTextW(root, titleBuf, 255);
            if (wcsstr(titleBuf, L"Universal Plug-In") != nullptr) {
                hiddenHostFrame_ = root;
                ShowWindow(root, SW_HIDE);
            }
        }
    }

    if (!hiddenHostFrame_) {
        RECT rc{};
        GetClientRect(hostHwnd_, &rc);
        int w = rc.right - rc.left;
        int h = rc.bottom - rc.top;
        placeholderBtn_ = CreateWindowExW(
            0, L"BUTTON", L"Dock editor back in Ableton",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
            std::max(12, (w - 220) / 2), std::max(12, (h - 32) / 2), 220, 32,
            hostHwnd_, (HMENU)(INT_PTR)kPopInBtnId, currentModuleInstance(), nullptr);
    }

    callPageFunction("__setPoppedOut", json::array({true}));
}

void UPWebView::popIn(bool clearPref) {
    HWND hiddenFrame = hiddenHostFrame_;
    hiddenHostFrame_ = nullptr;

    if (!popHwnd_) {
        if (clearPref && hiddenFrame && IsWindow(hiddenFrame)) {
            ShowWindow(hiddenFrame, SW_SHOW);
        }
        return;
    }
    HWND oldPop = popHwnd_;
    popHwnd_ = nullptr;

    if (controller_ && hostHwnd_) {
        WindowDpiScope dpiScope(hostHwnd_);
        controller_->put_ParentWindow(hostHwnd_);
        resizeWebView();
    }
    if (placeholderBtn_) {
        DestroyWindow(placeholderBtn_);
        placeholderBtn_ = nullptr;
    }
    DestroyWindow(oldPop);

    if (clearPref) {
        if (hiddenFrame && IsWindow(hiddenFrame)) {
            styleHostFrameWindow(hiddenFrame);
            ShowWindow(hiddenFrame, SW_SHOW);
            SetForegroundWindow(hiddenFrame);
        } else if (parentHwnd_) {
            if (HWND root = GetAncestor(parentHwnd_, GA_ROOT)) {
                styleHostFrameWindow(root);
            }
        }
        // Restore full host window size if supported by DAW plugFrame
        if (plugFrame && sizeBeforePop_.getWidth() >= 640 && sizeBeforePop_.getHeight() >= 440) {
            plugFrame->resizeView(this, &sizeBeforePop_);
        }
    }
    if (pageReady_) callPageFunction("__setPoppedOut", json::array({false}));
}

bool UPWebView::UiQueue::post(std::function<void()> fn) {
    std::lock_guard<std::mutex> lk(mu);
    if (!hwnd) return false;
    work.push(std::move(fn));
    PostMessageW(hwnd, WM_UP_DISPATCH, 0, 0);
    return true;
}

void UPWebView::UiQueue::open(HWND h) {
    std::lock_guard<std::mutex> lk(mu);
    hwnd = h;
}

void UPWebView::UiQueue::close() {
    std::queue<std::function<void()>> dropped;  // destroyed without the lock
    std::lock_guard<std::mutex> lk(mu);
    hwnd = nullptr;
    std::swap(dropped, work);
}

std::queue<std::function<void()>> UPWebView::UiQueue::take() {
    std::queue<std::function<void()>> local;
    std::lock_guard<std::mutex> lk(mu);
    std::swap(local, work);
    return local;
}

void UPWebView::postUI(std::function<void()> fn) {
    ui_->post(std::move(fn));
}

void UPWebView::drainUIQueue() {
    for (auto local = ui_->take(); !local.empty(); local.pop()) {
        try { local.front()(); } catch (...) {}  // an exception here would end the DAW
    }
}

void UPWebView::evalJS(const std::string& script, std::function<void(const std::string&)> cb) {
    auto token = aliveToken_;
    postUI([this, token, script, cb = std::move(cb)]() mutable {
        if (!token->load(std::memory_order_acquire) || !webview_) return;
        std::wstring ws = utf8ToWide(script);
        if (cb) {
            auto handler = makeCallback2<ICoreWebView2ExecuteScriptCompletedHandler, HRESULT, LPCWSTR>(
                [token, cb = std::move(cb)](HRESULT hr, LPCWSTR res) -> HRESULT {
                    if (token->load(std::memory_order_acquire)) {
                        cb(SUCCEEDED(hr) && res ? wideToUtf8(res) : "");
                    }
                    return S_OK;
                });
            webview_->ExecuteScript(ws.c_str(), handler);
            handler->Release();
        } else {
            webview_->ExecuteScript(ws.c_str(), nullptr);
        }
    });
}

void UPWebView::callPageFunction(const std::string& fn, const json& argsArray) {
    evalJS("if(typeof " + fn + "==='function'){" + fn + ".apply(null," + argsArray.dump(-1, ' ', false, json::error_handler_t::replace) + ");}");
}

void UPWebView::callPageString(const std::string& fn, const std::string& str) {
    callPageFunction(fn, json::array({str}));
}

void UPWebView::callPageStringFlag(const std::string& fn, const std::string& str, bool flag) {
    callPageFunction(fn, json::array({str, flag}));
}

// ---------------------------------------------------------------------------
// IPluginViewObserver implementations
// ---------------------------------------------------------------------------

void UPWebView::onCodeChanged(const std::string& code, bool fromFile, bool undoableReplace) {
    postUI([this, code, fromFile, undoableReplace]() {
        if (!pageReady_) return;
        // A save that failed is kept as edits: the page shows them as not saved.
        if (const json edits = unsavedForPage(false); !edits.is_null()) callPageFunction("__setCode", json::array({code, false, edits}));
        else if (undoableReplace) callPageString("__replaceCode", code);
        else callPageStringFlag("__setCode", code, fromFile);
        pushShippedCode(code);
    });
}

void UPWebView::pushShippedCode(const std::string& code) {
    if (plugin_->isShippedPatch(code)) callPageString("__setShippedCode", code);
}

json UPWebView::unsavedForPage(bool library) const {
    auto edits = plugin_->unsavedCode(library);
    return edits ? json(*edits) : json(nullptr);
}

// After a save that couldn't write the file: the page took the code for saved, and has to know it isn't.
void UPWebView::pushUnsavedPatch() {
    const json edits = unsavedForPage(false);
    if (!edits.is_null()) callPageFunction("__setCode", json::array({plugin_->currentSourceCode(), false, edits}));
}

void UPWebView::onLibraryCodeChanged(const std::string& code, bool fromFile) {
    postUI([this, code, fromFile]() {
        if (!pageReady_) return;
        callPageFunction("__setLibraryCode", json::array({code, fromFile, unsavedForPage(true)}));
    });
}

void UPWebView::onPatchFilesChanged() { postUI([this]() { pushPatchFiles(); }); }
void UPWebView::onLibraryFilesChanged() { postUI([this]() { pushLibraryFiles(); }); }
void UPWebView::onMediaFilesChanged() { postUI([this]() { pushMediaFiles(); }); }
void UPWebView::onMediaFileModified(const std::string& name) {
    postUI([this, name]() { if (pageReady_) callPageString("__mediaChanged", name); });
}
void UPWebView::onMediaDecoded(const std::string& name, const std::string& err, uint64_t gen) {
    postUI([this, name, err, gen]() {
        if (!pageReady_ || !mediaWanted_.count(name)) return;
        // An import may have put new audio under the name since this decode began (and failed): then the
        // error is about audio that's gone, and the page gets what is there now.
        if (err.empty() || plugin_->mediaGeneration(name) != gen) return pushMediaData(name);
        mediaWanted_.erase(name);
        callPageString("__setMedia", json({{"name", name}, {"error", err}, {"channels", json::array()}, {"frames", 0}, {"sampleRate", 0}}).dump());
    });
}
void UPWebView::pushMediaData(const std::string& name) {
    const json info = plugin_->mediaDataForUI(name);
    if (info.is_null()) {
        mediaWanted_.insert(name);
        return;
    }
    mediaWanted_.erase(name);
    callPageString("__setMedia", info.dump());
}
void UPWebView::onParamDeclsChanged() { postUI([this]() { pushParamDecls(); }); }

void UPWebView::onHostLog(const std::string& line) {
    postUI([this, line]() {
        if (!pageReady_) {
            if (pendingLogs_.size() < 50) pendingLogs_.push_back(line + "\n");   // as the engine's text comes
            return;
        }
        callPageString("__appendLog", line + "\n");
    });
}

// These two, unlike the other observer methods, run on the window's thread only: their one caller is
// the plug-in's main-thread timer (pollEngineMaintenance), so they touch the page directly.
void UPWebView::onEngineLog(const std::string& text) {
    if (pageReady_) callPageString("__appendLog", text);
    else if (pendingLogs_.size() < 50) pendingLogs_.push_back(text);
}

void UPWebView::onEngineStatus(const std::string& status, bool isError, const std::string& libraryError) {
    if (pageReady_) callPageFunction("__setStatus", json::array({status, isError, libraryError}));
}

void UPWebView::onChatEvent(const json& ev) {
    std::string s = ev.dump();
    postUI([this, s]() {
        if (pageReady_) callPageString("__chat", s);
    });
}

// ---------------------------------------------------------------------------
// Bridge message router (split into clean per-domain handlers)
// ---------------------------------------------------------------------------

void UPWebView::onWebMessage(const std::string& jsonMsg) {
    try {
        json msg = json::parse(jsonMsg);
        if (msg.is_object()) handleBridgeMessage(msg);
    } catch (...) {}
}

void UPWebView::handleBridgeMessage(const json& msg) {
    std::string type = msg.value("type", "");

    if (type == "ready") {
        pageReady_ = true;
        if (hostHwnd_) KillTimer(hostHwnd_, kTimerLoadAnimId);
        engineAlivePushed_ = false;
        lastRecentPct_ = lastPeakPct_ = -1;
        resizeWebView();
        callPageFunction("__setPoppedOut", json::array({popHwnd_ != nullptr}));
        callPageString("__setStarterCode", plugin_->replaceableStarterCode());  // before the code it's compared with
        // With the edits in the same call: between two, Studio could replace a starter it takes for untouched.
        callPageFunction("__setCode", json::array({plugin_->currentSourceCode(), false, unsavedForPage(false)}));
        pushShippedCode(plugin_->currentSourceCode());
        callPageFunction("__setLibraryCode", json::array({plugin_->currentLibraryCode(), false, unsavedForPage(true)}));
        pushParamDecls();
        pushPatchFiles();
        pushLibraryFiles();
        pushMediaFiles();
        for (const auto& l : pendingLogs_) callPageString("__appendLog", l);
        pendingLogs_.clear();
        if (plugin_->engine()) JSEngineRepublishStatus(plugin_->engine());
        callPageString("__setVersion", "0.1.0-win");
        callPageString("__setThemePref", UPVst3Plugin::loadThemePref());
        pushListedParameters();
        pushUISources();
        std::fill(lastProbes_.begin(), lastProbes_.end(), 0.0f);
        haveLastValues_ = false;
        if (plugin_->aiSession()) {
            onChatEvent(plugin_->aiSession()->stateForPage());
            onChatEvent(plugin_->aiSession()->historyForPage());
        }
        return;
    }

    if (type == "unsaved") {
        plugin_->setUnsavedCode(msg.value("file", "") == "library", msg.value("code", ""), msg.value("base", ""));
        return;
    }
    if (type == "save") {
        SavePatchOptions opts;
        opts.resetState = msg.value("reset", false);
        opts.resetParams = msg.value("reload", false);
        std::string err = plugin_->savePatchCode(msg.value("code", ""), opts);
        pushUnsavedPatch();
        if (!err.empty()) {
            callPageFunction("__setStatus", json::array({err, true, plugin_->lastLibraryError()}));
        }
        return;
    }
    if (type == "replacePatch") {
        // A canvas or a preset comes as code, an example or a saved patch as a name.
        std::string err;
        const json load = msg.value("load", json());
        const std::string agentRequest = msg.value("agentRequest", "");
        bool expired = false;  // the agent was told there was no answer in time
        if (!agentRequest.empty() && agentHub_) {
            // Checked and marked under the lock the agent's timeout takes: timed out before this, the
            // replacement never starts; after it, the agent waits for its answer instead of being told none came.
            std::lock_guard<std::mutex> lk(agentHub_->mu);
            const auto it = agentHub_->pending.find(agentRequest);
            expired = it == agentHub_->pending.end();
            if (!expired) it->second->started = true;
        }
        if (expired) {
            callPageFunction("__replaceRefused", json::array());
        } else if (load.is_object()) {
            // One step in the plug-in: a link that fails puts the one set aside back only if no other patch came
            // in meanwhile (an agent's link_patch), or a Save would write that one into it.
            const bool loaded = plugin_->replaceWithNamedPatch(msg.value("current", ""), load.value("type", "") == "linkPatch",
                                                               load.value("name", ""), load.value("library", ""), err);
            callPageFunction(loaded ? "__replaceAccepted" : "__replaceRefused", json::array());
        } else if (!plugin_->setPatchAside(msg.value("current", ""), err)) {
            callPageFunction("__replaceRefused", json::array());
        } else {
            callPageFunction("__replaceAccepted", json::array());
            SavePatchOptions opts;
            opts.resetState = opts.resetParams = true;
            err = plugin_->savePatchCode(msg.value("code", ""), opts);
        }
        pushPatchFiles();
        if (!err.empty()) callPageFunction("__setStatus", json::array({err, true, plugin_->lastLibraryError()}));
        return;
    }
    if (type == "saveLibrary") {
        std::string err = plugin_->saveLibraryCode(msg.value("code", ""), msg.value("reload", false));
        if (!err.empty()) {
            callPageFunction("__setStatus", json::array({plugin_->lastStatus(), plugin_->lastIsError(), err}));
        }
        // Not written: the page took the code for saved, and has to know it isn't.
        if (plugin_->unsavedCode(true)) onLibraryCodeChanged(plugin_->currentLibraryCode(), false);
        return;
    }
    if (type == "setParam") {
        int idx = msg.value("index", -1);
        float val = msg.value("value", 0.0f);
        std::string gesture = msg.contains("gesture") && msg["gesture"].is_string() ? msg["gesture"].get<std::string>() : "";
        if (idx >= 0 && idx < JSE_MAX_PARAMS) plugin_->setParamFromUI((uint32_t)idx, val, gesture);
        return;
    }
    if (type == "midi") {
        int st = msg.value("status", 0), d1 = msg.value("d1", 0), d2 = msg.value("d2", 0);
        if (st >= 0x80 && st <= 0xEF) {
            plugin_->queueMidi((uint8_t)st, (uint8_t)std::clamp(d1, 0, 127), (uint8_t)std::clamp(d2, 0, 127));
        }
        return;
    }
    if (type == "popOut") { togglePopOut(); return; }
    if (type == "switchUi") {
        std::string mode = msg.value("mode", "studio");
        if (mode != "classic" && mode != "studio") mode = "studio";
        std::error_code ec;
        bool hasStudio = fs::exists(plugin_->resourcesDir() / "studio" / "index.html", ec);
        if (mode == "studio" && !hasStudio) mode = "classic";
        saveUiModePref(mode);
        if (webview_) {
            pageReady_ = false;
            webview_->Navigate(mode == "studio" ? L"https://up.local/studio/index.html" : L"https://up.local/index.html");
        }
        return;
    }
    if (type == "agentResult" && agentHub_) {
        std::string reqId = msg.value("id", "");
        std::shared_ptr<AgentPending> pending;
        {
            std::lock_guard<std::mutex> lk(agentHub_->mu);
            auto it = agentHub_->pending.find(reqId);
            if (it != agentHub_->pending.end()) {
                pending = it->second;
                agentHub_->pending.erase(it);
            }
        }
        if (pending) {
            json out = {{"ok", msg.value("ok", false)}};
            if (msg.contains("data")) out["data"] = msg["data"];
            std::lock_guard<std::mutex> plk(pending->mu);
            pending->result = std::move(out);
            pending->done = true;
            pending->cv.notify_all();
        }
        return;
    }
    if (type == "setTheme") { UPVst3Plugin::saveThemePref(msg.value("theme", "auto")); return; }
    if (type == "setListedParameters") {
        UPVst3Plugin::saveListedParamCount(msg.value("count", 16));
        pushListedParameters();
        return;
    }
    if (type == "openURL") {
        std::string u = msg.value("url", "");
        if (u.rfind("https://", 0) == 0) {
            ShellExecuteW(nullptr, L"open", utf8ToWide(u).c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        }
        return;
    }

    if (handleFileMessage(type, msg)) return;
    if (handleLibraryMessage(type, msg)) return;
    if (handleMediaMessage(type, msg)) return;
    handleChatMessage(type, msg);
}

bool UPWebView::handleFileMessage(const std::string& type, const json& msg) {
    auto* files = plugin_->files();
    if (!files || !files->available()) return false;

    if (type == "linkPatch") {
        plugin_->linkPatchFile(msg.value("name", ""), true);
        return true;
    }
    if (type == "newPatch") {
        std::string name = msg.value("name", "");
        if (!name.empty()) {
            if (name.size() < 3 || name.rfind(".js") != name.size() - 3) name += ".js";
            std::string code = plugin_->newPatchSource(name, msg.value("kind", ""));
            if (!code.empty() && files->createPatch(name, code)) {
                plugin_->linkPatchFile(name, true);
            } else {
                onHostLog("[files] could not create patches/" + name);
                pushPatchFiles();
            }
        }
        return true;
    }
    if (type == "savePatchToFile") {
        std::string name = msg.value("name", "");
        std::string code = msg.value("code", "");
        if (!name.empty()) {
            if (name.size() < 3 || name.rfind(".js") != name.size() - 3) name += ".js";
            std::string err;
            if (files->createPatch(name, code)) {
                SavePatchOptions opts;
                opts.writeIfLinked = false;  // createPatch wrote it; writing it again fails if another program opened it
                opts.linkAs = name;          // linked under the same lock as the code goes in
                err = plugin_->savePatchCode(code, opts);
            } else {  // the patch that's loaded keeps its code: this was to go in another file
                err = "Not saved: patches/" + name + " could not be made. There may be one with that name already.";
                plugin_->setUnsavedCode(false, code, plugin_->currentSourceCode());
            }
            pushUnsavedPatch();
            if (!err.empty()) callPageFunction("__setStatus", json::array({err, true, plugin_->lastLibraryError()}));
            pushPatchFiles();
        }
        return true;
    }
    if (type == "deletePatch") {
        const std::string name = msg.value("name", "");
        if (!files->deletePatch(name)) onHostLog("[files] could not delete patches/" + name + ": it may be open in another program");
        pushPatchFiles();
        return true;
    }
    if (type == "unlinkPatch") {
        files->setLinkedPatch("");
        pushPatchFiles();
        return true;
    }
    if (type == "loadExample") {
        std::string name = msg.value("name", "");
        std::string libId = msg.contains("library") && msg["library"].is_string() ? msg["library"].get<std::string>() : "";
        plugin_->loadExamplePatch(name, libId, true);
        return true;
    }
    return false;
}

bool UPWebView::handleLibraryMessage(const std::string& type, const json& msg) {
    auto* files = plugin_->files();
    if (!files || !files->available()) return false;

    if (type == "selectLibrary") {
        LibraryRef ref = files->refForPicking(msg.value("id", ""));
        if (!ref.empty()) plugin_->applyLibrarySwitch(ref, true);
        return true;
    }
    if (type == "newLibrary" || type == "copyLibrary") {
        std::string name = msg.value("name", "");
        std::string id = (type == "copyLibrary") ? files->copyLibraryNamed(name) : files->createLibraryNamed(name);
        if (!id.empty()) {
            plugin_->applyLibrarySwitch(LibraryRef{id, ""}, true);
        } else {
            onHostLog("[files] could not make library");
            pushLibraryFiles();
        }
        return true;
    }
    if (type == "renameLibrary") {
        if (!files->renameLibrary(msg.value("id", ""), msg.value("name", ""))) onHostLog("[files] could not rename the library");
        pushLibraryFiles();
        return true;
    }
    if (type == "deleteLibrary") {
        const std::string before = files->libraryRef().id;
        if (!files->deleteLibrary(msg.value("id", ""))) {
            onHostLog("[files] could not delete the library: one of its files may be open in another program");
        }
        if (files->libraryRef().id != before) {
            plugin_->applyLibraryToEngine();
            onLibraryCodeChanged(plugin_->currentLibraryCode(), false);
        }
        pushLibraryFiles();
        pushPatchFiles();
        return true;
    }
    if (type == "revealLibrary") {
        std::wstring folder = files->library().folder.wstring();
        ShellExecuteW(nullptr, L"explore", folder.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        return true;
    }
    return false;
}

static bool isSupportedAudioExt(const fs::path& p) {
    std::string ext = pathToUtf8(p.extension());
    for (auto& c : ext) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
    return ext == ".wav" || ext == ".aif" || ext == ".aiff" || ext == ".aifc" ||
           ext == ".flac" || ext == ".mp3" || ext == ".m4a";
}

static json computeWaveformPeaks(const MediaBuffer& mb, int bars = 40) {
    json peaks = json::array();
    if (mb.channels.empty() || mb.frames == 0 || bars <= 0) return peaks;
    const auto& ch0 = mb.channels[0];
    const auto& ch1 = mb.channels.size() > 1 ? mb.channels[1] : mb.channels[0];
    double stride = static_cast<double>(mb.frames) / static_cast<double>(bars);
    float globalMax = 0.001f;
    std::vector<float> raw(bars, 0.0f);
    for (int b = 0; b < bars; b++) {
        uint32_t start = static_cast<uint32_t>(b * stride);
        uint32_t end = std::min<uint32_t>(mb.frames, static_cast<uint32_t>((b + 1) * stride) + 1);
        uint32_t step = std::max<uint32_t>(1, (end - start) / 64);
        float pk = 0.0f;
        for (uint32_t i = start; i < end; i += step) {
            float v = std::max(std::fabs(ch0[i]), std::fabs(ch1[i]));
            if (v > pk) pk = v;
        }
        raw[b] = pk;
        if (pk > globalMax) globalMax = pk;
    }
    for (float v : raw) {
        peaks.push_back(std::round((v / globalMax) * 100.0f) / 100.0f);
    }
    return peaks;
}

static std::string sanitizeMediaFileName(const fs::path& src) {
    std::string rawName = pathToUtf8(src.filename());
    std::string safeName;
    for (unsigned char c : rawName) {
        if (c < 0x20 || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|') {
            safeName.push_back('_');
        } else {
            safeName.push_back(static_cast<char>(c));
        }
    }
    while (!safeName.empty() && safeName[0] == '.') safeName.erase(safeName.begin());
    if (safeName.size() > 110) {
        std::string ext = pathToUtf8(src.extension());
        safeName = safeName.substr(0, 100) + ext;
    }
    return safeName;
}

static json detectSampleLibraryRoots(const fs::path& mediaDir) {
    json roots = json::array();
    std::vector<std::string> seen;
    auto addRoot = [&](const std::string& label, const fs::path& p) {
        std::error_code ec;
        if (p.empty() || !fs::exists(p, ec) || !fs::is_directory(p, ec)) return;
        std::string utf = pathToUtf8(p);
        for (const auto& s : seen) if (_stricmp(s.c_str(), utf.c_str()) == 0) return;
        seen.push_back(utf);
        roots.push_back({{"label", label}, {"path", utf}});
    };

    std::string saved = UPVst3Plugin::loadSampleFolderPref();
    if (!saved.empty()) {
        fs::path sp = pathFromUtf8(saved);
        std::string lbl = pathToUtf8(sp.filename());
        addRoot(lbl.empty() ? "Saved Folder" : lbl, sp);
    }

    addRoot("Core Library", fs::path(L"C:\\ProgramData\\Ableton\\Live 12 Suite\\Resources\\Core Library\\Samples"));
    addRoot("Core Library", fs::path(L"C:\\ProgramData\\Ableton\\Live 12 Standard\\Resources\\Core Library\\Samples"));
    addRoot("Core Library", fs::path(L"C:\\ProgramData\\Ableton\\Live 12 Intro\\Resources\\Core Library\\Samples"));
    addRoot("Core Library", fs::path(L"C:\\ProgramData\\Ableton\\Live 11 Suite\\Resources\\Core Library\\Samples"));

    PWSTR docsW = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Documents, 0, nullptr, &docsW)) && docsW) {
        fs::path docs(docsW);
        CoTaskMemFree(docsW);
        addRoot("User Library", docs / L"Ableton" / L"User Library" / L"Samples");
        addRoot("Ableton User", docs / L"Ableton" / L"User Library");
        addRoot("Ableton Packs", docs / L"Ableton" / L"Factory Packs");
    }
    addRoot("Imported", mediaDir);
    return roots;
}

static std::wstring pickFolderDialog(HWND owner, const std::wstring& initDir) {
    std::wstring chosen;
    IFileOpenDialog* pfd = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&pfd))) && pfd) {
        DWORD opts = 0;
        pfd->GetOptions(&opts);
        pfd->SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        pfd->SetTitle(L"Choose Sample Library Folder (Ableton Packs / Drums / Loops)");
        if (!initDir.empty()) {
            IShellItem* initItem = nullptr;
            if (SUCCEEDED(SHCreateItemFromParsingName(initDir.c_str(), nullptr, IID_PPV_ARGS(&initItem))) && initItem) {
                pfd->SetFolder(initItem);
                initItem->Release();
            }
        }
        if (SUCCEEDED(pfd->Show(owner))) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(pfd->GetResult(&item)) && item) {
                PWSTR pathW = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &pathW)) && pathW) {
                    chosen = pathW;
                    CoTaskMemFree(pathW);
                }
                item->Release();
            }
        }
        pfd->Release();
    }
    return chosen;
}

static json scanSampleFolderJson(const fs::path& folder) {
    json items = json::array();
    std::error_code ec;
    bool truncated = false;
    if (!folder.empty() && fs::exists(folder, ec) && fs::is_directory(folder, ec)) {
        constexpr size_t kMaxScanFiles = 2500;
        fs::recursive_directory_iterator it(folder, fs::directory_options::skip_permission_denied, ec);
        fs::recursive_directory_iterator end;
        for (; !ec && it != end; it.increment(ec)) {
            if (it.depth() > 6) {
                it.disable_recursion_pending();
                continue;
            }
            std::error_code fec;
            if (!it->is_regular_file(fec) || fec) continue;
            const fs::path& p = it->path();
            if (!isSupportedAudioExt(p)) continue;
            if (items.size() >= kMaxScanFiles) {
                truncated = true;
                break;
            }
            std::string name = pathToUtf8(p.filename());
            std::string fullPath = pathToUtf8(p);
            std::string relPath = pathToUtf8(fs::relative(p, folder, fec));
            std::string group = pathToUtf8(p.parent_path().filename());
            std::string ext = pathToUtf8(p.extension());
            for (auto& c : ext) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
            auto sz = fs::file_size(p, fec);
            bool locked = isAbletonProtectedAif(p);
            items.push_back({
                {"name", name},
                {"fullPath", fullPath},
                {"relPath", relPath.empty() ? name : relPath},
                {"group", group},
                {"ext", ext},
                {"sizeBytes", fec ? 0 : static_cast<uint64_t>(sz)},
                {"locked", locked}
            });
        }
    }
    std::sort(items.begin(), items.end(), [](const json& a, const json& b) {
        return _stricmp(a["name"].get<std::string>().c_str(), b["name"].get<std::string>().c_str()) < 0;
    });
    return {
        {"folder", pathToUtf8(folder)},
        {"folderName", pathToUtf8(folder.filename())},
        {"files", std::move(items)},
        {"truncated", truncated}
    };
}

bool UPWebView::handleMediaMessage(const std::string& type, const json& msg) {
    auto importAndBindPath = [&](const fs::path& src, const std::string& targetNodeId, bool autoPreview) {
        auto* files = plugin_->files();
        if (!files || !files->available()) return;
        std::string safeName = sanitizeMediaFileName(src);
        if (!FileSyncWin::isValidMediaName(safeName)) {
            onHostLog("[media] invalid sample filename: " + safeName);
            return;
        }
        MediaBuffer mb;
        json meta = {{"name", safeName}, {"durationSec", 0.0}, {"sampleRate", 0}, {"channels", 0}, {"peaks", json::array()}, {"error", ""}};
        const auto failed = [&](const std::string& err) {
            meta["error"] = err;
            onHostLog("[media] could not import " + safeName + ": " + err);
            callPageFunction("__mediaImported", json::array({safeName, targetNodeId, meta.dump()}));
        };
        static const char* const kNotCopied = "could not be copied to the media folder: the disk may be full, or another program has the file open";
        std::error_code ec, sizeEc;
        fs::create_directories(files->mediaPath(), ec);
        const fs::path dst = files->mediaPath() / pathFromUtf8(safeName);
        const bool inPlace = fs::equivalent(src, dst, ec) && !ec;
        // The copy is what is read, and it takes the name once it has been: a file that can't be played must
        // not replace one that can, and what plays is what the folder holds.
        fs::path from = src;
        if (!inPlace) {
            // Never read where it is: by then it may be another file, and the folder wouldn't hold what plays.
            const auto size = fs::file_size(src, sizeEc);
            if (sizeEc) return failed("the file could not be read: another program may have it open");
            if (size == 0 || size > kMaxMediaFileBytes) return failed("audio file is empty or larger than 256 MB");
            from = stagingPathFor(dst);
            from += dst.extension();  // it says which kind it is
            ec.clear();
            if (!fs::copy_file(src, from, ec)) {
                fs::remove(from, ec);
                return failed(kNotCopied);
            }
        }
        std::string decErr;
        if (!decodeAudioFile(from, mb, decErr)) {
            if (!inPlace) fs::remove(from, ec);
            return failed(decErr);
        }
        if (!inPlace && !moveIntoPlace(from, dst, true)) {
            fs::remove(from, ec);
            return failed(kNotCopied);
        }

        // Deliver it at once, so the patch has the audio with zero lag and the page its waveform.
        plugin_->cacheAndDeliverMedia(safeName, mb);
        if (autoPreview) plugin_->triggerPreviewAudio(mb);
        double dur = mb.sampleRate > 0 ? (static_cast<double>(mb.frames) / mb.sampleRate) : 0.0;
        meta["durationSec"] = std::round(dur * 100.0) / 100.0;
        meta["sampleRate"] = static_cast<int>(std::lround(mb.sampleRate));
        meta["channels"] = static_cast<int>(mb.channels.size());
        meta["peaks"] = computeWaveformPeaks(mb, 40);
        onHostLog("[media] imported " + safeName + " (" + std::to_string(mb.frames) + " frames @ " + std::to_string((int)mb.sampleRate) + " Hz)");

        pushMediaFiles();
        if (plugin_->engine()) {
            std::string listJson = json(files->mediaNames()).dump();
            JSEngineSetMediaFiles(plugin_->engine(), listJson.c_str());
        }
        callPageFunction("__mediaImported", json::array({safeName, targetNodeId, meta.dump()}));
    };

    if (type == "mediaGet") {
        std::string name = msg.value("name", "");
        if (!name.empty()) pushMediaData(name);
        return true;
    }
    if (type == "mediaWrite") {
        std::string name = msg.value("name", "");
        double sr = msg.value("sampleRate", 48000.0);
        if (!name.empty() && msg.contains("channels") && msg["channels"].is_array()) {
            std::vector<std::string> b64;
            for (const auto& c : msg["channels"]) if (c.is_string()) b64.push_back(c.get<std::string>());
            plugin_->writeMediaFromBase64(name, b64, sr);
        }
        return true;
    }
    if (type == "revealMedia") {
        auto* files = plugin_->files();
        if (files && files->available()) {
            std::error_code ec;
            fs::create_directories(files->mediaPath(), ec);
            std::wstring folder = files->mediaPath().wstring();
            ShellExecuteW(nullptr, L"explore", folder.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        }
        return true;
    }
    if (type == "mediaGetRoots") {
        auto* files = plugin_->files();
        fs::path mediaDir = (files && files->available()) ? files->mediaPath() : fs::path{};
        json roots = detectSampleLibraryRoots(mediaDir);
        callPageString("__setSampleRoots", roots.dump());
        if (msg.value("autoScan", false) && roots.is_array() && !roots.empty()) {
            std::string firstPath = roots[0].value("path", "");
            if (!firstPath.empty()) {
                callPageString("__setSampleLibrary", scanSampleFolderJson(pathFromUtf8(firstPath)).dump());
            }
        }
        return true;
    }
    if (type == "mediaBrowseFolder") {
        auto* files = plugin_->files();
        fs::path mediaDir = (files && files->available()) ? files->mediaPath() : fs::path{};
        json roots = detectSampleLibraryRoots(mediaDir);
        std::wstring initDir;
        if (roots.is_array() && !roots.empty()) {
            initDir = pathFromUtf8(roots[0].value("path", "")).wstring();
        }
        std::wstring chosen = pickFolderDialog(popHwnd_ ? popHwnd_ : hostHwnd_, initDir);
        if (!chosen.empty()) {
            fs::path p(chosen);
            UPVst3Plugin::saveSampleFolderPref(pathToUtf8(p));
            callPageString("__setSampleRoots", detectSampleLibraryRoots(mediaDir).dump());
            callPageString("__setSampleLibrary", scanSampleFolderJson(p).dump());
        }
        return true;
    }
    if (type == "mediaScanFolder") {
        std::string folderStr = msg.value("folder", "");
        if (!folderStr.empty()) {
            fs::path p = pathFromUtf8(folderStr);
            std::error_code ec;
            if (fs::exists(p, ec) && fs::is_directory(p, ec)) {
                callPageString("__setSampleLibrary", scanSampleFolderJson(p).dump());
            }
        }
        return true;
    }
    if (type == "mediaPreview") {
        auto* files = plugin_->files();
        std::string fullPath = msg.value("path", "");
        std::string mediaName = msg.value("mediaName", "");
        fs::path target;
        std::string key = fullPath;
        if (!fullPath.empty()) {
            target = pathFromUtf8(fullPath);
        } else if (!mediaName.empty() && files && files->available() && FileSyncWin::isValidMediaName(mediaName)) {
            target = files->mediaPath() / pathFromUtf8(mediaName);
            key = mediaName;
        }
        if (target.empty()) return true;

        MediaBuffer mb;
        std::string err;
        if (decodeAudioFile(target, mb, err)) {
            plugin_->triggerPreviewAudio(mb);
            double dur = mb.sampleRate > 0 ? (static_cast<double>(mb.frames) / mb.sampleRate) : 0.0;
            json info = {
                {"key", key},
                {"name", pathToUtf8(target.filename())},
                {"playing", true},
                {"durationSec", std::round(dur * 100.0) / 100.0},
                {"sampleRate", static_cast<int>(std::lround(mb.sampleRate))},
                {"channels", static_cast<int>(mb.channels.size())},
                {"peaks", computeWaveformPeaks(mb, 40)},
                {"error", ""}
            };
            callPageString("__setSamplePreview", info.dump());
        } else {
            json info = {
                {"key", key},
                {"name", pathToUtf8(target.filename())},
                {"playing", false},
                {"durationSec", 0.0},
                {"sampleRate", 0},
                {"channels", 0},
                {"peaks", json::array()},
                {"error", err.empty() ? "Could not decode audio file" : err}
            };
            callPageString("__setSamplePreview", info.dump());
            onHostLog("[media] preview decode failed: " + err);
        }
        return true;
    }
    if (type == "mediaStopPreview") {
        plugin_->stopPreviewAudio();
        callPageString("__setSamplePreview", json({{"playing", false}}).dump());
        return true;
    }
    if (type == "mediaImportPath") {
        std::string fullPath = msg.value("path", "");
        std::string targetNodeId = msg.value("nodeId", "");
        bool autoPreview = msg.value("preview", true);
        if (!fullPath.empty()) {
            importAndBindPath(pathFromUtf8(fullPath), targetNodeId, autoPreview);
        }
        return true;
    }
    if (type == "mediaImport") {
        auto* files = plugin_->files();
        if (!files || !files->available()) return true;
        std::string targetNodeId = msg.value("nodeId", "");

        json roots = detectSampleLibraryRoots(files->mediaPath());
        std::wstring initDir;
        if (roots.is_array() && !roots.empty()) {
            initDir = pathFromUtf8(roots[0].value("path", "")).wstring();
        }

        wchar_t fileBuf[MAX_PATH * 4]{};
        OPENFILENAMEW ofn{};
        ofn.lStructSize = sizeof(ofn);
        ofn.hwndOwner = popHwnd_ ? popHwnd_ : hostHwnd_;
        ofn.lpstrFilter = L"Audio Samples (*.wav;*.aif;*.aiff;*.flac;*.mp3;*.m4a)\0*.wav;*.aif;*.aiff;*.aifc;*.flac;*.mp3;*.m4a\0All Files (*.*)\0*.*\0";
        ofn.lpstrFile = fileBuf;
        ofn.nMaxFile = (DWORD)(sizeof(fileBuf) / sizeof(fileBuf[0]));
        ofn.lpstrInitialDir = initDir.empty() ? nullptr : initDir.c_str();
        ofn.lpstrTitle = L"Import Audio Sample (Ableton Library / WAV / AIFF / FLAC / MP3)";
        ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;

        if (GetOpenFileNameW(&ofn)) {
            importAndBindPath(fs::path(fileBuf), targetNodeId, true);
        }
        return true;
    }
    return false;
}

bool UPWebView::handleChatMessage(const std::string& type, const json& msg) {
    auto* ai = plugin_->aiSession();
    auto* files = plugin_->files();
    if (!ai) return false;

    if (type == "chat") {
        ai->setSettings(msg.value("model", ""), msg.value("effort", "high"), msg.value("showThinking", true));
        std::string text = msg.value("text", "");
        if (!text.empty()) ai->sendPrompt(text);
        return true;
    }
    if (type == "chatSettings") {
        ai->setSettings(msg.value("model", ""), msg.value("effort", "high"), msg.value("showThinking", true));
        onChatEvent(ai->stateForPage());
        return true;
    }
    if (type == "chatSetKey") {
        if (!ai->saveKeyAndSyncModel(msg.value("key", "")))
            onChatEvent({{"ev", "error"}, {"needsKey", false},
                         {"message", "The key wasn't saved: it was empty, couldn't be encrypted, or another DAW is using the key files. Try again in a moment."}});
        onChatEvent(ai->stateForPage());
        return true;
    }
    if (type == "chatDeleteKey") {
        std::string prov = msg.value("provider", "");
        bool removed = true;
        if (prov == "gemini") removed = AISession::deleteApiKey(true);
        else if (prov == "claude") removed = AISession::deleteApiKey(false);
        if (!removed)
            onChatEvent({{"ev", "error"}, {"needsKey", false},
                         {"message", "The key wasn't removed: another DAW is using the key files. Try again in a moment."}});
        onChatEvent(ai->stateForPage());
        return true;
    }
    if (type == "chatStop") {
        ai->cancel();
        if (!ai->busy()) onChatEvent(ai->stateForPage());
        return true;
    }
    if (type == "chatClear") { ai->clear(); return true; }
    if (type == "chatRevert") {
        ai->revertFile(msg.value("file", "patch"), msg.value("code", ""));
        return true;
    }
    if (type == "chatVersions" && files && files->available()) {
        std::string file = msg.value("file", "patch");
        onChatEvent({{"ev", "versions"}, {"file", file}, {"names", files->versionsForFile(file)}});
        return true;
    }
    if (type == "chatLoadVersion" && files && files->available()) {
        std::string file = msg.value("file", "patch");
        std::string ver = msg.value("name", "");
        std::string src;
        if (files->readVersion(file, ver, src)) {
            std::string err;
            if (file == "library") {
                files->snapshotLibrary();
                err = plugin_->saveLibraryCode(src, false);
                onLibraryCodeChanged(plugin_->currentLibraryCode(), false);
            } else {
                if (!files->linkedPatch().empty()) files->snapshotPatch(files->linkedPatch());
                err = plugin_->savePatchCode(src, {});
                onCodeChanged(plugin_->currentSourceCode(), false, true);
            }
            if (err.empty()) onHostLog("[files] loaded version " + ver + " of " + file);
            else if (file == "library") callPageFunction("__setStatus", json::array({plugin_->lastStatus(), plugin_->lastIsError(), err}));
            else callPageFunction("__setStatus", json::array({err, true, plugin_->lastLibraryError()}));
        }
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Timers & Push helpers
// ---------------------------------------------------------------------------

void UPWebView::onTimerStatus() {
    drainUIQueue();  // its wake-up message is lost when the window's message queue is full
    // Ableton sets its "<device>/<track>" title again when the track is renamed.
    if (!popHwnd_ && parentHwnd_) dedupeHostFrameTitle(GetAncestor(parentHwnd_, GA_ROOT));
    // Auto-sync hostHwnd_ & WebView2 bounds if the DAW resized parentHwnd_ asynchronously after attached()
    if (!popHwnd_ && parentHwnd_ && hostHwnd_) {
        int pw = 0, ph = 0;
        computeVisibleHostSize(parentHwnd_, pw, ph);
        RECT hr{};
        if (pw > 0 && ph > 0 && GetClientRect(hostHwnd_, &hr)) {
            if (pw != (hr.right - hr.left) || ph != (hr.bottom - hr.top)) {
                resizeWebView();
            }
        }
    }
    plugin_->pollEngineMaintenance();
    if (!pageReady_ || !plugin_->engine()) return;

    bool alive = plugin_->secondsSinceLastRender() < 0.5;
    if (alive != engineAlive_ || !engineAlivePushed_) {
        engineAlive_ = alive;
        engineAlivePushed_ = true;
        callPageFunction("__setEngineAlive", json::array({alive}));
    }

    uint64_t now = GetTickCount64();
    if (now - lastLoadTickMs_ > 500) {
        lastLoadTickMs_ = now;
        float recent = 0.0f, peak = 0.0f;
        JSEngineGetLoad(plugin_->engine(), &recent, &peak);
        int r = (int)std::lround(recent * 100.0f);
        int p = (int)std::lround(peak * 100.0f);
        if (r != lastRecentPct_ || p != lastPeakPct_) {
            lastRecentPct_ = r;
            lastPeakPct_ = p;
            callPageString("__setLoad", std::to_string(r) + " " + std::to_string(p));
        }
    }
}

void UPWebView::onTimerLive() {
    if (!pageReady_ || !plugin_->engine()) return;

    if (plugin_->paramDeclsGeneration() != lastDeclsGen_) pushParamDecls();

    float vals[JSE_MAX_PARAMS]{};
    JSEngineCopyParamValues(plugin_->engine(), vals);
    if (!haveLastValues_ || std::memcmp(vals, lastValues_, sizeof vals) != 0) {
        std::memcpy(lastValues_, vals, sizeof vals);
        haveLastValues_ = true;
        json arr = json::array();
        for (int i = 0; i < JSE_MAX_PARAMS; i++) arr.push_back(std::isfinite(vals[i]) ? vals[i] : 0.0f);
        callPageString("__setParamValues", arr.dump());
    }

    // Backpressure probe pushes so slow UI frames never build up an unbounded ExecuteScript queue
    if (probePushInFlight_.load(std::memory_order_acquire)) return;

    JSEngineCopyProbeValues(plugin_->engine(), curProbes_.data());
    for (uint32_t i = 0; i < JSE_MAX_PROBES; i++) {
        if (!std::isfinite(curProbes_[i])) curProbes_[i] = 0.0f;
    }
    if (std::memcmp(curProbes_.data(), lastProbes_.data(), JSE_MAX_PROBES * sizeof(float)) != 0) {
        json runs = json::array();
        uint32_t i = 0;
        while (i < JSE_MAX_PROBES) {
            if (curProbes_[i] == lastProbes_[i]) { i++; continue; }
            uint32_t start = i, end = i + 1;
            for (uint32_t j = i + 1; j < JSE_MAX_PROBES && j - end < 32; j++) {
                if (curProbes_[j] != lastProbes_[j]) end = j + 1;
            }
            json runVals = json::array();
            for (uint32_t k = start; k < end; k++) runVals.push_back(curProbes_[k]);
            runs.push_back(json::array({start, std::move(runVals)}));
            i = end;
        }
        std::memcpy(lastProbes_.data(), curProbes_.data(), JSE_MAX_PROBES * sizeof(float));
        probePushInFlight_.store(true, std::memory_order_release);
        std::string script = "if(typeof __setProbes==='function'){__setProbes(" + json(runs.dump()).dump() + ");}";
        evalJS(script, [this](const std::string&) {
            probePushInFlight_.store(false, std::memory_order_release);
        });
    }
}

void UPWebView::pushPatchFiles() {
    if (!pageReady_) return;
    auto* files = plugin_->files();
    std::string lp = files ? files->linkedPatch() : "";
    json info = {
        {"files", files ? json(files->patchNames()) : json::array()},
        {"examples", files ? files->examples() : json::array()},
        {"otherExamples", files ? files->otherExamples() : json::array()},
        {"examplesLinked", false},
        {"component", plugin_->componentFourCC()},
        {"starters", files ? files->starterKinds() : json({{"sound", false}, {"synth", false}, {"effect", false}})},
        {"linked", !lp.empty() ? json(lp) : json(nullptr)},
        {"folder", (files && files->available()) ? json(pathToUtf8(files->folderPath())) : json(nullptr)}
    };
    callPageString("__setPatchFiles", info.dump());
}

void UPWebView::pushLibraryFiles() {
    if (!pageReady_) return;
    auto* files = plugin_->files();
    json cur = nullptr;
    if (files && files->available()) {
        auto lib = files->library();
        cur = {
            {"id", lib.ref.id},
            {"fp", lib.ref.fp.empty() ? json(nullptr) : json(lib.ref.fp)},
            {"name", lib.name},
            {"yours", lib.yours},
            {"editable", lib.editable},
            {"origin", lib.origin.empty() ? json(nullptr) : json(lib.origin)},
            {"note", lib.note.empty() ? json(nullptr) : json(lib.note)}
        };
    }
    json info = {
        {"libraries", files ? files->libraryListing() : json::array()},
        {"current", cur},
        {"stamp", files ? files->libraryStampLine() : ""},
        {"folder", (files && files->available()) ? json(pathToUtf8(files->folderPath())) : json(nullptr)}
    };
    callPageString("__setLibraryFiles", info.dump());
}

void UPWebView::pushMediaFiles() {
    if (!pageReady_) return;
    auto* files = plugin_->files();
    callPageString("__setMediaFiles", json(files ? files->mediaNames() : std::vector<std::string>{}).dump());
}

void UPWebView::pushParamDecls() {
    if (!pageReady_) return;
    lastDeclsGen_ = plugin_->paramDeclsGeneration();
    callPageString("__setParamDecls", plugin_->paramDeclsJSON());
    haveLastValues_ = false;
}

void UPWebView::pushListedParameters() {
    if (!pageReady_) return;
    callPageFunction("__setListedParameters", json::array({UPVst3Plugin::loadListedParamCount(), plugin_->instanceListedParamCount()}));
}

void UPWebView::pushUISources() {
    if (!pageReady_) return;
    std::string rt, ui;
    FileSyncWin::readTextFile(plugin_->resourcesDir() / "runtime.js", rt);
    FileSyncWin::readTextFile(plugin_->resourcesDir() / "ui-runtime.js", ui);
    json info = {
        {"runtime", rt},
        {"uiRuntime", ui},
        {"sampleRate", plugin_->sampleRate()},
        {"numInputs", plugin_->inputChannels()},
        {"numOutputs", plugin_->outputChannels()}
    };
    callPageString("__setUISources", info.dump());
}

} // namespace up
