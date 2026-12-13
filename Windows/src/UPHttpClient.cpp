#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPHttpClient.h"
#include "UPWinUtils.h"

#include <windows.h>
#include <winhttp.h>

#include <algorithm>

#pragma comment(lib, "winhttp.lib")

namespace up {

static constexpr size_t kMaxSseLineBytes = 4 * 1024 * 1024;
static constexpr size_t kMaxErrorBodyBytes = 256 * 1024;

HttpCancelToken::HttpCancelToken() : event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
HttpCancelToken::~HttpCancelToken() { if (event_) CloseHandle(event_); }
void HttpCancelToken::reset() { ResetEvent(event_); }
void HttpCancelToken::cancel() { SetEvent(event_); }
bool HttpCancelToken::isCancelled() const { return WaitForSingleObject(event_, 0) == WAIT_OBJECT_0; }

namespace {

// One asynchronous WinHTTP request, driven from one thread.
class AsyncRequest {
public:
    AsyncRequest() : step_(CreateEventW(nullptr, FALSE, FALSE, nullptr)), closed_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}

    ~AsyncRequest() {
        if (request_) {
            // WinHTTP may be using our buffers until it says the handle is closed.
            WinHttpCloseHandle(request_);
            WaitForSingleObject(closed_, INFINITE);
        }
        if (connect_) WinHttpCloseHandle(connect_);
        if (session_) WinHttpCloseHandle(session_);
        if (step_) CloseHandle(step_);
        if (closed_) CloseHandle(closed_);
    }

    AsyncRequest(const AsyncRequest&) = delete;
    AsyncRequest& operator=(const AsyncRequest&) = delete;

    // "" or the name of what failed.
    const char* open(const std::wstring& host, const std::wstring& path, uint16_t port, bool secure) {
        if (!step_ || !closed_) return "CreateEvent";
        session_ = WinHttpOpen(L"UniversalPlugin/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                               WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, WINHTTP_FLAG_ASYNC);
        if (!session_) return "WinHttpOpen";
        WinHttpSetTimeouts(session_, 15000, 15000, 30000, 60000);
        connect_ = WinHttpConnect(session_, host.c_str(), port, 0);
        if (!connect_) return "WinHttpConnect";
        HINTERNET request = WinHttpOpenRequest(connect_, L"POST", path.c_str(), nullptr, WINHTTP_NO_REFERER,
                                               WINHTTP_DEFAULT_ACCEPT_TYPES, secure ? WINHTTP_FLAG_SECURE : 0);
        if (!request) return "WinHttpOpenRequest";
        DWORD_PTR context = reinterpret_cast<DWORD_PTR>(this);
        if (!WinHttpSetOption(request, WINHTTP_OPTION_CONTEXT_VALUE, &context, sizeof context) ||
            WinHttpSetStatusCallback(request, &AsyncRequest::onStatus,
                                     WINHTTP_CALLBACK_FLAG_ALL_COMPLETIONS | WINHTTP_CALLBACK_FLAG_HANDLES, 0) ==
                WINHTTP_INVALID_STATUS_CALLBACK) {
            WinHttpCloseHandle(request);
            return "WinHttpSetStatusCallback";
        }
        request_ = request;
        return "";
    }

    HINTERNET handle() const { return request_; }

    // Waits for the step `started` began: 0, its WinHTTP error, or ERROR_CANCELLED. A cancel can wake the wait
    // before WinHTTP is done with the step, and its callback may then still write `error_`, so it isn't read.
    DWORD finish(BOOL started, const HttpCancelToken& cancel) {
        if (!started) {
            const DWORD e = GetLastError();
            return e ? e : ERROR_GEN_FAILURE;
        }
        HANDLE events[2] = {cancel.event(), step_};
        const DWORD woke = WaitForMultipleObjects(2, events, FALSE, INFINITE);
        if (woke == WAIT_OBJECT_0) return ERROR_CANCELLED;
        if (woke != WAIT_OBJECT_0 + 1) return GetLastError();
        return error_;
    }

    DWORD bytes = 0;  // available or read

private:
    static void CALLBACK onStatus(HINTERNET, DWORD_PTR context, DWORD status, LPVOID info, DWORD length) {
        auto* self = reinterpret_cast<AsyncRequest*>(context);
        if (!self) return;
        switch (status) {
            case WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE:
                self->bytes = *static_cast<DWORD*>(info);
                break;
            case WINHTTP_CALLBACK_STATUS_READ_COMPLETE:
                self->bytes = length;
                break;
            case WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE:
            case WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE:
                break;
            case WINHTTP_CALLBACK_STATUS_REQUEST_ERROR:
                self->error_ = static_cast<WINHTTP_ASYNC_RESULT*>(info)->dwError;
                break;
            case WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING:
                SetEvent(self->closed_);
                return;
            default:
                return;
        }
        SetEvent(self->step_);
    }

    HANDLE step_, closed_;
    DWORD error_ = 0;  // of the last step
    HINTERNET session_ = nullptr, connect_ = nullptr, request_ = nullptr;
};

}  // namespace

HttpSSEResult winHttpPostSSE(
    const std::wstring& host,
    const std::wstring& path,
    const std::vector<std::wstring>& headers,
    const std::string& body,
    HttpCancelToken& cancelToken,
    const std::function<void(const std::string& sseDataLine)>& onData,
    uint16_t port,
    bool secure) {

    HttpSSEResult res;
    const auto failed = [&](const std::string& what) {
        res.transportError = cancelToken.isCancelled() ? "cancelled" : what;
        return res;
    };
    if (!cancelToken.event()) return failed("CreateEvent failed");  // it couldn't be stopped
    if (cancelToken.isCancelled()) return failed("");

    char chunk[8192];  // declared first: the request may write to it until it's closed
    AsyncRequest req;
    if (const std::string what = req.open(host, path, port, secure); !what.empty()) return failed(what + " failed");

    for (const auto& h : headers) {
        WinHttpAddRequestHeaders(req.handle(), h.c_str(), (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD);
    }

    DWORD e = req.finish(WinHttpSendRequest(req.handle(), WINHTTP_NO_ADDITIONAL_HEADERS, 0, (LPVOID)body.data(),
                                            (DWORD)body.size(), (DWORD)body.size(), reinterpret_cast<DWORD_PTR>(&req)),
                         cancelToken);
    if (!e) e = req.finish(WinHttpReceiveResponse(req.handle(), nullptr), cancelToken);
    if (e) return failed("HTTP request failed (WinHTTP error " + std::to_string(e) + ")");

    DWORD status = 0;
    DWORD statusSize = sizeof(status);
    WinHttpQueryHeaders(req.handle(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize, WINHTTP_NO_HEADER_INDEX);
    res.statusCode = status;
    const bool success = status >= 200 && status < 300;

    std::string lineBuf;
    while (true) {
        if (const DWORD e = req.finish(WinHttpQueryDataAvailable(req.handle(), nullptr), cancelToken)) {
            return failed("stream interrupted (WinHTTP error " + std::to_string(e) + ")");
        }
        if (req.bytes == 0) break;
        if (const DWORD e = req.finish(WinHttpReadData(req.handle(), chunk, std::min<DWORD>(req.bytes, sizeof chunk), nullptr), cancelToken)) {
            return failed("stream read failed (WinHTTP error " + std::to_string(e) + ")");
        }
        const DWORD got = req.bytes;
        if (got == 0) break;

        if (!success) {
            if (res.errorBody.size() < kMaxErrorBodyBytes) {
                res.errorBody.append(chunk, std::min<size_t>(got, kMaxErrorBodyBytes - res.errorBody.size()));
            }
            continue;
        }

        if (lineBuf.size() + got > kMaxSseLineBytes) return failed("SSE event exceeded 4 MB buffer cap");
        lineBuf.append(chunk, got);
        size_t pos;
        while ((pos = lineBuf.find('\n')) != std::string::npos) {
            std::string line = lineBuf.substr(0, pos);
            lineBuf.erase(0, pos + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.rfind("data:", 0) == 0) {
                std::string payload = trimStr(line.substr(5));
                if (!payload.empty() && payload != "[DONE]") {
                    onData(payload);
                }
            }
        }
    }

    if (cancelToken.isCancelled()) return failed("");
    res.ok = success;
    return res;
}

} // namespace up
