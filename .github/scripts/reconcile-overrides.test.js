/**
 * Tests for reconcile-overrides.js.
 *
 * Regression coverage: the audit workflow bumped the `fast-xml-parser`
 * override from 5.7.0 to 5.12.0 (PR #71). fast-xml-parser 5.12.0 depends on
 * `fast-xml-builder ^1.3.1`, but the older `fast-xml-builder: 1.1.7` override
 * from an earlier run was left as is, so check-override-ranges.js failed in CI
 * with:
 *   fast-xml-builder@1.1.7 does not satisfy fast-xml-parser@5.12.0 dependencies "^1.3.1"
 *
 * Second regression (2026-12-02, PR #74): the audit added the override
 * `"react-router@^7": "7.18.5"`, but the only dependent, the direct dependency
 * react-router-dom@7.18.2, depends on react-router "7.18.2" exactly, so no
 * override version could fit and the run failed. The fix by hand was to bump
 * react-router-dom to 7.18.5 and drop the override; the script now does that.
 *
 * The pure `reconcileOverrides` takes the registry's version list and
 * per-version manifests as functions, so most tests run offline. The CLI tests
 * stub `npm` on PATH the same way add-audit-overrides.test.js does.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { reconcileOverrides, overrideKeyFor, directBumpLine } from "./reconcile-overrides.js";
import { findOverrideMismatches } from "./check-override-ranges.js";

const SCRIPT = resolve(process.cwd(), ".github/scripts/reconcile-overrides.js");
const CHECK_SCRIPT = resolve(process.cwd(), ".github/scripts/check-override-ranges.js");

/** Builds a lockfileVersion 3 object from { path: { version, dependencies, ... } }. */
const lock = (packages) => ({ lockfileVersion: 3, packages: { "": {}, ...packages } });

const FAST_XML_BUILDER_VERSIONS = ["1.1.5", "1.1.6", "1.1.7", "1.1.8", "1.2.0", "1.3.0", "1.3.1", "1.3.2"];

// functions/ after PR #71: fast-xml-parser bumped, fast-xml-builder stale.
const fastXmlAfterBump = () => ({
  pkg: {
    name: "functions",
    overrides: { "fast-xml-parser": "5.12.0", protobufjs: "7.6.5", "fast-xml-builder": "1.1.7" },
    dependencies: { "firebase-admin": "14.5.0" },
  },
  lockfile: lock({
    "node_modules/fast-xml-parser": {
      version: "5.12.0",
      dependencies: { "fast-xml-builder": "^1.3.1", strnum: "^2.5.1" },
    },
    "node_modules/fast-xml-builder": { version: "1.1.7" },
    "node_modules/strnum": { version: "2.5.1" },
    "node_modules/protobufjs": { version: "7.6.5" },
  }),
});

const versionsFor = (table) => (name) => table[name] ?? null;

describe("reconcileOverrides", () => {
  it("bumps a stale override to the lowest published version in the dependent's new range (PR #71)", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    const { overrides, bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "fast-xml-builder": FAST_XML_BUILDER_VERSIONS }),
    });
    expect(bumped).toEqual([
      {
        name: "fast-xml-builder",
        from: "1.1.7",
        to: "1.3.1",
        dependents: ['fast-xml-parser@5.12.0 dependencies "^1.3.1"'],
      },
    ]);
    expect(unresolved).toEqual([]);
    expect(overrides).toEqual({
      "fast-xml-parser": "5.12.0",
      protobufjs: "7.6.5",
      "fast-xml-builder": "1.3.1",
    });
    // Does not mutate the input.
    expect(pkg.overrides["fast-xml-builder"]).toBe("1.1.7");
  });

  it("leaves the check clean once the lockfile picks up the bumped override", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    const { overrides } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "fast-xml-builder": FAST_XML_BUILDER_VERSIONS }),
    });
    lockfile.packages["node_modules/fast-xml-builder"].version = overrides["fast-xml-builder"];
    expect(findOverrideMismatches({ ...pkg, overrides }, lockfile)).toEqual([]);
  });

  it("does nothing when every override is already in range", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    pkg.overrides["fast-xml-builder"] = "1.3.1";
    lockfile.packages["node_modules/fast-xml-builder"].version = "1.3.1";
    const result = reconcileOverrides(pkg, lockfile, {
      versionsFor: () => {
        throw new Error("registry must not be queried");
      },
    });
    expect(result).toEqual({ overrides: pkg.overrides, bumped: [], directBumped: [], unresolved: [] });
  });

  it("picks a version that satisfies every dependent of the copy, not only the mismatched one", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    // A second dependent is satisfied today but excludes 1.3.1 and 1.3.2.
    lockfile.packages["node_modules/other"] = {
      version: "1.0.0",
      dependencies: { "fast-xml-builder": ">=1.1.0 <1.3.1 || >=1.3.3" },
    };
    const { bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "fast-xml-builder": [...FAST_XML_BUILDER_VERSIONS, "1.3.3"] }),
    });
    expect(unresolved).toEqual([]);
    expect(bumped[0].to).toBe("1.3.3");
  });

  it("never crosses a major line: body-parser 1.x into express 5 is left for a human", () => {
    const pkg = { overrides: { "body-parser": "1.20.9" } };
    const lockfile = lock({
      "node_modules/express": { version: "5.3.0", dependencies: { "body-parser": "^2.3.0" } },
      "node_modules/body-parser": { version: "1.20.9" },
    });
    const { overrides, bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "body-parser": ["1.20.9", "1.20.10", "2.3.0", "2.4.0"] }),
    });
    expect(bumped).toEqual([]);
    expect(overrides).toEqual({ "body-parser": "1.20.9" });
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({ name: "body-parser", installed: "1.20.9" });
    expect(unresolved[0].reason).toContain('no published version in ^1.20.9 satisfies "^2.3.0"');
    expect(unresolved[0].reason).toContain('express@5.3.0 dependencies "^2.3.0"');
  });

  it("treats 0.x minors as separate lines, like npm's caret", () => {
    const pkg = { overrides: { esbuild: "0.25.4" } };
    const lockfile = lock({
      "node_modules/vite": { version: "7.0.0", dependencies: { esbuild: "^0.28.0" } },
      "node_modules/esbuild": { version: "0.25.4" },
    });
    const { bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ esbuild: ["0.25.4", "0.25.5", "0.28.0"] }),
    });
    expect(bumped).toEqual([]);
    expect(unresolved[0].reason).toContain("^0.25.4");
  });

  it("never downgrades below the current override, since that would reintroduce the advisory", () => {
    const pkg = { overrides: { qs: "6.16.1" } };
    const lockfile = lock({
      "node_modules/old": { version: "1.0.0", dependencies: { qs: "~6.14.0" } },
      "node_modules/qs": { version: "6.16.1" },
    });
    const { bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ qs: ["6.14.0", "6.14.1", "6.16.1", "6.17.0"] }),
    });
    expect(bumped).toEqual([]);
    expect(unresolved).toHaveLength(1);
  });

  it("keeps a version-scoped key and only moves within its selector", () => {
    const pkg = { overrides: { "minimatch@^9": "9.0.7", "minimatch@^3": "3.1.2" } };
    const lockfile = lock({
      "node_modules/minimatch": { version: "9.0.7" },
      "node_modules/typescript-estree": { version: "8.0.0", dependencies: { minimatch: "^9.1.0" } },
      "node_modules/eslint": { version: "9.39.2", dependencies: { minimatch: "^3.1.2" } },
      "node_modules/eslint/node_modules/minimatch": { version: "3.1.2" },
    });
    const { overrides, bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ minimatch: ["3.1.2", "9.0.7", "9.1.0", "9.1.1", "10.0.0"] }),
    });
    expect(unresolved).toEqual([]);
    expect(bumped.map((b) => b.name)).toEqual(["minimatch@^9"]);
    expect(overrides).toEqual({ "minimatch@^9": "9.1.0", "minimatch@^3": "3.1.2" });
  });

  it("skips packages passed with --allow", () => {
    const pkg = { overrides: { "@grpc/grpc-js": "1.13.6" } };
    const lockfile = lock({
      "node_modules/@firebase/firestore": {
        version: "4.7.10",
        dependencies: { "@grpc/grpc-js": "~1.9.0" },
      },
      "node_modules/@grpc/grpc-js": { version: "1.13.6" },
    });
    const result = reconcileOverrides(pkg, lockfile, {
      allow: new Set(["@grpc/grpc-js"]),
      versionsFor: () => {
        throw new Error("registry must not be queried");
      },
    });
    expect(result).toEqual({ overrides: pkg.overrides, bumped: [], directBumped: [], unresolved: [] });
  });

  it("reports a range override and a nested override instead of guessing", () => {
    const pkg = {
      overrides: { "fast-xml-builder": "^1.1.7", express: { ".": "5.3.0", qs: "6.14.0" } },
    };
    const lockfile = lock({
      "node_modules/fast-xml-parser": { version: "5.12.0", dependencies: { "fast-xml-builder": "^1.3.1" } },
      "node_modules/fast-xml-builder": { version: "1.1.7" },
      "node_modules/express": { version: "5.3.0", dependencies: { qs: "^6.16.0" } },
      "node_modules/qs": { version: "6.14.0" },
    });
    const { overrides, bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "fast-xml-builder": FAST_XML_BUILDER_VERSIONS, qs: ["6.14.0", "6.16.1"] }),
    });
    expect(bumped).toEqual([]);
    expect(overrides).toEqual(pkg.overrides);
    expect(unresolved.map((u) => u.name).sort()).toEqual(["fast-xml-builder", "qs"]);
    expect(unresolved.find((u) => u.name === "fast-xml-builder").reason).toMatch(/not an exact version/);
    expect(unresolved.find((u) => u.name === "qs").reason).toMatch(/nested override/);
  });

  it("reports a registry failure instead of changing anything", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    const { overrides, bumped, unresolved } = reconcileOverrides(pkg, lockfile, {
      versionsFor: () => null,
    });
    expect(bumped).toEqual([]);
    expect(overrides).toEqual(pkg.overrides);
    expect(unresolved[0].reason).toMatch(/could not list published versions of fast-xml-builder/);
  });
});

// --- Direct dependency fallback (2026-12-02, react-router) ------------------

const REACT_ROUTER_VERSIONS = ["7.17.0", "7.18.0", "7.18.1", "7.18.2", "7.18.3", "7.18.4", "7.18.5", "7.18.6", "7.18.7"];

/** react-router-dom pins react-router to its own version, exactly. */
const reactRouterDomManifests = (versions = REACT_ROUTER_VERSIONS) =>
  Object.fromEntries(
    versions.map((v) => [
      `react-router-dom@${v}`,
      { version: v, dependencies: { "react-router": v }, peerDependencies: { react: ">=18", "react-dom": ">=18" } },
    ])
  );

// The root project on 2026-12-02, after add-audit-overrides.js added the
// override and the lockfile was regenerated.
const reactRouterAfterOverride = () => ({
  pkg: {
    name: "split-transactions",
    dependencies: { react: "19.1.0", "react-router-dom": "7.18.2" },
    overrides: { rollup: "4.59.0", "react-router@^7": "7.18.5" },
    devDependencies: { vite: "6.4.4" },
  },
  lockfile: lock({
    "node_modules/react-router-dom": { version: "7.18.2", dependencies: { "react-router": "7.18.2" } },
    "node_modules/react-router": { version: "7.18.5" },
    "node_modules/rollup": { version: "4.59.0" },
  }),
});

/** Registry stub that records every per-version manifest lookup. */
function registry({ versions, manifests }) {
  const lookups = [];
  return {
    lookups,
    versionsFor: (name) => versions[name] ?? null,
    manifestFor: (name, version) => {
      lookups.push(`${name}@${version}`);
      return manifests[`${name}@${version}`] ?? null;
    },
  };
}

/** What `npm install --package-lock-only` would do to the fixture lockfile. */
function applyToFixture({ pkg, lockfile }, result, lockEdits = {}) {
  const next = JSON.parse(JSON.stringify(pkg));
  next.overrides = result.overrides;
  for (const b of result.directBumped) next[b.section][b.name] = b.to;
  const nextLock = JSON.parse(JSON.stringify(lockfile));
  for (const [path, entry] of Object.entries(lockEdits)) nextLock.packages[path] = entry;
  return { pkg: next, lockfile: nextLock };
}

describe("reconcileOverrides: bumping a direct dependency that pins the package", () => {
  it("bumps react-router-dom to the lowest version accepting the patched react-router and drops the override", () => {
    const fixture = reactRouterAfterOverride();
    const reg = registry({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS },
      manifests: reactRouterDomManifests(),
    });
    // Before: this is the mismatch that failed the run.
    expect(findOverrideMismatches(fixture.pkg, fixture.lockfile)).toHaveLength(1);

    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toEqual([
      {
        name: "react-router-dom",
        section: "dependencies",
        from: "7.18.2",
        to: "7.18.5",
        package: "react-router",
        patched: "7.18.5",
        fromRange: "7.18.2",
        toRange: "7.18.5",
        override: "react-router@^7",
        overrideRemoved: true,
      },
    ]);
    expect(result.bumped).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.overrides).toEqual({ rollup: "4.59.0" });
    // Lowest first, and it stops at the first version that fits.
    expect(reg.lookups).toEqual(["react-router-dom@7.18.3", "react-router-dom@7.18.4", "react-router-dom@7.18.5"]);
    // Does not mutate the input.
    expect(fixture.pkg.overrides).toEqual({ rollup: "4.59.0", "react-router@^7": "7.18.5" });
    expect(fixture.pkg.dependencies["react-router-dom"]).toBe("7.18.2");

    // After the lockfile is regenerated, the range check passes.
    const after = applyToFixture(fixture, result, {
      "node_modules/react-router-dom": { version: "7.18.5", dependencies: { "react-router": "7.18.5" } },
    });
    expect(after.pkg.dependencies["react-router-dom"]).toBe("7.18.5");
    expect(findOverrideMismatches(after.pkg, after.lockfile)).toEqual([]);
  });

  it("leaves it for a human when no published version of the dependent accepts the patched version", () => {
    const fixture = reactRouterAfterOverride();
    // react-router 7.18.5 is out, but react-router-dom stops at 7.18.4.
    const domVersions = REACT_ROUTER_VERSIONS.filter((v) => v < "7.18.5");
    const reg = registry({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": domVersions },
      manifests: reactRouterDomManifests(domVersions),
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.bumped).toEqual([]);
    expect(result.overrides).toEqual(fixture.pkg.overrides);
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0]).toMatchObject({ name: "react-router@^7", installed: "7.18.5" });
    // Today's message, plus why the direct dependency could not be bumped.
    expect(result.unresolved[0].reason).toContain('no published version in ^7.18.5 satisfies "7.18.2"');
    expect(result.unresolved[0].reason).toContain("review by hand");
    expect(result.unresolved[0].reason).toContain(
      "react-router-dom is a direct dependency, but no published version above 7.18.2 in ^7.18.2 accepts react-router@7.18.5"
    );
    // The range check still fails, as before.
    expect(findOverrideMismatches({ ...fixture.pkg, overrides: result.overrides }, fixture.lockfile)).toHaveLength(1);
  });

  it("changes nothing when the dependent is not a direct dependency", () => {
    const fixture = reactRouterAfterOverride();
    delete fixture.pkg.dependencies["react-router-dom"]; // now only a transitive dependency
    const withoutFallback = reconcileOverrides(fixture.pkg, fixture.lockfile, {
      versionsFor: versionsFor({ "react-router": REACT_ROUTER_VERSIONS }),
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, {
      versionsFor: versionsFor({ "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS }),
      manifestFor: () => {
        throw new Error("registry must not be queried for a transitive dependent");
      },
    });
    expect(result.directBumped).toEqual([]);
    expect(result.overrides).toEqual(fixture.pkg.overrides);
    expect(result.unresolved).toHaveLength(1);
    // Exactly the report produced before the fallback existed.
    expect(result.unresolved).toEqual(withoutFallback.unresolved);
    expect(result.unresolved[0].reason).toMatch(/review by hand$/);
  });

  it("does not treat a nested copy of a direct dependency's name as the direct dependency", () => {
    const fixture = reactRouterAfterOverride();
    // The top-level react-router-dom is fine; an older copy nested under
    // another package is the one that pins react-router.
    fixture.lockfile = lock({
      "node_modules/react-router-dom": { version: "7.18.5", dependencies: { "react-router": "7.18.5" } },
      "node_modules/legacy-shell": { version: "1.0.0", dependencies: { "react-router-dom": "7.18.2" } },
      "node_modules/legacy-shell/node_modules/react-router-dom": {
        version: "7.18.2",
        dependencies: { "react-router": "7.18.2" },
      },
      "node_modules/react-router": { version: "7.18.5" },
    });
    // A range the nested 7.18.2 also matches, so only its location tells the
    // two copies apart.
    fixture.pkg.dependencies["react-router-dom"] = "^7.18.0";
    const reg = registry({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS },
      manifests: reactRouterDomManifests(),
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.overrides).toEqual(fixture.pkg.overrides);
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].reason).toMatch(/review by hand$/);
    expect(reg.lookups).toEqual([]);
  });

  it("never bumps a direct dependency across a major line, even if only the next major would fit", () => {
    const pkg = { dependencies: { widget: "2.4.0" }, overrides: { gear: "1.0.5" } };
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.0", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], widget: ["2.4.0", "2.4.1", "3.0.0"] },
      manifests: {
        "widget@2.4.1": { version: "2.4.1", dependencies: { gear: "1.0.1" } },
        "widget@3.0.0": { version: "3.0.0", dependencies: { gear: "^1.0.5" } },
      },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.overrides).toEqual({ gear: "1.0.5" });
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].reason).toContain("a major upgrade of widget is never applied automatically");
    // The next major was not even looked at.
    expect(reg.lookups).toEqual(["widget@2.4.1"]);
  });

  it("treats 0.x minors of the direct dependency as separate lines too", () => {
    const pkg = { devDependencies: { widget: "0.4.1" }, overrides: { gear: "1.0.5" } };
    const lockfile = lock({
      "node_modules/widget": { version: "0.4.1", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], widget: ["0.4.1", "0.5.0"] },
      manifests: { "widget@0.5.0": { version: "0.5.0", dependencies: { gear: "1.0.5" } } },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.unresolved).toHaveLength(1);
    expect(reg.lookups).toEqual([]);
  });

  it("never downgrades the direct dependency or picks a prerelease", () => {
    const pkg = { dependencies: { widget: "2.4.0" }, overrides: { gear: "1.0.5" } };
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.0", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], widget: ["2.3.0", "2.4.0", "2.5.0-beta.1"] },
      manifests: {
        "widget@2.3.0": { version: "2.3.0", dependencies: { gear: "^1.0.0" } },
        "widget@2.5.0-beta.1": { version: "2.5.0-beta.1", dependencies: { gear: "^1.0.0" } },
      },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.unresolved).toHaveLength(1);
    expect(reg.lookups).toEqual([]);
  });

  it("skips prereleases even when the installed dependent is itself a prerelease", () => {
    // ^2.4.1-beta.1 matches 2.4.1-beta.2, so the caret line alone would let it in.
    const pkg = { dependencies: { widget: "2.4.1-beta.1" }, overrides: { gear: "1.0.5" } };
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.1-beta.1", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], widget: ["2.4.1-beta.1", "2.4.1-beta.2", "2.4.1"] },
      manifests: {
        "widget@2.4.1-beta.2": { version: "2.4.1-beta.2", dependencies: { gear: "1.0.5" } },
        "widget@2.4.1": { version: "2.4.1", dependencies: { gear: "1.0.5" } },
      },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped.map((b) => `${b.name}@${b.to}`)).toEqual(["widget@2.4.1"]);
    expect(reg.lookups).toEqual(["widget@2.4.1"]);
  });

  it("keeps the override when the dependent's new range still allows an unpatched version", () => {
    // widget 2.4.0 asks for gear ~1.0.0, which excludes the patched 1.2.3.
    // widget 2.5.0 and 2.6.0 ask for ^1.1.0: 1.2.3 fits, but so would the
    // vulnerable 1.1.0, so the override has to stay to do the patching.
    const fixture = {
      pkg: { devDependencies: { widget: "^2.4.0" }, overrides: { gear: "1.2.3" } },
      lockfile: lock({
        "node_modules/widget": { version: "2.4.0", dependencies: { gear: "~1.0.0" } },
        "node_modules/gear": { version: "1.2.3" },
      }),
    };
    const reg = registry({
      versions: { gear: ["1.0.0", "1.1.0", "1.2.3"], widget: ["2.4.0", "2.4.1", "2.5.0", "2.6.0"] },
      manifests: {
        "widget@2.4.1": { version: "2.4.1", dependencies: { gear: "~1.0.0" } },
        "widget@2.5.0": { version: "2.5.0", dependencies: { gear: "^1.1.0" } },
        "widget@2.6.0": { version: "2.6.0", dependencies: { gear: "^1.1.0" } },
      },
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.unresolved).toEqual([]);
    expect(result.directBumped).toEqual([
      {
        name: "widget",
        section: "devDependencies",
        from: "2.4.0",
        to: "2.5.0", // the lowest that fits, not the latest
        package: "gear",
        patched: "1.2.3",
        fromRange: "~1.0.0",
        toRange: "^1.1.0",
        override: "gear",
        overrideRemoved: false,
      },
    ]);
    expect(result.overrides).toEqual({ gear: "1.2.3" });
    const after = applyToFixture(fixture, result, {
      "node_modules/widget": { version: "2.5.0", dependencies: { gear: "^1.1.0" } },
    });
    expect(after.pkg.devDependencies.widget).toBe("2.5.0"); // pinned exactly
    expect(findOverrideMismatches(after.pkg, after.lockfile)).toEqual([]);
  });

  it("keeps the override when another dependent of the package could still resolve below the patched version", () => {
    const fixture = reactRouterAfterOverride();
    fixture.lockfile.packages["node_modules/other-router-user"] = {
      version: "1.0.0",
      dependencies: { "react-router": "^7.0.0" },
    };
    const reg = registry({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS },
      manifests: reactRouterDomManifests(),
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toHaveLength(1);
    expect(result.directBumped[0]).toMatchObject({ name: "react-router-dom", to: "7.18.5", overrideRemoved: false });
    expect(result.overrides).toEqual(fixture.pkg.overrides);
  });

  it("changes nothing when the registry cannot say what a candidate version depends on", () => {
    const fixture = reactRouterAfterOverride();
    const reg = registry({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS },
      manifests: {}, // every lookup fails
    });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.overrides).toEqual(fixture.pkg.overrides);
    expect(result.unresolved[0].reason).toContain(
      "could not read what the direct dependency react-router-dom@7.18.3 depends on"
    );
    // It stops at the first failure rather than skipping to a higher version.
    expect(reg.lookups).toEqual(["react-router-dom@7.18.3"]);
  });

  it("changes nothing when the direct dependency's published versions cannot be listed", () => {
    const fixture = reactRouterAfterOverride();
    const reg = registry({ versions: { "react-router": REACT_ROUTER_VERSIONS }, manifests: reactRouterDomManifests() });
    const result = reconcileOverrides(fixture.pkg, fixture.lockfile, reg);
    expect(result.directBumped).toEqual([]);
    expect(result.unresolved[0].reason).toContain(
      "could not list published versions of the direct dependency react-router-dom"
    );
  });

  it("skips a candidate that no longer declares the package or declares a non-semver spec", () => {
    const pkg = { dependencies: { widget: "2.4.0" }, overrides: { gear: "1.0.5" } };
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.0", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], widget: ["2.4.0", "2.4.1", "2.4.2", "2.4.3"] },
      manifests: {
        "widget@2.4.1": {}, // no dependency fields at all
        "widget@2.4.2": { version: "2.4.2", dependencies: { gear: "github:someone/gear" } },
        "widget@2.4.3": { version: "2.4.3", dependencies: { gear: "1.0.5" } },
      },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped.map((b) => `${b.name}@${b.to}`)).toEqual(["widget@2.4.3"]);
  });

  it("leaves a direct dependency alone when it is not declared as a matching semver range, or is itself overridden", () => {
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.0", dependencies: { gear: "1.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
    });
    const reg = () =>
      registry({
        versions: { gear: ["1.0.0", "1.0.5"], widget: ["2.4.0", "2.4.1"] },
        manifests: { "widget@2.4.1": { version: "2.4.1", dependencies: { gear: "1.0.5" } } },
      });

    const fromGit = reconcileOverrides(
      { dependencies: { widget: "github:someone/widget#v2.4.0" }, overrides: { gear: "1.0.5" } },
      lockfile,
      reg()
    );
    expect(fromGit.directBumped).toEqual([]);
    expect(fromGit.unresolved[0].reason).toContain("not a semver range matching the installed 2.4.0");

    const overridden = reconcileOverrides(
      { dependencies: { widget: "2.4.0" }, overrides: { gear: "1.0.5", widget: "2.4.0" } },
      lockfile,
      reg()
    );
    expect(overridden.directBumped).toEqual([]);
    expect(overridden.overrides).toEqual({ gear: "1.0.5", widget: "2.4.0" });
    expect(overridden.unresolved[0].reason).toContain("widget is a direct dependency but is itself overridden");
  });

  it("does not send one direct dependency to two different versions for two overrides", () => {
    const pkg = { dependencies: { widget: "2.4.0" }, overrides: { gear: "1.0.5", cog: "3.0.2" } };
    const lockfile = lock({
      "node_modules/widget": { version: "2.4.0", dependencies: { gear: "1.0.0", cog: "3.0.0" } },
      "node_modules/gear": { version: "1.0.5" },
      "node_modules/cog": { version: "3.0.2" },
    });
    const reg = registry({
      versions: { gear: ["1.0.0", "1.0.5"], cog: ["3.0.0", "3.0.2"], widget: ["2.4.0", "2.4.1", "2.4.2"] },
      manifests: {
        // 2.4.1 fits gear only; 2.4.2 fits cog only.
        "widget@2.4.1": { version: "2.4.1", dependencies: { gear: "1.0.5", cog: "3.0.0" } },
        "widget@2.4.2": { version: "2.4.2", dependencies: { gear: "1.0.6", cog: "3.0.2" } },
      },
    });
    const result = reconcileOverrides(pkg, lockfile, reg);
    expect(result.directBumped.map((b) => `${b.name}@${b.to} for ${b.package}`)).toEqual(["widget@2.4.1 for gear"]);
    expect(result.unresolved.map((u) => u.name)).toEqual(["cog"]);
    expect(result.overrides).toEqual({ cog: "3.0.2" });
  });

  it("still prefers moving the override when a version in its line fits, without touching the dependent", () => {
    const { pkg, lockfile } = fastXmlAfterBump();
    pkg.dependencies["fast-xml-parser"] = "5.12.0"; // make the dependent a direct dependency
    const result = reconcileOverrides(pkg, lockfile, {
      versionsFor: versionsFor({ "fast-xml-builder": FAST_XML_BUILDER_VERSIONS }),
      manifestFor: () => {
        throw new Error("registry must not be queried");
      },
    });
    expect(result.bumped.map((b) => `${b.name}@${b.to}`)).toEqual(["fast-xml-builder@1.3.1"]);
    expect(result.directBumped).toEqual([]);
  });
});

describe("directBumpLine", () => {
  it("names the bumped dependency, both versions, the reason and what happened to the override", () => {
    const fixture = reactRouterAfterOverride();
    const { directBumped } = reconcileOverrides(
      fixture.pkg,
      fixture.lockfile,
      registry({
        versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": REACT_ROUTER_VERSIONS },
        manifests: reactRouterDomManifests(),
      })
    );
    expect(directBumpLine(directBumped[0])).toBe(
      "- **react-router-dom** `7.18.2` → `7.18.5` in dependencies (a direct dependency, bumped for what it depends on):" +
        ' react-router-dom@7.18.2 requires react-router "7.18.2", which excludes the patched react-router@7.18.5;' +
        ' react-router-dom@7.18.5 requires "7.18.5".' +
        " The `react-router@^7` override was removed: after this bump nothing accepts a version below 7.18.5, so it is not needed."
    );
    expect(directBumpLine({ ...directBumped[0], overrideRemoved: false })).toContain(
      "The `react-router@^7` override is kept and now fits every dependent's range."
    );
  });
});

describe("overrideKeyFor", () => {
  it("prefers the flat key and otherwise matches the selector of a scoped key", () => {
    expect(overrideKeyFor({ minimatch: "9.0.7" }, "minimatch", "9.0.7")).toBe("minimatch");
    expect(overrideKeyFor({ "minimatch@^9": "9.0.7", "minimatch@^3": "3.1.2" }, "minimatch", "3.1.2")).toBe(
      "minimatch@^3"
    );
    expect(overrideKeyFor({ "minimatch@^9": "9.0.7" }, "minimatch", "3.1.2")).toBeNull();
    expect(overrideKeyFor({ "@scope/pkg@2": "2.0.1" }, "@scope/pkg", "2.0.1")).toBe("@scope/pkg@2");
    expect(overrideKeyFor({ express: { ".": "5.3.0" } }, "express", "5.3.0")).toBeNull();
  });
});

describe("reconcile-overrides CLI", () => {
  let workdir;
  let binDir;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), "reconcile-test-"));
    binDir = join(workdir, "bin");
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  /** Writes a project dir and a fake `npm` that answers `npm view <pkg> versions --json`. */
  function project({ pkg, lockfile }, publishedVersions, raw = null) {
    const dir = join(workdir, "functions");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), raw ?? JSON.stringify(pkg));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lockfile));
    const npmPath = join(binDir, "npm");
    writeFileSync(
      npmPath,
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(publishedVersions))});\n`
    );
    chmodSync(npmPath, 0o755);
    return dir;
  }

  function cli(args) {
    try {
      const stdout = execFileSync("node", [SCRIPT, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      });
      return { code: 0, stdout };
    } catch (err) {
      return { code: err.status, stdout: err.stdout, stderr: err.stderr };
    }
  }

  it("rewrites package.json and prints a JSON summary for the PR body", () => {
    const dir = project(fastXmlAfterBump(), FAST_XML_BUILDER_VERSIONS);
    const { code, stdout } = cli(["--allow", "@grpc/grpc-js", dir]);
    expect(code).toBe(0);
    const summary = JSON.parse(stdout);
    expect(summary.bumped).toEqual([
      {
        name: "fast-xml-builder",
        from: "1.1.7",
        to: "1.3.1",
        dependents: ['fast-xml-parser@5.12.0 dependencies "^1.3.1"'],
      },
    ]);
    expect(summary.unresolved).toEqual([]);
    const written = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(written.overrides["fast-xml-builder"]).toBe("1.3.1");
    expect(written.overrides["fast-xml-parser"]).toBe("5.12.0");
  });

  it("ignores prerelease versions from the registry", () => {
    const dir = project(fastXmlAfterBump(), ["1.1.7", "1.3.1-beta.1", "1.3.1"]);
    const { stdout } = cli([dir]);
    expect(JSON.parse(stdout).bumped[0].to).toBe("1.3.1");
  });

  it("leaves package.json byte-for-byte alone when nothing needs reconciling", () => {
    const fixture = fastXmlAfterBump();
    fixture.pkg.overrides["fast-xml-builder"] = "1.3.1";
    fixture.lockfile.packages["node_modules/fast-xml-builder"].version = "1.3.1";
    const raw = JSON.stringify(fixture.pkg, null, 4) + "\n"; // unusual formatting on purpose
    const dir = project(fixture, FAST_XML_BUILDER_VERSIONS, raw);
    const { code, stdout } = cli([dir]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ bumped: [], directBumped: [], unresolved: [] });
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
  });

  it("exits 0 but reports an unresolved override, leaving the range check to fail", () => {
    const fixture = {
      pkg: { overrides: { "body-parser": "1.20.9" } },
      lockfile: lock({
        "node_modules/express": { version: "5.3.0", dependencies: { "body-parser": "^2.3.0" } },
        "node_modules/body-parser": { version: "1.20.9" },
      }),
    };
    const dir = project(fixture, ["1.20.9", "2.3.0"]);
    const { code, stdout } = cli([dir]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).unresolved[0].name).toBe("body-parser");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).overrides["body-parser"]).toBe("1.20.9");
  });

  it("requires exactly one project dir", () => {
    expect(cli([]).code).toBe(1);
    expect(cli(["a", "b"]).code).toBe(1);
  });

  describe("bumping a direct dependency (2026-12-02, react-router)", () => {
    /**
     * Replaces the fake `npm` with one that answers from a table, the way the
     * real one does:
     *   npm view <pkg> versions --json                 -> the version list
     *   npm view <pkg>@<version> <field>... --json     -> the requested fields
     *     that exist, as an object, or the bare value when only one exists
     *     (so a package without dependencies answers with its version string);
     *     an unknown version exits 1, like a registry 404.
     * Every call is appended to npm-calls.log.
     */
    function tableNpm({ versions, manifests }) {
      const log = join(workdir, "npm-calls.log");
      const npmPath = join(binDir, "npm");
      writeFileSync(
        npmPath,
        `#!/usr/bin/env node
const { appendFileSync } = require("fs");
const table = ${JSON.stringify({ versions, manifests })};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const [cmd, spec, ...rest] = args;
const fields = rest.filter((a) => a !== "--json");
if (cmd !== "view") process.exit(1);
let answer;
if (fields.length === 1 && fields[0] === "versions") {
  answer = table.versions[spec];
} else {
  const manifest = table.manifests[spec];
  if (manifest) {
    const present = fields.filter((f) => manifest[f] !== undefined);
    answer = present.length === 1 ? manifest[present[0]] : Object.fromEntries(present.map((f) => [f, manifest[f]]));
  }
}
if (answer === undefined) process.exit(1);
process.stdout.write(JSON.stringify(answer));
`
      );
      chmodSync(npmPath, 0o755);
      return () => readFileSync(log, "utf8").trim().split("\n");
    }

    const check = (dir) => {
      try {
        execFileSync("node", [CHECK_SCRIPT, dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return 0;
      } catch (err) {
        return err.status;
      }
    };

    const registryTable = (domVersions = REACT_ROUTER_VERSIONS) => ({
      versions: { "react-router": REACT_ROUTER_VERSIONS, "react-router-dom": domVersions },
      manifests: reactRouterDomManifests(domVersions),
    });

    it("bumps the dependency in package.json, removes the override, and the range check then passes", () => {
      const fixture = reactRouterAfterOverride();
      const dir = project(fixture, []);
      const calls = tableNpm(registryTable());
      expect(check(dir)).toBe(1); // the failure from the 2026-12-02 run

      const { code, stdout } = cli(["--allow", "@grpc/grpc-js", dir]);
      expect(code).toBe(0);
      const summary = JSON.parse(stdout);
      expect(summary.bumped).toEqual([]);
      expect(summary.unresolved).toEqual([]);
      expect(summary.directBumped).toEqual([
        {
          name: "react-router-dom",
          section: "dependencies",
          from: "7.18.2",
          to: "7.18.5",
          package: "react-router",
          patched: "7.18.5",
          fromRange: "7.18.2",
          toRange: "7.18.5",
          override: "react-router@^7",
          overrideRemoved: true,
        },
      ]);

      const written = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      expect(written).toEqual({
        name: "split-transactions",
        dependencies: { react: "19.1.0", "react-router-dom": "7.18.5" },
        overrides: { rollup: "4.59.0" },
        devDependencies: { vite: "6.4.4" },
      });
      // Key order is kept, so the diff is the two lines that changed.
      expect(Object.keys(written)).toEqual(["name", "dependencies", "overrides", "devDependencies"]);

      // Only versions on the current major line above 7.18.2 were looked up,
      // each one by exact version.
      expect(calls().filter((c) => c.startsWith("view react-router-dom@"))).toEqual(
        ["7.18.3", "7.18.4", "7.18.5"].map(
          (v) => `view react-router-dom@${v} version dependencies optionalDependencies peerDependencies --json`
        )
      );

      // What `npm install --package-lock-only` then does to the lockfile.
      fixture.lockfile.packages["node_modules/react-router-dom"] = {
        version: "7.18.5",
        dependencies: { "react-router": "7.18.5" },
      };
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify(fixture.lockfile));
      expect(check(dir)).toBe(0);
    });

    it("leaves package.json byte-for-byte alone when no version of the dependent fits, and the check still fails", () => {
      const fixture = reactRouterAfterOverride();
      const raw = JSON.stringify(fixture.pkg, null, 2) + "\n";
      const dir = project(fixture, [], raw);
      tableNpm(registryTable(REACT_ROUTER_VERSIONS.filter((v) => v < "7.18.5")));

      const { code, stdout } = cli([dir]);
      expect(code).toBe(0);
      const summary = JSON.parse(stdout);
      expect(summary.directBumped).toEqual([]);
      expect(summary.unresolved).toHaveLength(1);
      expect(summary.unresolved[0].name).toBe("react-router@^7");
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
      expect(check(dir)).toBe(1);
    });

    it("does not bump to a new major of the dependent", () => {
      const fixture = reactRouterAfterOverride();
      const raw = JSON.stringify(fixture.pkg, null, 2) + "\n";
      const dir = project(fixture, [], raw);
      // Invented data: nothing on 7.x fits, and an 8.0.0 that would.
      const table = registryTable(["7.18.2", "7.18.3", "8.0.0"]);
      table.manifests["react-router-dom@8.0.0"].dependencies["react-router"] = "^7.18.5";
      const calls = tableNpm(table);

      const summary = JSON.parse(cli([dir]).stdout);
      expect(summary.directBumped).toEqual([]);
      expect(summary.unresolved).toHaveLength(1);
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
      expect(calls().some((c) => c.includes("react-router-dom@8.0.0"))).toBe(false);
    });

    it("leaves a transitive dependent alone", () => {
      const fixture = reactRouterAfterOverride();
      delete fixture.pkg.dependencies["react-router-dom"];
      const raw = JSON.stringify(fixture.pkg, null, 2) + "\n";
      const dir = project(fixture, [], raw);
      const calls = tableNpm(registryTable());

      const summary = JSON.parse(cli([dir]).stdout);
      expect(summary.directBumped).toEqual([]);
      expect(summary.unresolved).toHaveLength(1);
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
      expect(calls()).toEqual(["view react-router versions --json"]);
    });

    it("reads npm's bare-value answer for a version without dependencies as 'declares nothing'", () => {
      const fixture = reactRouterAfterOverride();
      const dir = project(fixture, []);
      const table = registryTable();
      // 7.18.3 has no dependency fields, so npm prints just "7.18.3".
      table.manifests["react-router-dom@7.18.3"] = { version: "7.18.3" };
      tableNpm(table);
      const summary = JSON.parse(cli([dir]).stdout);
      expect(summary.directBumped.map((b) => b.to)).toEqual(["7.18.5"]);
    });

    it("does not trust an answer for a different version than it asked for", () => {
      const fixture = reactRouterAfterOverride();
      const raw = JSON.stringify(fixture.pkg, null, 2) + "\n";
      const dir = project(fixture, [], raw);
      const table = registryTable();
      // Asked for 7.18.3, the registry stub answers with 7.18.5's manifest.
      table.manifests["react-router-dom@7.18.3"] = table.manifests["react-router-dom@7.18.5"];
      tableNpm(table);
      const summary = JSON.parse(cli([dir]).stdout);
      expect(summary.directBumped).toEqual([]);
      expect(summary.unresolved[0].reason).toContain("could not read what the direct dependency react-router-dom@7.18.3");
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
    });
  });
});
