{ runCommand, fetchurl, makeWrapper, bun, unkernel-src }:
let
  # The release identifies the unkernel source commit pinned in flake.nix.
  version = "261129-71166e8";
  release = "https://github.com/tsirysndr/unkernel-assets/releases/download/v${version}";
  kernel = fetchurl {
    url = "${release}/unkernel.wasm";
    sha256 = "c215f2d0b57e8cf7d98ba4e6315d96e48deda326434a55c9c33e5404f9f8d4bb";
  };
in runCommand "unkernel-${version}" {
  nativeBuildInputs = [ makeWrapper ];
  meta.mainProgram = "unkernel";
} ''
  mkdir -p "$out/lib/unkernel" "$out/bin"
  cp -R ${unkernel-src}/js "$out/lib/unkernel/"
  cp ${unkernel-src}/package.json "$out/lib/unkernel/"
  chmod u+w "$out/lib/unkernel/js"
  cd "$out/lib/unkernel/js"
  rm virgl.mjs virgl.wasm unkernel.wasm
  ln -s ${kernel} unkernel.wasm
  makeWrapper ${bun}/bin/bun "$out/bin/unkernel" \
    --add-flags "$out/lib/unkernel/js/cli.ts" \
    --set-default BUN_JSC_useWasmMemory64 1 \
    --set-default UNKERNEL_RELEASE_URL "${release}"
''
