#!/usr/bin/env bun
/**
 * Generates the Homebrew formula for the published npm tarball.
 *
 * A generator rather than a committed file, because a formula is mostly a URL and a SHA-256 of a
 * release artefact — and a committed formula carrying a placeholder digest is the failure this repo
 * already has a rule about: a wrong number in a file outlives whoever guessed it, and the symptom
 * here is `brew install` refusing a download that is perfectly fine. So the digest is computed
 * from the tarball the release workflow just published, never typed.
 *
 * ## Node, not a compiled binary
 *
 * Until 0.1.3 the formula downloaded a `bun build --compile` binary per platform. Bun cannot complete
 * the WhatsApp handshake (see `packages/channel-whatsapp/src/transport.ts`), so the brew install
 * carried a channel it could not pair. The formula now `depends_on "node"` and installs the same
 * tarball `npm i -g dispach` installs — one runtime across every install path, and one artefact to
 * checksum instead of four.
 *
 * ## The service block
 *
 * `service do` is what makes `brew services start` work: a bare `serve` with no manifest, which hosts
 * the sandbox's enabled agents and reads that sandbox at every start. `run_type: :immediate` with
 * `keep_alive: { crashed: true }` mirrors the plist this project generates itself, deliberately: a
 * configuration fault must stop the service **once** rather than retry into a log nobody opens.
 *
 * **Homebrew never starts a service at install time**, whatever the formula says. So the caveat is
 * the only place a first-time user learns that one command away is an always-on API — and it names
 * both routes, because `brew services` and this project's own `daemon install` write *different*
 * units and running both would be two hosts contending for one lease.
 *
 * ## sandhold, as a resource rather than npm's resolution
 *
 * The CLI pins its sandhold platform package as an optional dependency, and Homebrew runs `npm install`
 * with `--min-release-age=1`. For the first day of a release the pin is younger than that, and npm
 * skips an optional dependency it cannot take **with exit 0** (measured), so a `brew install` that day
 * would have no sandbox. So the formula names each platform's npm tarball as a `resource`, digested
 * from the bytes the registry serves like the main one, and stages it beside the package where the
 * lookup in tools-system finds it. `--sandhold <dir>` holds the four `sandhold-<os>-<arch>-<version>.tgz`
 * (what `npm pack sandhold-<os>-<arch>@<version>` downloads).
 *
 * ## Usage
 *
 *     bun scripts/brew-formula.ts --version 0.1.3 --sha256 <digest> --sandhold <dir>  > Formula/dispach.rb
 *     bun scripts/brew-formula.ts --version 0.1.3 --tarball ./dispach-0.1.3.tgz --sandhold <dir> > Formula/dispach.rb
 *
 * The release workflow uses the first form, hashing the tarballs it downloads from the registry after
 * `npm publish`; the second is for proving the formula locally against a `bun pm pack` output.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { DEFAULT_BRAND } from "../packages/core/src/brand.ts"
import type { SANDHOLD_PLATFORMS } from "./lib/sandhold-version.ts"

const ROOT = resolve(import.meta.dirname, "..")

function fail(message: string, hint: string): never {
    process.stderr.write(`\n  ${message}\n  hint: ${hint}\n\n`)
    process.exit(1)
}

function flag(name: string): string | undefined {
    const argv = process.argv.slice(2)
    const at = argv.indexOf(`--${name}`)
    if (at === -1) return undefined
    const value = argv[at + 1]
    if (value === undefined || value.startsWith("--")) {
        fail(`--${name} needs a value`, `For example: --${name} <value>`)
    }
    return value
}

function version(): string {
    const given = flag("version")
    if (given !== undefined) return given
    const pkg = JSON.parse(readFileSync(join(ROOT, "packages", "cli", "package.json"), "utf8")) as {
        readonly version: string
    }
    return pkg.version
}

/**
 * The digest, from `--sha256` or computed from `--tarball`. One of the two is required: a formula
 * with no digest is a formula Homebrew refuses, and guessing one is the failure this file exists to
 * prevent.
 */
function digest(): string {
    const given = flag("sha256")
    if (given !== undefined) {
        if (!/^[0-9a-f]{64}$/.test(given)) fail("--sha256 is not a SHA-256", `Read: ${given}`)
        return given
    }
    const tarball = flag("tarball")
    if (tarball === undefined) {
        fail(
            "No digest",
            "Pass --sha256 <digest> (the release workflow hashes the published tarball) or --tarball <path> to hash a local `bun pm pack` output.",
        )
    }
    if (!existsSync(tarball))
        fail(`No tarball at ${tarball}`, "Build one: cd packages/cli && bun pm pack")
    return createHash("sha256").update(readFileSync(tarball)).digest("hex")
}

const v = version()
const slug = DEFAULT_BRAND.slug
const sha = digest()

/** One `resource` per platform, nested the way Homebrew selects them. Every platform is required. */
function sandholdResources(): string {
    const dir = flag("sandhold")
    if (dir === undefined) {
        fail(
            "No --sandhold",
            "Pass --sandhold <dir> holding the four sandhold-<os>-<arch>-<version>.tgz (npm pack sandhold-<os>-<arch>@<version>). A formula without them installs no sandbox for a day after each release.",
        )
    }
    const block = (platform: (typeof SANDHOLD_PLATFORMS)[number], indent: string): string => {
        const name = `sandhold-${platform}`
        const file = join(dir, `${name}-${v}.tgz`)
        if (!existsSync(file)) fail(`No ${file}`, `npm pack ${name}@${v} --pack-destination ${dir}`)
        const hex = createHash("sha256").update(readFileSync(file)).digest("hex")
        return `${indent}resource "sandhold" do
${indent}  url "https://registry.npmjs.org/${name}/-/${name}-${v}.tgz"
${indent}  sha256 "${hex}"
${indent}end`
    }
    return `  on_macos do
    on_arm do
${block("darwin-arm64", "      ")}
    end
    on_intel do
${block("darwin-x64", "      ")}
    end
  end
  on_linux do
    on_arm do
${block("linux-arm64", "      ")}
    end
    on_intel do
${block("linux-x64", "      ")}
    end
  end`
}
const resources = sandholdResources()
const pkg = "dispach"
// The npm package's homepage, so the formula and the npm page point at the same place.
const homepage = (
    JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as {
        homepage: string
    }
).homepage

process.stdout.write(`# Generated by scripts/brew-formula.ts — do not edit by hand.
#
# Regenerate with:
#   bun scripts/brew-formula.ts --version ${v} --sha256 <sha256 of the npm tarball> > Formula/${slug}.rb
class ${slug.charAt(0).toUpperCase()}${slug.slice(1)} < Formula
  desc "${DEFAULT_BRAND.name} — a model-agnostic AI agent runtime"
  homepage "${homepage}"
  url "https://registry.npmjs.org/${pkg}/-/${pkg}-${v}.tgz"
  sha256 "${sha}"
  license "Apache-2.0"

  depends_on "node"

  # sandhold, the sandbox \`confine\` runs commands under. A resource rather than the npm pin, which
  # Homebrew's --min-release-age=1 would skip, without a word, for the first day of a release.
${resources}

  def install
    system "npm", "install", *std_npm_args
    platform = "#{OS.mac? ? "darwin" : "linux"}-#{Hardware::CPU.arm? ? "arm64" : "x64"}"
    resource("sandhold").stage do
      (libexec/"lib/node_modules/sandhold-#{platform}").install Dir["*"]
    end
    chmod 0755, libexec/"lib/node_modules/sandhold-#{platform}/bin/sandhold"
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  service do
    # No manifest: the server hosts every agent in the sandbox that is not switched off, and it
    # re-reads the sandbox at every start — so an agent created tomorrow needs no change here.
    run [opt_bin/"${slug}", "serve"]
    # Not :always. A configuration fault has to stop this once rather than relaunch it thirty times
    # an hour into a log nobody opens. ${slug} status is where the reason shows up.
    keep_alive crashed: true
    run_type :immediate
    working_dir Dir.home
    log_path "#{Dir.home}/${DEFAULT_BRAND.stateDir}/logs/server/out.log"
    error_log_path "#{Dir.home}/${DEFAULT_BRAND.stateDir}/logs/server/err.log"
  end

  def caveats
    <<~EOS
      Start the always-on server, then create an agent:

        brew services start ${slug}
        ${slug} init

      Homebrew does not start a service at install time, so nothing is running yet. Anything
      that needs a host will offer to start one for you; ${slug} daemon uninstall undoes that.

      Use either brew services or ${slug} daemon install, not both. They write different
      service definitions, and two hosts would contend for the same agents.

      The agent's state lives in ~/${DEFAULT_BRAND.stateDir}. Secrets are read from a .env beside
      each agent's manifest and are never written into a service definition.
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/${slug} --version")
    sandhold = Dir[libexec/"lib/node_modules/sandhold-*/bin/sandhold"].first
    assert_equal "sandhold #{version}", shell_output("#{sandhold} --version").strip
    (testpath/"agent.yaml").write <<~YAML
      apiVersion: ${DEFAULT_BRAND.apiVersion}
      id: brewtest
      name: Brew Test
      model:
        main:
          id: deepseek-v4-pro
          baseUrl: https://api.deepseek.com/v1
          apiKeyEnv: MODEL_API_KEY
    YAML
    ENV["MODEL_API_KEY"] = "not-used-by-validate"
    assert_match "brewtest", shell_output("#{bin}/${slug} validate #{testpath}/agent.yaml --json")
  end
end
`)
