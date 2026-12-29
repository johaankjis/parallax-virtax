// Native helper doubles for exercising the classifier without CAP_BPF.
#ifndef SHARED_DOUBLES
struct flow PLAN;
u32 MODE, partial, fail_store;
u64 STATS[COUNT];
u32 packet_len;

static void *lookup(void *map, const u32 *key) {
    if (map == STATS) return &STATS[*key];
    return map;
}
#endif
static long load(void *skb, u32 off, void *dst, u32 n) {
    if (off + n > packet_len) return -1;
    __builtin_memcpy(dst, (u8 *)skb + off, n);
    return 0;
}
static long store(void *skb, u32 off, const void *src, u32 n, u64 flags) {
    if (fail_store || flags != INVALIDATE_HASH || off + n > packet_len) return -1;
    __builtin_memcpy((u8 *)skb + off, src, n);
    return 0;
}
static long update(void *skb, u32 off, u32 from, u32 to, int seed) {
    u16 current;
    if (load(skb, off, &current, 2)) return -1;
    u32 sum = seed ? current : (u16)~current;
    sum += (u16)~from + (u16)~(from >> 16) + (u16)to + (to >> 16);
    while (sum >> 16) sum = (sum & 65535) + (sum >> 16);
    current = seed ? (u16)sum : (u16)~sum;
    __builtin_memcpy((u8 *)skb + off, &current, 2);
    return 0;
}
static long ip_sum(void *skb, u32 off, u64 from, u64 to, u64 flags) {
    return flags == 4 ? update(skb, off, from, to, 0) : -1;
}
static long tcp_sum(void *skb, u32 off, u64 from, u64 to, u64 flags) {
    return flags == (PSEUDO_HDR | 4) ? update(skb, off, from, to, partial) : -1;
}
