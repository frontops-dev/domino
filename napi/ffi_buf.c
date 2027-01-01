#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    char *data;
    size_t len;
    void *(*alloc)(size_t);
} DominoFfiBuf;

int32_t domino_ffi_write(uint64_t ctx, const uint8_t *ptr, size_t len) {
    DominoFfiBuf *buf = (DominoFfiBuf *)(uintptr_t)ctx;
    if (!buf) {
        return -1;
    }
    char *copy = (char *)(buf->alloc ? buf->alloc(len + 1) : malloc(len + 1));
    if (!copy) {
        return -1;
    }
    if (len > 0 && ptr) {
        memcpy(copy, ptr, len);
    }
    copy[len] = '\0';
    buf->data = copy;
    buf->len = len;
    return 0;
}
