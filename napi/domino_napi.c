#define NAPI_VERSION 6
#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <node_api.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#endif
#if !defined(DOMINO_USE_CDYLIB)
#include "domino_ffi.h"
#endif

typedef struct {
    char *data;
    size_t len;
    void *(*alloc)(size_t);
} DominoFfiBuf;

#if defined(DOMINO_USE_CDYLIB)
typedef int32_t (*fn_blood_thread_enter)(void);
typedef int32_t (*fn_blood_last_trap_code)(void);
typedef const char *(*fn_blood_last_trap_msg)(void);
typedef int32_t (*fn_domino_discover_projects_json)(const uint8_t *, size_t, uint64_t);
typedef int32_t (*fn_domino_find_affected_json)(const uint8_t *, size_t, uint64_t);

static fn_blood_thread_enter p_blood_thread_enter = NULL;
static fn_blood_last_trap_code p_blood_last_trap_code = NULL;
static fn_blood_last_trap_msg p_blood_last_trap_msg = NULL;
static fn_domino_discover_projects_json p_domino_discover_projects_json = NULL;
static fn_domino_find_affected_json p_domino_find_affected_json = NULL;
static bool g_cdylib_loaded = false;

static bool load_cdylib_locked(napi_env env) {
    if (g_cdylib_loaded) {
        return true;
    }
#if defined(_WIN32)
    HMODULE self = NULL;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            (LPCWSTR)&load_cdylib_locked,
            &self)) {
        napi_throw_error(env, NULL, "Failed to locate domino native addon directory");
        return false;
    }
    wchar_t path[4096];
    DWORD n = GetModuleFileNameW(self, path, (DWORD)(sizeof(path) / sizeof(path[0])));
    if (n == 0 || n >= (DWORD)(sizeof(path) / sizeof(path[0]))) {
        napi_throw_error(env, NULL, "Failed to resolve domino native addon path");
        return false;
    }
    wchar_t *slash = wcsrchr(path, L'\\');
    wchar_t *fslash = wcsrchr(path, L'/');
    if (fslash && (!slash || fslash > slash)) {
        slash = fslash;
    }
    const wchar_t *dll_name = L"domino_core.dll";
    if (slash) {
        slash[1] = L'\0';
    } else {
        path[0] = L'\0';
    }
    if (wcslen(path) + wcslen(dll_name) + 1 >= (sizeof(path) / sizeof(path[0]))) {
        napi_throw_error(env, NULL, "domino_core.dll path too long");
        return false;
    }
    wcscat(path, dll_name);
    HMODULE lib = LoadLibraryW(path);
    if (!lib) {
        char msg[256];
        snprintf(msg, sizeof(msg), "Failed to load domino_core.dll (Win32 error %lu)", (unsigned long)GetLastError());
        napi_throw_error(env, NULL, msg);
        return false;
    }
    p_blood_thread_enter = (fn_blood_thread_enter)GetProcAddress(lib, "blood_thread_enter");
    p_blood_last_trap_code = (fn_blood_last_trap_code)GetProcAddress(lib, "blood_last_trap_code");
    p_blood_last_trap_msg = (fn_blood_last_trap_msg)GetProcAddress(lib, "blood_last_trap_msg");
    p_domino_discover_projects_json = (fn_domino_discover_projects_json)GetProcAddress(lib, "domino_discover_projects_json");
    p_domino_find_affected_json = (fn_domino_find_affected_json)GetProcAddress(lib, "domino_find_affected_json");
#else
    Dl_info info;
    if (!dladdr((void *)&load_cdylib_locked, &info) || !info.dli_fname) {
        napi_throw_error(env, NULL, "Failed to locate domino native addon directory");
        return false;
    }
    const char *last_slash = strrchr(info.dli_fname, '/');
    size_t dir_len = last_slash ? (size_t)(last_slash - info.dli_fname + 1) : 0;
#if defined(__APPLE__)
    const char *lib_name = "libdomino_core.dylib";
#else
    const char *lib_name = "libdomino_core.so";
#endif
    size_t lib_len = strlen(lib_name);
    char *full_path = (char *)malloc(dir_len + lib_len + 1);
    if (!full_path) {
        napi_throw_error(env, NULL, "Out of memory");
        return false;
    }
    if (dir_len > 0) {
        memcpy(full_path, info.dli_fname, dir_len);
    }
    memcpy(full_path + dir_len, lib_name, lib_len + 1);
    void *lib = dlopen(full_path, RTLD_NOW | RTLD_LOCAL);
    free(full_path);
    if (!lib) {
        const char *err = dlerror();
        napi_throw_error(env, NULL, err ? err : "Failed to load libdomino_core");
        return false;
    }
    p_blood_thread_enter = (fn_blood_thread_enter)dlsym(lib, "blood_thread_enter");
    p_blood_last_trap_code = (fn_blood_last_trap_code)dlsym(lib, "blood_last_trap_code");
    p_blood_last_trap_msg = (fn_blood_last_trap_msg)dlsym(lib, "blood_last_trap_msg");
    p_domino_discover_projects_json = (fn_domino_discover_projects_json)dlsym(lib, "domino_discover_projects_json");
    p_domino_find_affected_json = (fn_domino_find_affected_json)dlsym(lib, "domino_find_affected_json");
#endif
    if (!p_blood_thread_enter || !p_blood_last_trap_code || !p_blood_last_trap_msg ||
        !p_domino_discover_projects_json || !p_domino_find_affected_json) {
        napi_throw_error(env, NULL, "Missing required symbol in domino_core library");
        return false;
    }
    g_cdylib_loaded = true;
    return true;
}

// Workers share these statics, so two first calls may arrive at once.
#if defined(_WIN32)
static SRWLOCK g_cdylib_lock = SRWLOCK_INIT;
#else
static pthread_mutex_t g_cdylib_lock = PTHREAD_MUTEX_INITIALIZER;
#endif

static bool ensure_cdylib_loaded(napi_env env) {
#if defined(_WIN32)
    AcquireSRWLockExclusive(&g_cdylib_lock);
    bool loaded = load_cdylib_locked(env);
    ReleaseSRWLockExclusive(&g_cdylib_lock);
#else
    pthread_mutex_lock(&g_cdylib_lock);
    bool loaded = load_cdylib_locked(env);
    pthread_mutex_unlock(&g_cdylib_lock);
#endif
    return loaded;
}

#define CALL_BLOOD_THREAD_ENTER() p_blood_thread_enter()
#define CALL_BLOOD_LAST_TRAP_CODE() p_blood_last_trap_code()
#define CALL_BLOOD_LAST_TRAP_MSG() p_blood_last_trap_msg()
#define CALL_DOMINO_DISCOVER(p, l, c) p_domino_discover_projects_json((p), (l), (c))
#define CALL_DOMINO_AFFECTED(p, l, c) p_domino_find_affected_json((p), (l), (c))
#else
static bool ensure_cdylib_loaded(napi_env env) {
    (void)env;
    return true;
}
#define CALL_BLOOD_THREAD_ENTER() blood_thread_enter()
#define CALL_BLOOD_LAST_TRAP_CODE() blood_last_trap_code()
#define CALL_BLOOD_LAST_TRAP_MSG() blood_last_trap_msg()
#define CALL_DOMINO_DISCOVER(p, l, c) domino_discover_projects_json((p), (l), (c))
#define CALL_DOMINO_AFFECTED(p, l, c) domino_find_affected_json((p), (l), (c))
#endif

/* Keep this module mapped until the process ends. Node unloads an addon when the last
 * environment using it is torn down, which for a worker_threads worker is before its thread
 * exits; the exit hook blood_thread_enter registered would then run in unmapped memory.
 * Linux builds are also linked with -z nodelete. The separate engine library needs no pin:
 * nothing ever closes its handle. */
static void pin_module(void) {
#if defined(_WIN32)
    HMODULE self = NULL;
    (void)GetModuleHandleExW(
        GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
        (LPCWSTR)&pin_module,
        &self);
#else
    Dl_info info;
    if (dladdr((void *)&pin_module, &info) && info.dli_fname) {
        /* The handle is dropped on purpose: RTLD_NODELETE outlives it. */
        (void)dlopen(info.dli_fname, RTLD_LAZY | RTLD_LOCAL | RTLD_NODELETE);
    }
#endif
}

#if defined(_MSC_VER)
static __declspec(thread) bool g_blood_thread_entered = false;
#else
static _Thread_local bool g_blood_thread_entered = false;
#endif

static void ensure_blood_thread(void) {
    if (!g_blood_thread_entered) {
        CALL_BLOOD_THREAD_ENTER();
        g_blood_thread_entered = true;
    }
}

static bool get_utf8_string(napi_env env, napi_value val, char **out_str, size_t *out_len) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) {
        return false;
    }
    char *buf = (char *)malloc(len + 1);
    if (!buf) {
        napi_throw_error(env, NULL, "Out of memory");
        return false;
    }
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, val, buf, len + 1, &copied) != napi_ok) {
        free(buf);
        return false;
    }
    buf[copied] = '\0';
    *out_str = buf;
    *out_len = copied;
    return true;
}

static bool json_parse_value(napi_env env, const char *json, size_t len, napi_value *out) {
    napi_value global, json_obj, parse_fn, str_val;
    if (napi_get_global(env, &global) != napi_ok) return false;
    if (napi_get_named_property(env, global, "JSON", &json_obj) != napi_ok) return false;
    if (napi_get_named_property(env, json_obj, "parse", &parse_fn) != napi_ok) return false;
    if (napi_create_string_utf8(env, json, len, &str_val) != napi_ok) return false;
    napi_value argv[1] = { str_val };
    return napi_call_function(env, json_obj, parse_fn, 1, argv, out) == napi_ok;
}

static bool json_stringify_value(napi_env env, napi_value val, char **out_str, size_t *out_len) {
    napi_value global, json_obj, stringify_fn, str_val;
    if (napi_get_global(env, &global) != napi_ok) return false;
    if (napi_get_named_property(env, global, "JSON", &json_obj) != napi_ok) return false;
    if (napi_get_named_property(env, json_obj, "stringify", &stringify_fn) != napi_ok) return false;
    napi_value argv[1] = { val };
    if (napi_call_function(env, json_obj, stringify_fn, 1, argv, &str_val) != napi_ok) return false;
    napi_valuetype t;
    if (napi_typeof(env, str_val, &t) != napi_ok || t != napi_string) {
        napi_throw_type_error(env, NULL, "Failed to serialize options to JSON");
        return false;
    }
    return get_utf8_string(env, str_val, out_str, out_len);
}

/* What index.d.ts declares for a field of FindAffectedOptions or NapiProject. */
typedef enum { FIELD_STRING, FIELD_BOOLEAN, FIELD_STRING_ARRAY, FIELD_PROJECTS } FieldType;
typedef struct {
    const char *name;
    FieldType type;
} Field;

static const Field OPTION_FIELDS[] = {
    { "cwd", FIELD_STRING },
    { "base", FIELD_STRING },
    { "head", FIELD_STRING },
    { "projects", FIELD_PROJECTS },
    { "enableProfiling", FIELD_BOOLEAN },
    { "lockfileStrategy", FIELD_STRING },
    { "rootTsconfigStrategy", FIELD_STRING },
};
static const Field PROJECT_FIELDS[] = {
    { "name", FIELD_STRING },
    { "root", FIELD_STRING },
    { "sourceRoot", FIELD_STRING },
    { "tsConfig", FIELD_STRING },
    { "implicitDependencies", FIELD_STRING_ARRAY },
    { "configDependencies", FIELD_STRING_ARRAY },
    { "targets", FIELD_STRING_ARRAY },
};
#define COUNT_OF(a) (sizeof(a) / sizeof((a)[0]))

/* Throws a TypeError from a format with one %s, the field name. Returns false for the caller. */
static bool throw_field_error(napi_env env, const char *format, const char *field) {
    char msg[128];
    snprintf(msg, sizeof(msg), format, field);
    napi_throw_type_error(env, NULL, msg);
    return false;
}

static bool copy_fields(napi_env env, napi_value src, napi_value dst, const Field *fields, size_t count);

static bool copy_element(napi_env env, napi_value src, napi_value dst, uint32_t index, const Field *field) {
    napi_value item, copy;
    napi_valuetype t;
    if (napi_get_element(env, src, index, &item) != napi_ok) return false;
    if (napi_typeof(env, item, &t) != napi_ok) return false;
    if (field->type == FIELD_STRING_ARRAY) {
        if (t != napi_string) return throw_field_error(env, "Expected string element in '%s'", field->name);
        return napi_set_element(env, dst, index, item) == napi_ok;
    }
    if (t != napi_object) return throw_field_error(env, "Expected object element in '%s'", field->name);
    if (napi_create_object(env, &copy) != napi_ok) return false;
    if (!copy_fields(env, item, copy, PROJECT_FIELDS, COUNT_OF(PROJECT_FIELDS))) return false;
    return napi_set_element(env, dst, index, copy) == napi_ok;
}

static bool copy_array(napi_env env, napi_value src, const Field *field, napi_value *out) {
    uint32_t count = 0;
    if (napi_get_array_length(env, src, &count) != napi_ok) return false;
    if (napi_create_array_with_length(env, count, out) != napi_ok) return false;
    for (uint32_t i = 0; i < count; i++) {
        napi_handle_scope scope;
        if (napi_open_handle_scope(env, &scope) != napi_ok) return false;
        bool ok = copy_element(env, src, *out, i, field);
        napi_close_handle_scope(env, scope);
        if (!ok) return false;
    }
    return true;
}

/* Copy the declared fields from `src` to `dst`, a plain object for JSON.stringify.
 *
 * Fields are read as properties because JSON.stringify only sees own enumerable ones and
 * would drop the accessors of a class instance. Types are checked here because it also
 * drops functions and symbols and turns NaN into null: a mistyped `head` would reach the
 * engine as an omitted one and compare the working tree. The messages match the engine's.
 *
 * undefined is left out and null passed on. Both mean omitted, which the engine reports for
 * a required field. */
static bool copy_fields(napi_env env, napi_value src, napi_value dst, const Field *fields, size_t count) {
    for (size_t i = 0; i < count; i++) {
        const Field *field = &fields[i];
        napi_value val;
        napi_valuetype t;
        if (napi_get_named_property(env, src, field->name, &val) != napi_ok) return false;
        if (napi_typeof(env, val, &t) != napi_ok) return false;
        if (t == napi_undefined) continue;
        if (t != napi_null) {
            bool is_array = false;
            switch (field->type) {
            case FIELD_STRING:
                if (t != napi_string) return throw_field_error(env, "Expected string for field '%s'", field->name);
                break;
            case FIELD_BOOLEAN:
                if (t != napi_boolean) return throw_field_error(env, "Expected boolean for option '%s'", field->name);
                break;
            case FIELD_STRING_ARRAY:
            case FIELD_PROJECTS:
                if (napi_is_array(env, val, &is_array) != napi_ok) return false;
                if (!is_array) {
                    const char *format = field->type == FIELD_PROJECTS ? "Option '%s' must be an array"
                                                                       : "Expected array for field '%s'";
                    return throw_field_error(env, format, field->name);
                }
                if (!copy_array(env, val, field, &val)) return false;
                break;
            }
        }
        if (napi_set_named_property(env, dst, field->name, val) != napi_ok) return false;
    }
    return true;
}

/* `options` as a plain object holding only declared, correctly typed fields. */
static bool plain_options(napi_env env, napi_value options, napi_value *out) {
    if (napi_create_object(env, out) != napi_ok) return false;
    return copy_fields(env, options, *out, OPTION_FIELDS, COUNT_OF(OPTION_FIELDS));
}

static void throw_blood_error(napi_env env, const DominoFfiBuf *buf, int32_t trap_code, const char *fallback) {
    if (trap_code != 0) {
        const char *msg = CALL_BLOOD_LAST_TRAP_MSG();
        napi_throw_error(env, NULL, (msg && msg[0]) ? msg : "Blood runtime trap");
        return;
    }
    if (buf && buf->data && buf->len > 0) {
        napi_throw_error(env, NULL, buf->data);
        return;
    }
    napi_throw_error(env, NULL, fallback);
}

/* discoverProjects(cwd: string): NapiProject[] */
static napi_value napi_discover_projects(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
        napi_throw_error(env, NULL, "Failed to parse arguments");
        return NULL;
    }
    if (argc < 1) {
        napi_throw_type_error(env, NULL, "discoverProjects requires 1 argument (cwd: string)");
        return NULL;
    }
    napi_valuetype arg_type;
    if (napi_typeof(env, argv[0], &arg_type) != napi_ok || arg_type != napi_string) {
        napi_throw_type_error(env, NULL, "Expected 'cwd' to be a string");
        return NULL;
    }

    if (!ensure_cdylib_loaded(env)) {
        return NULL;
    }

    char *cwd = NULL;
    size_t cwd_len = 0;
    if (!get_utf8_string(env, argv[0], &cwd, &cwd_len)) {
        return NULL;
    }

    ensure_blood_thread();
    DominoFfiBuf out = { NULL, 0, malloc };
    int32_t rc = CALL_DOMINO_DISCOVER(
        (const uint8_t *)cwd,
        cwd_len,
        (uint64_t)(uintptr_t)&out
    );
    int32_t trap = CALL_BLOOD_LAST_TRAP_CODE();
    free(cwd);

    if (trap != 0 || rc != 0) {
        throw_blood_error(env, &out, trap, "discoverProjects failed");
        free(out.data);
        return NULL;
    }

    napi_value result = NULL;
    bool ok = json_parse_value(env, out.data ? out.data : "[]", out.data ? out.len : 2, &result);
    free(out.data);
    return ok ? result : NULL;
}

/* findAffected(options: FindAffectedOptions): AffectedResultResponse */
static napi_value napi_find_affected(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
        napi_throw_error(env, NULL, "Failed to parse arguments");
        return NULL;
    }
    if (argc < 1) {
        napi_throw_type_error(env, NULL, "findAffected requires 1 argument (options: FindAffectedOptions)");
        return NULL;
    }
    napi_valuetype arg_type;
    if (napi_typeof(env, argv[0], &arg_type) != napi_ok || arg_type != napi_object) {
        napi_throw_type_error(env, NULL, "Expected 'options' to be an object");
        return NULL;
    }

    if (!ensure_cdylib_loaded(env)) {
        return NULL;
    }

    char *opts_json = NULL;
    size_t opts_len = 0;
    napi_value options;
    if (!plain_options(env, argv[0], &options) || !json_stringify_value(env, options, &opts_json, &opts_len)) {
        /* A TypeError for a field, or an exception from a getter, is usually pending already. */
        bool pending = false;
        if (napi_is_exception_pending(env, &pending) == napi_ok && !pending) {
            napi_throw_type_error(env, NULL, "Failed to read options");
        }
        return NULL;
    }

    ensure_blood_thread();
    DominoFfiBuf out = { NULL, 0, malloc };
    int32_t rc = CALL_DOMINO_AFFECTED(
        (const uint8_t *)opts_json,
        opts_len,
        (uint64_t)(uintptr_t)&out
    );
    int32_t trap = CALL_BLOOD_LAST_TRAP_CODE();
    free(opts_json);

    if (trap != 0 || rc != 0) {
        throw_blood_error(env, &out, trap, "findAffected failed");
        free(out.data);
        return NULL;
    }

    napi_value result = NULL;
    const char *json = out.data ? out.data : "{\"affectedProjects\":[]}";
    bool ok = json_parse_value(env, json, out.data ? out.len : strlen(json), &result);
    free(out.data);
    return ok ? result : NULL;
}

NAPI_MODULE_INIT() {
    napi_value fn_discover = NULL;
    napi_value fn_affected = NULL;

    pin_module();

    if (napi_create_function(env, "discoverProjects", NAPI_AUTO_LENGTH, napi_discover_projects, NULL, &fn_discover) != napi_ok) {
        return NULL;
    }
    if (napi_set_named_property(env, exports, "discoverProjects", fn_discover) != napi_ok) {
        return NULL;
    }

    if (napi_create_function(env, "findAffected", NAPI_AUTO_LENGTH, napi_find_affected, NULL, &fn_affected) != napi_ok) {
        return NULL;
    }
    if (napi_set_named_property(env, exports, "findAffected", fn_affected) != napi_ok) {
        return NULL;
    }

    return exports;
}
