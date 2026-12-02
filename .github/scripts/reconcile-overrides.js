#!/usr/bin/env node

/**
 * Reconciles `overrides` in package.json with the ranges their dependents
 * declare, after the security audit has bumped overrides.
 *
 * Bumping one override can move another one out of range: PR #71 raised the
 * `fast-xml-parser` override from 5.7.0 to 5.12.0, which depends on
 * `fast-xml-builder ^1.3.1`, while the older `fast-xml-builder: 1.1.7`
 * override stayed behind, so check-override-ranges.js failed in CI.
 *
 * For each overridden package that no longer satisfies a dependent, this
 * script bumps the override to the lowest published version that
 *   - is >= the current override, so the advisory it was added for stays
 *     fixed, and on the same caret line (^current), so a major (or 0.x minor)
 *     line is never crossed automatically, matching add-audit-overrides.js;
 *   - satisfies every dependent of that copy, not just the mismatched ones,
 *     so the bump does not create a new mismatch;
 *   - for a scoped key such as "minimatch@^9", still matches the selector.
 *
 * When no such version exists because a dependent pins the package too tightly
 * (react-router-dom 7.18.2 depends on react-router "7.18.2" exactly, so the
 * patched "react-router@^7": "7.18.5" override can never fit), and that
 * dependent is a direct dependency of the project, the dependent is bumped
 * instead, to the lowest published version that
 *   - is above the installed one and on the same caret line (^installed), so a
 *     major (or 0.x minor) upgrade of a direct dependency is never automatic;
 *   - declares a range for the overridden package that the patched version
 *     satisfies, as read from the registry for that exact version.
 * The override is then removed if it has become redundant (no dependent accepts
 * anything below the patched version any more); otherwise it stays, and now
 * fits. The bump is pinned to an exact version, like add-audit-overrides.js.
 * A new mismatch the bumped dependent introduces with some other override is
 * not predicted here; check-override-ranges.js catches it after the lockfile
 * is regenerated.
 *
 * Anything else (a different major line, a range override, a nested override,
 * a dependent that is not a direct dependency) is reported for a human;
 * check-override-ranges.js then fails on it.
 *
 * Usage: node reconcile-overrides.js [--allow <name>]... <project-dir>
 *
 * --allow <name> skips that package, for a mismatch kept on purpose (the same
 * flag check-override-ranges.js takes). Writes package.json in place when
 * something changed and prints a JSON summary to stdout:
 *   {
 *     bumped: [{ name, from, to, dependents }],
 *     directBumped: [{ name, section, from, to, package, patched, fromRange,
 *                      toRange, override, overrideRemoved }],
 *     unresolved: [{ name, installed, reason }]
 *   }
 */

import { readFileSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { join } from "path";
import { pathToFileURL } from "url";
import semver from "semver";
import {
  DEP_FIELDS,
  overriddenNames,
  overrideDependents,
  parseArgs,
  parseOverrideKey,
} from "./check-override-ranges.js";

// Where a direct dependency may be bumped. Checked in this order.
const DIRECT_SECTIONS = ["dependencies", "devDependencies"];

/**
 * Finds the override key that pins `installed` for `name`: the flat key
 * "name", or a scoped key "name@<selector>" whose selector the installed
 * version matches. Returns null for nested (object) overrides.
 */
export function overrideKeyFor(overrides = {}, name, installed) {
  for (const key of Object.keys(overrides)) {
    const [keyName, selector] = parseOverrideKey(key);
    if (keyName !== name || typeof overrides[key] !== "string") continue;
    if (selector === null) return key;
    if (semver.validRange(selector) && semver.satisfies(installed, selector)) return key;
  }
  return null;
}

/** Published stable versions of a package, lowest first, or null on failure. */
export function publishedVersions(name) {
  try {
    // execFileSync (not exec) avoids shell injection from the name.
    const out = execFileSync("npm", ["view", name, "versions", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out);
    const versions = Array.isArray(parsed) ? parsed : [parsed];
    return versions.filter((v) => semver.valid(v) && !semver.prerelease(v)).sort(semver.compare);
  } catch {
    return null;
  }
}

/**
 * The dependency fields one published version declares, as
 * { dependencies?, optionalDependencies?, peerDependencies? }, or null when the
 * registry cannot be read or answers for a different version.
 *
 * `version` is requested with the fields because `npm view` prints a bare
 * value when only one of the requested fields exists: asking for it too makes
 * the answer either the version string alone (no dependency fields) or an
 * object keyed by field, and lets the reply be checked against the request.
 */
export function publishedManifest(name, version) {
  try {
    // execFileSync (not exec) avoids shell injection from the name.
    const out = execFileSync("npm", ["view", `${name}@${version}`, "version", ...DEP_FIELDS, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out);
    if (parsed === version) return {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.version === version) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

const describeDependent = (e) =>
  `${e.dependent}${e.dependentVersion ? "@" + e.dependentVersion : ""} ${e.field} "${e.range}"`;

const accepts = (range, version) =>
  typeof range === "string" &&
  semver.validRange(range) !== null &&
  semver.satisfies(version, range, { includePrerelease: true });

/**
 * Plans the fallback for an override that cannot move into range: bump each
 * mismatched dependent that is a direct dependency to the lowest published
 * version, on its current caret line, whose declared range accepts `patched`.
 *
 * All or nothing: returns { bumps: [{ path, ranges, report }] } when every
 * mismatched dependent can be bumped (`ranges` are the ranges the new version
 * declares, `report` the summary entry), otherwise { reason }, where reason is null if a dependent is simply
 * not a direct dependency (nothing to add to the report) and a sentence for
 * the report if it is one but could not be bumped.
 * `planned` holds bumps already chosen for other overrides in this run, so one
 * dependent is never sent to two different versions.
 */
function planDirectBumps({ packageJson, name, patched, edges, versionsFor, manifestFor, planned }) {
  const overridden = overriddenNames(packageJson.overrides);
  const bumps = [];
  const paths = new Set(edges.filter((e) => !e.satisfied).map((e) => e.dependentPath));

  for (const path of paths) {
    // Every edge from this dependent to the package, satisfied or not: the
    // new version must keep all of them in range.
    const own = edges.filter((e) => e.dependentPath === path);
    const { dependent, dependentVersion: from } = own[0];
    const section = DIRECT_SECTIONS.find((s) => typeof packageJson[s]?.[dependent] === "string");
    // Only the top-level copy is the one package.json's entry installs.
    if (!section || path !== `node_modules/${dependent}`) return { reason: null };

    const declared = packageJson[section][dependent];
    if (!semver.valid(from) || !semver.validRange(declared) || !semver.satisfies(from, declared)) {
      return {
        reason: `${dependent} is a direct dependency declared as "${declared}", which is not a semver range matching the installed ${from}, so it was not bumped`,
      };
    }
    if (overridden.has(dependent)) {
      return { reason: `${dependent} is a direct dependency but is itself overridden, so it was not bumped` };
    }

    const versions = versionsFor(dependent);
    if (!versions) return { reason: `could not list published versions of the direct dependency ${dependent}` };

    const line = `^${from}`;
    const candidates = versions.filter(
      (v) =>
        semver.valid(v) &&
        !semver.prerelease(v) &&
        semver.gt(v, from) &&
        semver.satisfies(v, line) &&
        (!planned.has(dependent) || planned.get(dependent) === v)
    );
    let found = null;
    for (const v of [...candidates].sort(semver.compare)) {
      const manifest = manifestFor(dependent, v);
      if (!manifest) {
        return { reason: `could not read what the direct dependency ${dependent}@${v} depends on from the registry` };
      }
      const ranges = own.map((e) => manifest[e.field]?.[name]);
      if (ranges.every((r) => accepts(r, patched))) {
        found = { to: v, ranges };
        break;
      }
    }
    if (!found) {
      return {
        reason:
          `${dependent} is a direct dependency, but no published version above ${from} in ${line} accepts ${name}@${patched};` +
          ` a major upgrade of ${dependent} is never applied automatically`,
      };
    }

    bumps.push({
      path,
      ranges: found.ranges,
      report: {
        name: dependent,
        section,
        from,
        to: found.to,
        package: name,
        patched,
        fromRange: [...new Set(own.map((e) => e.range))].join(", "),
        toRange: [...new Set(found.ranges)].join(", "),
      },
    });
  }
  return { bumps };
}

/** True when `range` accepts nothing below `version`. */
function floorIsAtLeast(range, version) {
  const floor = semver.minVersion(range);
  return floor !== null && semver.gte(floor, version);
}

/**
 * Computes the override changes for one project. Pure: `versionsFor(name)`
 * supplies the registry's published versions and `manifestFor(name, version)`
 * the dependency fields of one published version, so tests can run offline.
 * Without `manifestFor`, direct dependencies are never bumped.
 * Returns { overrides, bumped, directBumped, unresolved } with a new overrides
 * object; the caller applies `directBumped` to dependencies/devDependencies.
 */
export function reconcileOverrides(packageJson, lockfile, { allow = new Set(), versionsFor, manifestFor } = {}) {
  const overrides = { ...(packageJson.overrides || {}) };
  const bumped = [];
  const directBumped = [];
  const unresolved = [];
  const planned = new Map(); // direct dependency name -> version it is bumped to

  // Group every dependent edge by the override key that governs the copy it
  // resolves to; only keys with at least one mismatch need work.
  const groups = new Map();
  for (const edge of overrideDependents(packageJson, lockfile)) {
    if (allow.has(edge.name)) continue;
    const key = overrideKeyFor(overrides, edge.name, edge.installed);
    if (key === null) {
      if (!edge.satisfied) {
        unresolved.push({
          name: edge.name,
          installed: edge.installed,
          reason: `no flat override pins this copy (nested override?); ${describeDependent(edge)} is not satisfied`,
        });
      }
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(edge);
  }

  for (const [key, edges] of groups) {
    const mismatched = edges.filter((e) => !e.satisfied);
    if (mismatched.length === 0) continue;
    const [name, selector] = parseOverrideKey(key);
    const current = overrides[key];
    const needs = mismatched.map(describeDependent);

    if (!semver.valid(current)) {
      unresolved.push({
        name: key,
        installed: current,
        reason: `override "${current}" is not an exact version; ${needs.join("; ")}`,
      });
      continue;
    }

    const versions = versionsFor(name);
    if (!versions) {
      unresolved.push({ name: key, installed: current, reason: `could not list published versions of ${name}` });
      continue;
    }

    const line = `^${current}`;
    const target = versions.find(
      (v) =>
        semver.satisfies(v, line) &&
        (selector === null || semver.satisfies(v, selector)) &&
        edges.every((e) => semver.satisfies(v, e.range, { includePrerelease: true }))
    );
    if (!target) {
      // The override cannot move. If the dependents in the way are direct
      // dependencies, a newer release of them may accept the patched version.
      const plan = manifestFor
        ? planDirectBumps({ packageJson, name, patched: current, edges, versionsFor, manifestFor, planned })
        : { reason: null };
      if (plan.bumps) {
        // The override is redundant once no dependent can resolve below the
        // patched version (an exact pin, or a range starting at it). Otherwise
        // it still does the patching, and now fits every range, so it stays.
        const bumpedPaths = new Set(plan.bumps.map((b) => b.path));
        const rangesAfter = [
          ...edges.filter((e) => !bumpedPaths.has(e.dependentPath)).map((e) => e.range),
          ...plan.bumps.flatMap((b) => b.ranges),
        ];
        const overrideRemoved = rangesAfter.every((r) => floorIsAtLeast(r, current));
        if (overrideRemoved) delete overrides[key];
        for (const { report } of plan.bumps) {
          planned.set(report.name, report.to);
          directBumped.push({ ...report, override: key, overrideRemoved });
        }
        continue;
      }
      unresolved.push({
        name: key,
        installed: current,
        reason:
          `no published version in ${line} satisfies ${[...new Set(edges.map((e) => `"${e.range}"`))].join(" and ")}` +
          ` (${needs.join("; ")}); the fix needs a different major line or dropping the override, so review by hand` +
          (plan.reason ? `; ${plan.reason}` : ""),
      });
      continue;
    }

    overrides[key] = target;
    bumped.push({ name: key, from: current, to: target, dependents: needs });
  }

  return { overrides, bumped, directBumped, unresolved };
}

/**
 * One Markdown list item for the audit PR body, saying which direct dependency
 * was bumped, why, and what happened to the override, so a reviewer does not
 * have to work it out from the diff.
 */
export function directBumpLine(b) {
  const override = b.overrideRemoved
    ? `The \`${b.override}\` override was removed: after this bump nothing accepts a version below ${b.patched}, so it is not needed.`
    : `The \`${b.override}\` override is kept and now fits every dependent's range.`;
  return (
    `- **${b.name}** \`${b.from}\` \u2192 \`${b.to}\` in ${b.section} (a direct dependency, bumped for what it depends on):` +
    ` ${b.name}@${b.from} requires ${b.package} "${b.fromRange}", which excludes the patched ${b.package}@${b.patched};` +
    ` ${b.name}@${b.to} requires "${b.toRange}". ${override}`
  );
}

function main(argv) {
  const { allow, dirs } = parseArgs(argv);
  if (dirs.length !== 1) {
    console.error("Usage: node reconcile-overrides.js [--allow <name>]... <project-dir>");
    return 1;
  }
  const [dir] = dirs;
  const packageFile = join(dir, "package.json");
  const packageJson = JSON.parse(readFileSync(packageFile, "utf8"));
  const lockfile = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  if (!lockfile.packages) {
    throw new Error(`${dir}/package-lock.json has no "packages" map (lockfileVersion 2+ required)`);
  }

  const { overrides, bumped, directBumped, unresolved } = reconcileOverrides(packageJson, lockfile, {
    allow,
    versionsFor: publishedVersions,
    manifestFor: publishedManifest,
  });

  if (bumped.length > 0 || directBumped.length > 0) {
    packageJson.overrides = overrides;
    // Pinned to an exact version, no range, like add-audit-overrides.js.
    for (const b of directBumped) packageJson[b.section][b.name] = b.to;
    writeFileSync(packageFile, JSON.stringify(packageJson, null, 2) + "\n");
  }
  for (const b of bumped) {
    console.error(`${dir}: bumped override ${b.name} ${b.from} -> ${b.to} for ${b.dependents.join("; ")}`);
  }
  for (const b of directBumped) {
    console.error(
      `${dir}: bumped direct dependency ${b.name} ${b.from} -> ${b.to} (${b.section}) so ${b.package}@${b.patched} fits;` +
        ` override ${b.override} ${b.overrideRemoved ? "removed" : "kept"}`
    );
  }
  for (const u of unresolved) {
    console.error(`${dir}: could not reconcile ${u.name}@${u.installed}: ${u.reason}`);
  }
  if (bumped.length === 0 && directBumped.length === 0 && unresolved.length === 0) {
    console.error(`${dir}: all overrides satisfy their dependents' ranges.`);
  }
  console.log(JSON.stringify({ bumped, directBumped, unresolved }, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = main(process.argv.slice(2));
}
