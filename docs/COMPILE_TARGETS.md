# Compiling for another platform

See [private dependency maps](PRIVATE_DEPENDENCY_MAPS.md) for optional JIT packaging and offline stack resolution.

`absolute compile` turns an app into one standalone executable. By default it
is built for the machine running the command. `--target` builds it for
another platform:

```sh
absolute compile server.ts --target linux-x64
```

Or put it in `absolute.config.ts`, where `--target` overrides it:

```ts
export default defineConfig({
	compile: { target: 'linux-arm64' }
});
```

## Targets

| Target | For |
| --- | --- |
| `linux-x64`, `linux-arm64` | Linux with glibc (Debian, Ubuntu, most servers) |
| `linux-x64-musl`, `linux-arm64-musl` | Alpine and other musl distributions |
| `darwin-arm64`, `darwin-x64` | macOS |
| `windows-x64` | Windows; the file gets `.exe` |

A CPU variant can follow the architecture: `-baseline` for x64 CPUs without
AVX2, `-modern` for those with it (`linux-x64-baseline-musl`). Bun's own
spelling with the `bun-` prefix works too, and `aarch64` reads as `arm64`. A
value that names no platform stops the command before anything is built.

Bun downloads the target's runtime the first time and caches it, so the first
cross-compile to a platform needs the network. The runtime inside the
executable is the stock Bun release of the same version.

## Native addons

A `.node` file is a library compiled for one platform. The build directory
holds the ones your installed packages brought for this machine, and
`compile.nativeAssets` names files the same way. An executable for another
platform embeds them and fails as soon as code loads one, so a cross-compile
lists each of them first:

```
Compiling for linux-x64 on darwin-arm64: these native addons were built for
this machine, and the executable will fail if it loads one:
  some-package.darwin-arm64.node (in the build)
Install the linux-x64 build of each package, or point compile.nativeAssets at
it, or compile on a linux-x64 machine.
```

Tailwind's compiler is left out of that list. Every executable carries it,
but only a build runs it.

If a package you need at runtime has a native addon, compile on the target
platform instead, for example in CI or in a container of that platform.

## What was verified

An app with an HTML page and an API route, compiled on macOS arm64 for
`linux-arm64`, served both from a Linux container
(`tests/integration/cli/compile-target.test.ts`, which needs Docker for that
step). Builds for `linux-x64` also ran, under emulation. Windows and macOS
executables built from Linux have only had their file format checked.
