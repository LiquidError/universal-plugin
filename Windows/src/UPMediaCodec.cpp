#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPMediaCodec.h"
#include "UPWinUtils.h"

#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <propvarutil.h>

#define DR_WAV_IMPLEMENTATION
#include "dr_wav.h"
#define DR_MP3_IMPLEMENTATION
#include "dr_mp3.h"
#define DR_FLAC_IMPLEMENTATION
#include "dr_flac.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <fstream>
#include <iterator>

namespace fs = std::filesystem;

namespace up {

static constexpr uint64_t kMaxMediaSamplesTotal = 64ULL * 1024 * 1024;
static constexpr const char* kTooLong = "the file is too long: at most about 11 minutes in stereo at 48 kHz";

// Decodes in pieces from `read(frames, interleaved)`, so a small file that unpacks to hours of sound is
// refused before it has filled the memory. `known` is the file's own frame count, or 0. False only when
// it's too long: a file that can't be read gives 0 frames.
template <class Read>
static bool readFrames(unsigned int channels, uint64_t known, Read read, MediaBuffer& out, std::string& err) {
    const unsigned int outChannels = std::min(channels, 8u);
    out.channels.assign(outChannels, {});
    out.frames = 0;
    if (channels == 0) return true;
    const uint64_t most = kMaxMediaSamplesTotal / outChannels;
    const uint64_t pieceFrames = std::max<uint64_t>(1, 65536 / channels);
    std::vector<float> piece(static_cast<size_t>(pieceFrames * channels));
    uint64_t total = 0;
    bool fits = known <= most;
    if (fits) for (auto& c : out.channels) c.reserve(static_cast<size_t>(known));
    while (fits) {
        const uint64_t got = read(pieceFrames, piece.data());
        if (got == 0) break;
        fits = total + got <= most;
        if (!fits) break;
        for (unsigned int c = 0; c < outChannels; c++) {
            for (uint64_t i = 0; i < got; i++) out.channels[c].push_back(piece[static_cast<size_t>(i * channels + c)]);
        }
        total += got;
    }
    if (!fits) {
        out.channels.clear();
        err = kTooLong;
        return false;
    }
    out.frames = static_cast<uint32_t>(total);
    return true;
}

static bool readFlac(const uint8_t* data, size_t size, MediaBuffer& out, std::string& err) {
    drflac* f = drflac_open_memory(data, size, nullptr);
    if (!f) return true;
    const bool fits = readFrames(f->channels, f->totalPCMFrameCount,
                                 [&](uint64_t n, float* to) { return drflac_read_pcm_frames_f32(f, n, to); }, out, err);
    if (f->sampleRate > 0) out.sampleRate = f->sampleRate;
    drflac_close(f);
    return fits;
}

static uint16_t readBE16(const uint8_t* p) {
    return static_cast<uint16_t>((uint16_t(p[0]) << 8) | uint16_t(p[1]));
}
static uint32_t readBE32(const uint8_t* p) {
    return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | uint32_t(p[3]);
}
static double readExtended80(const uint8_t* p) {
    int sign = (p[0] & 0x80) ? -1 : 1;
    int exp = ((int(p[0] & 0x7F) << 8) | int(p[1])) - 16383;
    uint64_t hi = (uint64_t(p[2]) << 24) | (uint64_t(p[3]) << 16) | (uint64_t(p[4]) << 8) | uint64_t(p[5]);
    uint64_t lo = (uint64_t(p[6]) << 24) | (uint64_t(p[7]) << 16) | (uint64_t(p[8]) << 8) | uint64_t(p[9]);
    uint64_t mant = (hi << 32) | lo;
    if (exp == -16383 && mant == 0) return 0.0;
    return sign * std::ldexp(static_cast<double>(mant), exp - 63);
}

static float decodeMuLawByte(uint8_t u) {
    u = static_cast<uint8_t>(~u);
    int sign = (u & 0x80) ? -1 : 1;
    int exp = (u >> 4) & 0x07;
    int mant = u & 0x0F;
    int t = ((mant << 3) + 0x84) << exp;
    return static_cast<float>(sign * (t - 0x84)) / 32768.0f;
}

static float decodeALawByte(uint8_t a) {
    a ^= 0x55;
    int sign = (a & 0x80) ? 1 : -1;  // A-law's sign bit is set for positive samples
    int seg = (a & 0x70) >> 4;
    int t = (a & 0x0F) << 4;
    if (seg == 0) t += 8;
    else if (seg == 1) t += 0x108;
    else t = (t + 0x108) << (seg - 1);
    return static_cast<float>(sign * t) / 32768.0f;
}

static bool decodeIma4Aifc(const uint8_t* ssndData, size_t ssndBytes,
                           uint16_t numChannels, double sampleRate,
                           MediaBuffer& out, std::string& err) {
    static const int kStepTable[89] = {
        7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,
        50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,
        337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,
        2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,
        15289,16818,18500,20350,22385,24623,27086,29794,32767
    };
    static const int kIndexTable[16] = { -1,-1,-1,-1, 2,4,6,8, -1,-1,-1,-1, 2,4,6,8 };

    if (numChannels == 0) { err = "invalid IMA4 channel count"; return false; }
    const size_t pktGroupBytes = size_t(numChannels) * 34;
    const size_t numGroups = ssndBytes / pktGroupBytes;
    if (numGroups == 0) { err = "empty IMA4 payload"; return false; }

    unsigned int outChannels = std::min<unsigned int>(numChannels, 8u);
    uint64_t totalFrames = uint64_t(numGroups) * 64ULL;
    if (totalFrames > kMaxMediaSamplesTotal / outChannels) {
        err = kTooLong;
        return false;
    }

    out.channels.assign(outChannels, std::vector<float>(static_cast<size_t>(totalFrames), 0.0f));
    for (size_t g = 0; g < numGroups; g++) {
        for (unsigned int ch = 0; ch < numChannels; ch++) {
            const uint8_t* p = ssndData + g * pktGroupBytes + size_t(ch) * 34;
            int16_t hdr = static_cast<int16_t>(readBE16(p));
            int pred = hdr & ~0x7F;
            int idx = std::clamp(hdr & 0x7F, 0, 88);
            for (int i = 0; i < 64; i++) {
                uint8_t byte = p[2 + (i >> 1)];
                int nib = (i & 1) ? ((byte >> 4) & 0x0F) : (byte & 0x0F);
                int step = kStepTable[idx];
                int diff = step >> 3;
                if (nib & 1) diff += step >> 2;
                if (nib & 2) diff += step >> 1;
                if (nib & 4) diff += step;
                if (nib & 8) pred -= diff;
                else pred += diff;
                pred = std::clamp(pred, -32768, 32767);
                idx = std::clamp(idx + kIndexTable[nib], 0, 88);
                if (ch < outChannels) {
                    out.channels[ch][g * 64 + i] = pred / 32768.0f;
                }
            }
        }
    }
    out.frames = static_cast<uint32_t>(totalFrames);
    out.sampleRate = (std::isfinite(sampleRate) && sampleRate >= 8000.0 && sampleRate <= 384000.0) ? sampleRate : 48000.0;
    return true;
}

static bool decodeAiffMemory(const std::vector<uint8_t>& raw, MediaBuffer& out, std::string& err) {
    if (raw.size() < 12 || std::memcmp(raw.data(), "FORM", 4) != 0) {
        err = "invalid AIFF header";
        return false;
    }
    bool isAifc = (std::memcmp(raw.data() + 8, "AIFC", 4) == 0);
    if (!isAifc && std::memcmp(raw.data() + 8, "AIFF", 4) != 0) {
        err = "not an AIFF/AIFC file";
        return false;
    }

    uint16_t numChannels = 0, sampleSize = 0;
    uint32_t numSampleFrames = 0;
    double sampleRate = 48000.0;
    bool littleEndianPcm = false;
    bool unsigned8 = false;
    bool isFloat = false;
    bool isMuLaw = false;
    bool isALaw = false;
    bool isIma4 = false;
    bool isFlac = false;
    bool isAbletonProtected = false;
    std::string unknownFourCC;
    bool hasComm = false;
    const uint8_t* ssndData = nullptr;
    size_t ssndBytes = 0;

    size_t pos = 12;
    while (pos + 8 <= raw.size()) {
        const uint8_t* hdr = raw.data() + pos;
        uint32_t chunkSize = readBE32(hdr + 4);
        size_t dataPos = pos + 8;
        if (dataPos > raw.size()) break;
        size_t availChunk = std::min<size_t>(chunkSize, raw.size() - dataPos);

        // Same rule as isAbletonProtectedAif: a top-level 'able' chunk or COMM 'able'.
        if (std::memcmp(hdr, "able", 4) == 0) {
            isAbletonProtected = true;
        } else if (std::memcmp(hdr, "COMM", 4) == 0 && availChunk >= 18) {
            const uint8_t* c = raw.data() + dataPos;
            numChannels = readBE16(c);
            numSampleFrames = readBE32(c + 2);
            sampleSize = readBE16(c + 6);
            sampleRate = readExtended80(c + 8);
            if (isAifc && availChunk >= 22) {
                const uint8_t* comp = c + 18;
                if (std::memcmp(comp, "sowt", 4) == 0) {
                    littleEndianPcm = true;
                } else if (std::memcmp(comp, "fl32", 4) == 0 || std::memcmp(comp, "FL32", 4) == 0) {
                    isFloat = true;
                    sampleSize = 32;
                } else if (std::memcmp(comp, "fl64", 4) == 0 || std::memcmp(comp, "FL64", 4) == 0) {
                    isFloat = true;
                    sampleSize = 64;
                } else if (std::memcmp(comp, "in24", 4) == 0) {
                    sampleSize = 24;
                } else if (std::memcmp(comp, "in32", 4) == 0) {
                    sampleSize = 32;
                } else if (std::memcmp(comp, "raw ", 4) == 0) {
                    unsigned8 = (sampleSize == 8);
                } else if (std::memcmp(comp, "ulaw", 4) == 0 || std::memcmp(comp, "ULAW", 4) == 0) {
                    isMuLaw = true;
                    sampleSize = 8;
                } else if (std::memcmp(comp, "alaw", 4) == 0 || std::memcmp(comp, "ALAW", 4) == 0) {
                    isALaw = true;
                    sampleSize = 8;
                } else if (std::memcmp(comp, "ima4", 4) == 0 || std::memcmp(comp, "IMA4", 4) == 0) {
                    isIma4 = true;
                } else if (std::memcmp(comp, "FLAC", 4) == 0 || std::memcmp(comp, "flac", 4) == 0 ||
                           std::memcmp(comp, "fLaC", 4) == 0 || std::memcmp(comp, "flc ", 4) == 0) {
                    isFlac = true;
                } else if (std::memcmp(comp, "able", 4) == 0) {
                    isAbletonProtected = true;
                } else if (std::memcmp(comp, "NONE", 4) != 0 &&
                           std::memcmp(comp, "twos", 4) != 0 &&
                           std::memcmp(comp, "lpcm", 4) != 0) {
                    unknownFourCC.assign(reinterpret_cast<const char*>(comp), 4);
                }
            }
            hasComm = true;
        } else if (std::memcmp(hdr, "SSND", 4) == 0 && availChunk >= 8) {
            uint32_t offset = readBE32(raw.data() + dataPos);
            if (8ULL + offset <= availChunk) {
                ssndData = raw.data() + dataPos + 8 + offset;
                ssndBytes = availChunk - 8 - offset;
            }
        }
        size_t advance = static_cast<size_t>(chunkSize) + (chunkSize & 1U);
        if (advance > raw.size() - dataPos) break;
        pos = dataPos + advance;
    }

    if (isAbletonProtected) {
        err = "Ableton Live Pack protected (.aif 'able') — Consolidate/Export as WAV in Ableton, or pick an unlocked Core Library / WAV sample";
        return false;
    }

    // Check for embedded FLAC stream inside SSND (even under non-standard AIFC tags)
    if (ssndData && ssndBytes >= 8 && (isFlac || !unknownFourCC.empty())) {
        size_t scanMax = std::min<size_t>(ssndBytes - 4, 64);
        for (size_t off = 0; off <= scanMax; off++) {
            if (std::memcmp(ssndData + off, "fLaC", 4) == 0) {
                out.sampleRate = sampleRate;
                if (!readFlac(ssndData + off, ssndBytes - off, out, err)) return false;
                if (out.frames > 0) return true;
                break;
            }
        }
    }
    if (isFlac) {  // never its compressed bytes as samples
        err = "the FLAC audio in this AIFC file could not be decoded";
        return false;
    }

    if (!unknownFourCC.empty()) {
        std::string printable;
        for (unsigned char ch : unknownFourCC) printable.push_back((ch >= 32 && ch < 127) ? char(ch) : '?');
        err = "Unsupported compressed AIFC codec '" + printable + "'";
        return false;
    }

    if (!hasComm || !ssndData || numChannels == 0 || numSampleFrames == 0) {
        err = "incomplete AIFF audio chunks";
        return false;
    }
    if (isIma4) {
        return decodeIma4Aifc(ssndData, ssndBytes, numChannels, sampleRate, out, err);
    }
    if (sampleSize != 8 && sampleSize != 16 && sampleSize != 24 && sampleSize != 32 && sampleSize != 64) {
        err = "unsupported AIFF bit depth";
        return false;
    }
    unsigned int outChannels = std::min<unsigned int>(numChannels, 8u);
    if ((uint64_t)numSampleFrames > kMaxMediaSamplesTotal / outChannels) {
        err = kTooLong;
        return false;
    }
    const size_t bytesPerSample = sampleSize / 8;
    const size_t frameStride = bytesPerSample * numChannels;
    uint32_t availFrames = static_cast<uint32_t>(std::min<uint64_t>(numSampleFrames, ssndBytes / frameStride));
    if (availFrames == 0) {
        err = "empty AIFF sample payload";
        return false;
    }

    out.channels.assign(outChannels, std::vector<float>(availFrames, 0.0f));
    for (uint32_t f = 0; f < availFrames; f++) {
        const uint8_t* framePtr = ssndData + size_t(f) * frameStride;
        for (unsigned int ch = 0; ch < outChannels; ch++) {
            const uint8_t* s = framePtr + size_t(ch) * bytesPerSample;
            float v = 0.0f;
            if (isMuLaw) {
                v = decodeMuLawByte(s[0]);
            } else if (isALaw) {
                v = decodeALawByte(s[0]);
            } else if (isFloat && sampleSize == 64) {
                uint64_t hi = readBE32(s);
                uint64_t lo = readBE32(s + 4);
                uint64_t u = littleEndianPcm
                    ? (uint64_t(s[0]) | (uint64_t(s[1]) << 8) | (uint64_t(s[2]) << 16) | (uint64_t(s[3]) << 24) |
                       (uint64_t(s[4]) << 32) | (uint64_t(s[5]) << 40) | (uint64_t(s[6]) << 48) | (uint64_t(s[7]) << 56))
                    : ((hi << 32) | lo);
                double dv = 0.0;
                std::memcpy(&dv, &u, sizeof(double));
                v = std::isfinite(dv) ? static_cast<float>(dv) : 0.0f;
            } else if (isFloat && sampleSize == 32) {
                uint32_t u = littleEndianPcm
                    ? (uint32_t(s[0]) | (uint32_t(s[1]) << 8) | (uint32_t(s[2]) << 16) | (uint32_t(s[3]) << 24))
                    : readBE32(s);
                std::memcpy(&v, &u, sizeof(float));
                if (!std::isfinite(v)) v = 0.0f;
            } else if (sampleSize == 8) {
                v = unsigned8 ? ((int(s[0]) - 128) / 128.0f) : (static_cast<int8_t>(s[0]) / 128.0f);
            } else if (sampleSize == 16) {
                int16_t iv = littleEndianPcm
                    ? static_cast<int16_t>(uint16_t(s[0]) | (uint16_t(s[1]) << 8))
                    : static_cast<int16_t>(readBE16(s));
                v = iv / 32768.0f;
            } else if (sampleSize == 24) {
                int32_t iv = littleEndianPcm
                    ? (int32_t(s[0]) | (int32_t(s[1]) << 8) | (int32_t(static_cast<int8_t>(s[2])) << 16))
                    : ((int32_t(static_cast<int8_t>(s[0])) << 16) | (int32_t(s[1]) << 8) | int32_t(s[2]));
                v = iv / 8388608.0f;
            } else if (sampleSize == 32) {
                int32_t iv = littleEndianPcm
                    ? static_cast<int32_t>(uint32_t(s[0]) | (uint32_t(s[1]) << 8) | (uint32_t(s[2]) << 16) | (uint32_t(s[3]) << 24))
                    : static_cast<int32_t>(readBE32(s));
                v = static_cast<float>(iv / 2147483648.0);
            }
            out.channels[ch][f] = v;
        }
    }
    out.frames = availFrames;
    out.sampleRate = (std::isfinite(sampleRate) && sampleRate >= 8000.0 && sampleRate <= 384000.0) ? sampleRate : 48000.0;
    return true;
}

static bool decodeViaMediaFoundation(const fs::path& p, MediaBuffer& out, std::string& err) {
    HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    bool didCoInit = SUCCEEDED(coHr);
    HRESULT mfHr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
    if (FAILED(mfHr)) {
        if (didCoInit) CoUninitialize();
        err = "Media Foundation unavailable";
        return false;
    }

    auto cleanup = [&](IMFSourceReader* r, IMFMediaType* req, IMFMediaType* actual) {
        if (actual) actual->Release();
        if (req) req->Release();
        if (r) r->Release();
        MFShutdown();
        if (didCoInit) CoUninitialize();
    };

    IMFSourceReader* reader = nullptr;
    if (FAILED(MFCreateSourceReaderFromURL(p.c_str(), nullptr, &reader)) || !reader) {
        cleanup(reader, nullptr, nullptr);
        err = "Media Foundation could not open file";
        return false;
    }

    reader->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    reader->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, TRUE);

    IMFMediaType* reqType = nullptr;
    if (FAILED(MFCreateMediaType(&reqType)) || !reqType) {
        cleanup(reader, reqType, nullptr);
        err = "Media Foundation type allocation failed";
        return false;
    }
    reqType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    reqType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float);
    if (FAILED(reader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, reqType))) {
        cleanup(reader, reqType, nullptr);
        err = "Media Foundation could not configure float PCM output";
        return false;
    }

    IMFMediaType* actualType = nullptr;
    if (FAILED(reader->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, &actualType)) || !actualType) {
        cleanup(reader, reqType, actualType);
        err = "Media Foundation could not inspect decoded format";
        return false;
    }

    UINT32 numCh = 0, sr = 0, bits = 0;
    actualType->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &numCh);
    actualType->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sr);
    actualType->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bits);
    if (numCh == 0 || bits != 32) {
        cleanup(reader, reqType, actualType);
        err = "Media Foundation unexpected PCM format";
        return false;
    }

    unsigned int outChannels = std::min<unsigned int>(numCh, 8u);
    std::vector<std::vector<float>> chans(outChannels);
    uint64_t totalFrames = 0;
    bool hitCap = false, failed = false;

    while (true) {
        DWORD flags = 0;
        IMFSample* sample = nullptr;
        HRESULT hr = reader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, nullptr, &flags, nullptr, &sample);
        failed = FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR);
        if (failed || (flags & MF_SOURCE_READERF_ENDOFSTREAM)) {
            if (sample) sample->Release();
            break;
        }
        if (!sample) continue;

        // A sample whose audio can't be reached is a damaged read, not one to leave out: the rest would be
        // a shorter sound that looks whole.
        IMFMediaBuffer* buf = nullptr;
        if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) {
            if (buf) buf->Release();
            sample->Release();
            failed = true;
            break;
        }
        BYTE* ptr = nullptr;
        DWORD len = 0;
        if (FAILED(buf->Lock(&ptr, nullptr, &len))) {
            buf->Release();
            sample->Release();
            failed = true;
            break;
        }
        if (ptr && len >= numCh * sizeof(float)) {
            size_t frames = len / (numCh * sizeof(float));
            const float* fptr = reinterpret_cast<const float*>(ptr);
            if ((totalFrames + frames) * outChannels > kMaxMediaSamplesTotal) {
                frames = 0;
                hitCap = true;
            }
            // No reserve(size + frames) per sample: it allocates exactly that, so every sample copied the
            // whole channel again. push_back grows geometrically.
            for (size_t f = 0; f < frames; f++) {
                const size_t base = f * numCh;
                for (unsigned int c = 0; c < outChannels; c++) {
                    float v = fptr[base + c];
                    chans[c].push_back(std::isfinite(v) ? v : 0.0f);
                }
            }
            totalFrames += frames;
        }
        buf->Unlock();  // locked whatever it held
        buf->Release();
        sample->Release();
        if (hitCap) break;
    }

    cleanup(reader, reqType, actualType);
    if (failed || hitCap) {
        err = failed ? "the file is damaged: it could not be read to its end" : kTooLong;
        return false;
    }
    if (totalFrames == 0) {
        err = "Media Foundation decoded 0 frames";
        return false;
    }
    out.channels = std::move(chans);
    out.frames = static_cast<uint32_t>(totalFrames);
    out.sampleRate = sr > 0 ? static_cast<double>(sr) : 48000.0;
    return true;
}

bool isAbletonProtectedAif(const fs::path& p) {
    std::string ext = pathToUtf8(p.extension());
    for (auto& c : ext) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
    if (ext != ".aif" && ext != ".aiff" && ext != ".aifc") return false;

    // Live Pack files put an opaque top-level 'able' chunk before COMM, so COMM can sit
    // hundreds of bytes in (372 in "Analog Wavetable 030.aif"); either one marks the file.
    uint8_t buf[4096]{};
    std::ifstream f(p, std::ios::binary);
    f.read(reinterpret_cast<char*>(buf), sizeof(buf));
    size_t got = static_cast<size_t>(f.gcount());
    if (got < 40 || std::memcmp(buf, "FORM", 4) != 0 || std::memcmp(buf + 8, "AIFC", 4) != 0) return false;

    size_t pos = 12;
    while (pos + 8 <= got) {
        const uint8_t* hdr = buf + pos;
        uint32_t sz = readBE32(hdr + 4);
        size_t dpos = pos + 8;
        if (std::memcmp(hdr, "able", 4) == 0) return true;
        // An 'able' chunk can come after an ordinary COMM, so the scan goes on.
        if (std::memcmp(hdr, "COMM", 4) == 0 && sz >= 22 && dpos + 22 <= got && std::memcmp(buf + dpos + 18, "able", 4) == 0) {
            return true;
        }
        size_t adv = static_cast<size_t>(sz) + (sz & 1U);
        if (adv > got - dpos) break;
        pos = dpos + adv;
    }
    return false;
}

bool decodeAudioFile(const fs::path& p, MediaBuffer& out, std::string& err) {
    std::error_code ec;
    if (!fs::exists(p, ec) || !fs::is_regular_file(p, ec)) {
        err = "file not found";
        return false;
    }
    auto fileSize = fs::file_size(p, ec);
    if (ec || fileSize == 0 || fileSize > kMaxMediaFileBytes) {
        err = "audio file is empty or larger than 256 MB";
        return false;
    }

    std::string ext = pathToUtf8(p.extension());
    for (auto& c : ext) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');

    // Sniff magic bytes so mislabeled containers still decode cleanly
    uint8_t magic[12]{};
    {
        std::ifstream mf(p, std::ios::binary);
        mf.read(reinterpret_cast<char*>(magic), sizeof(magic));
    }
    bool looksAiff = (std::memcmp(magic, "FORM", 4) == 0 &&
                      (std::memcmp(magic + 8, "AIFF", 4) == 0 || std::memcmp(magic + 8, "AIFC", 4) == 0));
    bool looksFlac = (std::memcmp(magic, "fLaC", 4) == 0);
    bool looksWav  = (std::memcmp(magic, "RIFF", 4) == 0 || std::memcmp(magic, "RF64", 4) == 0);

    std::string raw;  // read first: a file that stays open while it's decoded can't be replaced
    const auto readFile = [&] {
        if (readWholeFile(p, raw, kMaxMediaFileBytes)) return true;  // the limit again: it may have grown since
        err = "the file could not be read: another program may have it open, or it is larger than 256 MB";
        return false;
    };

    if (looksAiff || ext == ".aif" || ext == ".aiff" || ext == ".aifc") {
        if (!readFile()) return false;
        if (decodeAiffMemory(std::vector<uint8_t>(raw.begin(), raw.end()), out, err)) return true;
        std::string mfErr;
        if (decodeViaMediaFoundation(p, out, mfErr)) {
            err.clear();
            return true;
        }
        return false;
    }

    out = {};
    out.sampleRate = 48000.0;
    if (ext == ".mp3" && !looksWav && !looksFlac) {
        if (!readFile()) return false;
        drmp3 mp3{};
        if (drmp3_init_memory(&mp3, raw.data(), raw.size(), nullptr)) {
            if (mp3.sampleRate > 0) out.sampleRate = mp3.sampleRate;
            const bool fits = readFrames(mp3.channels, 0,
                                         [&](uint64_t n, float* to) { return drmp3_read_pcm_frames_f32(&mp3, n, to); }, out, err);
            drmp3_uninit(&mp3);
            if (!fits) return false;
        }
    } else if (looksFlac || ext == ".flac") {
        if (!readFile() || !readFlac(reinterpret_cast<const uint8_t*>(raw.data()), raw.size(), out, err)) return false;
    } else if (looksWav || ext == ".wav") {
        if (!readFile()) return false;
        drwav wav{};
        if (drwav_init_memory(&wav, raw.data(), raw.size(), nullptr)) {
            if (wav.sampleRate > 0) out.sampleRate = wav.sampleRate;
            const bool fits = readFrames(wav.channels, wav.totalPCMFrameCount,
                                         [&](uint64_t n, float* to) { return drwav_read_pcm_frames_f32(&wav, n, to); }, out, err);
            drwav_uninit(&wav);
            if (!fits) return false;
        }
    }
    if (out.frames > 0) return true;

    std::string mfErr;
    if (decodeViaMediaFoundation(p, out, mfErr)) {
        err.clear();
        return true;
    }
    // Windows can't read this kind, or the file itself is the problem (too long, damaged).
    err = mfErr.rfind("Media Foundation", 0) == 0 ? "could not decode audio file (supports WAV, AIFF, FLAC, MP3, M4A)" : mfErr;
    return false;
}

bool encodeFloatWavFile(const fs::path& p,
                        const std::vector<std::vector<float>>& channels,
                        uint32_t frames, double sampleRate, std::string& err) {
    if (channels.empty() || channels.size() > 8 || frames == 0) {
        err = "invalid channel count or empty audio buffer";
        return false;
    }
    if ((uint64_t)frames * channels.size() > kMaxMediaSamplesTotal) {
        err = "audio buffer exceeds 64M sample limit";
        return false;
    }

    // Written here, not with dr_wav: its header gets its sizes when the file closes, and that can fail
    // unseen. The frame count is known, so the header is final from the start, and every write and the
    // close report failure.
    const uint16_t numChannels = static_cast<uint16_t>(channels.size());
    const uint32_t blockAlign = numChannels * sizeof(float);
    // 0 or less is a rate that wasn't given. The header holds whole Hz, and their bytes per second in 32 bits.
    const double wanted = (sampleRate > 0 || std::isnan(sampleRate)) ? sampleRate : 48000.0;
    if (!(wanted >= 1.0 && std::round(wanted) <= double(UINT32_MAX / blockAlign))) {
        err = "invalid sample rate";
        return false;
    }
    const uint32_t rate = static_cast<uint32_t>(std::llround(wanted));

    // Taken before the staged file exists, so running out of memory here leaves nothing behind
    std::vector<float> inter;  // a piece at a time, not a second copy of all of it
    inter.reserve(size_t(std::min<uint32_t>(65536, frames)) * numChannels);

    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    const fs::path tmp = stagingPathFor(p);
    const uint32_t dataBytes = frames * blockAlign;  // at most 256 MB, see the limit above
    uint8_t header[44];
    const auto put16 = [&](size_t at, uint16_t v) { header[at] = uint8_t(v); header[at + 1] = uint8_t(v >> 8); };
    const auto put32 = [&](size_t at, uint32_t v) { put16(at, uint16_t(v)); put16(at + 2, uint16_t(v >> 16)); };
    std::memcpy(header, "RIFF", 4);
    put32(4, 36 + dataBytes);
    std::memcpy(header + 8, "WAVEfmt ", 8);
    put32(16, 16);
    put16(20, 3);  // IEEE float
    put16(22, numChannels);
    put32(24, rate);
    put32(28, rate * blockAlign);
    put16(32, static_cast<uint16_t>(blockAlign));
    put16(34, 32);
    std::memcpy(header + 36, "data", 4);
    put32(40, dataBytes);

    bool written = false;
    {
        std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
        if (!f) {
            err = "could not open temporary WAV file for writing";
            return false;
        }
        f.write(reinterpret_cast<const char*>(header), sizeof header);
        for (uint32_t start = 0; f && start < frames; start += 65536) {
            const uint32_t n = std::min<uint32_t>(65536, frames - start);
            inter.assign(size_t(n) * numChannels, 0.0f);  // within what was reserved: no allocation
            for (size_t c = 0; c < numChannels; c++) {
                const auto& ch = channels[c];
                for (uint32_t i = 0; i < n && start + i < ch.size(); i++) inter[size_t(i) * numChannels + c] = ch[start + i];
            }
            f.write(reinterpret_cast<const char*>(inter.data()), static_cast<std::streamsize>(inter.size() * sizeof(float)));
        }
        f.close();
        written = !f.fail();
    }
    const uint64_t size = fs::file_size(tmp, ec);
    if (!written || ec || size != sizeof header + uint64_t(dataBytes)) {
        fs::remove(tmp, ec);
        err = "short write while saving WAV file";
        return false;
    }
    if (!moveIntoPlace(tmp, p, true)) {
        fs::remove(tmp, ec);
        err = "could not atomically move WAV file into place";
        return false;
    }
    return true;
}

} // namespace up
