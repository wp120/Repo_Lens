import { readFileSync } from "node:fs";

type CgroupSnapshot = {
  source: "cgroup-v2" | "cgroup-v1" | "none";
  memoryCurrentBytes?: number | string;
  memoryPeakBytes?: number | string;
  memoryMaxBytes?: number | string;
  memoryEvents?: Record<string, number | string>;
  oom?: number | string;
  oomKill?: number | string;
};

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function parseNumericValue(raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  // cgroup v2 uses "max" for unlimited; keep as string for clarity.
  if (!/^-?\d+$/.test(value)) return value;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}

function parseKeyValueLines(raw: string | undefined): Record<string, number | string> | undefined {
  if (raw === undefined) return undefined;
  const out: Record<string, number | string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const key = parts[0];
    const parsed = parseNumericValue(parts[1]);
    if (key && parsed !== undefined) out[key] = parsed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readCgroupSnapshot(): CgroupSnapshot {
  // Best-effort: prefer cgroup v2 paths (also present on some hybrid systems).
  const v2Current = readTextFile("/sys/fs/cgroup/memory.current");
  const v2Peak = readTextFile("/sys/fs/cgroup/memory.peak");
  const v2Max = readTextFile("/sys/fs/cgroup/memory.max");
  const v2Events = readTextFile("/sys/fs/cgroup/memory.events");
  const hasV2 = [v2Current, v2Peak, v2Max, v2Events].some((v) => v !== undefined);
  if (hasV2) {
    const events = parseKeyValueLines(v2Events);
    return {
      source: "cgroup-v2",
      memoryCurrentBytes: parseNumericValue(v2Current),
      memoryPeakBytes: parseNumericValue(v2Peak),
      memoryMaxBytes: parseNumericValue(v2Max),
      memoryEvents: events,
      oom: events?.oom,
      oomKill: events?.oom_kill,
    };
  }

  const v1Usage = readTextFile("/sys/fs/cgroup/memory/memory.usage_in_bytes");
  const v1Peak = readTextFile("/sys/fs/cgroup/memory/memory.max_usage_in_bytes");
  const v1Limit = readTextFile("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  // cgroup v1 may expose oom fields in memory.oom_control (and/or memory.events depending on kernel).
  const v1OomControl = readTextFile("/sys/fs/cgroup/memory/memory.oom_control");
  const v1Events = readTextFile("/sys/fs/cgroup/memory/memory.events");
  const hasV1 = [v1Usage, v1Peak, v1Limit, v1OomControl, v1Events].some((v) => v !== undefined);
  if (hasV1) {
    const oomControl = parseKeyValueLines(v1OomControl);
    const events = parseKeyValueLines(v1Events);
    return {
      source: "cgroup-v1",
      memoryCurrentBytes: parseNumericValue(v1Usage),
      memoryPeakBytes: parseNumericValue(v1Peak),
      memoryMaxBytes: parseNumericValue(v1Limit),
      memoryEvents: events ?? oomControl,
      oom: events?.oom ?? oomControl?.oom,
      oomKill: events?.oom_kill ?? oomControl?.oom_kill,
    };
  }

  return { source: "none" };
}

function readProcStatusMemory(): Record<string, number | string> | undefined {
  const raw = readTextFile("/proc/self/status");
  if (!raw) return undefined;
  const wanted = new Set(["VmRSS", "VmHWM"]);
  const out: Record<string, number | string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^(\w+):\s*(.+)$/);
    if (!m) continue;
    const key = m[1];
    if (!wanted.has(key)) continue;
    const value = m[2].trim();
    const kbMatch = value.match(/^(\d+)\s+kB$/i);
    if (kbMatch) {
      const kb = Number(kbMatch[1]);
      if (Number.isSafeInteger(kb)) {
        out[key] = `${kb} kB`;
        out[`${key}Mb`] = Math.round((kb / 1024) * 10) / 10;
        continue;
      }
    }
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function logProcessMemory(stage: string, details: Record<string, unknown> = {}): void {
  try {
    const m = process.memoryUsage();
    console.info("[memory]", {
      stage,
      pid: process.pid,
      rssMb: Math.round(m.rss / 1024 / 1024),
      heapUsedMb: Math.round(m.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(m.heapTotal / 1024 / 1024),
      externalMb: Math.round(m.external / 1024 / 1024),
      arrayBuffersMb: Math.round((m.arrayBuffers ?? 0) / 1024 / 1024),
      cgroup: readCgroupSnapshot(),
      procStatus: readProcStatusMemory(),
      ...details,
    });
  } catch (error) {
    // Diagnostics must never affect worker execution.
    try {
      console.info("[memory]", {
        stage,
        pid: process.pid,
        memoryLogError: error instanceof Error ? error.message : String(error),
        ...details,
      });
    } catch {
      // ignore
    }
  }
}
