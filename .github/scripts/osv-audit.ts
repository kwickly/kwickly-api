import fs from 'fs';
import path from 'path';

/**
 * Normalized OSV Dependency Security Scanner for bun.lock (F47).
 *
 * Exit codes:
 *  0 = Scan succeeded; zero unapproved CRITICAL/HIGH advisories
 *  1 = Vulnerability policy failure (unapproved CRITICAL or HIGH advisory found)
 *  2 = Scanner execution failure or OSV advisory service unavailable (never a silent pass)
 */

interface ExceptionEntry {
  id: string;
  package: string;
  severity: string;
  reason: string;
  reviewBy: string;
}

function loadExceptions(rootDir: string): Map<string, ExceptionEntry> {
  const excPath = path.join(rootDir, 'osv-exceptions.json');
  const map = new Map<string, ExceptionEntry>();
  if (!fs.existsSync(excPath)) return map;
  const parsed = JSON.parse(fs.readFileSync(excPath, 'utf-8')) as { exceptions?: ExceptionEntry[] };
  for (const e of parsed.exceptions || []) {
    map.set(`${e.id}:${e.package}`, e);
  }
  return map;
}

async function main() {
  const rootDir = path.resolve(import.meta.dir, '../..');
  const lockPath = path.join(rootDir, 'bun.lock');
  const pkgPath = path.join(rootDir, 'package.json');

  if (!fs.existsSync(lockPath) || !fs.existsSync(pkgPath)) {
    console.error('SCANNER_ERROR: bun.lock or package.json not found');
    process.exit(2);
  }

  let lock: any;
  let pkgJson: any;
  try {
    const rawLock = fs.readFileSync(lockPath, 'utf-8').replace(/,(\s*[}\]])/g, '$1');
    lock = JSON.parse(rawLock);
    pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  } catch (err: any) {
    console.error(`SCANNER_ERROR: Failed to parse bun.lock or package.json: ${err?.message || err}`);
    process.exit(2);
  }

  const prodDirect = new Set(Object.keys(pkgJson.dependencies || {}));
  const pkgMap = new Map<string, { name: string; version: string; deps: string[] }>();

  for (const [, entry] of Object.entries<any>(lock.packages || {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const nameVer = entry[0];
    const atIdx = nameVer.lastIndexOf('@');
    if (atIdx <= 0) continue;
    const name = nameVer.slice(0, atIdx);
    const version = nameVer.slice(atIdx + 1);
    const meta = entry[2] || {};
    const deps = Object.keys({
      ...(meta.dependencies || {}),
      ...(meta.optionalDependencies || {}),
    });
    pkgMap.set(nameVer, { name, version, deps });
  }

  if (pkgMap.size === 0) {
    console.error('SCANNER_ERROR: Zero packages parsed from bun.lock');
    process.exit(2);
  }

  const depsByName = new Map<string, string[]>();
  for (const p of pkgMap.values()) {
    const cur = depsByName.get(p.name) || [];
    depsByName.set(p.name, Array.from(new Set([...cur, ...p.deps])));
  }

  const prodReachable = new Set<string>();
  const queue = Array.from(prodDirect);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (prodReachable.has(cur)) continue;
    prodReachable.add(cur);
    for (const d of depsByName.get(cur) || []) {
      if (!prodReachable.has(d)) queue.push(d);
    }
  }

  const packages = Array.from(pkgMap.values());
  const queries = packages.map((p) => ({
    package: { name: p.name, ecosystem: 'npm' },
    version: p.version,
  }));

  const rawHits: Array<{ pkg: (typeof packages)[0]; vulnIds: string[] }> = [];
  try {
    for (let i = 0; i < queries.length; i += 100) {
      const res = await fetch('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: queries.slice(i, i + 100) }),
      });
      if (!res.ok) {
        throw new Error(`OSV querybatch HTTP ${res.status}`);
      }
      const data = (await res.json()) as { results: Array<{ vulns?: Array<{ id: string }> }> };
      data.results.forEach((r, idx) => {
        if (r.vulns?.length) {
          rawHits.push({ pkg: packages[i + idx]!, vulnIds: r.vulns.map((v) => v.id) });
        }
      });
    }
  } catch (err: any) {
    console.error(`ADVISORY_SERVICE_UNAVAILABLE: ${err?.message || err}`);
    process.exit(2);
  }

  const uniqueIds = Array.from(new Set(rawHits.flatMap((h) => h.vulnIds)));
  const details = new Map<string, any>();
  try {
    for (const id of uniqueIds) {
      const res = await fetch(`https://api.osv.dev/v1/vulns/${id}`);
      if (!res.ok) throw new Error(`OSV vuln ${id} HTTP ${res.status}`);
      details.set(id, await res.json());
    }
  } catch (err: any) {
    console.error(`ADVISORY_SERVICE_UNAVAILABLE: ${err?.message || err}`);
    process.exit(2);
  }

  const exceptions = loadExceptions(rootDir);
  const sevCounts: Record<string, number> = { CRITICAL: 0, HIGH: 0, MODERATE: 0, LOW: 0, UNKNOWN: 0 };
  const unapprovedBlocking: any[] = [];
  const exceptedBlocking: any[] = [];

  for (const hit of rawHits) {
    const seenKeys = new Set<string>();
    for (const id of hit.vulnIds) {
      const v = details.get(id);
      if (!v || v.withdrawn) continue;
      const cve = (v.aliases || []).find((a: string) => a.startsWith('CVE-'));
      const canonicalKey = cve || id;
      if (seenKeys.has(canonicalKey)) continue;
      seenKeys.add(canonicalKey);

      const sev = String(v.database_specific?.severity || 'UNKNOWN').toUpperCase();
      sevCounts[sev] = (sevCounts[sev] || 0) + 1;

      if (sev === 'CRITICAL' || sev === 'HIGH') {
        const exc = exceptions.get(`${id}:${hit.pkg.name}`);
        const record = {
          id,
          cve: cve || null,
          package: `${hit.pkg.name}@${hit.pkg.version}`,
          severity: sev,
          inProdTree: prodReachable.has(hit.pkg.name),
          summary: v.summary || '',
        };
        if (exc && new Date(exc.reviewBy).getTime() > Date.now()) {
          exceptedBlocking.push({ ...record, exceptionReason: exc.reason, reviewBy: exc.reviewBy });
        } else {
          unapprovedBlocking.push(record);
        }
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        scanner: 'osv-audit (OSV API v1 + bun.lock)',
        totalPackages: packages.length,
        severityCounts: sevCounts,
        exceptedBlocking,
        unapprovedBlocking,
      },
      null,
      2
    )
  );

  if (unapprovedBlocking.length > 0) {
    console.error(`VULNERABILITY_POLICY_FAILED: ${unapprovedBlocking.length} unapproved CRITICAL/HIGH advisories`);
    process.exit(1);
  }
}

main();
