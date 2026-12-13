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
// Where to write a file or folder before it moves to `p`: next to it, under a name no other instance
// uses, in any process. The dot keeps it out of fingerprints and library copies.
std::filesystem::path stagingPathFor(const std::filesystem::path& p);
// Moves a finished file or folder to its place. Tries a few times: a virus scanner, an editor or a cloud
// folder may hold a file for a moment.
bool moveIntoPlace(const std::filesystem::path& from, const std::filesystem::path& to, bool replace);

// String normalization & validation
std::string trimStr(const std::string& s);
std::string normalizeLF(const std::string& s);
std::string stripCRLF(const std::string& s);
// False if any of it can't be read, or if it's longer than `maxBytes`. Doesn't keep other programs from
// replacing the file meanwhile.
bool readWholeFile(const std::filesystem::path& p, std::string& out, uint64_t maxBytes = UINT64_MAX);
// Text that isn't UTF-8, which JSON can't hold, read as Windows' own encoding. In a UTF-8 file with a
// few wrong bytes only those are replaced.
std::string ensureUtf8(const std::string& s);
// In one pass, so `to` may contain `from`.
std::string replaceAll(std::string s, const std::string& from, const std::string& to);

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
