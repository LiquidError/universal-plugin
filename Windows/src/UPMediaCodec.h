#pragma once

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace up {

struct MediaBuffer {
    std::vector<std::vector<float>> channels;
    uint32_t frames = 0;
    double sampleRate = 48000.0;
};

// Decodes WAV, AIFF/AIFC, MP3, FLAC, or Media Foundation formats into up to 8 float channels.
bool decodeAudioFile(const std::filesystem::path& path, MediaBuffer& out, std::string& err);

// Fast header sniff: returns true if the file is an Ableton Live DRM-protected AIFC ('able') pack sample.
bool isAbletonProtectedAif(const std::filesystem::path& path);

// Writes a 32-bit IEEE float WAV file atomically via temp file + MoveFileExW.
bool encodeFloatWavFile(const std::filesystem::path& path,
                        const std::vector<std::vector<float>>& channels,
                        uint32_t frames, double sampleRate, std::string& err);

} // namespace up
