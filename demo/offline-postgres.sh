#!/bin/bash
# Unpacks PostgreSQL 17.12 for the offline tests into a directory. Installs nothing and needs no root.
# Usage: offline-postgres.sh DIRECTORY      then: export PARALLAX_PG_ROOT=DIRECTORY/root
# For Debian 12, amd64. The checksums below came from package indexes whose signatures were verified on 2026-12-25: PGDG
# (key B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8) and Debian 12.
set -euo pipefail
[ $# = 1 ] || { sed -n '2,5p' "$0"; exit 64; }
mkdir -p "$1/dl" "$1/root"; cd "$1"
pgdg=https://apt.postgresql.org/pub/repos/apt/pool/main debian=http://deb.debian.org/debian/pool/main
while read -r sum url; do
  file=dl/${url##*/}
  [ -f "$file" ] || curl -fsS --retry 2 -o "$file" "$url"
  echo "$sum  $file" | sha256sum -c --quiet
  dpkg-deb -x "$file" root
done <<LIST
1da70ff2dbebd26da6b6a225f65b0d2a9a959dd6cfa7b0119af763c5e8b3a9e0 $pgdg/p/postgresql-18/libpq5_18.7-1.pgdg12+2_amd64.deb
40b74e0b676bab321b3d41acf7d5bed9a34ade59ac640b3e24c2fa87905e2ffd $pgdg/p/postgresql-17/postgresql-17_17.12-1.pgdg12+1_amd64.deb
6c572106b1caedd8e8357ac932f52860f8f6dcec186579a56431ea964437ae32 $pgdg/p/postgresql-17/postgresql-client-17_17.12-1.pgdg12+1_amd64.deb
f7f6f99c6d7b025914df2447fc93e11d22c44c0c8bdd8b6f36691c9e7ddcef88 $debian/i/icu/libicu72_72.1-3+deb12u1_amd64.deb
4460e39dda10a815881374217cde08474747cfa018358cd8612c14b390eff53b $debian/libx/libxml2/libxml2_2.9.14+dfsg-1.3~deb12u6_amd64.deb
5bf795dc6374f744906d39a786024d98b2cb6b885c7776f5dc64eb4092b550a6 $debian/libx/libxslt/libxslt1.1_1.1.35-1+deb12u4_amd64.deb
LIST
LD_LIBRARY_PATH=$PWD/root/usr/lib/x86_64-linux-gnu root/usr/lib/postgresql/17/bin/postgres --version
