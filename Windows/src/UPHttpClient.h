#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace up {

// Stops a request from another thread. cancel() only signals: the request's own thread closes its handles,
// so no handle is closed while WinHTTP is using it.
class HttpCancelToken {
public:
    HttpCancelToken();
    ~HttpCancelToken();
    HttpCancelToken(const HttpCancelToken&) = delete;
    HttpCancelToken& operator=(const HttpCancelToken&) = delete;

    void reset();
    void cancel();
    bool isCancelled() const;
    void* event() const { return event_; }  // signalled from cancel() until reset()

private:
    void* event_;
};

struct HttpSSEResult {
    bool ok = false;
    uint32_t statusCode = 0;
    std::string errorBody;
    std::string transportError;
};

// Performs an HTTPS POST and streams `data:` SSE payloads to `onData`, on the calling thread. Returns
// within moments of cancel(), whatever the request is waiting for.
// Caps line/error buffers at 4 MB and surfaces mid-stream transport failures.
HttpSSEResult winHttpPostSSE(
    const std::wstring& host,
    const std::wstring& path,
    const std::vector<std::wstring>& headers,
    const std::string& body,
    HttpCancelToken& cancelToken,
    const std::function<void(const std::string& sseDataLine)>& onData,
    uint16_t port = 443,
    bool secure = true);  // false only for the tests' local server

} // namespace up
