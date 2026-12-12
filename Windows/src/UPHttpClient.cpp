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

#pragma comment(lib, "winhttp.lib")

namespace up {

static constexpr size_t kMaxSseLineBytes = 4 * 1024 * 1024;
static constexpr size_t kMaxErrorBodyBytes = 256 * 1024;

void HttpCancelToken::reset() {
    std::lock_guard<std::mutex> lk(mu_);
    cancelled_.store(false, std::memory_order_release);
    activeRequest_ = nullptr;
}

void HttpCancelToken::attachHandle(void* hRequest) {
    std::lock_guard<std::mutex> lk(mu_);
    if (cancelled_.load(std::memory_order_acquire)) {
        if (hRequest) WinHttpCloseHandle(hRequest);
        activeRequest_ = nullptr;
        return;
    }
    activeRequest_ = hRequest;
}

void HttpCancelToken::detachHandle() {
    std::lock_guard<std::mutex> lk(mu_);
    activeRequest_ = nullptr;
}

void HttpCancelToken::cancel() {
    cancelled_.store(true, std::memory_order_release);
    HINTERNET toClose = nullptr;
    {
        std::lock_guard<std::mutex> lk(mu_);
        toClose = static_cast<HINTERNET>(activeRequest_);
        activeRequest_ = nullptr;
    }
    if (toClose) {
        WinHttpCloseHandle(toClose);
    }
}

HttpSSEResult winHttpPostSSE(
    const std::wstring& host,
    const std::wstring& path,
    const std::vector<std::wstring>& headers,
    const std::string& body,
    HttpCancelToken& cancelToken,
    const std::function<void(const std::string& sseDataLine)>& onData) {

    HttpSSEResult res;
    if (cancelToken.isCancelled()) {
        res.transportError = "cancelled";
        return res;
    }

    HINTERNET hSession = WinHttpOpen(L"UniversalPlugin/1.0",
                                     WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                                     WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSession) {
        res.transportError = "WinHttpOpen failed";
        return res;
    }

    WinHttpSetTimeouts(hSession, 15000, 15000, 30000, 60000);

    HINTERNET hConnect = WinHttpConnect(hSession, host.c_str(), INTERNET_DEFAULT_HTTPS_PORT, 0);
    if (!hConnect) {
        WinHttpCloseHandle(hSession);
        res.transportError = "WinHttpConnect failed";
        return res;
    }

    HINTERNET hRequest = WinHttpOpenRequest(hConnect, L"POST", path.c_str(),
                                            nullptr, WINHTTP_NO_REFERER,
                                            WINHTTP_DEFAULT_ACCEPT_TYPES,
                                            WINHTTP_FLAG_SECURE);
    if (!hRequest) {
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        res.transportError = "WinHttpOpenRequest failed";
        return res;
    }

    cancelToken.attachHandle(hRequest);
    if (cancelToken.isCancelled()) {
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        res.transportError = "cancelled";
        return res;
    }

    for (const auto& h : headers) {
        WinHttpAddRequestHeaders(hRequest, h.c_str(), (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD);
    }

    BOOL sent = WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                                   (LPVOID)body.data(), (DWORD)body.size(), (DWORD)body.size(), 0);
    if (!sent || !WinHttpReceiveResponse(hRequest, nullptr)) {
        DWORD err = GetLastError();
        bool wasCancelled = cancelToken.isCancelled();
        cancelToken.detachHandle();
        if (!wasCancelled) WinHttpCloseHandle(hRequest);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        res.transportError = wasCancelled ? "cancelled" : ("HTTP request failed (WinHTTP error " + std::to_string(err) + ")");
        return res;
    }

    DWORD status = 0;
    DWORD statusSize = sizeof(status);
    WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize, WINHTTP_NO_HEADER_INDEX);
    res.statusCode = status;

    std::string lineBuf;
    char chunk[8192];
    bool streamError = false;

    while (!cancelToken.isCancelled()) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(hRequest, &avail)) {
            if (!cancelToken.isCancelled()) {
                res.transportError = "stream interrupted (WinHTTP error " + std::to_string(GetLastError()) + ")";
                streamError = true;
            }
            break;
        }
        if (avail == 0) break;

        DWORD toRead = avail < sizeof(chunk) ? avail : sizeof(chunk);
        DWORD got = 0;
        if (!WinHttpReadData(hRequest, chunk, toRead, &got)) {
            if (!cancelToken.isCancelled()) {
                res.transportError = "stream read failed (WinHTTP error " + std::to_string(GetLastError()) + ")";
                streamError = true;
            }
            break;
        }
        if (got == 0) break;

        if (status != 200) {
            if (res.errorBody.size() < kMaxErrorBodyBytes) {
                size_t keep = std::min<size_t>(got, kMaxErrorBodyBytes - res.errorBody.size());
                res.errorBody.append(chunk, keep);
            }
            continue;
        }

        if (lineBuf.size() + got > kMaxSseLineBytes) {
            res.transportError = "SSE event exceeded 4 MB buffer cap";
            streamError = true;
            break;
        }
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

    bool wasCancelled = cancelToken.isCancelled();
    cancelToken.detachHandle();
    if (!wasCancelled) WinHttpCloseHandle(hRequest);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);

    res.ok = (status == 200) && !streamError && !wasCancelled;
    return res;
}

} // namespace up
