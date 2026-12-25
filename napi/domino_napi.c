#define NAPI_VERSION 6
#include <node_api.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "domino_ffi.h"

typedef struct {
    char *data;
    size_t len;
} DominoFfiBuf;

#if defined(_MSC_VER)
static __declspec(thread) bool g_blood_thread_entered = false;
#else
static _Thread_local bool g_blood_thread_entered = false;
#endif

static void ensure_blood_thread(void) {
    if (!g_blood_thread_entered) {
        blood_thread_enter();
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

static void throw_blood_error(napi_env env, const DominoFfiBuf *buf, int32_t trap_code, const char *fallback) {
    if (trap_code != 0) {
        const char *msg = blood_last_trap_msg();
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

    char *cwd = NULL;
    size_t cwd_len = 0;
    if (!get_utf8_string(env, argv[0], &cwd, &cwd_len)) {
        return NULL;
    }

    ensure_blood_thread();
    DominoFfiBuf out = { NULL, 0 };
    int32_t rc = domino_discover_projects_json(
        (const uint8_t *)cwd,
        cwd_len,
        (uint64_t)(uintptr_t)&out
    );
    int32_t trap = blood_last_trap_code();
    free(cwd);

    if (trap != 0 || rc != 0) {
        throw_blood_error(env, &out, trap, "discoverProjects failed");
        free(out.data);
        return NULL;
    }

    napi_value result = NULL;
    bool ok = json_parse_value(env, out.data ? out.data : "[]", out.len, &result);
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

    char *opts_json = NULL;
    size_t opts_len = 0;
    if (!json_stringify_value(env, argv[0], &opts_json, &opts_len)) {
        return NULL;
    }

    ensure_blood_thread();
    DominoFfiBuf out = { NULL, 0 };
    int32_t rc = domino_find_affected_json(
        (const uint8_t *)opts_json,
        opts_len,
        (uint64_t)(uintptr_t)&out
    );
    int32_t trap = blood_last_trap_code();
    free(opts_json);

    if (trap != 0 || rc != 0) {
        throw_blood_error(env, &out, trap, "findAffected failed");
        free(out.data);
        return NULL;
    }

    napi_value result = NULL;
    bool ok = json_parse_value(env, out.data ? out.data : "{\"affectedProjects\":[]}", out.len, &result);
    free(out.data);
    return ok ? result : NULL;
}

NAPI_MODULE_INIT() {
    napi_value fn_discover = NULL;
    napi_value fn_affected = NULL;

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
