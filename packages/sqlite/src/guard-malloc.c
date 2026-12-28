// What macOS's Guard Malloc does, for glibc: loaded with LD_PRELOAD, it gives each block of at least
// GUARDED bytes pages of its own, never handed out again and unreadable once freed, so a read of
// freed memory faults every time instead of finding what was there. Smaller blocks stay with glibc:
// a process may hold only so many mappings. It aborts rather than leave a block unguarded.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <unistd.h>

#define GUARDED 512
#define ARENA ((size_t)1 << 38)
// Keeps the block aligned as malloc's are; its first bytes hold the block's size.
#define HEADER 16

extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
extern void __libc_free(void *);

static char *arena;
static size_t page;
static size_t taken;

static void *unreadable(void *at, size_t length, int flags) {
  void *mapped =
      mmap(at, length, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | flags, -1, 0);
  if (mapped == MAP_FAILED) abort();
  return mapped;
}

__attribute__((constructor)) static void reserve(void) {
  page = (size_t)sysconf(_SC_PAGESIZE);
  arena = unreadable(NULL, ARENA, 0);
  // The fault is what the test waits for, and nobody reads its core. Where cores go to a program
  // through a pipe, as on GitHub's machines, the process ends only once every byte is through, and
  // Bun's, most of it memory reserved and never used, has gigabytes.
  if (prctl(PR_SET_DUMPABLE, 0) != 0) abort();
}

static int guards(const void *block) {
  return arena != NULL && (const char *)block >= arena && (const char *)block < arena + ARENA;
}

static size_t *size_of(void *block) { return (size_t *)((char *)block - HEADER); }

static size_t pages_for(size_t size) { return (size + HEADER + page - 1) & ~(page - 1); }

static void *take(size_t size) {
  if (size > ARENA / 2) {
    errno = ENOMEM;
    return NULL;
  }
  size_t length = pages_for(size);
  size_t at = __atomic_fetch_add(&taken, length, __ATOMIC_RELAXED);
  if (at + length > ARENA) abort();
  if (mprotect(arena + at, length, PROT_READ | PROT_WRITE) != 0) abort();
  void *block = arena + at + HEADER;
  *size_of(block) = size;
  return block;
}

void *malloc(size_t size) {
  return arena != NULL && size >= GUARDED ? take(size) : __libc_malloc(size);
}

void *calloc(size_t count, size_t each) {
  size_t size;
  if (__builtin_mul_overflow(count, each, &size)) {
    errno = ENOMEM;
    return NULL;
  }
  return arena != NULL && size >= GUARDED ? take(size) : __libc_calloc(count, each);
}

void free(void *block) {
  if (!guards(block)) {
    __libc_free(block);
    return;
  }
  int kept = errno;
  unreadable((char *)block - HEADER, pages_for(*size_of(block)), MAP_FIXED);
  errno = kept;
}

void *realloc(void *block, size_t size) {
  if (!guards(block)) return __libc_realloc(block, size);
  if (size == 0) {
    free(block);
    return NULL;
  }
  void *moved = malloc(size);
  if (moved == NULL) return NULL;
  size_t held = *size_of(block);
  memcpy(moved, block, held < size ? held : size);
  free(block);
  return moved;
}

size_t malloc_usable_size(void *block) {
  if (guards(block)) return *size_of(block);
  size_t (*usable)(void *) = (size_t (*)(void *))dlsym(RTLD_NEXT, "malloc_usable_size");
  return usable(block);
}
