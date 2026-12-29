// SPDX-License-Identifier: GPL-2.0-only
// Phase 2B: any number of inherited IPv4 TCP connections between group members.
// The accepted single-connection classifier stays in translate.c.
typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;
struct self { u32 old_ip, new_ip; };
// `peer` is an old address for sending and a new one for receiving. Old and new addresses
// never overlap, so both directions of every flow share one map.
struct key { u32 peer; u16 local_port, peer_port; };
struct flow { u32 other, reserved; u64 packets; };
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
struct sock { u32 device, family, type; };              // heads of the UAPI's struct bpf_sock
struct tcp_sock { u32 unused[5], next, unacked; };      // and struct bpf_tcp_sock
enum { PASS = 0, DROP = 2, ACTIVE = 1, STREAM = 1 };
enum { OLD_PEER = 1, NEW_PEER = 2 };
enum { RX, TX, GATED, COLLISION, ERROR, FRESH, UNPLANNED, MALFORMED, COUNT };
#define SEC(name) __attribute__((section(name), used))
#define INLINE static __attribute__((always_inline)) inline
#define ETH 14
#define PSEUDO_HDR 16
#define INVALIDATE_HASH 2
#define MAX_PEERS 126
#define MAX_FLOWS 8192

#ifdef NATIVE_TEST
#include "group_helpers.h"
#else
struct map_def { u32 type, key_size, value_size, entries, flags; };
struct map_def SEC("maps") SELF = {2, 4, sizeof(struct self), 1, 0};
struct map_def SEC("maps") MODE = {2, 4, 4, 1, 0};
struct map_def SEC("maps") STATS = {2, 4, 8, COUNT, 0};
struct map_def SEC("maps") PEERS = {1, 4, 4, MAX_PEERS, 0};
struct map_def SEC("maps") FLOWS = {1, sizeof(struct key), sizeof(struct flow), MAX_FLOWS, 0};
static void *(*lookup)(void *, const void *) = (void *)1;
static long (*store)(void *, u32, const void *, u32, u64) = (void *)9;
static long (*ip_sum)(void *, u32, u64, u64, u64) = (void *)10;
static long (*tcp_sum)(void *, u32, u64, u64, u64) = (void *)11;
static long (*redirect)(u32, u64) = (void *)23;
static long (*load)(void *, u32, void *, u32) = (void *)26;
static struct sock *(*full)(void *) = (void *)95;
static struct tcp_sock *(*tcp_of)(void *) = (void *)96;
#define SOCKET(skb) (*(void **)((u8 *)(skb) + 168))  // __sk_buff.sk
char program_license[] SEC("license") = "GPL";
#endif

INLINE int counted(u32 key, int action) {
    u64 *n = lookup(&STATS, &key);
    if (n) __sync_fetch_and_add(n, 1);
    return action;
}

INLINE int replace(void *skb, u32 tcp, u32 offset, u32 from, u32 to) {
    return ip_sum(skb, ETH + 10, from, to, 4) ||
           tcp_sum(skb, tcp + 16, from, to, PSEUDO_HDR | 4) ||
           store(skb, ETH + offset, &to, 4, INVALIDATE_HASH);
}

// Not sent, whatever is returned. What TCP is told about it decides how long the connection lives.
//
// Refusing a segment is a local failure to TCP. If it was the first attempt, TCP keeps the data
// as never sent and tries again twice a second, as with a closed window, but gives the connection
// up after tcp_retries2 (15) tries: 8 seconds. So a first attempt, and a window or keepalive
// probe, must look like a loss on the way. There is no device 0, so the kernel frees the packet
// and reports it as sent.
//
// A retransmission is refused. TCP then tries again after half a second without backing off, and
// gives up by elapsed time only (about 15 minutes). So traffic goes on at once when the gate opens;
// after losses alone it could wait as long again as the gate was closed. A SYN is not refused, since
// TCP counts its tries too: connect() would fail after 5 seconds.
INLINE int hold(void *skb, u32 ihl) {
    u32 seq;
    u8 flags;
    void *sk = SOCKET(skb);
    struct sock *own = sk ? full(sk) : 0;
    // The kernel answers for connections it does not have through a raw socket of protocol TCP,
    // which tcp_of alone would take for a connection and read beyond.
    struct tcp_sock *tcp = own && own->type == STREAM ? tcp_of(own) : 0;
    if (tcp && !load(skb, ETH + ihl + 4, &seq, 4) && !load(skb, ETH + ihl + 13, &flags, 1) && !(flags & 2)) {
        seq = __builtin_bswap32(seq);
        if ((int)(seq - tcp->unacked) >= 0 && (int)(seq - tcp->next) < 0) return DROP;
    }
    return redirect(0, 0);
}

INLINE int classify(void *skb, int ingress) {
    u16 type;
    if (load(skb, 12, &type, 2)) return counted(ERROR, DROP);
    if (type != __builtin_bswap16(0x0800)) return PASS;
    struct ipv4 ip;
    if (load(skb, ETH, &ip, sizeof(ip))) return counted(ERROR, DROP);
    if (ip.protocol != 6) return PASS;

    u32 zero = 0;
    struct self *self = lookup(&SELF, &zero);
    u32 *mode = lookup(&MODE, &zero);
    if (!self || !mode) return counted(ERROR, DROP);
    u32 local = ingress ? ip.dst : ip.src;
    u32 peer = ingress ? ip.src : ip.dst;
    int old = local == self->old_ip;
    if (!old && local != self->new_ip) return PASS;
    u32 *kind = lookup(&PEERS, &peer);
    // Closed: no group traffic at all, so no connection can open or close unseen between
    // discovery and capture. Traffic with addresses outside the group is not held.
    if (*mode != ACTIVE) {
        if (!kind) return PASS;
        return counted(GATED, ingress ? DROP : hold(skb, (ip.version_length & 15) * 4));
    }
    if (!kind) return old ? counted(UNPLANNED, DROP) : PASS;
    // Active: applications hold old addresses and the wire holds new ones. Anything else
    // would mix a fork with its original.
    int fresh = !old && *kind == NEW_PEER;
    if (!fresh && (ingress || !old || *kind != OLD_PEER)) return counted(UNPLANNED, DROP);

    u32 ihl = (ip.version_length & 15) * 4;
    u32 end = __builtin_bswap16(ip.length);
    if ((ip.version_length >> 4) != 4 || ihl < 20 || end < ihl + 20 ||
        (ip.fragments & __builtin_bswap16(0x3fff))) return counted(MALFORMED, DROP);
    struct tcp tcp;
    if (load(skb, ETH + ihl, &tcp, sizeof(tcp)) ||
        tcp.length < 0x50 || ihl + (tcp.length >> 4) * 4 > end)
        return counted(MALFORMED, DROP);
    struct key key = {peer, ingress ? tcp.dst : tcp.src, ingress ? tcp.src : tcp.dst};
    struct flow *flow = lookup(&FLOWS, &key);
    if (!flow) return fresh ? counted(FRESH, PASS) : counted(UNPLANNED, DROP);
    // A new connection on a tuple that an inherited one still uses on the wire.
    if ((tcp.flags & 2) || (fresh && !ingress)) return counted(COLLISION, DROP);
    u32 src = ingress ? flow->other : self->new_ip;
    u32 dst = ingress ? self->old_ip : flow->other;
    if (replace(skb, ETH + ihl, 12, ip.src, src) ||
        replace(skb, ETH + ihl, 16, ip.dst, dst)) return counted(ERROR, DROP);
    __sync_fetch_and_add(&flow->packets, 1);
    return counted(ingress ? RX : TX, PASS);
}

SEC("classifier/receive") int receive(void *skb) { return classify(skb, 1); }
SEC("classifier/send") int send_packet(void *skb) { return classify(skb, 0); }
