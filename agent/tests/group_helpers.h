// Native helper doubles for group.c. Checksum helpers are those of helpers.h.
struct self SELF;
u32 MODE, partial, fail_store;
u64 STATS[COUNT];
u32 packet_len;
struct tcp_sock SENDER;
struct sock OWNER;
u32 owned;  // whether the packet belongs to a socket: OWNER, whose TCP state is SENDER
#define SOCKET(skb) (owned ? (void *)&OWNER : 0)
static struct sock *full(void *sk) { return sk; }
static struct tcp_sock *tcp_of(void *sk) { return sk == &OWNER ? &SENDER : 0; }
static long redirect(u32 device, u64 flags) { return device || flags ? 0 : 7; }  // TC_ACT_REDIRECT
struct { u32 address, kind; } PEERS[MAX_PEERS];
struct { struct key key; struct flow flow; } FLOWS[MAX_FLOWS];

static void *lookup(void *map, const void *key) {
    if (map == STATS) return &STATS[*(const u32 *)key];
    if (map == PEERS) {
        for (u32 i = 0; i < MAX_PEERS && PEERS[i].kind; i++)
            if (PEERS[i].address == *(const u32 *)key) return &PEERS[i].kind;
        return 0;
    }
    if (map == FLOWS) {
        const struct key *k = key;
        for (u32 i = 0; i < MAX_FLOWS && FLOWS[i].flow.other; i++)
            if (FLOWS[i].key.peer == k->peer && FLOWS[i].key.local_port == k->local_port &&
                FLOWS[i].key.peer_port == k->peer_port) return &FLOWS[i].flow;
        return 0;
    }
    return map;
}
#define SHARED_DOUBLES
#include "helpers.h"
