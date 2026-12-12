#pragma once

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace up {

// User-scoped %LOCALAPPDATA%\UniversalPlugin (returns empty path on failure — never falls back to temp dir)
std::filesystem::path localAppDataDir();

// UTF-8 <-> UTF-16 & std::filesystem::path helpers
std::wstring utf8ToWide(const std::string& s);
std::string wideToUtf8(const wchar_t* ws);
std::string wideToUtf8(const std::wstring& ws);
std::string pathToUtf8(const std::filesystem::path& p);
std::filesystem::path pathFromUtf8(const std::string& s);

// String normalization & validation
std::string trimStr(const std::string& s);
std::string normalizeLF(const std::string& s);
std::string stripCRLF(const std::string& s);

// Strict identifier validators (blocks path traversal, UNC paths, injection)
bool isHex12(const std::string& s);
bool isStrictUuidLower(const std::string& s);
bool isValidLibraryId(const std::string& s); // "default" or strict lowercase UUID
bool isValidModelName(const std::string& s); // [A-Za-z0-9._-]{1,80}

// Ableton titles a plug-in window "<device>/<track>". Returns the device name alone when the
// track is Ableton's default for it ("1-<device>"), "<device> \u00B7 <track>" when the user
// renamed the track, and the title unchanged when it has no slash or doesn't start with
// "Universal Plug-In" (another host's format).
std::wstring dedupedHostTitle(const std::wstring& title);

// Random 256-bit hex token via Windows BCryptGenRandom
std::string generateRandomHexToken(size_t numBytes = 32);

// Base64 encoding/decoding
std::string base64Encode(const uint8_t* data, size_t len);
std::vector<uint8_t> base64Decode(const std::string& s);

// Windows DPAPI current-user encryption for API keys
bool dpapiEncryptToBase64(const std::string& plaintext, std::string& outB64);
bool dpapiDecryptFromBase64(const std::string& b64, std::string& outPlaintext);

} // namespace up
