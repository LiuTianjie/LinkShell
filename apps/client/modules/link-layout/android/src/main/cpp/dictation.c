#include <jni.h>
#include <string.h>
#include "LinkDictation.h"

#define JNI(name) Java_expo_modules_linklayout_DictationNative_##name
#define HANDLE ((LsDictation *)(intptr_t)handle)

JNIEXPORT jint JNICALL JNI(asset)(JNIEnv *env, jobject self, jstring root, jstring cache, jstring file, jint action) {
    const char *base = (*env)->GetStringUTFChars(env, root, NULL);
    if (!base) return -1;
    const char *temp = (*env)->GetStringUTFChars(env, cache, NULL);
    const char *name = temp ? (*env)->GetStringUTFChars(env, file, NULL) : NULL;
    jint result = name ? ls_dictation_asset(base, temp, name, action) : -1;
    if (name) (*env)->ReleaseStringUTFChars(env, file, name);
    if (temp) (*env)->ReleaseStringUTFChars(env, cache, temp);
    (*env)->ReleaseStringUTFChars(env, root, base);
    return result;
}

// Use standard UTF-8, not JNI modified UTF-8 (non-BMP words in project names).
JNIEXPORT jlong JNICALL JNI(open)(JNIEnv *env, jobject self, jstring dir, jstring lang, jbyteArray words) {
    const char *root = (*env)->GetStringUTFChars(env, dir, NULL);
    if (!root) return 0;
    const char *language = (*env)->GetStringUTFChars(env, lang, NULL);
    LsDictation *session = NULL;
    if (language) {
        jsize size = (*env)->GetArrayLength(env, words);
        if (size < 8192) {
            char hints[8192];
            (*env)->GetByteArrayRegion(env, words, 0, size, (jbyte *)hints);
            hints[size] = 0;
            session = ls_dictation_new(root, language, hints);
        }
        (*env)->ReleaseStringUTFChars(env, lang, language);
    }
    (*env)->ReleaseStringUTFChars(env, dir, root);
    return (jlong)(intptr_t)session;
}

JNIEXPORT jint JNICALL JNI(push)(JNIEnv *env, jobject self, jlong handle, jfloatArray samples, jint count, jint rate) {
    float block[1920];
    if (count < 1 || count > 1920 || count > (*env)->GetArrayLength(env, samples)) return -1;
    (*env)->GetFloatArrayRegion(env, samples, 0, count, block);
    return ls_dictation_push(HANDLE, block, count, rate);
}

JNIEXPORT jbyteArray JNICALL JNI(text)(JNIEnv *env, jobject self, jlong handle) {
    const char *s = ls_dictation_text(HANDLE);
    jsize n = (jsize)strlen(s);
    jbyteArray data = (*env)->NewByteArray(env, n);
    if (data) (*env)->SetByteArrayRegion(env, data, 0, n, (const jbyte *)s);
    return data;
}

JNIEXPORT jint JNICALL JNI(finish)(JNIEnv *env, jobject self, jlong handle) {
    return ls_dictation_finish(HANDLE);
}

JNIEXPORT void JNICALL JNI(close)(JNIEnv *env, jobject self, jlong handle) {
    ls_dictation_free(HANDLE);
}
