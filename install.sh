#!/bin/sh
set -eu

REPO_URL="https://github.com/rhighs/tabsmith"
VERSION="${TABSMITH_VERSION:-latest}"
INSTALL_DIR="${TABSMITH_INSTALL_DIR:-${HOME}/.local/bin}"
DATA_DIR="${TABSMITH_DATA_DIR:-${HOME}/.local/share/tabsmith}"
RELEASE_BASE_URL="${TABSMITH_RELEASE_BASE_URL:-}"

if [ -n "${RELEASE_BASE_URL}" ]; then
  BASE_URL="${RELEASE_BASE_URL%/}"
elif [ "${VERSION}" = "latest" ]; then
  BASE_URL="${REPO_URL}/releases/latest/download"
else
  BASE_URL="${REPO_URL}/releases/download/${VERSION}"
fi

os_name="$(uname -s)"
arch_name="$(uname -m)"
case "${os_name}/${arch_name}" in
  Darwin/arm64|Darwin/aarch64)
    target="darwin-arm64"
    ;;
  Darwin/x86_64)
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
      target="darwin-arm64"
    else
      target="darwin-x64"
    fi
    ;;
  Linux/x86_64|Linux/amd64)
    target="linux-x86_64"
    ;;
  Linux/aarch64|Linux/arm64)
    target="linux-aarch64"
    ;;
  *)
    echo "Tabsmith's installer supports darwin-arm64, darwin-x64, linux-x86_64 and linux-aarch64. Detected: ${os_name} ${arch_name}." >&2
    echo "Build from a checkout instead: ${REPO_URL}#install" >&2
    exit 1
    ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  echo "sha256sum or shasum is required to verify the download." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl was not found on PATH." >&2
  exit 1
fi

if ! command -v tar >/dev/null 2>&1; then
  echo "tar was not found on PATH." >&2
  exit 1
fi

install_bin() {
  src="$1"
  name="$2"
  stage="${INSTALL_DIR}/.${name}.tmp.$$"
  rm -f "${stage}"
  if cp "${src}" "${stage}" && chmod 0755 "${stage}" && mv -f "${stage}" "${INSTALL_DIR}/${name}"; then
    return 0
  fi
  rm -f "${stage}"
  return 1
}

archive="tabsmith-${target}.tar.gz"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

curl -fsSL "${BASE_URL}/${archive}" -o "${tmp}/${archive}"
curl -fsSL "${BASE_URL}/checksums.txt" -o "${tmp}/checksums.txt"

expected="$(awk -v f="${archive}" '$2 == f || $2 == "*" f { print $1; exit }' "${tmp}/checksums.txt")"
if [ -z "${expected}" ]; then
  echo "checksums.txt has no entry for ${archive}; refusing to install." >&2
  exit 1
fi

actual="$(sha256_of "${tmp}/${archive}")"
if [ "${actual}" != "${expected}" ]; then
  echo "checksum mismatch for ${archive}: expected ${expected}, got ${actual}; refusing to install." >&2
  exit 1
fi

tar -xzf "${tmp}/${archive}" -C "${tmp}"
mkdir -p "${INSTALL_DIR}" "${DATA_DIR}"
install_bin "${tmp}/tabsmith" "tabsmith"
rm -rf "${DATA_DIR}/extension"
cp -R "${tmp}/extension" "${DATA_DIR}/extension"

echo "installed ${INSTALL_DIR}/tabsmith"
echo "installed ${DATA_DIR}/extension"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*)
    ;;
  *)
    echo "add ${INSTALL_DIR} to PATH to run tabsmith from a shell:" >&2
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\"" >&2
    ;;
esac

cat <<EOF

Next:
  tabsmith service install
  Load unpacked extension in chrome://extensions from: ${DATA_DIR}/extension
  Open the Tabsmith Browser Bridge popup and click Connect to Tabsmith
  Update later with: tabsmith update
EOF
