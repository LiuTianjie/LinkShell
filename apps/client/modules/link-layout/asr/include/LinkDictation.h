#pragma once
#include <stdint.h>
#include <stddef.h>

// action: 0 validate, 1 verify and install, 2 delete. Returns 1 success,
// 0 absent or invalid, -1 I/O error. Only accepts manifest entries.
int32_t ls_dictation_asset(const char *root, const char *cache, const char *name, int32_t action);

// One owner, serial calls. PCM never crosses the React Native bridge.
// language: zh, zh-Hant, en, ja or auto:<fallback>,<other>[,...].
// Only installed candidates participate. Hotwords are newline separated.
// push: -1 error, 0 no change, 1 new UTF-8 snapshot. finish drains and joins
// the worker. Text lives until the next push, finish or free.
typedef struct LsDictation LsDictation;
LsDictation *ls_dictation_new(const char *directory, const char *language, const char *hotwords);
int32_t ls_dictation_push(LsDictation *, const float *pcm, size_t samples, uint32_t rate);
int32_t ls_dictation_finish(LsDictation *);
const char *ls_dictation_text(const LsDictation *);
void ls_dictation_free(LsDictation *);
