#include <jni.h>
#include <node.h>
#include <cstdlib>
#include <string>
#include <vector>

extern "C" JNIEXPORT jint JNICALL
Java_com_weread_reader_MainActivity_startNode(JNIEnv* env, jclass, jstring home, jobjectArray args) {
    const char* homeChars = env->GetStringUTFChars(home, nullptr);
    setenv("HOME", homeChars, 1);
    env->ReleaseStringUTFChars(home, homeChars);
    const jsize count = env->GetArrayLength(args);
    std::vector<std::string> values;
    for (jsize i = 0; i < count; ++i) {
        auto str = static_cast<jstring>(env->GetObjectArrayElement(args, i));
        const char* chars = env->GetStringUTFChars(str, nullptr);
        values.emplace_back(chars);
        env->ReleaseStringUTFChars(str, chars);
        env->DeleteLocalRef(str);
    }
    // libuv may expect a contiguous argv buffer.
    size_t size = 0;
    for (const auto& value : values) size += value.size() + 1;
    std::vector<char> buffer(size);
    std::vector<char*> argv;
    size_t offset = 0;
    for (const auto& value : values) {
        argv.push_back(buffer.data() + offset);
        for (char c : value) buffer[offset++] = c;
        buffer[offset++] = '\0';
    }
    argv.push_back(nullptr);
    return node::Start(count, argv.data());
}
