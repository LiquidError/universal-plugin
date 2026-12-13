// Native C++ unit tests for Windows port modules:
// UPWinUtils, UPMediaCodec, UPFileSyncWin, UPUnsavedEdits, UPMidiBlock, UPHttpClient, UPControlServer, UPAISession.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winioctl.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "UPAISession.h"
#include "UPControlServer.h"
#include "UPFileSyncWin.h"
#include "UPHttpClient.h"
#include "UPMediaCodec.h"
#include "UPMidiBlock.h"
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

    CHECK(up::replaceAll("{{name}} and {{name}}", "{{name}}", "a {{name}} b") == "a {{name}} b and a {{name}} b",
          "replaceAll doesn't replace in what it put there");
    CHECK(up::stagingPathFor("C:/x/a.js") != up::stagingPathFor("C:/x/a.js") && up::stagingPathFor("C:/x/a.js").parent_path() == fs::path("C:/x"),
          "every write has a temporary file of its own, next to the target");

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

    const fs::path dir = makeTempDir("up-read");
    const fs::path small = dir / "small.txt";
    std::ofstream(small, std::ios::binary) << "12345";
    std::string got;
    CHECK(up::readWholeFile(small, got, 5) && got == "12345" && !up::readWholeFile(small, got, 4) && got.empty(),
          "readWholeFile keeps to its limit");
    // 8 TB that take no room, more than any memory: reading it throws, and the file must be closed after that
    const fs::path huge = dir / "huge.js";
    HANDLE h = CreateFileW(huge.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
    DWORD unused = 0;
    LARGE_INTEGER end{};
    end.QuadPart = 1LL << 43;
    const bool sparse = h != INVALID_HANDLE_VALUE && DeviceIoControl(h, FSCTL_SET_SPARSE, nullptr, 0, nullptr, 0, &unused, nullptr) &&
                        SetFilePointerEx(h, end, nullptr, FILE_BEGIN) && SetEndOfFile(h);
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    if (!sparse) {
        // A temp folder on a drive without sparse files (exFAT, FAT32) can't hold the fixture: only this check is skipped
        std::cout << "SKIP: readWholeFile closing a file it can't hold (no sparse files in " << dir.string() << ")\n";
    } else {
        bool threw = false;
        try {
            up::readWholeFile(huge, got);
        } catch (const std::exception&) {
            threw = true;
        }
        HANDLE alone = CreateFileW(huge.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);  // only if nothing has it open
        CHECK(threw && alone != INVALID_HANDLE_VALUE, "readWholeFile closes the file when it can't hold it");
        if (alone != INVALID_HANDLE_VALUE) CloseHandle(alone);
    }
    std::error_code ec;
    fs::remove_all(dir, ec);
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
    const bool decoded10 = up::decodeAudioFile(wav10, buf, err);
    CHECK(decoded10, "decode 10-channel WAV succeeds");
    const auto shaped = [](const up::MediaBuffer& b, size_t channels, uint32_t frames) {  // before any sample is read
        if (b.channels.size() != channels || b.frames != frames) return false;
        for (const auto& c : b.channels) if (c.size() < frames) return false;
        return true;
    };
    CHECK(decoded10 && shaped(buf, 8, 16) && buf.sampleRate == 48000.0, "clamps to 8 channels, 16 frames");

    bool strideOk = decoded10 && shaped(buf, 8, 16);
    for (uint32_t i = 0; i < 16 && strideOk; ++i) {
        for (size_t c = 0; c < 8; ++c) {
            float want = static_cast<float>(c) * 0.1f + static_cast<float>(i) * 0.001f;
            if (!(std::fabs(buf.channels[c][i] - want) <= 1e-5f)) {  // NaN fails too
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
    const bool decodedRt = up::decodeAudioFile(wavOut, rt, err);
    CHECK(decodedRt, "decode roundtrip WAV succeeds");
    CHECK(decodedRt && shaped(rt, 2, 4) && rt.sampleRate == 44100.0, "roundtrip metadata matches");
    std::ifstream written(wavOut, std::ios::binary);
    std::string wavBytes((std::istreambuf_iterator<char>(written)), std::istreambuf_iterator<char>());
    written.close();
    const auto le32 = [&](size_t at) { uint32_t v = 0; std::memcpy(&v, wavBytes.data() + at, 4); return v; };
    CHECK(wavBytes.size() == 44 + 32 && le32(4) == 36 + 32 && wavBytes.compare(36, 4, "data") == 0 && le32(40) == 32,
          "a written WAV's header gives its sizes");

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
    const bool decodedAif = up::decodeAudioFile(aiffPath, aifBuf, err);
    CHECK(decodedAif, "decode 16-bit stereo AIFF succeeds");
    const bool aifShaped = decodedAif && shaped(aifBuf, 2, 4);
    CHECK(aifShaped && std::fabs(aifBuf.sampleRate - 44100.0) < 1.0, "AIFF metadata (2ch, 4 frames, 44100 Hz) matches");
    CHECK(aifShaped && std::fabs(aifBuf.channels[0][0] - 0.5f) < 1e-3f && std::fabs(aifBuf.channels[1][0] + 0.5f) < 1e-3f,
          "AIFF big-endian 16-bit PCM values decoded accurately");
    CHECK(decodedRt && shaped(rt, 2, 4) && std::fabs(rt.channels[0][1] - (-0.5f)) < 1e-5f && std::fabs(rt.channels[1][3] - 1.0f) < 1e-5f,
          "roundtrip samples match");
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

    fs::path ableAfterPath = tmp / "pack_able_after_comm.aif";  // a plain COMM, then an 'able' chunk
    writeAifc(ableAfterPath, "JUNK", 4, "NONE");
    std::ofstream(ableAfterPath, std::ios::binary | std::ios::app).write("able\0\0\0\4xxxx", 12);
    CHECK(up::isAbletonProtectedAif(ableAfterPath), "an 'able' chunk after an ordinary COMM marks the file protected");

    fs::path alawPath = tmp / "alaw.aif";  // the one frame's two samples become 0xD5 and 0x55
    writeAifc(alawPath, "JUNK", 4, "alaw");
    {
        std::fstream f(alawPath, std::ios::binary | std::ios::in | std::ios::out);
        f.seekp(-4, std::ios::end);
        f.write("\xD5\x55", 2);
    }
    up::MediaBuffer alaw;
    CHECK(up::decodeAudioFile(alawPath, alaw, err) && shaped(alaw, 2, 1) && std::fabs(alaw.channels[0][0] - 8 / 32768.0f) < 1e-7f &&
              std::fabs(alaw.channels[1][0] + 8 / 32768.0f) < 1e-7f,
          "A-law samples have the right sign");

    fs::path flacPath = tmp / "not_flac.aif";  // tagged FLAC, holds PCM bytes
    writeAifc(flacPath, "JUNK", 4, "FLAC");
    err.clear();
    CHECK(!up::decodeAudioFile(flacPath, protBuf, err), "an AIFC whose FLAC can't be decoded isn't read as PCM");

    std::error_code ec;
    fs::remove_all(tmp, ec);
}

static void testMediaLimits() {
    fs::path dir = makeTempDir("up-media-limits");
    const auto wav = [&](const char* name, uint32_t bytes) {  // silent 8-bit mono
        fs::path p = dir / name;
        std::ofstream f(p, std::ios::binary);
        const auto u32 = [&](uint32_t v) { f.write(reinterpret_cast<const char*>(&v), 4); };
        const auto u16 = [&](uint16_t v) { f.write(reinterpret_cast<const char*>(&v), 2); };
        f.write("RIFF", 4); u32(36 + bytes); f.write("WAVEfmt ", 8); u32(16);
        u16(1); u16(1); u32(8000); u32(8000); u16(1); u16(8);
        f.write("data", 4); u32(bytes);
        f.close();
        fs::resize_file(p, 44ull + bytes);
        return p;
    };
    up::MediaBuffer buf;
    std::string err;
    CHECK(up::decodeAudioFile(wav("ok.wav", 70000), buf, err) && buf.frames == 70000, "a file longer than one piece is read whole");
    err.clear();
    CHECK(!up::decodeAudioFile(wav("long.wav", 64 * 1024 * 1024 + 1), buf, err) && err.find("too long") != std::string::npos,
          "a sample that is too long is refused (" + err + ")");
    const auto mp3 = [&](const char* name, int frames) {  // silent, 96 bytes for 1152 samples
        fs::path p = dir / name;
        std::ofstream f(p, std::ios::binary);
        std::string frame(96, '\0');
        frame[0] = char(0xFF); frame[1] = char(0xFB); frame[2] = char(0x14); frame[3] = char(0xC4);
        for (int i = 0; i < frames; i++) f.write(frame.data(), frame.size());
        return p;
    };
    CHECK(up::decodeAudioFile(mp3("ok.mp3", 100), buf, err) && buf.frames > 100000, "reads an MP3 (" + err + ")");
    err.clear();
    CHECK(!up::decodeAudioFile(mp3("long.mp3", 64 * 1024 * 1024 / 1152 + 50), buf, err) && err.find("too long") != std::string::npos,
          "a small file that unpacks to hours is refused (" + err + ")");
    const fs::path longest = dir / "longest.wav";  // as long as the plug-in writes one: 64M samples
    CHECK(up::encodeFloatWavFile(longest, {{0.5f}}, 64 * 1024 * 1024, 48000, err) && up::decodeAudioFile(longest, buf, err) &&
              buf.frames == 64 * 1024 * 1024 && buf.channels.size() == 1 && buf.channels[0].size() == 64 * 1024 * 1024 && buf.channels[0][0] == 0.5f,
          "the longest WAV the plug-in writes can be read back (" + err + ")");
    buf = {};
    fs::remove(longest);
    const fs::path out = dir / "held.wav";
    std::vector<std::vector<float>> one{{0.5f, 0.25f}};
    CHECK(up::encodeFloatWavFile(out, one, 2, 48000, err) && up::decodeAudioFile(out, buf, err) && buf.frames == 2, "writes a WAV");
    HANDLE h = CreateFileW(out.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    CHECK(!up::encodeFloatWavFile(out, {{1.0f}}, 1, 48000, err), "reports a WAV it can't replace");
    CloseHandle(h);
    CHECK(up::decodeAudioFile(out, buf, err) && buf.frames == 2, "and leaves the one that was there");
    for (double rate : {0.5, 1e12, double(INFINITY), double(NAN)}) {
        err.clear();
        CHECK(!up::encodeFloatWavFile(out, {{1.0f}}, 1, rate, err) && !err.empty(),
              "a sample rate a WAV can't hold is refused (" + std::to_string(rate) + ")");
    }
    CHECK(up::decodeAudioFile(out, buf, err) && buf.frames == 2, "and the WAV that was there is kept");
    std::ifstream kept(out, std::ios::binary);
    std::string keptBytes((std::istreambuf_iterator<char>(kept)), std::istreambuf_iterator<char>());
    kept.close();
    uint32_t keptRate = 0;
    if (keptBytes.size() >= 28) std::memcpy(&keptRate, keptBytes.data() + 24, 4);
    CHECK(keptRate == 48000, "with its own sample rate");
    h = CreateFileW(out.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    std::thread release([&] { Sleep(20); CloseHandle(h); });
    CHECK(up::encodeFloatWavFile(out, {{1.0f}}, 1, 48000, err), "a WAV another program holds for a moment is replaced");
    release.join();
    std::error_code ec;
    fs::remove_all(dir, ec);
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

    // A patch whose name is the library's history folder (Windows ignores case) keeps its versions apart
    std::string clash = "Library-" + newId + ".js";
    for (auto& c : clash) if (c >= 'a' && c <= 'f') c = char(c - 'a' + 'A');
    CHECK(sync.createPatch(clash, "// patch\n"), "a patch named like the library's history");
    sync.setLinkedPatch(clash);
    CHECK(!sync.snapshotLibrary().empty() && !sync.snapshotPatch(clash).empty(), "both are copied to history");
    const auto libVersions = sync.versionsForFile("library"), patchVersions = sync.versionsForFile("patch");
    std::string libVersion, patchVersion;
    CHECK(libVersions.size() == 1 && patchVersions.size() == 1 && sync.readVersion("library", libVersions[0], libVersion) &&
              libVersion == sync.readLibrary() && sync.readVersion("patch", patchVersions[0], patchVersion) && patchVersion == "// patch\n",
          "the library's versions and the patch's are kept apart");
    sync.setLinkedPatch("");

    CHECK(sync.renameLibrary(newId, "My Renamed Lab"), "renameLibrary succeeds on valid UUID");
    CHECK(sync.deleteLibrary(newId), "deleteLibrary succeeds on valid UUID");

    // The whole library is under backups/deleted libraries/, and nothing of it where it was
    bool hasBackup = false;
    fs::path backupsDir = userRoot / "backups" / "deleted libraries";
    if (fs::exists(backupsDir)) {
        for (const auto& entry : fs::directory_iterator(backupsDir)) {
            if (entry.is_directory() && fs::exists(entry.path() / "library.js") && fs::exists(entry.path() / "examples" / "custom.js")) hasBackup = true;
        }
    }
    CHECK(hasBackup && !fs::exists(userRoot / "libraries" / newId), "deleteLibrary moves the whole library to the backups");

    std::error_code ec;
    fs::remove_all(tmp, ec);
}

static void testFileSyncFailures() {
    fs::path tmp = makeTempDir("up-filesync-fail");
    fs::path bundled = tmp / "bundled", empty = tmp / "empty", root = tmp / "root";
    fs::create_directories(bundled);
    fs::create_directories(empty);
    up::FileSyncWin::writeTextFile(bundled / "library.js", "let a = 1;\n");
    up::FileSyncWin::writeTextFile(bundled / "name.txt", "Default\n");
    up::FileSyncWin::writeTextFile(empty / "library.js", "// empty\n");
    up::FileSyncWin sync(bundled, empty, root);

    const auto hold = [](const fs::path& p) {  // as another program that lets nobody in
        return CreateFileW(p.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    };
    const auto poll = [&] {
        std::this_thread::sleep_for(std::chrono::milliseconds(2200));
        sync.pollChanges();
    };

    std::string out;
    CHECK(sync.createPatch("Mine.js", "// 1\n") && !sync.createPatch("Mine.js", "// 2\n") && sync.readPatch("Mine.js", out) && out == "// 1\n",
          "createPatch never overwrites a patch");

    int removed = 0;
    std::string seen;
    sync.onLinkedPatchChanged = [&](const std::string& source, bool gone) { gone ? void(removed++) : void(seen = source); };
    sync.setLinkedPatch("Mine.js");
    poll();
    const fs::path file = root / "patches" / "Mine.js";
    HANDLE h = hold(file);
    CHECK(h != INVALID_HANDLE_VALUE, "the test holds the patch file");
    poll();
    CHECK(removed == 0 && sync.linkedPatch() == "Mine.js", "a locked patch file stays linked");
    CHECK(!sync.writePatch("Mine.js", "// 3\n"), "a save to a locked file is reported");
    CHECK(!sync.readPatch("Mine.js", out) && !sync.patchIsMissing("Mine.js") && sync.patchIsMissing("Gone.js"), "a locked patch isn't a missing one");
    CloseHandle(h);
    CHECK(sync.readPatch("Mine.js", out) && out == "// 1\n", "a failed save leaves the file as it was");
    std::error_code ec;
    const fs::path copies = root / "history" / "Mine";  // a file where the copy's folder has to go
    fs::remove_all(copies, ec);
    up::FileSyncWin::writeTextFile(copies, "x");
    CHECK(!sync.deletePatch("Mine.js") && fs::exists(file), "a patch whose copy can't be made isn't deleted");
    fs::remove(copies, ec);
    up::FileSyncWin::writeTextFile(file, "// from outside\n");
    poll();
    CHECK(seen == "// from outside\n" && removed == 0, "an outside edit still arrives after that");
    fs::remove(file, ec);
    poll();
    CHECK(removed == 1, "a deleted patch file is reported");

    // The text the caller read is the baseline; without one, the first poll that reads the file reports it.
    up::FileSyncWin::writeTextFile(file, "// read\r\n");
    seen.clear();
    sync.setLinkedPatch("Mine.js", std::string("// read\r\n"));
    sync.pollChanges(0);
    CHECK(seen.empty(), "the text the caller read isn't reported again");
    sync.setLinkedPatch("Mine.js", std::nullopt);
    sync.pollChanges(0);
    CHECK(seen == "// read\n", "a file the caller couldn't read is reported at the first poll that can");
    seen = "none";
    sync.setLinkedPatch("Mine.js", std::string("// before\n"));
    sync.pollChanges(0);
    CHECK(seen == "// read\n", "an edit made since the caller read it is reported");
    up::FileSyncWin::writeTextFile(file, "");
    seen = "none";
    sync.setLinkedPatch("Mine.js", std::nullopt);
    sync.pollChanges(0);
    CHECK(seen.empty(), "an empty file is reported too");
    seen = "none";
    sync.setLinkedPatch("Mine.js");
    sync.pollChanges(0);
    CHECK(seen == "none" && removed == 1, "linking reads the file itself when it isn't given the text");
    sync.setLinkedPatch("");
    fs::remove(file, ec);

    size_t left = 0;
    for (const auto& e : fs::recursive_directory_iterator(root, ec)) left += e.path().extension() == L".tmp";
    CHECK(left == 0, "a failed save leaves no temporary files");

    const std::string id = sync.createLibraryNamed("Lab");
    const fs::path js = root / "libraries" / id / "library.js";
    sync.setLibraryRef(up::LibraryRef{id, ""});
    std::string library = "none yet";
    sync.onLibraryChanged = [&](const std::string& source) { library = source; };
    h = hold(js);
    CHECK(h != INVALID_HANDLE_VALUE, "the test holds the library file");
    poll();
    CHECK(library == "none yet" && sync.readLibrary() == "// empty\n", "a locked library keeps the content it had");
    CloseHandle(h);
    h = CreateFileW(js.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);  // can be copied, not moved
    CHECK(h != INVALID_HANDLE_VALUE && !sync.deleteLibrary(id), "a library that can't be moved is reported");
    CloseHandle(h);
    const auto count = [&] {
        size_t n = 0;
        for (const auto& e : fs::recursive_directory_iterator(root, ec)) n += e.path().filename() == L"library.js" && e.path().string().find("library-versions") == std::string::npos;
        return n;
    };
    CHECK(count() == 1 && fs::exists(js), "a library that can't be moved to the backups isn't lost or doubled");

    // Another instance deletes the library this one plays with
    up::FileSyncWin other(bundled, empty, root);
    CHECK(other.deleteLibrary(id), "another instance deletes the library");
    poll();
    CHECK(library == "let a = 1;\n" && sync.library().ref.id == "default", "an instance whose library is deleted goes on with the default (" + library + ")");
    CHECK(sync.libraryStampLine().find(id) != std::string::npos, "a save meanwhile doesn't move the patch to the default");
    for (const auto& e : fs::directory_iterator(root / "backups" / "deleted libraries", ec)) {
        fs::create_directories(js.parent_path(), ec);
        fs::copy(e.path(), js.parent_path(), fs::copy_options::recursive | fs::copy_options::overwrite_existing, ec);
    }
    poll();
    CHECK(library == "// empty\n" && sync.library().ref.id == id && sync.library().yours, "a library that comes back is used again");

    const fs::path once = tmp / "once.txt";
    CHECK(up::FileSyncWin::writeTextFile(once, "1", false) && !up::FileSyncWin::writeTextFile(once, "2", false) &&
              up::FileSyncWin::readTextFile(once, out) && out == "1",
          "writing without replacing leaves a file that is there");
    h = hold(once);
    std::thread release([&] { Sleep(20); CloseHandle(h); });
    CHECK(up::FileSyncWin::writeTextFile(once, "3"), "a file held for a moment is still saved");
    release.join();
    std::ofstream(once, std::ios::binary) << "// caf\xE9";  // as an editor saves it in Windows' own encoding
    CHECK(up::FileSyncWin::readTextFile(once, out) && nlohmann::json(out).dump().find("caf") != std::string::npos,
          "a file that isn't UTF-8 is read as text JSON can hold");
    CHECK(up::ensureUtf8("caf\xC3\xA9") == "caf\xC3\xA9", "UTF-8 is left as it is");
    CHECK(up::ensureUtf8("caf\xC3\xA9 \xE9!") == "caf\xC3\xA9 \xEF\xBF\xBD!", "one wrong byte in a UTF-8 file changes nothing else");
    h = CreateFileW(once.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    CHECK(LockFile(h, 0, 0, 4, 0) && !up::FileSyncWin::readTextFile(once, out), "a file that opens but can't be read isn't an empty one");
    CloseHandle(h);

    const fs::path installed = root / "library-versions" / "default" / up::FileSyncWin::fingerprintShort(bundled);
    fs::remove(installed / "library.js", ec);  // as a copy that stopped halfway
    up::FileSyncWin again(bundled, empty, root);
    CHECK(up::FileSyncWin::readTextFile(installed / "library.js", out) && out == "let a = 1;\n", "a default library that was copied halfway is completed");
    size_t staging = 0;
    for (const auto& e : fs::recursive_directory_iterator(root, ec)) staging += e.path().extension() == L".tmp";
    CHECK(staging == 0, "installing leaves no staging folder");

    fs::remove_all(tmp, ec);
}

static void testMidiBlock() {
    up::MidiBlock block;
    std::string order;
    const auto push = [&](uint32_t offset, const uint8_t* bytes, uint32_t) { order += std::to_string(offset) + ":" + std::to_string(bytes[0]) + " "; };
    const uint8_t cc[3] = {176, 1, 2}, on[3] = {144, 60, 100}, off[3] = {128, 60, 0}, bend[3] = {224, 0, 64};
    block.add(300, cc, 3);
    block.add(0, bend, 3);
    block.add(300, on, 3);
    block.add(10, on, 3);
    block.add(10, off, 3);
    block.sort();
    block.take(300, 256, push);
    CHECK(order == "0:224 10:144 10:128 ", "MIDI comes out in time order, and in the order it came at the same time");
    order.clear();
    block.take(UINT32_MAX, 256, push);
    CHECK(order == "300:176 300:144 ", "what comes later waits for its part of the block");
    order.clear();
    block.take(UINT32_MAX, 256, push);
    CHECK(order.empty(), "each event is taken once");

    // More than the engine takes: a note and its end, in the middle of a controller's 256 points.
    block.clear();
    for (uint32_t i = 1; i <= 256; i++) {
        const uint8_t point[3] = {176, 1, uint8_t(i & 127)};
        block.add(i, point, 3);
    }
    const uint8_t pedal[3] = {176, 64, 127};
    block.add(1, pedal, 3);
    block.add(0, on, 3);
    block.add(300, off, 3);
    block.sort();
    int ons = 0, offs = 0, pedals = 0, points = 0, last = -1;
    bool inOrder = true;
    uint32_t before = 0;
    block.take(UINT32_MAX, 200, [&](uint32_t offset, const uint8_t* bytes, uint32_t) {
        inOrder = inOrder && offset >= before;
        before = offset;
        if (bytes[0] == 144) ons++;
        else if (bytes[0] == 128) offs++;
        else if (bytes[1] == 64) pedals++;
        else { points++; last = bytes[2]; }
    });
    CHECK(ons == 1 && offs == 1, "notes stay when there is more MIDI than the engine takes");
    CHECK(pedals == 1 && last == 0, "and so does each controller's last value");
    CHECK(ons + offs + pedals + points == 200 && inOrder, "the rest fills the room, in time order");

    block.clear();
    for (int i = 0; i < 300; i++) block.add(0, on, 3);
    for (int i = 0; i < 100; i++) block.add(1, off, 3);
    block.sort();
    ons = offs = 0;
    block.take(UINT32_MAX, 150, [&](uint32_t, const uint8_t* bytes, uint32_t) { (bytes[0] == 144 ? ons : offs)++; });
    CHECK(offs == 100 && ons == 50, "among notes, the ends of them stay");

    block.clear();
    for (int i = 0; i < 5000; i++) block.add(0, cc, 3);
    block.add(5, off, 3);
    block.sort();
    ons = offs = points = 0;
    block.take(UINT32_MAX, 10000, [&](uint32_t, const uint8_t* bytes, uint32_t) { (bytes[0] == 128 ? offs : points)++; });
    CHECK(offs == 1 && points == 2047, "a full block still has a place for a note, and nothing is written past the end");
}

// Answers one request with `reply`, then holds the connection open until the client leaves.
struct OneShotServer {
    SOCKET listener = INVALID_SOCKET;
    uint16_t port = 0;
    std::atomic<bool> over{false};
    std::thread thread;
    explicit OneShotServer(std::string reply, bool closes) {
        WSADATA wsa{};
        WSAStartup(MAKEWORD(2, 2), &wsa);
        listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        bind(listener, reinterpret_cast<sockaddr*>(&a), sizeof a);
        listen(listener, 1);
        int len = sizeof a;
        getsockname(listener, reinterpret_cast<sockaddr*>(&a), &len);
        port = ntohs(a.sin_port);
        u_long nonBlocking = 1, blocking = 0;
        ioctlsocket(listener, FIONBIO, &nonBlocking);
        thread = std::thread([this, reply = std::move(reply), closes, blocking]() mutable {
            // Waits for the client a little at a time, and closes the listener itself: closing it from another
            // thread while accept() uses it isn't allowed.
            SOCKET c = INVALID_SOCKET;
            while (c == INVALID_SOCKET && !over) {
                fd_set waiting;
                FD_ZERO(&waiting);
                FD_SET(listener, &waiting);
                timeval wait{0, 50 * 1000};
                if (select(0, &waiting, nullptr, nullptr, &wait) > 0) c = accept(listener, nullptr, nullptr);
            }
            closesocket(listener);
            if (c == INVALID_SOCKET) return;
            ioctlsocket(c, FIONBIO, &blocking);
            char buf[4096];
            std::string got;
            while (got.find("\r\n\r\nbody") == std::string::npos) {
                int n = received(c, buf, sizeof buf);
                if (n <= 0) break;
                got.append(buf, n);
            }
            if (!reply.empty()) send(c, reply.data(), static_cast<int>(reply.size()), 0);
            while (!closes && received(c, buf, sizeof buf) > 0) {}
            closesocket(c);
        });
    }
    ~OneShotServer() {
        over = true;  // ends the wait when the client never came
        thread.join();
    }
    // WinHTTP can keep a connection open for a while after its request was closed.
    int received(SOCKET c, char* buf, int size) {
        while (c != INVALID_SOCKET && !over) {
            fd_set waiting;
            FD_ZERO(&waiting);
            FD_SET(c, &waiting);
            timeval wait{0, 50 * 1000};
            const int ready = select(0, &waiting, nullptr, nullptr, &wait);
            if (ready != 0) return ready < 0 ? -1 : recv(c, buf, size, 0);
        }
        return -1;
    }
};

static void testHttpClient() {
    const std::string head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
    up::HttpCancelToken token;
    std::string got;
    const auto post = [&](uint16_t port) {
        got.clear();
        return up::winHttpPostSSE(L"127.0.0.1", L"/v1", {L"Content-Type: application/json"}, "body", token,
                                  [&](const std::string& d) { got += d + "|"; }, port, false);
    };
    {
        OneShotServer s(head + "event: x\ndata: {\"a\":1}\n\ndata: two\r\n\r\ndata: [DONE]\n\n", true);
        auto r = post(s.port);
        CHECK(r.ok && r.statusCode == 200 && got == "{\"a\":1}|two|", "reads a stream (" + r.transportError + ", " + got + ")");
    }
    {
        OneShotServer s("HTTP/1.1 400 Bad Request\r\nContent-Length: 5\r\n\r\nwrong", true);
        auto r = post(s.port);
        CHECK(!r.ok && r.statusCode == 400 && r.errorBody == "wrong", "keeps the body of an error");
    }
    {
        OneShotServer s("HTTP/1.1 201 Created\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: one\n\n", true);
        auto r = post(s.port);
        CHECK(r.ok && r.statusCode == 201 && got == "one|", "any 2xx answer is read as a stream (" + r.transportError + ")");
    }
    // Stop while nothing has arrived, and while a stream is open
    for (const std::string& reply : {std::string(), head + "data: first\n\n"}) {
        for (int i = 0; i < 25; i++) {
            OneShotServer s(reply, false);
            token.reset();
            std::thread stopper([&] {
                std::this_thread::sleep_for(std::chrono::milliseconds(i * 3));
                token.cancel();
            });
            const auto t0 = std::chrono::steady_clock::now();
            auto r = post(s.port);
            stopper.join();
            const double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
            if (r.ok || r.transportError != "cancelled" || secs > 2) {
                CHECK(false, "cancel ends the request at once (" + r.transportError + ", " + std::to_string(secs) + " s)");
                return;
            }
        }
    }
    CHECK(true, "cancel ends the request at once");
    const auto t0 = std::chrono::steady_clock::now();
    SOCKET quiet = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    bind(quiet, reinterpret_cast<sockaddr*>(&a), sizeof a);
    listen(quiet, 1);
    int len = sizeof a;
    getsockname(quiet, reinterpret_cast<sockaddr*>(&a), &len);
    auto r = post(ntohs(a.sin_port));
    const bool quick = std::chrono::steady_clock::now() - t0 < std::chrono::seconds(1);
    fd_set waiting;
    FD_ZERO(&waiting);
    FD_SET(quiet, &waiting);
    timeval wait{0, 200 * 1000};
    CHECK(r.transportError == "cancelled" && quick && select(0, &waiting, nullptr, nullptr, &wait) == 0, "a cancelled token starts nothing");
    closesocket(quiet);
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

// A DAW that crashed leaves its server-<pid>.json behind: the next server to start deletes those of processes
// that are gone, and nothing else.
static void testDeadPortFilesRemoved() {
    namespace fs = std::filesystem;
    const fs::path dir = fs::temp_directory_path() / ("up_portfiles_" + std::to_string(GetCurrentProcessId()));
    std::error_code ec;
    fs::remove_all(dir, ec);
    fs::create_directories(dir, ec);
    // A pid that was a process a moment ago and is no longer one, and one of another process that runs.
    STARTUPINFOW si{sizeof si};
    PROCESS_INFORMATION pi{}, live{};
    wchar_t cmd[] = L"cmd.exe /c exit 0";
    wchar_t waitCmd[] = L"cmd.exe /c pause";
    // Only a process seen to end counts as dead: one still running would rightly keep its file.
    const auto endedPid = [&]() -> DWORD {
        DWORD ended = 0;
        if (CreateProcessW(nullptr, cmd, nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
            if (WaitForSingleObject(pi.hProcess, 10000) == WAIT_OBJECT_0) ended = pi.dwProcessId;
            else TerminateProcess(pi.hProcess, 0);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        return ended;
    };
    const DWORD deadPid = endedPid();
    const DWORD deadFolderPid = endedPid();
    const bool liveStarted = CreateProcessW(nullptr, waitCmd, nullptr, nullptr, FALSE, CREATE_NO_WINDOW | CREATE_SUSPENDED,
                                            nullptr, nullptr, &si, &live) != 0;
    CHECK(deadPid != 0 && deadFolderPid != 0 && deadFolderPid != deadPid && liveStarted, "the test starts a process that ends and one that runs");
    if (deadPid == 0 || deadFolderPid == 0 || deadFolderPid == deadPid || !liveStarted) {
        if (liveStarted) {
            TerminateProcess(live.hProcess, 0);
            CloseHandle(live.hThread);
            CloseHandle(live.hProcess);
        }
        fs::remove_all(dir, ec);
        return;
    }
    const auto put = [&](const std::string& name) { std::ofstream(dir / name) << "{}"; };
    const std::string mine = "server-" + std::to_string(GetCurrentProcessId()) + ".json";
    const std::string dead = "server-" + std::to_string(deadPid) + ".json";
    const std::string other = "server-" + std::to_string(live.dwProcessId) + ".json";
    const std::string padded = "server-0" + std::to_string(deadPid) + ".json";
    put(mine);
    put(dead);
    put(other);
    put(padded);
    const std::string folder = "server-" + std::to_string(deadFolderPid) + ".json";  // a folder by that name
    fs::create_directories(dir / folder, ec);
    put("server-notapid.json");
    put("other.json");
    const int removed = up::ControlServer::removeDeadPortFiles(dir);
    CHECK(removed == 1 && !fs::exists(dir / dead), "a gone process's server file is deleted");
    CHECK(fs::exists(dir / mine) && fs::exists(dir / other), "a running process's server file stays");
    CHECK(fs::is_directory(dir / folder), "a folder with a server file's name stays");
    CHECK(fs::exists(dir / padded), "a name the plug-in never writes (a leading zero) stays");
    if (liveStarted) {
        TerminateProcess(live.hProcess, 0);
        CloseHandle(live.hThread);
        CloseHandle(live.hProcess);
    }
    CHECK(fs::exists(dir / "server-notapid.json") && fs::exists(dir / "other.json"), "files not named server-<pid>.json stay");
    fs::remove_all(dir, ec);
}

// A client that sends a request a byte at a time must not keep the DAW waiting when the plug-in goes.
static void testControlServerStops() {
    auto& srv = up::ControlServer::instance();
    up::ControlTarget target;
    target.id = "slow";
    target.getSummary = []() { return nlohmann::json::object(); };
    // Half a request, or INVALID_SOCKET when it couldn't be sent
    const auto halfRequest = [](uint16_t port) {
        SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        a.sin_port = htons(port);
        if (s != INVALID_SOCKET && (connect(s, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0 || send(s, "GET /", 5, 0) != 5)) {
            closesocket(s);
            s = INVALID_SOCKET;
        }
        return s;
    };
    for (int round = 0; round < 3; round++) {
        srv.registerTarget(target.id, target);
        const uint16_t port = srv.port();
        CHECK(port != 0, "the server starts again");
        SOCKET s = halfRequest(port);
        if (s == INVALID_SOCKET) {  // a server with no client would stop at once, and prove nothing
            CHECK(false, "the test's client sends half a request");
            srv.unregisterTarget(target.id);
            continue;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
        const auto t0 = std::chrono::steady_clock::now();
        srv.unregisterTarget(target.id);
        const double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        CHECK(srv.port() == 0 && secs < 1, "stops while a request is still arriving (" + std::to_string(secs) + " s)");
        closesocket(s);
    }

    // Left alone, such a client is let go after a while, and one without valid text doesn't end the server.
    target.getSummary = []() { return nlohmann::json{{"name", "caf\xE9"}}; };
    srv.registerTarget(target.id, target);
    SOCKET s = halfRequest(srv.port());
    DWORD patience = 15000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&patience), sizeof patience);
    char answer[256];
    const int n = s == INVALID_SOCKET ? -1 : recv(s, answer, sizeof answer, 0);
    CHECK(s != INVALID_SOCKET && (n >= 0 || WSAGetLastError() != WSAETIMEDOUT), "a client that stops halfway is let go");
    if (s != INVALID_SOCKET) closesocket(s);
    const std::string head = " HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string(srv.port()) + "\r\nAuthorization: Bearer " + srv.authToken() + "\r\n\r\n";
    rawLoopbackHttp(srv.port(), "GET /instances" + head);
    CHECK(rawLoopbackHttp(srv.port(), "GET /health" + head).find("200 OK") != std::string::npos, "the server lives on after text JSON can't hold");
    srv.unregisterTarget(target.id);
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

    up::HttpRequest postMentionsJson = postNoJson;
    postMentionsJson.contentType = "text/plain; note=application/json";
    CHECK(!up::ControlServer::validateSecurityHeaders(postMentionsJson, port, token, errCode, errMsg) && errCode == 415,
          "rejects a POST whose type only mentions application/json");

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

// A turn of the project loaded before says nothing in the chat of the one loaded now, except that the session
// is free again. No request is sent: the turn is stopped before it would send one.
static void testAISessionTurnEvents() {
    std::mutex mu;
    std::condition_variable cv;
    bool entered = false, release = false;
    std::vector<nlohmann::json> events;
    up::AISessionHost host;
    host.emitEvent = [&](const nlohmann::json& ev) {
        std::lock_guard<std::mutex> lk(mu);
        events.push_back(ev);
    };
    host.forgetReads = [&] {  // the turn's first step: it waits here until the test lets it go on
        std::unique_lock<std::mutex> lk(mu);
        entered = true;
        cv.notify_all();
        cv.wait(lk, [&] { return release; });
    };
    for (const bool restore : {true, false}) {
        up::AISession ai(host, "", "");
        {
            std::lock_guard<std::mutex> lk(mu);
            events.clear();
            entered = release = false;
        }
        ai.sendPrompt("hello");
        {
            std::unique_lock<std::mutex> lk(mu);
            cv.wait(lk, [&] { return entered; });
        }
        if (restore) ai.restoreState("");
        else ai.cancel();
        {
            std::lock_guard<std::mutex> lk(mu);
            release = true;
        }
        cv.notify_all();
        ai.stop();
        std::lock_guard<std::mutex> lk(mu);
        if (restore) {
            CHECK(events.size() == 1 && events[0].value("ev", "") == "state" && events[0].value("busy", true) == false,
                  "a turn whose chat was replaced only says that the session is free (" + nlohmann::json(events).dump() + ")");
        } else {
            const std::string last = events.empty() ? "" : events.back().value("ev", "");
            CHECK(last == "turnEnd" || last == "error", "a stopped turn of the chat that is shown still ends in it (" + last + ")");
        }
    }
}

// Effort is in every request, shown thinking or not
static void testAISessionEffort() {
    using up::AISession;
    const auto quiet = AISession::claudeRequestOptions("claude-sonnet-5-5", "low", false);
    CHECK(quiet.dump() == R"({"output_config":{"effort":"low"}})", "effort is sent without thinking (" + quiet.dump() + ")");
    const auto shown = AISession::claudeRequestOptions("claude-opus-5-5", "high", true);
    CHECK(shown.value("output_config", nlohmann::json()).value("effort", "") == "high" && shown.contains("thinking"),
          "effort and the thinking block together");
    const auto haiku = AISession::claudeRequestOptions("claude-haiku-5-5", "medium", true);
    CHECK(haiku.contains("output_config") && !haiku.contains("thinking"), "Haiku gets effort and no thinking block");
    CHECK(AISession::claudeRequestOptions("claude-sonnet-5-5", "low", false, false).empty(), "a refused output_config isn't sent again");
    up::HttpSSEResult refused;
    refused.statusCode = 400;
    refused.errorBody = R"({"type":"error","error":{"type":"invalid_request_error","message":"output_config: Extra inputs are not permitted"}})";
    CHECK(AISession::refusesEffort(refused), "a whole 400 about output_config refuses effort");
    up::HttpSSEResult stopped = refused;
    stopped.transportError = "cancelled";
    CHECK(!AISession::refusesEffort(stopped), "a 400 cut short by Stop doesn't count as a refusal");
    up::HttpSSEResult cut = refused;
    cut.transportError = "stream read failed (WinHTTP error 12030)";
    CHECK(!AISession::refusesEffort(cut), "nor does one the network cut short");
    up::HttpSSEResult other = refused;
    other.errorBody = R"({"error":{"message":"max_tokens: too large"}})";
    CHECK(!AISession::refusesEffort(other), "a 400 about something else isn't about effort");
    const auto gemQuiet = AISession::geminiThinkingConfig("low", false), gemShown = AISession::geminiThinkingConfig("high", true);
    CHECK(gemQuiet.dump() == R"({"thinkingBudget":2048})" && gemShown.value("thinkingBudget", 0) == 10240 &&
              gemShown.value("includeThoughts", false),
          "Gemini's budget follows effort, its thoughts only when shown (" + gemQuiet.dump() + ")");

    up::AISessionHost host;
    AISession ai(host, "", "");
    ai.setSettings("claude-opus-5-5", "xhigh", false);
    CHECK(ai.stateForPage().value("effort", "") == "xhigh", "extra high, which Classic offers, is kept");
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

    e.set("typed", "saved", "saved");
    e.noteRead(UnsavedEdits::Chat, "typed");
    e.clear();
    e.set("typed", "saved", "saved");
    CHECK(e.unreadBy(UnsavedEdits::Chat, "saved"), "what an agent read before a save doesn't count after it");
}

static void testMidiBlockFullOfNotes() {
    up::MidiBlock block;
    const uint8_t on[3] = {144, 60, 100}, off[3] = {128, 60, 0}, silentOn[3] = {144, 61, 0}, cc[3] = {176, 1, 2};
    int ons = 0, offs = 0, points = 0;
    const auto count = [&](uint32_t, const uint8_t* bytes, uint32_t) {
        if ((bytes[0] & 0xF0) == 0xB0) points++;
        else if ((bytes[0] & 0xF0) == 0x80 || bytes[2] == 0) offs++;
        else ons++;
    };
    for (int i = 0; i < 2048; i++) block.add(0, on, 3);
    block.add(5, off, 3);
    block.add(6, silentOn, 3);
    block.sort();
    block.take(UINT32_MAX, 10000, count);
    CHECK(ons == 2046 && offs == 2, "a block full of notes that start still has room for the ends of notes");

    block.clear();
    ons = offs = points = 0;
    for (int i = 0; i < 2047; i++) block.add(0, on, 3);
    block.add(1, cc, 3);
    block.add(5, off, 3);
    block.sort();
    block.take(UINT32_MAX, 10000, count);
    CHECK(ons == 2047 && offs == 1 && points == 0, "a controller point still goes before a note that starts");

    block.clear();
    ons = offs = points = 0;
    for (int i = 0; i < 2048; i++) block.add(0, off, 3);
    block.add(5, on, 3);
    const uint8_t lastOff[3] = {128, 72, 0};  // a pitch of its own: it must not take an earlier end's place
    block.add(6, lastOff, 3);
    block.sort();
    bool lastKept = false;
    block.take(UINT32_MAX, 10000, [&](uint32_t t, const uint8_t* bytes, uint32_t n) {
        if (bytes[1] == 72) lastKept = true;
        count(t, bytes, n);
    });
    CHECK(ons == 0 && offs == 2048 && !lastKept, "a block full of note ends takes nothing more");
}

static void testFileSyncLinks() {
    fs::path tmp = makeTempDir("up-filesync-links");
    fs::path bundled = tmp / "bundled", empty = tmp / "empty", root = tmp / "root";
    fs::create_directories(bundled);
    fs::create_directories(empty);
    up::FileSyncWin::writeTextFile(bundled / "library.js", "let a = 1;\n");
    up::FileSyncWin::writeTextFile(bundled / "name.txt", "Default\n");
    up::FileSyncWin::writeTextFile(empty / "library.js", "// empty\n");
    up::FileSyncWin sync(bundled, empty, root);
    const fs::path patches = root / "patches";
    std::error_code ec;

    // A removed file is unlinked by the poll that sees it: whatever is linked by the time the callback runs stays.
    CHECK(sync.createPatch("A.js", "// a\n") && sync.createPatch("B.js", "// b\n"), "two patches");
    sync.setLinkedPatch("A.js");
    std::string linkedThen = "not called", told;
    sync.onLinkedPatchChanged = [&](const std::string& text, bool removed) {
        if (!removed) return;
        linkedThen = sync.linkedPatch();
        told = text;
    };
    fs::remove(patches / "A.js", ec);
    sync.pollChanges(0);
    CHECK(linkedThen.empty() && told == "A.js", "a removed patch is unlinked before anyone is told, and named (" + linkedThen + ")");

    // An edit the poll reports is the link's text until another file is linked or the file is saved.
    std::string edit;
    bool currentThen = false;
    sync.onLinkedPatchChanged = [&](const std::string& text, bool removed) {
        if (removed) return;
        edit = text;
        currentThen = sync.linkedTextIs(text);
    };
    sync.setLinkedPatch("B.js");
    up::FileSyncWin::writeTextFile(patches / "B.js", "// b2\n");
    sync.pollChanges(0);
    CHECK(edit == "// b2\n" && currentThen, "an edit outside is the linked text when it's reported");
    CHECK(sync.writePatch("B.js", "// saved\n") && !sync.linkedTextIs(edit), "not once the file is saved");
    sync.setLinkedPatch("A2.js", std::string("// b2\n"));
    CHECK(sync.linkedTextIs("// b2\n") && !sync.linkedTextIs("// saved\n"), "nor once another file is linked");
    sync.setLinkedPatch("");
    CHECK(!sync.linkedTextIs(""), "nothing linked: no text is the link's");

    // Linked again as it was, the text it was read with stays the baseline: an edit made in between is reported.
    sync.setLinkedPatch("B.js");
    const auto was = sync.linkedPatchState();
    CHECK(was.name == "B.js" && was.known == std::optional<std::string>("// saved\n"), "the link and its text");
    CHECK(sync.setPatchAside("// saved\n") == "B.js" && sync.linkedPatch().empty(), "set aside");
    up::FileSyncWin::writeTextFile(patches / "B.js", "// edited meanwhile\n");
    edit.clear();
    sync.setLinkedPatch(was.name, was.known);
    sync.pollChanges(0);
    CHECK(edit == "// edited meanwhile\n", "an edit made while it was set aside is reported once it's linked again");

    // History: a patch, an example of the same name and the library keep their versions apart.
    const std::string id = sync.createLibraryNamed("Lab");
    sync.setLibraryRef(up::LibraryRef{id, ""});
    const std::string clash = "library-" + id + ".js";
    CHECK(sync.writePatch("examples/" + clash, "// example\n") && sync.createPatch(clash, "// patch\n"), "an example and a patch of one name");
    CHECK(!sync.snapshotPatch("examples/" + clash).empty() && !sync.snapshotPatch(clash).empty() && !sync.snapshotLibrary().empty(),
          "each is copied to history");
    std::string version;
    sync.setLinkedPatch(clash);
    auto versions = sync.versionsForFile("patch");
    CHECK(versions.size() == 1 && sync.readVersion("patch", versions[0], version) && version == "// patch\n",
          "a patch's versions are its own (" + std::to_string(versions.size()) + ")");
    sync.setLinkedPatch("examples/" + clash);
    versions = sync.versionsForFile("patch");
    CHECK(versions.size() == 1 && sync.readVersion("patch", versions[0], version) && version == "// example\n",
          "an example's versions are its own (" + std::to_string(versions.size()) + ")");
    versions = sync.versionsForFile("library");
    CHECK(versions.size() == 1 && sync.readVersion("library", versions[0], version) && version == sync.readLibrary(),
          "the library's versions are its own (" + std::to_string(versions.size()) + ")");
    sync.setLinkedPatch("");

    fs::remove_all(tmp, ec);
}

// A reported edit stays the link's only while nothing is linked or saved, even when the new link holds the same text.
static void testFileSyncReportedLink() {
    fs::path tmp = makeTempDir("up-filesync-reported");
    fs::path bundled = tmp / "bundled", empty = tmp / "empty", root = tmp / "root";
    fs::create_directories(bundled);
    fs::create_directories(empty);
    up::FileSyncWin::writeTextFile(bundled / "library.js", "let a = 1;\n");
    up::FileSyncWin::writeTextFile(bundled / "name.txt", "Default\n");
    up::FileSyncWin::writeTextFile(empty / "library.js", "// empty\n");
    up::FileSyncWin sync(bundled, empty, root);
    const fs::path patches = root / "patches";
    std::error_code ec;

    CHECK(sync.createPatch("A.js", "// a\n") && sync.createPatch("B.js", "// same\n"), "two patches");
    std::string told;
    bool currentThen = false;
    sync.onLinkedPatchChanged = [&](const std::string& text, bool removed) {
        if (removed) return;
        told = text;
        currentThen = sync.reportedLinkedTextIs(text);
    };
    sync.setLinkedPatch("A.js");
    up::FileSyncWin::writeTextFile(patches / "A.js", "// same\n");
    sync.pollChanges(0);
    CHECK(told == "// same\n" && currentThen, "an edit is the link's when it's reported");

    sync.setLinkedPatch("B.js");  // B's saved text is what A's edit said
    CHECK(sync.linkedTextIs(told) && !sync.reportedLinkedTextIs(told), "not once another file is linked, though its text is the same");

    sync.setLinkedPatch("A.js");
    up::FileSyncWin::writeTextFile(patches / "A.js", "// edited\n");
    sync.pollChanges(0);
    CHECK(told == "// edited\n" && currentThen, "an edit to the file linked again is reported and current");
    CHECK(sync.writePatch("A.js", "// edited\n"), "saved with the same text");
    CHECK(!sync.reportedLinkedTextIs(told), "not once the file is saved, though with the same text");
    sync.setLinkedPatch("");

    fs::remove_all(tmp, ec);
}

int main() {
    testWinUtils();
    testMediaCodec();
    testMediaLimits();
    testMidiBlock();
    testFileSyncSecurity();
    testFileSyncFailures();
    testUnsavedEdits();
    testHttpClient();
    testControlServerSecurity();
    testControlServerStops();
    testDeadPortFilesRemoved();
    testAISessionTurnEvents();
    testAISessionEffort();
    testMidiBlockFullOfNotes();
    testFileSyncLinks();
    testFileSyncReportedLink();

    std::cout << "up_win_tests: " << gPass << " passed, " << gFail << " failed\n";
    return gFail == 0 ? 0 : 1;
}
