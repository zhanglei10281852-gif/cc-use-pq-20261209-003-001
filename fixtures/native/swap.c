#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

typedef int (*curve)(int);

struct sample {
    uint32_t magic;
    uint16_t abi;
    uint16_t size;
    uint32_t generation;
    int32_t ambient;
    int32_t inlet;
    int32_t output;
    uint32_t flags;
    uint32_t reserved;
    curve selected;
};

_Static_assert(sizeof(struct sample) == 40, "commissioning frame width");
_Static_assert(offsetof(struct sample, selected) == 32, "commissioning pointer offset");
volatile struct sample live_state = { .magic = 0x544e4556, .abi = 1, .size = 40 };

static void observe(unsigned generation, int ambient, int inlet, unsigned flags, curve selected) {
    live_state.generation = generation;
    live_state.ambient = ambient;
    live_state.inlet = inlet;
    live_state.output = selected(inlet);
    live_state.flags = flags;
    live_state.selected = selected;
}

static int hold(unsigned phase) {
    char line[32];
    return printf("HOLD %u\n", phase) > 0 && fflush(stdout) == 0 &&
        fgets(line, sizeof(line), stdin) && strcmp(line, "continue\n") == 0;
}

static void settled(const char *condition, int *ambient, int *inlet, unsigned *flags) {
    if (strcmp(condition, "normal") == 0) {
        *ambient = 215; *inlet = 225; *flags = 0;
    } else if (strcmp(condition, "draft") == 0) {
        *ambient = 128; *inlet = 141; *flags = 0;
    } else {
        *ambient = 128; *inlet = 142; *flags = 2;
    }
}

static int deployed_path(char *buffer, size_t size) {
    char self[512];
    ssize_t length = readlink("/proc/self/exe", self, sizeof(self) - 1);
    if (length <= 0 || (size_t)length >= sizeof(self) - 1) return 0;
    self[length] = '\0';
    char *slash = strrchr(self, '/');
    if (!slash) return 0;
    *slash = '\0';
    int written = snprintf(buffer, size, "%s/fresh.so", self);
    return written > 0 && (size_t)written < size;
}

int main(int argc, char **argv) {
    if (argc != 3) return 64;
    const char *scenario = argv[1];
    const char *condition = argv[2];
    if (strcmp(condition, "normal") != 0 && strcmp(condition, "draft") != 0 &&
        strcmp(condition, "blocked") != 0) return 64;
    int clean = strcmp(scenario, "clean") == 0;
    int pending = strcmp(scenario, "pending") == 0;
    int missed = strcmp(scenario, "missed") == 0;
    if (!clean && !pending && !missed) return 64;

    void *legacy = dlopen("./fresh.so", RTLD_NOW | RTLD_LOCAL);
    if (!legacy) return 65;
    curve installed = (curve)dlsym(legacy, "fresh_profile");
    if (!installed) return 66;

    observe(1, 215, 220, 1, installed);
    if (!hold(1)) return 67;

    char path[512];
    if (!deployed_path(path, sizeof(path))) return 68;
    void *incoming = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!incoming) return 69;
    curve rotated = (curve)dlsym(incoming, "fresh_profile");
    if (!rotated) return 70;

    int ambient;
    int inlet;
    unsigned flags;
    settled(condition, &ambient, &inlet, &flags);
    if (missed) {
        void *libc = dlopen("libc.so.6", RTLD_NOW | RTLD_LOCAL);
        curve stray = libc ? (curve)dlsym(libc, "abs") : NULL;
        if (!stray) return 71;
        observe(2, ambient, 20, flags, stray);
    } else {
        observe(2, ambient, inlet, flags, installed);
    }
    if (!hold(2)) return 72;

    observe(3, ambient, inlet, flags, clean ? rotated : installed);
    if (!hold(3)) return 73;
    dlclose(incoming);
    dlclose(legacy);
    return 0;
}
