import { closeSync, existsSync, openSync, readSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { StringDecoder } from "node:string_decoder";

export type ClientLogEventKind =
  | "zone"
  | "level_up"
  | "death"
  | "whisper_in"
  | "whisper_out"
  | "trade_complete"
  | "area_gen"
  | "hideout_return";

export interface ClientLogEvent {
  timestamp: string;
  kind: ClientLogEventKind;
  zone?: string;
  isHideout?: boolean;
  areaCode?: string;
  areaLevel?: number;
  /** Instance seed: the same code and seed again means the player went back into the same map. */
  areaSeed?: string;
  character?: string;
  ascendancy?: string;
  level?: number;
  sender?: string;
  recipient?: string;
  message?: string;
  tradeOutcome?: "accepted" | "cancelled";
  raw: string;
}

export interface ActiveMapState {
  zone: string;
  areaLevel: number | null;
  areaCode: string | null;
  areaSeed?: string | null;
  enteredAt: string;
  startedAtMs: number | null;
  deaths: number;
}

export interface MapRunSummary {
  zone: string;
  areaLevel: number | null;
  areaCode: string | null;
  areaSeed?: string | null;
  enteredAt: string;
  completedAt: string;
  durationSec: number | null;
  deaths: number;
}

export interface TradeQueueEntry {
  id: string;
  direction: "in" | "out";
  player: string;
  message: string;
  itemName: string | null;
  priceNote: string | null;
  timestamp: string;
  status: "open" | "accepted" | "cancelled";
}

export interface ClientLogState {
  currentZone: string | null;
  areaLevel: number | null;
  areaCode: string | null;
  areaSeed?: string | null;
  character: string | null;
  ascendancy: string | null;
  level: number | null;
  deaths: number;
  lastDeathAt: string | null;
  lastEventAt: string | null;
  isInHideout: boolean;
  hideoutReturns: number;
  lastHideoutReturnAt: string | null;
  currentMap: ActiveMapState | null;
  lastMapSummary: MapRunSummary | null;
  mapTimerSec: number | null;
  currentMapDeaths: number;
  deathsPerMap: number;
  totalMapsCompleted: number;
  tradesCompleted: number;
  lastTradeAt: string | null;
  lastOutgoingWhisper: { recipient: string; message: string; timestamp: string } | null;
  tradeQueue: TradeQueueEntry[];
  recentEvents: ClientLogEvent[];
}

export interface ClientLogPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface ClientLogTailerOptions {
  pollIntervalMs?: number;
  fromStart?: boolean;
  initialTailBytes?: number;
  onError?: (err: unknown) => void;
}

export interface ClientLogTailer {
  stop(): void;
  getOffset(): number;
  pollNow(): void;
}

const LOG_PREFIX_RE =
  /^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})(?:\s+\d+\s+[0-9a-f]+\s+\[[^\]]+\])?\s*(.*)$/i;
const ZONE_ENTER_RE = /^:?\s*You have entered\s+(.+?)\.\s*$/i;
const AREA_GEN_RE = /^:?\s*Generating level\s+(\d+)\s+area\s+"([^"]+)"(?:\s+with seed\s+(\d+))?/i;
/** Current clients log the display name of the area here instead of "You have entered". */
const SCENE_RE = /^:?\s*\[SCENE\] Set Source \[(.+)\]\s*$/i;
const NON_AREA_SCENE_RE = /^(?:\(.*\)|Atlas|Act \d+|Interlude.*|World Map)$/i;
const LEVEL_UP_RE = /^:?\s*(.+?)(?:\s+\(([^)]+)\))?\s+is now level\s+(\d+)\.?\s*$/i;
const DEATH_RE = /^:?\s*(.+?)\s+has been slain\.?\s*$/i;
const WHISPER_IN_RE = /^:?\s*@From\s+(?:<[^>]+>\s+)?([^:]+):\s*(.*)$/i;
const WHISPER_OUT_RE = /^:?\s*@To\s+(?:<[^>]+>\s+)?([^:]+):\s*(.*)$/i;
const TRADE_ACCEPTED_RE = /^:?\s*Trade accepted\.?\s*$/i;
const TRADE_CANCELLED_RE = /^:?\s*Trade cancelled\.?\s*$/i;
const HIDEOUT_ZONE_RE = /\bhideout\b/i;
const TRADE_BUY_WHISPER_RE =
  /(?:would like to buy|like to buy)\s+(?:your\s+)?(.+?)(?:\s+listed for\s+([^.(]+?))?(?:\s+in\s+.+)?$/i;

/** Returns true if a zone name refers to a player Hideout. */
export function isHideoutZone(zone: string | null | undefined): boolean {
  if (!zone) return false;
  return HIDEOUT_ZONE_RE.test(zone);
}

/** Parses a PoE `Client.txt` timestamp (`YYYY/MM/DD HH:MM:SS`) into epoch milliseconds. */
export function parseClientLogTimestampMs(timestamp: string | null | undefined): number | null {
  if (!timestamp) return null;
  const m = timestamp.trim().match(/^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = Date.UTC(year, month, day, hour, minute, second);
  return Number.isFinite(ms) ? ms : null;
}

/** Extracts optional item name and listed price from a standard PoE trade whisper. */
export function extractTradeWhisperMeta(message: string): {
  isTradeWhisper: boolean;
  itemName: string | null;
  priceNote: string | null;
} {
  const trimmed = message.trim();
  const m = trimmed.match(TRADE_BUY_WHISPER_RE);
  if (!m) return { isTradeWhisper: false, itemName: null, priceNote: null };
  const itemName = m[1]?.trim() || null;
  const priceNote = m[2]?.trim() || null;
  return { isTradeWhisper: Boolean(itemName), itemName, priceNote };
}

/**
 * Parses a single PoE 2 `Client.txt` line into a structured event, or returns `null`
 * if the line is empty or not one of the tracked event types.
 * Strictly read-only pure string parsing.
 */
export function parseClientLogLine(line: string): ClientLogEvent | null {
  if (typeof line !== "string") return null;
  const raw = line.replace(/\r?\n$/, "");
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let timestamp = "";
  let body = trimmed;

  const prefixMatch = trimmed.match(LOG_PREFIX_RE);
  if (prefixMatch) {
    timestamp = prefixMatch[1] ?? "";
    body = (prefixMatch[2] ?? "").trim();
  }

  if (!body) return null;

  const zoneMatch = body.match(ZONE_ENTER_RE);
  if (zoneMatch) {
    const zone = zoneMatch[1]!.trim();
    if (!zone) return null;
    const hideout = isHideoutZone(zone);
    return {
      timestamp,
      kind: "zone",
      zone,
      ...(hideout ? { isHideout: true } : {}),
      raw,
    };
  }

  const sceneMatch = body.match(SCENE_RE);
  if (sceneMatch) {
    const zone = sceneMatch[1]!.trim();
    if (!zone || NON_AREA_SCENE_RE.test(zone)) return null;
    return { timestamp, kind: "zone", zone, ...(isHideoutZone(zone) ? { isHideout: true } : {}), raw };
  }

  const areaGenMatch = body.match(AREA_GEN_RE);
  if (areaGenMatch) {
    const areaLevel = Number(areaGenMatch[1]);
    const areaCode = areaGenMatch[2]!.trim();
    if (!Number.isFinite(areaLevel)) return null;
    return {
      timestamp,
      kind: "area_gen",
      areaLevel,
      areaCode,
      ...(areaGenMatch[3] ? { areaSeed: areaGenMatch[3] } : {}),
      raw,
    };
  }

  const levelMatch = body.match(LEVEL_UP_RE);
  if (levelMatch) {
    const character = levelMatch[1]!.trim();
    const ascendancy = levelMatch[2]?.trim();
    const level = Number(levelMatch[3]);
    if (!character || !Number.isFinite(level)) return null;
    return {
      timestamp,
      kind: "level_up",
      character,
      ...(ascendancy ? { ascendancy } : {}),
      level,
      raw,
    };
  }

  const deathMatch = body.match(DEATH_RE);
  if (deathMatch) {
    const character = deathMatch[1]!.trim();
    if (!character) return null;
    return {
      timestamp,
      kind: "death",
      character,
      raw,
    };
  }

  if (TRADE_ACCEPTED_RE.test(body)) {
    return {
      timestamp,
      kind: "trade_complete",
      tradeOutcome: "accepted",
      raw,
    };
  }

  if (TRADE_CANCELLED_RE.test(body)) {
    return {
      timestamp,
      kind: "trade_complete",
      tradeOutcome: "cancelled",
      raw,
    };
  }

  const whisperInMatch = body.match(WHISPER_IN_RE);
  if (whisperInMatch) {
    const sender = whisperInMatch[1]!.trim();
    const message = (whisperInMatch[2] ?? "").trim();
    if (!sender) return null;
    return {
      timestamp,
      kind: "whisper_in",
      character: sender,
      sender,
      message,
      raw,
    };
  }

  const whisperOutMatch = body.match(WHISPER_OUT_RE);
  if (whisperOutMatch) {
    const recipient = whisperOutMatch[1]!.trim();
    const message = (whisperOutMatch[2] ?? "").trim();
    if (!recipient) return null;
    return {
      timestamp,
      kind: "whisper_out",
      recipient,
      message,
      raw,
    };
  }

  return null;
}

/**
 * Returns candidate `Client.txt` paths for PoE 2, prioritizing `EXILE_MCP_CLIENT_TXT`,
 * then platform-specific Steam and Standalone Grinding Gear Games install locations.
 */
export function getDefaultClientLogPaths(opts: ClientLogPathOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const pathLib = platform === "win32" ? win32Path : posixPath;
  const home =
    opts.homeDir?.trim() ||
    (platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim()) ||
    homedir();

  const candidates: string[] = [];
  const envOverride = env.EXILE_MCP_CLIENT_TXT?.trim();
  if (envOverride) {
    candidates.push(pathLib.resolve(envOverride));
  }

  if (platform === "win32") {
    const pf86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
    const pf64 = env.ProgramFiles?.trim() || "C:\\Program Files";

    candidates.push(
      win32Path.join(pf86, "Steam", "steamapps", "common", "Path of Exile 2", "logs", "Client.txt"),
      "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Path of Exile 2\\logs\\Client.txt",
      win32Path.join(pf86, "Grinding Gear Games", "Path of Exile 2", "logs", "Client.txt"),
      "C:\\Program Files (x86)\\Grinding Gear Games\\Path of Exile 2\\logs\\Client.txt",
      win32Path.join(pf64, "Grinding Gear Games", "Path of Exile 2", "logs", "Client.txt"),
      "C:\\Program Files\\Grinding Gear Games\\Path of Exile 2\\logs\\Client.txt",
    );
  } else if (platform === "darwin") {
    candidates.push(
      posixPath.join(home, "Library", "Application Support", "Path of Exile 2", "logs", "Client.txt"),
      posixPath.join(
        home,
        "Library",
        "Application Support",
        "Steam",
        "steamapps",
        "common",
        "Path of Exile 2",
        "logs",
        "Client.txt",
      ),
    );
  } else {
    candidates.push(
      posixPath.join(home, ".local", "share", "Steam", "steamapps", "common", "Path of Exile 2", "logs", "Client.txt"),
      posixPath.join(home, ".steam", "steam", "steamapps", "common", "Path of Exile 2", "logs", "Client.txt"),
      posixPath.join(
        home,
        ".var",
        "app",
        "com.valvesoftware.Steam",
        ".local",
        "share",
        "Steam",
        "steamapps",
        "common",
        "Path of Exile 2",
        "logs",
        "Client.txt",
      ),
    );
  }

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const p of candidates) {
    const normalized = pathLib.normalize(p);
    const key = platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(normalized);
  }
  return deduped;
}

/**
 * Returns the first existing `Client.txt` file from `getDefaultClientLogPaths(opts)`, or `null`.
 */
export function findExistingClientLogPath(opts: ClientLogPathOptions = {}): string | null {
  for (const candidate of getDefaultClientLogPaths(opts)) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate paths
    }
  }
  return null;
}

export function createInitialClientLogState(): ClientLogState {
  return {
    currentZone: null,
    areaLevel: null,
    areaCode: null,
    character: null,
    ascendancy: null,
    level: null,
    deaths: 0,
    lastDeathAt: null,
    lastEventAt: null,
    isInHideout: false,
    hideoutReturns: 0,
    lastHideoutReturnAt: null,
    currentMap: null,
    lastMapSummary: null,
    mapTimerSec: null,
    currentMapDeaths: 0,
    deathsPerMap: 0,
    totalMapsCompleted: 0,
    tradesCompleted: 0,
    lastTradeAt: null,
    lastOutgoingWhisper: null,
    tradeQueue: [],
    recentEvents: [],
  };
}

function isMapAreaCode(areaCode: string | null | undefined, areaLevel: number | null | undefined): boolean {
  // Hideouts and towns are generated at level 65 too, so the code decides whenever there is one.
  if (areaCode) return MAP_CODE_RE.test(areaCode);
  return typeof areaLevel === "number" && areaLevel >= 65;
}

const MAX_TRADE_QUEUE = 20;

export function applyClientLogEvent(
  state: ClientLogState,
  event: ClientLogEvent,
  maxRecent = 25,
): ClientLogState {
  const eventTs = event.timestamp || new Date().toISOString();
  const eventMs = parseClientLogTimestampMs(event.timestamp);
  const next: ClientLogState = {
    ...state,
    lastEventAt: eventTs,
    recentEvents: [event, ...state.recentEvents].slice(0, Math.max(1, maxRecent)),
    tradeQueue: state.tradeQueue,
  };

  if (event.kind === "zone" && event.zone) {
    const enteringHideout = Boolean(event.isHideout || isHideoutZone(event.zone));
    next.currentZone = event.zone;
    next.isInHideout = enteringHideout;

    if (enteringHideout) {
      if (state.currentMap) {
        const durationSec =
          eventMs !== null && state.currentMap.startedAtMs !== null
            ? Math.max(0, Math.round((eventMs - state.currentMap.startedAtMs) / 1000))
            : null;
        const summary: MapRunSummary = {
          zone: state.currentMap.zone,
          areaLevel: state.currentMap.areaLevel,
          areaCode: state.currentMap.areaCode,
          ...(state.currentMap.areaSeed ? { areaSeed: state.currentMap.areaSeed } : {}),
          enteredAt: state.currentMap.enteredAt,
          completedAt: eventTs,
          durationSec,
          deaths: state.currentMap.deaths,
        };
        const prevTotalMaps = state.totalMapsCompleted;
        const newTotalMaps = prevTotalMaps + 1;
        const prevTotalDeathsInMaps = state.deathsPerMap * prevTotalMaps;
        next.lastMapSummary = summary;
        next.mapTimerSec = durationSec;
        next.currentMap = null;
        next.currentMapDeaths = 0;
        next.totalMapsCompleted = newTotalMaps;
        next.deathsPerMap = Math.round(((prevTotalDeathsInMaps + summary.deaths) / newTotalMaps) * 100) / 100;
        next.hideoutReturns = state.hideoutReturns + 1;
        next.lastHideoutReturnAt = eventTs;
      } else if (state.currentZone && !state.isInHideout) {
        next.hideoutReturns = state.hideoutReturns + 1;
        next.lastHideoutReturnAt = eventTs;
      }
    } else if (
      state.lastMapSummary?.areaSeed &&
      !state.currentMap &&
      state.lastMapSummary.areaSeed === state.areaSeed &&
      state.lastMapSummary.areaCode === state.areaCode
    ) {
      // Back through a portal into the same instance: continue that map instead of counting a new one.
      const last = state.lastMapSummary;
      const maps = Math.max(0, state.totalMapsCompleted - 1);
      next.currentMap = {
        zone: last.zone,
        areaLevel: last.areaLevel,
        areaCode: last.areaCode,
        areaSeed: last.areaSeed,
        enteredAt: last.enteredAt,
        startedAtMs: parseClientLogTimestampMs(last.enteredAt),
        deaths: last.deaths,
      };
      next.currentMapDeaths = last.deaths;
      next.totalMapsCompleted = maps;
      next.deathsPerMap =
        maps > 0 ? Math.round(((state.deathsPerMap * state.totalMapsCompleted - last.deaths) / maps) * 100) / 100 : 0;
    } else if (isMapAreaCode(state.areaCode, state.areaLevel) || (!state.areaCode && !state.currentMap)) {
      const sameMap =
        state.currentMap &&
        state.currentMap.zone.toLowerCase() === event.zone.toLowerCase();
      if (!sameMap) {
        next.currentMap = {
          zone: event.zone,
          areaLevel: state.areaLevel,
          areaCode: state.areaCode,
          ...(state.areaSeed ? { areaSeed: state.areaSeed } : {}),
          enteredAt: eventTs,
          startedAtMs: eventMs,
          deaths: 0,
        };
        next.currentMapDeaths = 0;
        next.mapTimerSec = 0;
      }
    }
  } else if (event.kind === "hideout_return") {
    next.isInHideout = true;
    next.hideoutReturns = state.hideoutReturns + 1;
    next.lastHideoutReturnAt = eventTs;
  } else if (event.kind === "area_gen") {
    if (typeof event.areaLevel === "number") next.areaLevel = event.areaLevel;
    if (event.areaCode) {
      next.areaCode = event.areaCode;
      next.areaSeed = event.areaSeed ?? null;
    }
  } else if (event.kind === "level_up") {
    if (event.character) next.character = event.character;
    if (event.ascendancy) next.ascendancy = event.ascendancy;
    if (typeof event.level === "number") next.level = event.level;
  } else if (event.kind === "death") {
    if (event.character && !next.character) next.character = event.character;
    next.deaths = state.deaths + 1;
    next.lastDeathAt = eventTs;
    if (state.currentMap) {
      const updatedMapDeaths = state.currentMap.deaths + 1;
      next.currentMap = { ...state.currentMap, deaths: updatedMapDeaths };
      next.currentMapDeaths = updatedMapDeaths;
      if (eventMs !== null && state.currentMap.startedAtMs !== null) {
        next.mapTimerSec = Math.max(0, Math.round((eventMs - state.currentMap.startedAtMs) / 1000));
      }
    }
  } else if (event.kind === "whisper_in" && event.sender) {
    const meta = extractTradeWhisperMeta(event.message ?? "");
    if (meta.isTradeWhisper) {
      const entry: TradeQueueEntry = {
        id: `in-${eventTs}-${state.tradeQueue.length}`,
        direction: "in",
        player: event.sender,
        message: event.message ?? "",
        itemName: meta.itemName,
        priceNote: meta.priceNote,
        timestamp: eventTs,
        status: "open",
      };
      next.tradeQueue = [entry, ...state.tradeQueue].slice(0, MAX_TRADE_QUEUE);
    }
  } else if (event.kind === "whisper_out" && event.recipient) {
    next.lastOutgoingWhisper = {
      recipient: event.recipient,
      message: event.message ?? "",
      timestamp: eventTs,
    };
    const meta = extractTradeWhisperMeta(event.message ?? "");
    if (meta.isTradeWhisper) {
      const entry: TradeQueueEntry = {
        id: `out-${eventTs}-${state.tradeQueue.length}`,
        direction: "out",
        player: event.recipient,
        message: event.message ?? "",
        itemName: meta.itemName,
        priceNote: meta.priceNote,
        timestamp: eventTs,
        status: "open",
      };
      next.tradeQueue = [entry, ...state.tradeQueue].slice(0, MAX_TRADE_QUEUE);
    }
  } else if (event.kind === "trade_complete") {
    const outcome = event.tradeOutcome ?? "accepted";
    if (outcome === "accepted") {
      next.tradesCompleted = state.tradesCompleted + 1;
      next.lastTradeAt = eventTs;
    }
    const openIdx = state.tradeQueue.findIndex((t) => t.status === "open");
    if (openIdx >= 0) {
      next.tradeQueue = state.tradeQueue.map((entry, idx) =>
        idx === openIdx ? { ...entry, status: outcome } : entry,
      );
    }
  }

  return next;
}

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_POLL_DELTA_BYTES = 4 * 1024 * 1024; // 4 MiB max per poll to avoid OOM after long pauses

/**
 * Creates a strictly read-only tailer for PoE 2's `Client.txt`.
 * Reads only newly appended bytes via `fs.openSync(..., "r")`, handles log
 * rotation/truncation safely, and supports clean shutdown via `stop()`.
 */
export function createClientLogTailer(
  filePath: string,
  onEvent: (event: ClientLogEvent) => void,
  opts: ClientLogTailerOptions = {},
): ClientLogTailer {
  const resolvedPath = resolve(filePath);
  const pollIntervalMs = Math.max(50, Math.floor(opts.pollIntervalMs ?? 400));
  let offset = 0;
  let remainder = "";
  let decoder = new StringDecoder("utf8");
  let stopped = false;
  let reading = false;
  let watcher: FSWatcher | null = null;

  const initOffset = () => {
    try {
      if (!existsSync(resolvedPath)) {
        offset = 0;
        return;
      }
      const st = statSync(resolvedPath);
      if (!st.isFile()) {
        offset = 0;
        return;
      }
      if (opts.fromStart) {
        offset = 0;
      } else if (typeof opts.initialTailBytes === "number" && opts.initialTailBytes > 0) {
        offset = Math.max(0, st.size - Math.floor(opts.initialTailBytes));
      } else {
        offset = st.size;
      }
    } catch {
      offset = 0;
    }
  };

  const emitText = (text: string) => {
    const combined = remainder + text;
    const parts = combined.split(/\r?\n/);
    remainder = parts.pop() ?? "";
    for (const line of parts) {
      if (stopped) return;
      const evt = parseClientLogLine(line);
      if (evt) {
        onEvent(evt);
      }
    }
  };

  const pollNow = () => {
    if (stopped || reading) return;
    reading = true;
    try {
      if (!existsSync(resolvedPath)) {
        offset = 0;
        remainder = "";
        decoder = new StringDecoder("utf8");
        return;
      }
      const st = statSync(resolvedPath);
      if (!st.isFile()) return;

      // Handle log rotation or truncation
      if (st.size < offset) {
        offset = 0;
        remainder = "";
        decoder = new StringDecoder("utf8");
      }

      if (st.size === offset) return;

      let discardFirstLine = false;
      let bytesToRead = st.size - offset;
      if (bytesToRead > MAX_POLL_DELTA_BYTES) {
        offset = st.size - MAX_POLL_DELTA_BYTES;
        bytesToRead = MAX_POLL_DELTA_BYTES;
        remainder = "";
        decoder = new StringDecoder("utf8");
        discardFirstLine = true;
      }
      const fd = openSync(resolvedPath, "r");
      try {
        let remaining = bytesToRead;
        let currentOffset = offset;
        let collected = "";
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, remaining)));

        while (remaining > 0 && !stopped) {
          const toRead = Math.min(buf.length, remaining);
          const bytesRead = readSync(fd, buf, 0, toRead, currentOffset);
          if (bytesRead <= 0) break;
          collected += decoder.write(buf.subarray(0, bytesRead));
          currentOffset += bytesRead;
          remaining -= bytesRead;
        }

        offset = currentOffset;
        if (discardFirstLine) {
          const nl = collected.indexOf("\n");
          collected = nl >= 0 ? collected.slice(nl + 1) : "";
        }
        if (collected) {
          emitText(collected);
        }
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      opts.onError?.(err);
    } finally {
      reading = false;
    }
  };

  initOffset();

  if (opts.fromStart || (typeof opts.initialTailBytes === "number" && opts.initialTailBytes > 0)) {
    pollNow();
  }

  const attachWatcher = () => {
    if (stopped || watcher) return;
    try {
      if (existsSync(resolvedPath)) {
        watcher = watch(resolvedPath, { persistent: false }, () => {
          pollNow();
        });
        watcher.on("error", () => {
          try {
            watcher?.close();
          } catch {
            // Ignore watcher close errors
          }
          watcher = null;
        });
      }
    } catch {
      watcher = null;
    }
  };

  attachWatcher();

  const timer = setInterval(() => {
    if (stopped) return;
    if (!watcher) attachWatcher();
    pollNow();
  }, pollIntervalMs);
  timer.unref();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore watcher close errors
        }
        watcher = null;
      }
    },
    getOffset() {
      return offset;
    },
    pollNow,
  };
}

/** One map instance, including its sub-areas and every return trip through a portal. */
export interface MapRun {
  areaCode: string;
  zone: string | null;
  areaLevel: number;
  startedAt: string;
  /** Seconds spent inside; hideout and town time is excluded. */
  activeSec: number;
  deaths: number;
  /** League content entered from the map, read from sub-area codes. */
  mechanics: string[];
}

export interface MapSession {
  maps: MapRun[];
  mapCount: number;
  medianMapSec: number | null;
  /** Maps per hour of wall-clock play, hideout time included; gaps over 30 minutes are not play. */
  mapsPerHour: number | null;
  deaths: number;
  playedSec: number;
}

const SESSION_BREAK_SEC = 30 * 60;
const MAP_CODE_RE = /^Map(?!.*Town)|^ExpeditionLogBook_/i;
const SUB_AREA_MECHANICS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Abyss_(?:Depths|Boss)/i, "abyss"],
  [/^ExpeditionSubArea/i, "expedition"],
  [/^Delirium/i, "delirium"],
  [/^Breach/i, "breach"],
];

const MIN_PACE_MAPS = 10;
const PACE_MAPS = 40;

/** Pace over the latest maps, or null when the log holds too few to trust. */
export function recentMapPace(logText: string): { maps_per_hour: number; maps: number; median_map_sec: number | null; deaths_per_map: number } | null {
  const all = summarizeMapSession(logText).maps;
  if (all.length < MIN_PACE_MAPS) return null;
  const from = all[Math.max(0, all.length - PACE_MAPS)]!.startedAt;
  const start = logText.indexOf(from);
  const recent = summarizeMapSession(start > 0 ? logText.slice(start) : logText);
  if (recent.mapsPerHour === null) return null;
  return {
    maps_per_hour: recent.mapsPerHour,
    maps: recent.mapCount,
    median_map_sec: recent.medianMapSec,
    deaths_per_map: Math.round((recent.maps.reduce((n, m) => n + m.deaths, 0) / recent.mapCount) * 100) / 100,
  };
}

/** Rebuilds every map run from `Client.txt` text by area code and instance seed. */
export function summarizeMapSession(logText: string): MapSession {
  const runs = new Map<string, MapRun>();
  let current: MapRun | null = null;
  let lastMap: MapRun | null = null;
  let enteredMs: number | null = null;
  let previousMs: number | null = null;
  let playedSec = 0;
  let deaths = 0;
  let needsName = false;

  for (const line of logText.split(/\r?\n/)) {
    const evt = parseClientLogLine(line);
    if (!evt) continue;
    const ms = parseClientLogTimestampMs(evt.timestamp);
    if (ms !== null) {
      const gap = previousMs === null ? 0 : (ms - previousMs) / 1000;
      if (gap > 0 && gap <= SESSION_BREAK_SEC) playedSec += gap;
      else if (gap > SESSION_BREAK_SEC && enteredMs !== null) enteredMs += gap * 1000;
      previousMs = ms;
    }
    if (evt.kind === "death") {
      deaths += 1;
      if (current) current.deaths += 1;
    } else if (evt.kind === "zone" && needsName && current && !evt.isHideout) {
      current.zone = evt.zone ?? null;
      needsName = false;
    } else if (evt.kind === "area_gen" && evt.areaCode) {
      if (current && ms !== null && enteredMs !== null) current.activeSec += Math.max(0, Math.round((ms - enteredMs) / 1000));
      const mechanic = SUB_AREA_MECHANICS.find(([re]) => re.test(evt.areaCode!))?.[1];
      needsName = false;
      if (MAP_CODE_RE.test(evt.areaCode)) {
        const key = `${evt.areaCode}|${evt.areaSeed ?? evt.timestamp}`;
        const known = runs.get(key);
        current = known ?? {
          areaCode: evt.areaCode,
          zone: null,
          areaLevel: evt.areaLevel ?? 0,
          startedAt: evt.timestamp,
          activeSec: 0,
          deaths: 0,
          mechanics: /^ExpeditionLogBook_/i.test(evt.areaCode) ? ["expedition"] : [],
        };
        if (!known) {
          runs.set(key, current);
          needsName = true;
        }
        lastMap = current;
      } else if (mechanic && lastMap) {
        current = lastMap;
        if (!current.mechanics.includes(mechanic)) current.mechanics.push(mechanic);
      } else {
        current = null;
      }
      enteredMs = current ? ms : null;
    }
  }
  if (current && previousMs !== null && enteredMs !== null) current.activeSec += Math.max(0, Math.round((previousMs - enteredMs) / 1000));

  const maps = [...runs.values()];
  const times = maps.map((m) => m.activeSec).filter((t) => t > 0).sort((a, b) => a - b);
  return {
    maps,
    mapCount: maps.length,
    medianMapSec: times.length ? times[Math.floor(times.length / 2)]! : null,
    mapsPerHour: maps.length > 0 && playedSec >= 600 ? Math.round((maps.length / (playedSec / 3600)) * 10) / 10 : null,
    deaths,
    playedSec: Math.round(playedSec),
  };
}
