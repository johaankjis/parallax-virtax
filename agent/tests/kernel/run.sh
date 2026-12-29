#!/bin/bash
# Boots the ARP scenario in a throwaway emulated VM. No root, KVM, host network or image changes.
# Usage: [ONLY=group_scenario] [ARGS=...] run.sh WORKDIR AGENT_AFTER [AGENT_BEFORE]
# WORKDIR holds: qemu/ (unpacked Debian qemu-system-x86 and dependencies), kernel/ (unpacked Alpine
# linux-virt package) and rootfs/ (unpacked nicolaka/netshoot:v0.17, the guests' image).
set -euo pipefail
work=$(realpath "$1"); after=$(realpath "$2"); before=${3:+$(realpath "$3")}
here=$(cd "$(dirname "$0")" && pwd); tcp=$here/../../../tests/tcp
stage=$(mktemp -d "$work/boot.XXXXXX"); trap 'rm -rf "$stage"' EXIT
python3 "$here/initramfs.py" "$work" "$stage/initrd" "$tcp" "$here" "$after" $before
libs=$(find "$work/qemu" -name '*.so*' -printf '%h\n' | sort -u | paste -sd:)
LD_LIBRARY_PATH=$libs timeout 1500 "$work/qemu/usr/bin/qemu-system-x86_64" -L "$work/qemu/usr/share/qemu" \
  -L "$work/qemu/usr/share/seabios" -L "$work/qemu/usr/lib/ipxe/qemu" \
  -accel tcg,thread=multi -cpu max -smp 2 -m 2048 -nic none -display none -no-reboot -serial stdio -monitor none \
  -kernel "$work"/kernel/boot/vmlinuz-virt -initrd "$stage/initrd" \
  -append "console=ttyS0 panic=-1 quiet ${ONLY:+only=$ONLY }${ARGS:+args=$ARGS }" < /dev/null | tee "$stage/console.log"
grep -q '^SCENARIOS-DONE' "$stage/console.log" && ! grep -q '^FAILED' "$stage/console.log"
