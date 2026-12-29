// SPDX-License-Identifier: GPL-2.0-only
// Linux UAPI helper IDs and legacy array maps. No kernel types or BTF required.
typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;
struct flow {
    u32 local, peer, fork_local, fork_peer;
    u16 local_port, peer_port;
};
struct ipv4 {
    u8 version_length, tos;
    u16 length, id, fragments;
    u8 ttl, protocol;
    u16 checksum;
    u32 src, dst;
};
struct tcp {
    u16 src, dst;
    u32 seq, ack;
    u8 length, flags;
    u16 window, checksum, urgent;
};
enum { PASS = 0, DROP = 2, ACTIVE = 1 };
enum { RX, TX, GATED, COLLISION, ERROR, COUNT };
#define SEC(name) __attribute__((section(name), used))
#define INLINE static __attribute__((always_inline)) inline
#define ETH 14
#define PSEUDO_HDR 16
#define INVALIDATE_HASH 2

#ifdef NATIVE_TEST
#include "helpers.h"
#else
struct map_def { u32 type, key_size, value_size, entries, flags; };
struct map_def SEC("maps") PLAN = {2, 4, sizeof(struct flow), 1, 0};
struct map_def SEC("maps") MODE = {2, 4, 4, 1, 0};
struct map_def SEC("maps") STATS = {2, 4, 8, COUNT, 0};
static void *(*lookup)(void *, const u32 *) = (void *)1;
static long (*store)(void *, u32, const void *, u32, u64) = (void *)9;
static long (*ip_sum)(void *, u32, u64, u64, u64) = (void *)10;
static long (*tcp_sum)(void *, u32, u64, u64, u64) = (void *)11;
static long (*load)(void *, u32, void *, u32) = (void *)26;
char program_license[] SEC("license") = "GPL";
#endif

INLINE int counted(u32 key, int action) {
    u64 *n = lookup(&STATS, &key);
    if (n) __sync_fetch_and_add(n, 1);
    return action;
}

INLINE int replace(void *skb, u32 tcp, u32 offset, u32 from, u32 to) {
    // PSEUDO_HDR lets Linux update a partial offload seed or a complete checksum.
    // Only addresses change. Never sum the payload or mangle a valid TCP zero.
    return ip_sum(skb, ETH + 10, from, to, 4) ||
           tcp_sum(skb, tcp + 16, from, to, PSEUDO_HDR | 4) ||
           store(skb, ETH + offset, &to, 4, INVALIDATE_HASH);
}

INLINE int classify(void *skb, int ingress) {
    u16 type;
    if (load(skb, 12, &type, 2)) return counted(ERROR, DROP);
    if (type != __builtin_bswap16(0x0800)) return PASS;
    struct ipv4 ip;
    if (load(skb, ETH, &ip, sizeof(ip))) return counted(ERROR, DROP);
    if (ip.protocol != 6) return PASS;

    u32 zero = 0;
    struct flow *p = lookup(&PLAN, &zero);
    if (!p) return counted(ERROR, DROP);
    u32 local = ingress ? ip.dst : ip.src;
    u32 peer = ingress ? ip.src : ip.dst;
    int old = local == p->local && peer == p->peer;
    int wire = local == p->fork_local && peer == p->fork_peer;
    if (!old && !wire) return PASS;

    // Fragments cannot safely be attributed to a port. Reject for this pair.
    u32 ihl = (ip.version_length & 15) * 4;
    u32 end = __builtin_bswap16(ip.length);
    if ((ip.version_length >> 4) != 4 || ihl < 20 || end < ihl + 20 ||
        (ip.fragments & __builtin_bswap16(0x3fff))) return counted(ERROR, DROP);
    struct tcp tcp;
    if (load(skb, ETH + ihl, &tcp, sizeof(tcp)) ||
        tcp.length < 0x50 || ihl + (tcp.length >> 4) * 4 > end)
        return counted(ERROR, DROP);
    if ((ingress ? tcp.dst : tcp.src) != p->local_port ||
        (ingress ? tcp.src : tcp.dst) != p->peer_port) return PASS;

    u32 *mode = lookup(&MODE, &zero);
    if (!mode || *mode != ACTIVE) return counted(GATED, DROP);
    // A new connection with the identical wire tuple would be ambiguous.
    if ((tcp.flags & 2) || (ingress ? !wire : !old)) return counted(COLLISION, DROP);
    u32 src = ingress ? p->peer : p->fork_local;
    u32 dst = ingress ? p->local : p->fork_peer;
    if (replace(skb, ETH + ihl, 12, ip.src, src) ||
        replace(skb, ETH + ihl, 16, ip.dst, dst)) return counted(ERROR, DROP);
    return counted(ingress ? RX : TX, PASS);
}

SEC("classifier/receive") int receive(void *skb) { return classify(skb, 1); }
SEC("classifier/send") int send_packet(void *skb) { return classify(skb, 0); }
