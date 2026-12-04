// UPFingerprint — see the header.

#include "UPFingerprint.h"

#include <CommonCrypto/CommonDigest.h>
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

typedef struct { char **paths; size_t n, cap; } PathList;

static int push_path(PathList *l, const char *p) {
    if (l->n == l->cap) {
        size_t cap = l->cap ? l->cap * 2 : 64;
        char **np = realloc(l->paths, cap * sizeof *np);
        if (!np) return -1;
        l->paths = np; l->cap = cap;
    }
    if (!(l->paths[l->n] = strdup(p))) return -1;
    l->n++;
    return 0;
}

// Collects the relative paths of regular files under root/rel.
static int walk(const char *root, const char *rel, PathList *out) {
    char dirPath[4096];
    snprintf(dirPath, sizeof dirPath, "%s%s%s", root, rel[0] ? "/" : "", rel);
    DIR *d = opendir(dirPath);
    if (!d) return -1;
    struct dirent *e;
    int rc = 0;
    while (rc == 0 && (e = readdir(d))) {
        if (e->d_name[0] == '.') continue;                       // ., .., and hidden files
        char relPath[4096], full[4096];
        snprintf(relPath, sizeof relPath, "%s%s%s", rel, rel[0] ? "/" : "", e->d_name);
        if (!rel[0] && (!strcmp(e->d_name, "name.txt") || !strcmp(e->d_name, "origin.txt"))) continue;
        snprintf(full, sizeof full, "%s/%s", root, relPath);
        struct stat st;
        if (lstat(full, &st) != 0) { rc = -1; break; }
        if (S_ISDIR(st.st_mode)) rc = walk(root, relPath, out);
        else if (S_ISREG(st.st_mode)) rc = push_path(out, relPath);
    }
    closedir(d);
    return rc;
}

static int cmp_paths(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

static int is_text(const char *path) {
    const char *dot = strrchr(path, '.');
    return dot && (!strcmp(dot, ".js") || !strcmp(dot, ".md") || !strcmp(dot, ".txt"));
}

// CRLF and lone CR → LF, in place; returns the new length.
static size_t normalize_newlines(unsigned char *b, size_t n) {
    size_t w = 0;
    for (size_t r = 0; r < n; r++) {
        if (b[r] == '\r') { b[w++] = '\n'; if (r + 1 < n && b[r + 1] == '\n') r++; }
        else b[w++] = b[r];
    }
    return w;
}

int UPFingerprintFolder(const char *dir, char hex[65]) {
    PathList l = {0};
    int rc = walk(dir, "", &l);
    if (rc == 0) qsort(l.paths, l.n, sizeof *l.paths, cmp_paths);

    CC_SHA256_CTX ctx;
    CC_SHA256_Init(&ctx);
    for (size_t i = 0; rc == 0 && i < l.n; i++) {
        char full[4096];
        snprintf(full, sizeof full, "%s/%s", dir, l.paths[i]);
        FILE *f = fopen(full, "rb");
        if (!f) { rc = -1; break; }
        fseek(f, 0, SEEK_END);
        long len = ftell(f);
        fseek(f, 0, SEEK_SET);
        unsigned char *buf = malloc(len > 0 ? (size_t)len : 1);
        size_t got = buf && len > 0 ? fread(buf, 1, (size_t)len, f) : 0;
        fclose(f);
        if (!buf || (long)got != (len > 0 ? len : 0)) { free(buf); rc = -1; break; }
        size_t n = is_text(l.paths[i]) ? normalize_newlines(buf, got) : got;
        char lenText[32];
        int lenLen = snprintf(lenText, sizeof lenText, "%zu", n);
        CC_SHA256_Update(&ctx, l.paths[i], (CC_LONG)strlen(l.paths[i]));
        CC_SHA256_Update(&ctx, "", 1);
        CC_SHA256_Update(&ctx, lenText, (CC_LONG)lenLen);
        CC_SHA256_Update(&ctx, "", 1);
        if (n) CC_SHA256_Update(&ctx, buf, (CC_LONG)n);
        free(buf);
    }
    for (size_t i = 0; i < l.n; i++) free(l.paths[i]);
    free(l.paths);
    if (rc != 0) return -1;

    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256_Final(digest, &ctx);
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) snprintf(hex + 2 * i, 3, "%02x", digest[i]);
    return 0;
}
