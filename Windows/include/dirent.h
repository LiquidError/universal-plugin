// Minimal Win32 dirent.h shim for Tools/uprender/main.c (UTF-8 safe).
#ifndef UP_WIN_DIRENT_H
#define UP_WIN_DIRENT_H

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <stdlib.h>
#include <string.h>

struct dirent {
    char d_name[MAX_PATH * 3];
};

typedef struct {
    HANDLE handle;
    WIN32_FIND_DATAW fdata;
    int first;
    struct dirent ent;
} DIR;

static inline DIR *opendir(const char *path) {
    if (!path) return NULL;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
    if (wlen <= 0) return NULL;
    wchar_t *wpat = (wchar_t *)malloc((size_t)(wlen + 4) * sizeof(wchar_t));
    if (!wpat) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, path, -1, wpat, wlen);
    size_t len = wcslen(wpat);
    if (len > 0 && wpat[len - 1] != L'\\' && wpat[len - 1] != L'/') {
        wpat[len++] = L'\\';
    }
    wpat[len++] = L'*';
    wpat[len] = L'\0';

    DIR *d = (DIR *)calloc(1, sizeof(DIR));
    if (!d) { free(wpat); return NULL; }
    d->handle = FindFirstFileW(wpat, &d->fdata);
    free(wpat);
    if (d->handle == INVALID_HANDLE_VALUE) {
        free(d);
        return NULL;
    }
    d->first = 1;
    return d;
}

static inline struct dirent *readdir(DIR *d) {
    if (!d || d->handle == INVALID_HANDLE_VALUE) return NULL;
    if (d->first) {
        d->first = 0;
    } else if (!FindNextFileW(d->handle, &d->fdata)) {
        return NULL;
    }
    WideCharToMultiByte(CP_UTF8, 0, d->fdata.cFileName, -1, d->ent.d_name, (int)sizeof(d->ent.d_name), NULL, NULL);
    return &d->ent;
}

static inline int closedir(DIR *d) {
    if (!d) return -1;
    if (d->handle != INVALID_HANDLE_VALUE) FindClose(d->handle);
    free(d);
    return 0;
}

#endif /* UP_WIN_DIRENT_H */
