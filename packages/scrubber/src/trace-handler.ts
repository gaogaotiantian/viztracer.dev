// VizTracer-aware logic on top of the generic scanner: Pass 1 statistics collection and Pass 2 rewriting.
// Both modes share the same structural tracking (which container are we in?), driven by the scanner's key stack.

import { ScrubberError } from "./errors";
import { isUserPath, PathAnonymizer } from "./paths";
import {
  type JsonScanner,
  LIT_TRUE,
  type ScanHandler,
  utf8ByteLengthOfJsonContent,
  WANT_DECODED,
  WANT_NONE,
  WANT_RAW,
} from "./scanner";

const KEYS = [
  "traceEvents",
  "metadata",
  "file_info",
  "viztracer_metadata",
  "viztracer_version",
  "viztracer_overflow",
  "viztracer_file_info",
  "files",
  "functions",
  "ph",
  "name",
  "ts",
  "dur",
  "pid",
  "tid",
  "args",
  "func_args",
  "return_value",
] as const;
export const TRACE_KNOWN_KEYS: readonly string[] = KEYS;

const K_TRACE_EVENTS = 1;
const K_METADATA = 2;
const K_LEGACY_FILE_INFO = 3;
const K_LEGACY_METADATA = 4;
const K_VERSION = 5;
const K_OVERFLOW = 6;
const K_FILE_INFO = 7;
const K_FILES = 8;
const K_FUNCTIONS = 9;
const K_PH = 10;
const K_NAME = 11;
const K_TS = 12;
const K_DUR = 13;
const K_PID = 14;
const K_TID = 15;
const K_ARGS = 16;
const K_FUNC_ARGS = 17;
const K_RETURN_VALUE = 18;

const FI_NONE = 0;
const FI_MODERN = 1; // metadata.viztracer_file_info
const FI_LEGACY = 2; // top-level file_info

const SEC_NONE = 0;
const SEC_FILES = 1;
const SEC_FUNCTIONS = 2;

const MAX_TRACKED_IDS = 200_000;
const MAX_MEMO = 200_000;

export interface TraceHandlerOptions {
  /** Pass 1 collects statistics; Pass 2 (rewrite) only transforms. */
  collect: boolean;
  stripSourceCode?: boolean;
  anonymizePaths?: boolean;
  /** The project folder found by Pass 1, if any. */
  projectPath?: string | null;
}

export interface TraceStats {
  topLevelTraceEvents: boolean;
  traceEventsIsArray: boolean;
  hasLegacyTopLevelKeys: boolean;
  viztracerVersion: string | null;
  overflow: boolean;
  eventCount: number;
  minTs: number;
  maxEnd: number;
  processCount: number;
  threadCount: number;
  modernFiles: { count: number; bytes: number };
  legacyFiles: { count: number; bytes: number };
  detectedPathPrefix: string | null;
  sensitiveCounts: { funcArgs: number; returnValue: number; print: number; logging: number; audit: number };
}

class PrefixTracker {
  private common: string | null = null;
  consider(path: string): void {
    if (!isUserPath(path)) return;
    const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const dir = path.slice(0, cut + 1);
    if (dir === "") return;
    if (this.common === null) {
      this.common = dir;
      return;
    }
    if (dir.startsWith(this.common)) return;
    const a = this.common;
    let k = 0;
    while (k < a.length && k < dir.length && a.charCodeAt(k) === dir.charCodeAt(k)) k++;
    const sep = Math.max(a.lastIndexOf("/", k - 1), a.lastIndexOf("\\", k - 1));
    this.common = a.slice(0, sep + 1);
  }
  result(): string | null {
    const c = this.common;
    if (c === null || c === "") return null;
    return c.split(/[\\/]/).filter(Boolean).length >= 2 ? c : null;
  }
}

/** Where the path in a VizTracer `func (<path>:<line>)` name may start; function names and folders can have `(` too. */
const PATH_START =
  /\((?=\/|\\\\|[A-Za-z]:[\\/]|<(?:project|site-packages|python|share)(?:-\d+)?>\/|~(?:-\d+)?\/)/;

/** Position of the `:` before the line number of a VizTracer `func (<path>:<line>)` name, or -1. */
function pathEnd(name: string): number {
  const last = name.length - 1;
  if (last < 3 || name.charCodeAt(last) !== 41) return -1;
  const colon = name.lastIndexOf(":");
  if (colon < 0 || colon + 1 === last) return -1;
  for (let k = colon + 1; k < last; k++) {
    const c = name.charCodeAt(k);
    if (c < 48 || c > 57) return -1;
  }
  return colon;
}

const isFreeFormName = (name: string): boolean =>
  name.startsWith("print - ") || name.startsWith("logging - ");

export class TraceHandler implements ScanHandler {
  readonly stats: TraceStats = {
    topLevelTraceEvents: false,
    traceEventsIsArray: false,
    hasLegacyTopLevelKeys: false,
    viztracerVersion: null,
    overflow: false,
    eventCount: 0,
    minTs: Number.POSITIVE_INFINITY,
    maxEnd: Number.NEGATIVE_INFINITY,
    processCount: 0,
    threadCount: 0,
    modernFiles: { count: 0, bytes: 0 },
    legacyFiles: { count: 0, bytes: 0 },
    detectedPathPrefix: null,
    sensitiveCounts: { funcArgs: 0, returnValue: 0, print: 0, logging: 0, audit: 0 },
  };

  private s!: JsonScanner;
  private readonly collect: boolean;
  private readonly strip: boolean;
  private readonly anon: PathAnonymizer | undefined;
  private readonly prefix = new PrefixTracker();

  private inEvents = false;
  private inMeta = false;
  private fiKind = FI_NONE;
  private fiDepth = 0;
  private sec = SEC_NONE;

  // per-event scratch
  private evField = 0;
  private evPh: string | null = null;
  private evName: string | null = null;
  private evTs = Number.NaN;
  private evDur = 0;
  private evPid = Number.NaN;
  private evTid = Number.NaN;
  private evFuncArgs = false;
  private evReturn = false;
  private evInnerArgs = false;

  // distinct pid / (pid, tid)
  private readonly pids = new Set<number>();
  private readonly threads = new Map<number, Set<number>>();
  private threadTotal = 0;
  private lastPid = Number.NaN;
  private lastTid = Number.NaN;

  private readonly seenNames = new Set<string>();
  private readonly nameMemo = new Map<string, string | null>();

  constructor(opts: TraceHandlerOptions) {
    this.collect = opts.collect;
    this.strip = opts.stripSourceCode === true;
    if (opts.anonymizePaths === true) this.anon = new PathAnonymizer(opts.projectPath ?? null);
  }

  attach(scanner: JsonScanner): void {
    this.s = scanner;
  }

  /** Finalize and return the statistics (call after `scanner.finish()`). */
  finalStats(): TraceStats {
    const st = this.stats;
    if (!st.topLevelTraceEvents || !st.traceEventsIsArray) {
      throw new ScrubberError(
        "INVALID_TRACE_JSON",
        'Not a VizTracer trace: top-level "traceEvents" array is missing.',
      );
    }
    st.processCount = this.pids.size;
    st.threadCount = this.threadTotal;
    st.detectedPathPrefix = this.prefix.result();
    return st;
  }

  // ---- structure ----------------------------------------------------------------------------------------------

  onOpen(isObject: boolean): boolean {
    const s = this.s;
    const d = s.depth;
    if (this.fiKind !== FI_NONE && d === this.fiDepth + 1 && isObject && !this.inEvents) {
      const k = s.ids[this.fiDepth];
      if (k === K_FILES) {
        this.sec = SEC_FILES;
        if (this.strip && !this.collect && this.fiKind === FI_MODERN) return true;
      } else if (k === K_FUNCTIONS) {
        this.sec = SEC_FUNCTIONS;
      }
    } else if (d === 2) {
      const owner = s.ids[1] as number;
      if (owner === K_TRACE_EVENTS) {
        this.inEvents = !isObject;
        this.stats.traceEventsIsArray = !isObject;
      } else if (isObject) {
        if (owner === K_METADATA) this.inMeta = true;
        else if (owner === K_LEGACY_FILE_INFO) {
          this.fiKind = FI_LEGACY;
          this.fiDepth = 2;
        }
      }
    } else if (d === 3) {
      if (this.inEvents) {
        this.evField = 0;
        this.evPh = null;
        this.evName = null;
        this.evTs = Number.NaN;
        this.evDur = 0;
        this.evPid = Number.NaN;
        this.evTid = Number.NaN;
        this.evFuncArgs = false;
        this.evReturn = false;
        this.evInnerArgs = false;
      } else if (this.inMeta && isObject && s.ids[2] === K_FILE_INFO) {
        this.fiKind = FI_MODERN;
        this.fiDepth = 3;
      }
    }
    return false;
  }

  onClose(_isObject: boolean): void {
    const s = this.s;
    const d = s.depth;
    if (this.sec !== SEC_NONE && d === this.fiDepth + 1) {
      this.sec = SEC_NONE;
    } else if (d === 3) {
      if (this.inEvents) this.endEvent();
      else if (this.fiKind !== FI_NONE && this.fiDepth === 3) this.fiKind = FI_NONE;
    } else if (d === 2) {
      const owner = s.ids[1];
      if (owner === K_TRACE_EVENTS) this.inEvents = false;
      else if (owner === K_METADATA) this.inMeta = false;
      else if (owner === K_LEGACY_FILE_INFO && this.fiDepth === 2) this.fiKind = FI_NONE;
    }
  }

  onKey(key: string, id: number): string | null {
    const d = this.s.depth;
    if (this.sec !== SEC_NONE && d === this.fiDepth + 1) {
      if (this.collect) {
        if (this.sec === SEC_FILES) {
          this.filesTally().count++;
          this.prefix.consider(key);
        }
        return null;
      }
      if (this.anon === undefined) return null;
      return this.sec === SEC_FILES ? this.anon.rewrite(key) : this.rewriteName(key);
    }
    if (d === 3) {
      if (this.inEvents) this.evField = id;
    } else if (d === 1) {
      if (id === K_TRACE_EVENTS) this.stats.topLevelTraceEvents = true;
      else if (id === K_LEGACY_FILE_INFO || id === K_LEGACY_METADATA) this.stats.hasLegacyTopLevelKeys = true;
    } else if (d === 4 && this.inEvents && this.collect && this.s.ids[3] === K_ARGS) {
      if (id === K_FUNC_ARGS) this.evFuncArgs = true;
      else if (id === K_RETURN_VALUE) this.evReturn = true;
      else if (id === K_ARGS) this.evInnerArgs = true;
    }
    return null;
  }

  private filesTally(): { count: number; bytes: number } {
    return this.fiKind === FI_MODERN ? this.stats.modernFiles : this.stats.legacyFiles;
  }

  // ---- values -------------------------------------------------------------------------------------------------

  wantString(): number {
    const s = this.s;
    const d = s.depth;
    if (d === 3) {
      if (!this.inEvents) return WANT_NONE;
      if (this.collect) return this.evField === K_PH || this.evField === K_NAME ? WANT_DECODED : WANT_NONE;
      return this.anon !== undefined && this.evField === K_NAME ? WANT_DECODED : WANT_NONE;
    }
    if (d === 4 && this.inEvents) {
      // With --report_endpoint, the process name is the path of the script. VizTracer writes the event name first;
      // if it is still unknown, this may be a process name.
      return this.anon !== undefined &&
        s.ids[3] === K_ARGS &&
        s.ids[4] === K_NAME &&
        (this.evName === "process_name" || this.evName === null)
        ? WANT_DECODED
        : WANT_NONE;
    }
    if (d === 2) {
      return this.collect && this.inMeta && s.ids[2] === K_VERSION ? WANT_DECODED : WANT_NONE;
    }
    if (this.sec !== SEC_NONE && d === this.fiDepth + 2 && s.isObj[d] === 0 && s.idx[d] === 0) {
      if (this.sec === SEC_FILES) return this.collect ? WANT_RAW : WANT_NONE;
      if (this.sec === SEC_FUNCTIONS)
        return this.collect || this.anon !== undefined ? WANT_DECODED : WANT_NONE;
    }
    return WANT_NONE;
  }

  onString(value: string | null, raw: Uint8Array | null): string | null {
    const s = this.s;
    const d = s.depth;
    if (raw !== null) {
      this.filesTally().bytes += utf8ByteLengthOfJsonContent(raw);
      return null;
    }
    if (value === null) return null;
    if (d === 3) {
      if (this.collect) {
        if (this.evField === K_PH) this.evPh = value;
        else this.evName = value;
        return null;
      }
      this.evName = value;
      return this.rewriteName(value);
    }
    if (d === 2) {
      this.stats.viztracerVersion = value;
      return null;
    }
    if (this.collect) {
      this.prefix.consider(value);
      return null;
    }
    return this.anon?.rewrite(value) ?? null;
  }

  wantNumber(): boolean {
    if (!this.collect || !this.inEvents || this.s.depth !== 3) return false;
    const f = this.evField;
    return f === K_TS || f === K_DUR || f === K_PID || f === K_TID;
  }

  onNumber(v: number): void {
    if (!Number.isFinite(v)) {
      throw new ScrubberError("INVALID_TRACE_JSON", "A number in the trace is too large.");
    }
    switch (this.evField) {
      case K_TS:
        this.evTs = v;
        break;
      case K_DUR:
        this.evDur = v;
        break;
      case K_PID:
        this.evPid = v;
        break;
      default:
        this.evTid = v;
    }
  }

  onLiteral(code: number): void {
    if (
      code === LIT_TRUE &&
      this.collect &&
      this.s.depth === 2 &&
      this.inMeta &&
      this.s.ids[2] === K_OVERFLOW
    ) {
      this.stats.overflow = true;
    }
  }

  // ---- Pass 1 event accounting -------------------------------------------------------------------------------

  private endEvent(): void {
    if (!this.collect) return;
    const st = this.stats;
    st.eventCount++;
    const ts = this.evTs;
    if (!Number.isNaN(ts)) {
      if (ts < st.minTs) st.minTs = ts;
      const end = ts + this.evDur;
      if (end > st.maxEnd) st.maxEnd = end;
    }
    const pid = this.evPid;
    if (!Number.isNaN(pid) && this.pids.size < MAX_TRACKED_IDS) {
      const tid = this.evTid;
      if (pid !== this.lastPid || tid !== this.lastTid) {
        this.lastPid = pid;
        this.lastTid = tid;
        this.pids.add(pid);
        if (!Number.isNaN(tid) && this.threadTotal < MAX_TRACKED_IDS) {
          let set = this.threads.get(pid);
          if (set === undefined) {
            set = new Set();
            this.threads.set(pid, set);
          }
          if (!set.has(tid)) {
            set.add(tid);
            this.threadTotal++;
          }
        }
      }
    }
    const c = st.sensitiveCounts;
    if (this.evFuncArgs) c.funcArgs++;
    if (this.evReturn) c.returnValue++;
    const name = this.evName;
    if (name === null) return;
    const ph = this.evPh;
    if (ph === "X") {
      if (!this.seenNames.has(name)) {
        if (this.seenNames.size < MAX_MEMO) this.seenNames.add(name);
        const end = pathEnd(name);
        const parts = end < 0 ? [] : name.slice(0, end).split(PATH_START);
        if (parts.length > 1) this.prefix.consider(parts[parts.length - 1] ?? "");
      }
    } else if (ph === "i") {
      if (name.startsWith("print - ")) c.print++;
      else if (name.startsWith("logging - ")) c.logging++;
      else if (this.evInnerArgs) c.audit++;
    }
  }

  // ---- Pass 2 rewriting ---------------------------------------------------------------------------------------

  /** `func (<path>:line)` → `func (<anonymized path>:line)`; free-form print/logging events are left alone. */
  private rewriteName(name: string): string | null {
    const anon = this.anon;
    if (anon === undefined) return null;
    const memo = this.nameMemo.get(name);
    if (memo !== undefined) return memo;
    let result: string | null = null;
    if (!isFreeFormName(name)) {
      const end = pathEnd(name);
      if (end >= 0) {
        const [func = "", ...paths] = name.slice(0, end).split(PATH_START);
        const rewritten =
          func + paths.map((path) => `(${anon.rewrite(path) ?? path}`).join("") + name.slice(end);
        if (rewritten !== name) result = rewritten;
      }
    }
    if (this.nameMemo.size < MAX_MEMO) this.nameMemo.set(name, result);
    return result;
  }
}
