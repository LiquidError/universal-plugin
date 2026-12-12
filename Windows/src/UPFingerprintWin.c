// Windows implementation of Extension/Sources/UPFingerprint.h using BCrypt SHA-256.
// Produces byte-for-byte identical SHA-256 hashes to macOS UPFingerprint.c and tests/js/fingerprint.js.

#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPFingerprint.h"

#include <windows.h>
#include <bcrypt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#pragma comment(lib, "bcrypt.lib")

#define UP_FP_MAX_DEPTH 32
#define UP_FP_MAX_FILES 16384
#define UP_FP_MAX_FILE_BYTES (64LL * 1024 * 1024)

typedef struct { char **paths; size_t n, cap; } PathList;

static int push_path(PathList *l, const char *p) {
    if (l->n >= UP_FP_MAX_FILES) return -1;
    if (l->n == l->cap) {
        size_t cap = l->cap ? l->cap * 2 : 64;
        char **np = (char **)realloc(l->paths, cap * sizeof *np);
        if (!np) return -1;
        l->paths = np;
        l->cap = cap;
    }
    char *copy = _strdup(p);
    if (!copy) return -1;
    l->paths[l->n++] = copy;
    return 0;
}

static wchar_t *utf8_to_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static int walk(const char *root, const char *rel, int depth, PathList *out) {
    if (depth > UP_FP_MAX_DEPTH) return -1;
    size_t patLen = strlen(root) + strlen(rel) + 8;
    char *pat = (char *)malloc(patLen);
    if (!pat) return -1;
    snprintf(pat, patLen, "%s%s%s/*", root, rel[0] ? "/" : "", rel);
    wchar_t *wpat = utf8_to_wide(pat);
    free(pat);
    if (!wpat) return -1;

    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(wpat, &fd);
    free(wpat);
    if (h == INVALID_HANDLE_VALUE) {
        return GetLastError() == ERROR_FILE_NOT_FOUND ? 0 : -1;
    }

    int rc = 0;
    do {
        char name[1024];
        if (WideCharToMultiByte(CP_UTF8, 0, fd.cFileName, -1, name, (int)sizeof name, NULL, NULL) <= 0) {
            rc = -1;
            break;
        }
        if (name[0] == '.') continue; // ., .., and hidden dotfiles
        if (!rel[0] && (!strcmp(name, "name.txt") || !strcmp(name, "origin.txt"))) continue;
        // Skip symlinks and junctions (matches lstat S_ISDIR / S_ISREG). Files in a OneDrive folder are
        // reparse points too, and count.
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) && IsReparseTagNameSurrogate(fd.dwReserved0)) continue;

        size_t rpLen = strlen(rel) + strlen(name) + 4;
        char *relPath = (char *)malloc(rpLen);
        if (!relPath) { rc = -1; break; }
        snprintf(relPath, rpLen, "%s%s%s", rel, rel[0] ? "/" : "", name);

        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            rc = walk(root, relPath, depth + 1, out);
        } else {
            rc = push_path(out, relPath);
        }
        free(relPath);
    } while (rc == 0 && FindNextFileW(h, &fd));

    FindClose(h);
    return rc;
}

static int cmp_paths(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

static int is_text(const char *path) {
    const char *dot = strrchr(path, '.');
    return dot && (!strcmp(dot, ".js") || !strcmp(dot, ".md") || !strcmp(dot, ".txt"));
}

static size_t normalize_newlines(unsigned char *b, size_t n) {
    size_t w = 0;
    for (size_t r = 0; r < n; r++) {
        if (b[r] == '\r') {
            b[w++] = '\n';
            if (r + 1 < n && b[r + 1] == '\n') r++;
        } else {
            b[w++] = b[r];
        }
    }
    return w;
}

int UPFingerprintFolder(const char *dir, char hex[65]) {
    if (!dir || !hex) return -1;

    wchar_t *wdir = utf8_to_wide(dir);
    if (!wdir) return -1;
    DWORD attr = GetFileAttributesW(wdir);
    free(wdir);
    if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) return -1;

    PathList l = {0};
    int rc = walk(dir, "", 0, &l);
    if (rc == 0 && l.n > 1) qsort(l.paths, l.n, sizeof *l.paths, cmp_paths);

    BCRYPT_ALG_HANDLE hAlg = NULL;
    BCRYPT_HASH_HANDLE hHash = NULL;
    DWORD objLen = 0, cbData = 0;
    PBYTE hashObj = NULL;

    if (rc == 0) {
        if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0 ||
            BCryptGetProperty(hAlg, BCRYPT_OBJECT_LENGTH, (PBYTE)&objLen, sizeof objLen, &cbData, 0) != 0) {
            rc = -1;
        } else {
            hashObj = (PBYTE)malloc(objLen);
            if (!hashObj || BCryptCreateHash(hAlg, &hHash, hashObj, objLen, NULL, 0, 0) != 0) {
                rc = -1;
            }
        }
    }

    for (size_t i = 0; rc == 0 && i < l.n; i++) {
        size_t fullLen = strlen(dir) + strlen(l.paths[i]) + 4;
        char *full = (char *)malloc(fullLen);
        if (!full) { rc = -1; break; }
        snprintf(full, fullLen, "%s/%s", dir, l.paths[i]);
        wchar_t *wfull = utf8_to_wide(full);
        free(full);
        if (!wfull) { rc = -1; break; }

        FILE *f = _wfopen(wfull, L"rb");
        free(wfull);
        if (!f) { rc = -1; break; }

        if (_fseeki64(f, 0, SEEK_END) != 0) { fclose(f); rc = -1; break; }
        int64_t len = _ftelli64(f);
        if (len < 0 || len > UP_FP_MAX_FILE_BYTES || _fseeki64(f, 0, SEEK_SET) != 0) {
            fclose(f);
            rc = -1;
            break;
        }

        unsigned char *buf = (unsigned char *)malloc(len > 0 ? (size_t)len : 1);
        size_t got = (buf && len > 0) ? fread(buf, 1, (size_t)len, f) : 0;
        int ferr = ferror(f);
        fclose(f);
        if (!buf || ferr || got != (size_t)len) {
            free(buf);
            rc = -1;
            break;
        }

        size_t n = is_text(l.paths[i]) ? normalize_newlines(buf, got) : got;
        char lenText[32];
        int lenLen = snprintf(lenText, sizeof lenText, "%zu", n);
        unsigned char nul = 0;

        if (BCryptHashData(hHash, (PUCHAR)l.paths[i], (ULONG)strlen(l.paths[i]), 0) != 0 ||
            BCryptHashData(hHash, &nul, 1, 0) != 0 ||
            BCryptHashData(hHash, (PUCHAR)lenText, (ULONG)lenLen, 0) != 0 ||
            BCryptHashData(hHash, &nul, 1, 0) != 0 ||
            (n && BCryptHashData(hHash, buf, (ULONG)n, 0) != 0)) {
            rc = -1;
        }
        free(buf);
    }

    for (size_t i = 0; i < l.n; i++) free(l.paths[i]);
    free(l.paths);

    unsigned char digest[32];
    if (rc == 0) {
        if (BCryptFinishHash(hHash, digest, sizeof digest, 0) != 0) rc = -1;
    }

    if (hHash) BCryptDestroyHash(hHash);
    if (hAlg) BCryptCloseAlgorithmProvider(hAlg, 0);
    free(hashObj);

    if (rc != 0) return -1;
    for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", digest[i]);
    hex[64] = '\0';
    return 0;
}
