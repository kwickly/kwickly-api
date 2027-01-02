import fs from 'fs';
import path from 'path';

/**
 * Normalized OSV Dependency Security Scanner for bun.lock (F47, F50, F52).
 *
 * Exit codes:
 *  0 = Scan succeeded; zero unapproved CRITICAL/HIGH advisories
 *  1 = Vulnerability policy failure (unapproved CRITICAL or HIGH advisory found)
 *  2 = Scanner execution failure or OSV advisory service unavailable (never a silent pass)
 */

export interface ExceptionEntry {
  id: string;
  aliases?: string[];
  package: string;
  version: string;
  severity: string;
  patchedVersion?: string;
  dependencyPaths?: string[];
  reason: string;
  compensatingControls?: string;
  owner?: string;
  approvalStatus?: string;
  reviewBy: string;
}

export interface AuditOptions {
  rootDir?: string;
  fetchFn?: typeof fetch;
  existsFn?: (p: string) => boolean;
  readFileFn?: (p: string) => string;
  nowFn?: () => number;
  warnFn?: (msg: string) => void;
}

export interface AuditResult {
  exitCode: 0 | 1 | 2;
  error?: string;
  scanner: string;
  totalPackages: number;
  severityCounts: Record<string, number>;
  exceptedBlocking: any[];
  unapprovedBlocking: any[];
}

export function loadExceptions(
  rootDir: string,
  existsFn: (p: string) => boolean = fs.existsSync,
  readFileFn: (p: string) => string = (p) => fs.readFileSync(p, 'utf-8')
): Map<string, ExceptionEntry> {
  const excPath = path.join(rootDir, 'osv-exceptions.json');
  const map = new Map<string, ExceptionEntry>();
  if (!existsFn(excPath)) return map;
  const parsed = JSON.parse(readFileFn(excPath)) as { exceptions?: ExceptionEntry[] };
  for (const e of parsed.exceptions || []) {
    map.set(`${e.id}:${e.package}:${e.version}`, e);
  }
  return map;
}

export async function runOsvAudit(options: AuditOptions = {}): Promise<AuditResult> {
  const rootDir = options.rootDir ?? path.resolve(import.meta.dir, '../..');
  const fetchFn = options.fetchFn ?? fetch;
  const existsFn = options.existsFn ?? fs.existsSync;
  const readFileFn = options.readFileFn ?? ((p: string) => fs.readFileSync(p, 'utf-8'));
  const nowFn = options.nowFn ?? (() => Date.now());
  const warnFn = options.warnFn ?? console.warn;

  const lockPath = path.join(rootDir, 'bun.lock');
  const pkgPath = path.join(rootDir, 'package.json');

  const failScanner = (error: string): AuditResult => ({
    exitCode: 2,
    error,
    scanner: 'osv-audit (OSV API v1 + bun.lock)',
    totalPackages: 0,
    severityCounts: { CRITICAL: 0, HIGH: 0, MODERATE: 0, LOW: 0, UNKNOWN: 0 },
    exceptedBlocking: [],
    unapprovedBlocking: [],
  });

  if (!existsFn(lockPath) || !existsFn(pkgPath)) {
    return failScanner('SCANNER_ERROR: bun.lock or package.json not found');
  }

  let lock: any;
  let pkgJson: any;
  let exceptions: Map<string, ExceptionEntry>;
  try {
    const rawLock = readFileFn(lockPath).replace(/,(\s*[}\]])/g, '$1');
    lock = JSON.parse(rawLock);
    pkgJson = JSON.parse(readFileFn(pkgPath));
    exceptions = loadExceptions(rootDir, existsFn, readFileFn);
  } catch (err: any) {
    return failScanner(`SCANNER_ERROR: Failed to parse manifest/lockfile/exceptions: ${err?.message || err}`);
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
    return failScanner('SCANNER_ERROR: Zero packages parsed from bun.lock');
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
      const chunk = queries.slice(i, i + 100);
      const res = await fetchFn('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: chunk }),
      });
      if (!res.ok) {
        throw new Error(`OSV querybatch HTTP ${res.status}`);
      }
      const data = (await res.json()) as { results?: Array<{ vulns?: Array<{ id: string }> }> };
      if (!Array.isArray(data?.results) || data.results.length !== chunk.length) {
        throw new Error(
          `Partial OSV querybatch response: expected ${chunk.length} results, got ${data?.results?.length ?? 'invalid'}`
        );
      }
      data.results.forEach((r, idx) => {
        if (r.vulns?.length) {
          rawHits.push({ pkg: packages[i + idx]!, vulnIds: r.vulns.map((v) => v.id) });
        }
      });
    }
  } catch (err: any) {
    return failScanner(`ADVISORY_SERVICE_UNAVAILABLE: ${err?.message || err}`);
  }

  const uniqueIds = Array.from(new Set(rawHits.flatMap((h) => h.vulnIds)));
  const details = new Map<string, any>();
  try {
    for (const id of uniqueIds) {
      const res = await fetchFn(`https://api.osv.dev/v1/vulns/${id}`);
      if (!res.ok) throw new Error(`OSV vuln ${id} HTTP ${res.status}`);
      const detail = (await res.json()) as any;
      if (!detail || typeof detail.id !== 'string') {
        throw new Error(`Malformed OSV detail response for ${id}`);
      }
      details.set(id, detail);
    }
  } catch (err: any) {
    return failScanner(`ADVISORY_SERVICE_UNAVAILABLE: ${err?.message || err}`);
  }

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
        const exc = exceptions.get(`${id}:${hit.pkg.name}:${hit.pkg.version}`);
        const record = {
          id,
          cve: cve || null,
          package: `${hit.pkg.name}@${hit.pkg.version}`,
          severity: sev,
          inProdTree: prodReachable.has(hit.pkg.name),
          summary: v.summary || '',
        };
        const isApproved = exc?.approvalStatus === 'APPROVED';
        const isUnexpired = exc ? new Date(exc.reviewBy).getTime() > nowFn() : false;
        if (exc && isApproved && isUnexpired) {
          warnFn(
            `[OSV EXCEPTION APPLIED] ${id} on ${hit.pkg.name}@${hit.pkg.version} (${sev}) — reviewBy ${exc.reviewBy} (${exc.approvalStatus})`
          );
          exceptedBlocking.push({ ...record, exceptionReason: exc.reason, reviewBy: exc.reviewBy });
        } else {
          unapprovedBlocking.push(record);
        }
      }
    }
  }

  return {
    exitCode: unapprovedBlocking.length > 0 ? 1 : 0,
    scanner: 'osv-audit (OSV API v1 + bun.lock)',
    totalPackages: packages.length,
    severityCounts: sevCounts,
    exceptedBlocking,
    unapprovedBlocking,
  };
}

if (import.meta.main) {
  const result = await runOsvAudit();
  if (result.exitCode === 2) {
    console.error(result.error);
    process.exit(2);
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.exitCode === 1) {
    console.error(
      `VULNERABILITY_POLICY_FAILED: ${result.unapprovedBlocking.length} unapproved CRITICAL/HIGH advisories`
    );
    process.exit(1);
  }
}
