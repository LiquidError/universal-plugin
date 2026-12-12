#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <vector>

namespace up {

// Thread-safe cancellation handle that immediately closes the active WinHTTP request
// so blocking WinHttpSendRequest/WinHttpReadData unblocks in milliseconds.
class HttpCancelToken {
public:
    void reset();
    void cancel();
    bool isCancelled() const { return cancelled_.load(std::memory_order_acquire); }

    void attachHandle(void* hRequest);
    void detachHandle();

private:
    std::atomic<bool> cancelled_{false};
    std::mutex mu_;
    void* activeRequest_ = nullptr;
};

struct HttpSSEResult {
    bool ok = false;
    uint32_t statusCode = 0;
    std::string errorBody;
    std::string transportError;
};

// Performs an HTTPS POST and streams `data:` SSE payloads to `onData`.
// Caps line/error buffers at 4 MB and surfaces mid-stream transport failures.
HttpSSEResult winHttpPostSSE(
    const std::wstring& host,
    const std::wstring& path,
    const std::vector<std::wstring>& headers,
    const std::string& body,
    HttpCancelToken& cancelToken,
    const std::function<void(const std::string& sseDataLine)>& onData);

} // namespace up
