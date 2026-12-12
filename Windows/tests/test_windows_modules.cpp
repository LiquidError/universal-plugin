// Native C++ unit tests for Windows port modules:
// UPWinUtils, UPMediaCodec, UPFileSyncWin, UPControlServer.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

#include "UPControlServer.h"
#include "UPFileSyncWin.h"
#include "UPMediaCodec.h"
#include "UPUnsavedEdits.h"
#include "UPWinUtils.h"

namespace fs = std::filesystem;

static int gPass = 0;
static int gFail = 0;

#define CHECK(cond, msg)                                                           \
    do {                                                                           \
        if (cond) {                                                                \
            ++gPass;                                                               \
        } else {                                                                   \
            ++gFail;                                                               \
            std::cerr << "FAIL [" << __LINE__ << "]: " << (msg) << "\n";           \
        }                                                                          \
    } while (0)

static fs::path makeTempDir(const std::string& prefix) {
    fs::path base = fs::temp_directory_path();
    fs::path dir = base / (prefix + "-" + up::generateRandomHexToken(8));
    fs::create_directories(dir);
    return dir;
}

static void testWinUtils() {
    // Ableton titles a plug-in window "<device>/<track>"; a track it named after the device
    // shows the name twice.
    CHECK(up::dedupedHostTitle(L"Universal Plug-In/1-Universal Plug-In") == L"Universal Plug-In",
          "host title: auto-named track collapses to the device name");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In (audio effect)/12-Universal Plug-In (audio effect)") ==
              L"Universal Plug-In (audio effect)",
          "host title: two-digit track number collapses too");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In/Bass") == L"Universal Plug-In \u00B7 Bass",
          "host title: a renamed track is kept after the device");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In") == L"Universal Plug-In",
          "host title: no slash is left alone");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In/My-Universal Plug-In") ==
              L"Universal Plug-In \u00B7 My-Universal Plug-In",
          "host title: only a numeric prefix counts as Ableton's default name");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In/1-Other") == L"Universal Plug-In \u00B7 1-Other",
          "host title: a numbered track with another name is kept");
    CHECK(up::dedupedHostTitle(L"Universal Plug-In/") == L"Universal Plug-In",
          "host title: an empty track name leaves the device alone");
    CHECK(up::dedupedHostTitle(L"VST3i: Universal Plug-In - Drums/Kick") == L"VST3i: Universal Plug-In - Drums/Kick",
          "host title: another host's title is never rewritten");
    CHECK(up::isValidLibraryId("default"), "default library ID accepted");
    CHECK(up::isValidLibraryId("123e4567-e89b-12d3-a456-426614174000"), "lowercase UUID accepted");
    CHECK(!up::isValidLibraryId("123E4567-E89B-12D3-A456-426614174000"), "uppercase UUID rejected");
    CHECK(!up::isValidLibraryId("../escape"), "path traversal ID rejected");
    CHECK(!up::isValidLibraryId("\\\\attacker\\share"), "UNC path ID rejected");
    CHECK(!up::isValidLibraryId("foo/bar"), "slash ID rejected");
    CHECK(!up::isValidLibraryId(""), "empty library ID rejected");

    CHECK(up::isHex12("0123456789ab"), "valid 12-hex accepted");
    CHECK(!up::isHex12("0123456789AB"), "uppercase 12-hex rejected");
    CHECK(!up::isHex12("0123456789a"), "short hex rejected");
    CHECK(!up::isHex12("0123456789ag"), "non-hex rejected");

    CHECK(up::isValidModelName("gemini-4-neon"), "gemini 4 model accepted");
    CHECK(up::isValidModelName("claude-sonnet-5-5"), "claude 5 model accepted");
    CHECK(!up::isValidModelName("../models/evil"), "traversal model rejected");
    CHECK(!up::isValidModelName("gemini?key=leak"), "query injection model rejected");
    CHECK(!up::isValidModelName("bad\r\nHeader: x"), "CRLF model rejected");
    CHECK(!up::isValidModelName(""), "empty model rejected");

    CHECK(up::stripCRLF("abc\r\ndef\n") == "abcdef", "stripCRLF removes CR and LF");
    CHECK(up::normalizeLF("a\r\nb\rc") == "a\nb\nc", "normalizeLF normalizes CRLF and CR");

    std::string tok1 = up::generateRandomHexToken(32);
    std::string tok2 = up::generateRandomHexToken(32);
    CHECK(tok1.size() == 64 && tok2.size() == 64 && tok1 != tok2, "BCrypt random token unique 64 hex");

    std::string enc;
    std::string dec;
    const std::string secret = "AIzaSyTestSecretKey-12345";
    CHECK(up::dpapiEncryptToBase64(secret, enc) && !enc.empty() && enc != secret, "DPAPI encrypts secret");
    CHECK(up::dpapiDecryptFromBase64(enc, dec) && dec == secret, "DPAPI decrypts exact secret");
    std::string badDec;
    CHECK(!up::dpapiDecryptFromBase64("not-valid-dpapi-blob!!!", badDec), "DPAPI rejects corrupt blob");
}

static void write10ChannelFloatWav(const fs::path& p, uint32_t frames, uint32_t sampleRate) {
    const uint16_t channels = 10;
    const uint16_t bitsPerSample = 32;
    const uint16_t blockAlign = channels * (bitsPerSample / 8);
    const uint32_t byteRate = sampleRate * blockAlign;
    const uint32_t dataBytes = frames * blockAlign;
    const uint32_t riffSize = 36 + dataBytes;

    std::ofstream f(p, std::ios::binary | std::ios::trunc);
    auto writeU16 = [&](uint16_t v) { f.write(reinterpret_cast<const char*>(&v), 2); };
    auto writeU32 = [&](uint32_t v) { f.write(reinterpret_cast<const char*>(&v), 4); };

    f.write("RIFF", 4);
    writeU32(riffSize);
    f.write("WAVE", 4);
    f.write("fmt ", 4);
    writeU32(16);
    writeU16(3); // IEEE float
    writeU16(channels);
    writeU32(sampleRate);
    writeU32(byteRate);
    writeU16(blockAlign);
    writeU16(bitsPerSample);
    f.write("data", 4);
    writeU32(dataBytes);

    for (uint32_t i = 0; i < frames; ++i) {
        for (uint16_t c = 0; c < channels; ++c) {
            float sample = static_cast<float>(c) * 0.1f + static_cast<float>(i) * 0.001f;
            f.write(reinterpret_cast<const char*>(&sample), sizeof(float));
        }
    }
}

static void testMediaCodec() {
    fs::path tmp = makeTempDir("up-codec-test");

    // 1. 10-channel WAV decode verifies stride uses srcChannels (10), not clamped outChannels (8)
    fs::path wav10 = tmp / "ten_ch.wav";
    write10ChannelFloatWav(wav10, 16, 48000);
    up::MediaBuffer buf;
    std::string err;
    CHECK(up::decodeAudioFile(wav10, buf, err), "decode 10-channel WAV succeeds");
    CHECK(buf.channels.size() == 8 && buf.frames == 16 && buf.sampleRate == 48000.0, "clamps to 8 channels, 16 frames");

    bool strideOk = true;
    for (uint32_t i = 0; i < 16 && strideOk; ++i) {
        for (size_t c = 0; c < 8; ++c) {
            float want = static_cast<float>(c) * 0.1f + static_cast<float>(i) * 0.001f;
            if (std::fabs(buf.channels[c][i] - want) > 1e-5f) {
                strideOk = false;
                break;
            }
        }
    }
    CHECK(strideOk, "10-channel interleaved stride decoded cleanly without channel bleed");

    // 2. Atomic float WAV encode + decode roundtrip
    fs::path wavOut = tmp / "roundtrip.wav";
    std::vector<std::vector<float>> stereo = {
        {0.25f, -0.5f, 0.75f, 0.0f},
        {-0.125f, 0.5f, -0.75f, 1.0f}
    };
    CHECK(up::encodeFloatWavFile(wavOut, stereo, 4, 44100.0, err), "encodeFloatWavFile succeeds");
    up::MediaBuffer rt;
    CHECK(up::decodeAudioFile(wavOut, rt, err), "decode roundtrip WAV succeeds");
    CHECK(rt.channels.size() == 2 && rt.frames == 4 && rt.sampleRate == 44100.0, "roundtrip metadata matches");

    // 3. 16-bit big-endian stereo AIFF decode (Ableton Core Library / Factory Packs format)
    fs::path aiffPath = tmp / "ableton_sample.aif";
    {
        std::ofstream f(aiffPath, std::ios::binary | std::ios::trunc);
        auto putBE16 = [&](uint16_t v) { uint8_t b[2] = {uint8_t(v >> 8), uint8_t(v & 0xFF)}; f.write((char*)b, 2); };
        auto putBE32 = [&](uint32_t v) { uint8_t b[4] = {uint8_t(v >> 24), uint8_t(v >> 16), uint8_t(v >> 8), uint8_t(v)}; f.write((char*)b, 4); };
        const uint32_t frames = 4;
        const uint32_t ssndPayload = 8 + frames * 2 * 2;
        const uint32_t formSize = 4 + (8 + 18) + (8 + ssndPayload);
        f.write("FORM", 4); putBE32(formSize); f.write("AIFF", 4);
        f.write("COMM", 4); putBE32(18);
        putBE16(2); putBE32(frames); putBE16(16);
        // 80-bit IEEE extended 44100.0 Hz: 0x400E, 0xAC44000000000000
        uint8_t sr80[10] = {0x40, 0x0E, 0xAC, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00};
        f.write((char*)sr80, 10);
        f.write("SSND", 4); putBE32(ssndPayload);
        putBE32(0); putBE32(0); // offset, blockSize
        int16_t samples[8] = {16384, -16384, 8192, -8192, 0, 0, -16384, 16384};
        for (int16_t s : samples) putBE16(static_cast<uint16_t>(s));
    }
    up::MediaBuffer aifBuf;
    CHECK(up::decodeAudioFile(aiffPath, aifBuf, err), "decode 16-bit stereo AIFF succeeds");
    CHECK(aifBuf.channels.size() == 2 && aifBuf.frames == 4 && std::fabs(aifBuf.sampleRate - 44100.0) < 1.0,
          "AIFF metadata (2ch, 4 frames, 44100 Hz) matches");
    CHECK(std::fabs(aifBuf.channels[0][0] - 0.5f) < 1e-3f && std::fabs(aifBuf.channels[1][0] + 0.5f) < 1e-3f,
          "AIFF big-endian 16-bit PCM values decoded accurately");
    CHECK(std::fabs(rt.channels[0][1] - (-0.5f)) < 1e-5f && std::fabs(rt.channels[1][3] - 1.0f) < 1e-5f, "roundtrip samples match");
    CHECK(!up::isAbletonProtectedAif(aiffPath), "plain AIFF is not marked protected");

    // 4. Live Pack protection. Real Factory Packs files carry FVER, a top-level 'able'
    //    chunk at byte 24, then COMM (compression 'able') at byte 372. Each marker is
    //    tested on its own, with one real stereo frame so a refusal can only come from it.
    auto writeAifc = [&](const fs::path& path, const char* preId, uint32_t preSize, const char* comp) {
        std::ofstream f(path, std::ios::binary | std::ios::trunc);
        auto putBE16 = [&](uint16_t v) { uint8_t b[2] = {uint8_t(v >> 8), uint8_t(v & 0xFF)}; f.write((char*)b, 2); };
        auto putBE32 = [&](uint32_t v) { uint8_t b[4] = {uint8_t(v >> 24), uint8_t(v >> 16), uint8_t(v >> 8), uint8_t(v)}; f.write((char*)b, 4); };
        const uint32_t commSize = 22;
        const uint32_t ssndPayload = 8 + 1 * 2 * 2;
        const uint32_t formSize = 4 + (8 + 4) + (8 + preSize) + (8 + commSize) + (8 + ssndPayload);
        f.write("FORM", 4); putBE32(formSize); f.write("AIFC", 4);
        f.write("FVER", 4); putBE32(4); putBE32(0xA2805140);
        f.write(preId, 4); putBE32(preSize);
        std::vector<char> opaque(preSize, '\x5A');
        f.write(opaque.data(), preSize);
        f.write("COMM", 4); putBE32(commSize);
        putBE16(2); putBE32(1); putBE16(16);
        uint8_t sr80[10] = {0x40, 0x0E, 0xAC, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00};
        f.write((char*)sr80, 10);
        f.write(comp, 4);
        f.write("SSND", 4); putBE32(ssndPayload); putBE32(0); putBE32(0);
        putBE16(16384); putBE16(static_cast<uint16_t>(int16_t(-16384)));
    };

    fs::path ableChunkPath = tmp / "pack_able_chunk.aif";   // 'able' chunk, plain COMM
    writeAifc(ableChunkPath, "able", 84, "NONE");
    CHECK(up::isAbletonProtectedAif(ableChunkPath), "top-level 'able' chunk marks the file protected");
    up::MediaBuffer protBuf;
    err.clear();
    CHECK(!up::decodeAudioFile(ableChunkPath, protBuf, err) && err.find("Ableton") != std::string::npos,
          "top-level 'able' chunk: decode refused as Live Pack protected");

    fs::path lateCommPath = tmp / "pack_late_comm.aif";     // COMM 'able' past byte 160
    writeAifc(lateCommPath, "JUNK", 324, "able");
    CHECK(up::isAbletonProtectedAif(lateCommPath), "COMM 'able' past byte 160 marks the file protected");
    err.clear();
    CHECK(!up::decodeAudioFile(lateCommPath, protBuf, err) && err.find("Ableton") != std::string::npos,
          "COMM 'able': decode refused as Live Pack protected");

    fs::path plainAifcPath = tmp / "plain_late_comm.aif";   // same layout, nothing protected
    writeAifc(plainAifcPath, "JUNK", 324, "NONE");
    CHECK(!up::isAbletonProtectedAif(plainAifcPath), "plain AIFC with a large leading chunk is not protected");
    CHECK(up::decodeAudioFile(plainAifcPath, protBuf, err) && protBuf.frames == 1,
          "plain AIFC with a large leading chunk decodes");

    std::error_code ec;
    fs::remove_all(tmp, ec);
}

static void testFileSyncSecurity() {
    fs::path tmp = makeTempDir("up-filesync-test");
    fs::path bundled = tmp / "bundled";
    fs::path emptyLib = tmp / "empty";
    fs::path userRoot = tmp / "root";

    fs::create_directories(bundled / "examples");
    fs::create_directories(emptyLib);
    up::FileSyncWin::writeTextFile(bundled / "library.js", "function osc() { return 0; }\n");
    up::FileSyncWin::writeTextFile(bundled / "name.txt", "Default\n");
    up::FileSyncWin::writeTextFile(bundled / "new-sound.js", "// {{name}}\n");
    up::FileSyncWin::writeTextFile(bundled / "examples" / "01-beep.js", "// Beep\n");
    up::FileSyncWin::writeTextFile(emptyLib / "library.js", "// empty\n");
    up::FileSyncWin::writeTextFile(emptyLib / "new-sound.js", "// {{name}}\n");

    up::FileSyncWin sync(bundled, emptyLib, userRoot);
    CHECK(sync.available(), "FileSyncWin initialized in isolated root");

    // Path traversal / invalid IDs rejected everywhere
    up::LibraryRef badRef = up::LibraryRef::fromJson({{"id", "../../etc"}, {"fp", "zzzz"}});
    CHECK(badRef.id.empty() && badRef.fp.empty(), "LibraryRef::fromJson rejects traversal id & bad fp");

    CHECK(sync.refForPicking("..\\..\\Windows").id.empty(), "refForPicking rejects traversal");
    CHECK(!sync.renameLibrary("../bundled", "Hacked"), "renameLibrary rejects non-UUID");
    CHECK(!sync.deleteLibrary("default"), "deleteLibrary rejects default");
    CHECK(!sync.deleteLibrary("../../foo"), "deleteLibrary rejects traversal");

    std::string exOut;
    CHECK(!sync.readExample("01-beep.js", "../../bundled", exOut), "readExample rejects traversal libraryId");

    // Writing into examples/ on read-only default library must fail
    CHECK(!sync.writePatch("examples/hacked.js", "// pwned"), "writePatch blocks examples/ on read-only library");

    CHECK(sync.isExample("// Beep\r\n") && sync.isExample(sync.libraryStampLine() + "\n// Beep\n"), "isExample knows an example with or without its @library line");
    CHECK(!sync.isExample("// Beep\nlet x = 1;\n"), "isExample rejects an edited example");

    // A patch the canvas is about to replace is kept in a file of its own
    const std::string mine = "// @library: default abc (Default)\n// Bass: deep/wide \u2014 a new patch.\nlet x = 1;\n";
    std::string kept = sync.keepPatch(mine), keptCode;
    CHECK(kept == "Bass  deep wide.js" && sync.readPatch(kept, keptCode) && keptCode == mine, "keepPatch names the file after the title");
    CHECK(sync.keepPatch(mine) == kept && sync.patchNames().size() == 1, "keepPatch doesn't write the same code twice");
    CHECK(sync.keepPatch(mine + "// more\n") == "Bass  deep wide 2.js" && sync.readPatch(kept, keptCode) && keptCode == mine,
          "keepPatch never overwrites another patch");
    CHECK(sync.keepPatch("let y = 2;\n") == "My patch.js", "keepPatch names a patch without a title");
    std::string longTitle = "// a";  // so the 60-byte cut falls inside a character
    for (int i = 0; i < 60; i++) longTitle += "\u00e5";
    std::string longName = sync.keepPatch(longTitle + "\n");
    CHECK(longName.size() == 62 && sync.readPatch(longName, keptCode), "keepPatch cuts a long title between characters");

    // Setting a linked patch aside leaves its file alone, and unlinks it so no later save reaches it
    sync.setLinkedPatch(kept);
    size_t files = sync.patchNames().size();
    CHECK(sync.setPatchAside(mine) == kept && sync.linkedPatch().empty() && sync.patchNames().size() == files,
          "setPatchAside leaves the patch in its linked file and unlinks it");
    sync.setLinkedPatch(kept);
    std::string aside = sync.setPatchAside(mine + "// not saved yet\n");
    CHECK(aside == "Bass  deep wide 3.js" && sync.linkedPatch().empty() && sync.readPatch(kept, keptCode) && keptCode == mine,
          "setPatchAside puts unsaved edits in a new file");

    // Create a user library, write an example, rename, and delete safely
    std::string newId = sync.createLibraryNamed("My Lab");
    CHECK(up::isStrictUuidLower(newId), "createLibraryNamed returns strict lowercase UUID");
    sync.setLibraryRef(up::LibraryRef{newId, ""});
    CHECK(sync.library().editable, "user library is editable");
    CHECK(sync.writePatch("examples/custom.js", "// Custom\n"), "writePatch allows examples/ on editable library");
    CHECK(sync.renameLibrary(newId, "My Renamed Lab"), "renameLibrary succeeds on valid UUID");
    CHECK(sync.deleteLibrary(newId), "deleteLibrary succeeds on valid UUID");

    // Backup must exist under backups/deleted libraries/
    bool hasBackup = false;
    fs::path backupsDir = userRoot / "backups" / "deleted libraries";
    if (fs::exists(backupsDir)) {
        for (const auto& entry : fs::directory_iterator(backupsDir)) {
            if (entry.is_directory()) hasBackup = true;
        }
    }
    CHECK(hasBackup, "deleteLibrary writes backup before removal");

    std::error_code ec;
    fs::remove_all(tmp, ec);
}

static std::string rawLoopbackHttp(uint16_t port, const std::string& reqBytes) {
    WSADATA wsa{};
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return "";

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);
    if (connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        closesocket(s);
        return "";
    }
    send(s, reqBytes.data(), static_cast<int>(reqBytes.size()), 0);
    std::string resp;
    char buf[4096];
    int n = 0;
    while ((n = recv(s, buf, sizeof(buf), 0)) > 0) {
        resp.append(buf, n);
    }
    closesocket(s);
    return resp;
}

static void testControlServerSecurity() {
    // 1. Unit test HTTP parser edge cases
    up::HttpRequest req;
    int errCode = 0;
    std::string errMsg;

    CHECK(!up::ControlServer::parseHttpRequest(
              "POST /x HTTP/1.1\r\nHost: 127.0.0.1:47290\r\nContent-Length: 99999999999999999999999\r\n\r\n",
              4 * 1024 * 1024, req, errCode, errMsg) && (errCode == 400 || errCode == 413),
          "rejects overflowing Content-Length");

    CHECK(!up::ControlServer::parseHttpRequest(
              "POST /x HTTP/1.1\r\nHost: 127.0.0.1:47290\r\nContent-Length: 5000000\r\n\r\n",
              4 * 1024 * 1024, req, errCode, errMsg) && errCode == 413,
          "rejects >4MB Content-Length with 413");

    // 2. Unit test security header enforcement
    const std::string token = "0123456789abcdef0123456789abcdef";
    const uint16_t port = 47290;

    up::HttpRequest validGet{"GET", "/instances", "127.0.0.1:47290", "", "Bearer " + token, "", ""};
    CHECK(up::ControlServer::validateSecurityHeaders(validGet, port, token, errCode, errMsg),
          "accepts valid authenticated GET");

    up::HttpRequest noAuth = validGet;
    noAuth.auth = "";
    CHECK(!up::ControlServer::validateSecurityHeaders(noAuth, port, token, errCode, errMsg) && errCode == 401,
          "rejects missing Authorization header with 401");

    up::HttpRequest wrongAuth = validGet;
    wrongAuth.auth = "Bearer deadbeef";
    CHECK(!up::ControlServer::validateSecurityHeaders(wrongAuth, port, token, errCode, errMsg) && errCode == 401,
          "rejects wrong Bearer token with 401");

    up::HttpRequest withOrigin = validGet;
    withOrigin.origin = "https://evil.example";
    CHECK(!up::ControlServer::validateSecurityHeaders(withOrigin, port, token, errCode, errMsg) && errCode == 403,
          "rejects browser Origin header with 403");

    up::HttpRequest badHost = validGet;
    badHost.host = "evil.rebind.com:47290";
    CHECK(!up::ControlServer::validateSecurityHeaders(badHost, port, token, errCode, errMsg) && errCode == 403,
          "rejects DNS-rebinding Host header with 403");

    up::HttpRequest postNoJson{"POST", "/instance/a/set_param", "localhost:47290", "", "Bearer " + token, "text/plain", "{}"};
    CHECK(!up::ControlServer::validateSecurityHeaders(postNoJson, port, token, errCode, errMsg) && errCode == 415,
          "rejects POST without application/json with 415");

    up::HttpRequest postJson = postNoJson;
    postJson.contentType = "application/json; charset=utf-8";
    CHECK(up::ControlServer::validateSecurityHeaders(postJson, port, token, errCode, errMsg),
          "accepts POST with application/json");

    // 3. Live loopback end-to-end check on ControlServer singleton
    auto& srv = up::ControlServer::instance();
    up::ControlTarget target;
    target.id = "test-inst-1";
    target.getSummary = []() { return nlohmann::json{{"id", "test-inst-1"}, {"kind", "Instrument"}}; };
    target.setParam = [](const nlohmann::json& body) {
        return nlohmann::json{{"ok", true}, {"echo", body}};
    };
    srv.registerTarget(target.id, target);

    uint16_t livePort = srv.port();
    std::string liveToken = srv.authToken();
    CHECK(livePort >= 47290 && livePort <= 47310 && liveToken.size() == 64, "live ControlServer binds 47290..47310 with 64-hex token");

    if (livePort > 0) {
        std::string unauthResp = rawLoopbackHttp(
            livePort,
            "GET /instances HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string(livePort) + "\r\nConnection: close\r\n\r\n");
        CHECK(unauthResp.find("401 Unauthorized") != std::string::npos,
              "live server rejects unauthenticated GET with 401 (got: " + unauthResp + ")");

        std::string authResp = rawLoopbackHttp(
            livePort,
            "GET /instances HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string(livePort) +
                "\r\nAuthorization: Bearer " + liveToken + "\r\nConnection: close\r\n\r\n");
        CHECK(authResp.find("200 OK") != std::string::npos && authResp.find("test-inst-1") != std::string::npos,
              "live server returns registered instance with valid Bearer token (got: " + authResp + ")");
    }

    srv.unregisterTarget(target.id);
    CHECK(srv.port() == 0, "ControlServer stops cleanly after last target unregisters");
}

static void testUnsavedEdits() {
    using up::UnsavedEdits;
    UnsavedEdits e;
    CHECK(!e.get("saved"), "no unsaved edits to start with");
    e.set("typed", "saved", "saved");
    CHECK(e.get("saved") == std::optional<std::string>("typed"), "holds what was typed");
    CHECK(!e.get("other"), "edits to other code don't count");
    e.set("late", "saved", "other");
    CHECK(e.get("saved") == std::optional<std::string>("typed"), "an edit to code that is gone is dropped");
    e.set("", "saved", "saved");
    CHECK(e.get("saved") == std::optional<std::string>(""), "deleting everything is an edit");
    e.set("saved", "saved", "saved");
    CHECK(!e.get("saved"), "undoing back to the saved code leaves no edits");

    e.set("typed", "saved", "saved");
    CHECK(e.unreadBy(UnsavedEdits::Chat, "saved"), "an agent hasn't read new edits");
    e.noteRead(UnsavedEdits::Chat, "typed");
    CHECK(!e.unreadBy(UnsavedEdits::Chat, "saved"), "an agent that read them may write");
    CHECK(e.unreadBy(UnsavedEdits::Mcp, "saved"), "each agent reads for itself");
    e.set("typed more", "saved", "saved");
    CHECK(e.unreadBy(UnsavedEdits::Chat, "saved"), "typing on makes them unread again");
    e.clear();
    CHECK(!e.get("saved") && !e.unreadBy(UnsavedEdits::Chat, "saved"), "a save leaves no edits");
}

int main() {
    testWinUtils();
    testMediaCodec();
    testFileSyncSecurity();
    testUnsavedEdits();
    testControlServerSecurity();

    std::cout << "up_win_tests: " << gPass << " passed, " << gFail << " failed\n";
    return gFail == 0 ? 0 : 1;
}
