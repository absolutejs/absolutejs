# Private dependency source maps

JIT executables normally include dependency maps. If your dependencies can run without them, move external maps to a signed private archive to reduce first-launch extraction. The executable runs without the archive, signing key or public key. This option applies only to JIT. AOT uses a different packaging path.

## Compile and verify

Use a dedicated Ed25519 signing key stored outside the project and output directory. Provision its public key independently on the verification machine. Give each build a new directory under an existing private parent outside the project and build output. The example assumes the keys and parent already exist.

```sh
absolute compile server.ts --jit --outfile ./site \
  --private-dependency-maps "$HOME/private-builds/site-42" \
  --signing-key "$HOME/keys/build.pem"

absolute resolve-stack --binary ./site \
  --diagnostics "$HOME/private-builds/site-42" \
  --public-key "$HOME/trusted/build.pub.pem"
```

Keep all three files together in restricted storage.

- `dependency-maps.tar.gz` contains the original map bytes under their node_modules paths.
- `receipt.json` records the SHA-256 of the standalone executable and of the compressed archive, the map count, format, target and compiler Bun version.
- `receipt.sig` is the detached Ed25519 signature over the format identifier, a NUL byte and the exact receipt bytes.

The compiler stages the executable and writes the signature before replacing the output. Verification checks the trusted signature, binary and archive digests, and archive entry count. Missing or mismatched inputs fail the command. Reject the build if compilation or verification fails. Retain the signed source and deployment proofs separately. This receipt authenticates the artifact pair and does not attest to a Git revision, environment configuration, test result or release approval.

The archive is compressed and may include original source text. It is **not encrypted**. Keep it out of public assets, images and runtime deployments. Deploy only the verified executable. The build directory can still contain the original dependency files.

## Resolve a stack offline

Add a stack file to the same verification command on a trusted machine.

```sh
absolute resolve-stack --binary ./site \
  --diagnostics "$HOME/private-builds/site-42" \
  --public-key "$HOME/trusted/build.pub.pem" \
  --stack ./error.txt
```

The resolver reads the verified archive in memory. It preserves generated frames and appends the original source location when a matching sibling map is available. It accepts one-based line and column numbers with either slash style. For example, a generated frame ending in `node_modules/rxjs/dist/cjs/internal/util/arrRemove.js:6:25` can resolve to `node_modules/rxjs/src/internal/util/arrRemove.ts:8:23`. No stack file means verification only. A successful verification does not guarantee a mapping for every frame.

Only ordinary version 3 JSON maps with a sources array and mappings string in .map files under the runtime node_modules tree are selected. The resolver looks for the generated path plus .map. Custom map URLs, indexed maps, inline maps and application source maps are outside this feature. Unmatched frames remain unchanged. A package can explicitly read its own maps. Some tools lose live TypeScript frames when maps are absent. Test those dependencies before opting in. Keep the default when live map access is required.

See the [Linux CRM experiment](https://github.com/absolutejs/benchmarks/blob/922a315d2c855239fa22d4e95ccb7446dbfdbb56/compiled-startup/PRIVATE_MAPS.md) for fresh launch and restart measurements. That experiment used a prototype ZIP archive. Its timing results do not measure the signing step or the final archive format.
