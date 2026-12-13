#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPWinUtils.h"

#include <windows.h>
#include <shlobj.h>
#include <bcrypt.h>
#include <dpapi.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <memory>
#include <vector>

#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "crypt32.lib")

namespace fs = std::filesystem;

namespace up {

fs::path localAppDataDir() {
    PWSTR p = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_CREATE, nullptr, &p)) && p) {
        fs::path r(p);
        CoTaskMemFree(p);
        return r / "UniversalPlugin";
    }
    const char* la = std::getenv("LOCALAPPDATA");
    if (la && *la) return fs::path(la) / "UniversalPlugin";
    return {};
}

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    if (n <= 0) return {};
    std::wstring w((size_t)n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), w.data(), n);
    return w;
}

std::string wideToUtf8(const wchar_t* ws) {
    if (!ws || !*ws) return {};
    int len = (int)wcslen(ws);
    int n = WideCharToMultiByte(CP_UTF8, 0, ws, len, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string s((size_t)n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws, len, s.data(), n, nullptr, nullptr);
    return s;
}

std::string wideToUtf8(const std::wstring& ws) {
    if (ws.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string s((size_t)n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), s.data(), n, nullptr, nullptr);
    return s;
}

std::string pathToUtf8(const fs::path& p) {
    auto u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

fs::path pathFromUtf8(const std::string& s) {
    return fs::path(reinterpret_cast<const char8_t*>(s.data()),
                    reinterpret_cast<const char8_t*>(s.data() + s.size()));
}

std::string trimStr(const std::string& s) {
    size_t a = 0;
    while (a < s.size() && (unsigned char)s[a] <= ' ') a++;
    size_t b = s.size();
    while (b > a && (unsigned char)s[b - 1] <= ' ') b--;
    return s.substr(a, b - a);
}

std::string normalizeLF(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '\r') {
            out.push_back('\n');
            if (i + 1 < s.size() && s[i + 1] == '\n') i++;
        } else {
            out.push_back(s[i]);
        }
    }
    return out;
}

std::filesystem::path stagingPathFor(const std::filesystem::path& p) {
    static std::atomic<uint32_t> next{0};
    return p.parent_path() / (L"." + p.filename().wstring() + L"." + std::to_wstring(GetCurrentProcessId()) + L"-" +
                              std::to_wstring(next.fetch_add(1)) + L".tmp");
}

bool moveIntoPlace(const std::filesystem::path& from, const std::filesystem::path& to, bool replace) {
    const DWORD flags = MOVEFILE_WRITE_THROUGH | (replace ? MOVEFILE_REPLACE_EXISTING : 0);
    for (int tries = 0; !MoveFileExW(from.c_str(), to.c_str(), flags); tries++) {
        const DWORD e = GetLastError();
        if (tries == 4 || (e != ERROR_SHARING_VIOLATION && e != ERROR_ACCESS_DENIED && e != ERROR_LOCK_VIOLATION)) return false;
        Sleep(30);
    }
    return true;
}

bool readWholeFile(const std::filesystem::path& p, std::string& out, uint64_t maxBytes) {
    out.clear();
    HANDLE h = CreateFileW(p.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    // Closed also when an allocation below throws
    const std::unique_ptr<void, decltype(&CloseHandle)> owner(h, &CloseHandle);
    LARGE_INTEGER size{};
    if (GetFileSizeEx(h, &size)) {
        if (static_cast<uint64_t>(size.QuadPart) > maxBytes) return false;
        out.reserve(static_cast<size_t>(size.QuadPart));
    }
    std::vector<char> piece(256 * 1024);
    DWORD got = 0;
    BOOL ok = TRUE;
    while ((ok = ReadFile(h, piece.data(), static_cast<DWORD>(piece.size()), &got, nullptr)) && got > 0) {
        if (got > maxBytes - out.size()) {  // it grew since it was opened
            ok = FALSE;
            break;
        }
        out.append(piece.data(), got);
    }
    if (!ok) out.clear();
    return ok;
}

std::string ensureUtf8(const std::string& s) {
    const int len = static_cast<int>(s.size());
    if (s.empty() || MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), len, nullptr, 0) > 0) return s;
    const auto decode = [&](UINT page) {
        std::wstring w(static_cast<size_t>(std::max(MultiByteToWideChar(page, 0, s.data(), len, nullptr, 0), 0)), L'\0');
        if (!w.empty()) MultiByteToWideChar(page, 0, s.data(), len, w.data(), static_cast<int>(w.size()));
        return w;
    };
    const std::wstring w = decode(CP_UTF8);
    const bool mostlyUtf8 = std::any_of(w.begin(), w.end(), [](wchar_t c) { return c > 0x7F && c != 0xFFFD; });
    return wideToUtf8(mostlyUtf8 ? w : decode(CP_ACP));
}

std::string replaceAll(std::string s, const std::string& from, const std::string& to) {
    if (from.empty()) return s;
    for (size_t pos = 0; (pos = s.find(from, pos)) != std::string::npos; pos += to.size()) s.replace(pos, from.size(), to);
    return s;
}

std::string stripCRLF(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (unsigned char c : s) {
        if (c == '\r' || c == '\n' || c < 0x20 || c == 0x7f) continue;
        out.push_back((char)c);
    }
    return out;
}

bool isHex12(const std::string& s) {
    if (s.size() != 12) return false;
    for (char c : s) {
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
}

bool isStrictUuidLower(const std::string& s) {
    // 8-4-4-4-12 lowercase hex
    if (s.size() != 36) return false;
    for (size_t i = 0; i < 36; i++) {
        char c = s[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (c != '-') return false;
        } else {
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
    }
    return true;
}

bool isValidLibraryId(const std::string& s) {
    return s == "default" || isStrictUuidLower(s);
}

bool isValidModelName(const std::string& s) {
    if (s.empty() || s.size() > 80) return false;
    for (unsigned char c : s) {
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                  (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.';
        if (!ok) return false;
    }
    return s.find("..") == std::string::npos;
}

std::string generateRandomHexToken(size_t numBytes) {
    std::vector<uint8_t> buf(numBytes, 0);
    if (BCryptGenRandom(nullptr, buf.data(), (ULONG)buf.size(), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        return {};
    }
    static const char* kHex = "0123456789abcdef";
    std::string out;
    out.reserve(numBytes * 2);
    for (uint8_t b : buf) {
        out.push_back(kHex[b >> 4]);
        out.push_back(kHex[b & 0x0F]);
    }
    return out;
}

std::string base64Encode(const uint8_t* data, size_t len) {
    static const char* kTbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = uint32_t(data[i]) << 16;
        if (i + 1 < len) v |= uint32_t(data[i + 1]) << 8;
        if (i + 2 < len) v |= uint32_t(data[i + 2]);
        out.push_back(kTbl[(v >> 18) & 63]);
        out.push_back(kTbl[(v >> 12) & 63]);
        out.push_back(i + 1 < len ? kTbl[(v >> 6) & 63] : '=');
        out.push_back(i + 2 < len ? kTbl[v & 63] : '=');
    }
    return out;
}

std::vector<uint8_t> base64Decode(const std::string& s) {
    // Made once, before any thread can read it: the chat's worker and the window may decode at the same time.
    static const std::array<int8_t, 256> dec = [] {
        std::array<int8_t, 256> t{};
        t.fill(-1);
        const char* kTbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for (int i = 0; i < 64; i++) t[(unsigned char)kTbl[i]] = (int8_t)i;
        return t;
    }();
    std::vector<uint8_t> out;
    out.reserve((s.size() * 3) / 4);
    uint32_t val = 0;
    int bits = -8;
    for (unsigned char c : s) {
        if (c == '=') break;
        int8_t d = dec[c];
        if (d < 0) continue;
        val = (val << 6) | uint32_t(d);
        bits += 6;
        if (bits >= 0) {
            out.push_back(uint8_t((val >> bits) & 0xFF));
            bits -= 8;
        }
    }
    return out;
}

bool dpapiEncryptToBase64(const std::string& plaintext, std::string& outB64) {
    DATA_BLOB inBlob{};
    inBlob.pbData = reinterpret_cast<BYTE*>(const_cast<char*>(plaintext.data()));
    inBlob.cbData = (DWORD)plaintext.size();
    DATA_BLOB outBlob{};
    if (!CryptProtectData(&inBlob, L"UniversalPluginKey", nullptr, nullptr, nullptr,
                          CRYPTPROTECT_UI_FORBIDDEN, &outBlob)) {
        return false;
    }
    outB64 = "dpapi:" + base64Encode(outBlob.pbData, outBlob.cbData);
    SecureZeroMemory(outBlob.pbData, outBlob.cbData);
    LocalFree(outBlob.pbData);
    return true;
}

bool dpapiDecryptFromBase64(const std::string& stored, std::string& outPlaintext) {
    if (stored.rfind("dpapi:", 0) != 0) return false;
    auto bytes = base64Decode(stored.substr(6));
    if (bytes.empty()) return false;
    DATA_BLOB inBlob{};
    inBlob.pbData = bytes.data();
    inBlob.cbData = (DWORD)bytes.size();
    DATA_BLOB outBlob{};
    if (!CryptUnprotectData(&inBlob, nullptr, nullptr, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &outBlob)) {
        return false;
    }
    outPlaintext.assign(reinterpret_cast<const char*>(outBlob.pbData), outBlob.cbData);
    SecureZeroMemory(outBlob.pbData, outBlob.cbData);
    LocalFree(outBlob.pbData);
    return true;
}

std::wstring dedupedHostTitle(const std::wstring& title) {
    size_t slash = title.find(L'/');
    if (slash == std::wstring::npos) return title;
    std::wstring device = title.substr(0, slash);
    // Ableton's shape only: the title starts with our device name. Other hosts put a prefix
    // first ("VST3i: Universal Plug-In - Drums/Kick") and keep their title.
    if (device.rfind(L"Universal Plug-In", 0) != 0) return title;
    std::wstring track = title.substr(slash + 1);
    size_t dash = track.find(L'-');
    bool numbered = dash != std::wstring::npos && dash > 0;
    for (size_t i = 0; numbered && i < dash; ++i) {
        if (track[i] < L'0' || track[i] > L'9') numbered = false;
    }
    std::wstring bare = numbered ? track.substr(dash + 1) : track;
    if (track.empty() || bare == device) return device;
    return device + L" \u00B7 " + track;
}

} // namespace up
