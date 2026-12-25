// filepath: /Users/sunmeng/code/github/mcphub/src/services/logService.ts
import { EventEmitter } from 'events';
import * as os from 'os';
import * as process from 'process';
import { safeStringify } from '../utils/serialization.js';
import { getServerLogContext, getToolLogContext } from '../utils/serverLogContext.js';

interface LogEntry {
  timestamp: number;
  type: 'info' | 'error' | 'warn' | 'debug';
  source: string;
  message: string;
  processId?: string;
  // Upstream server the entry was written for; absent for hub-wide entries.
  serverName?: string;
  // Upstream tool the entry was written for; absent outside tool calls.
  toolName?: string;
}

export interface EmbeddingSyncProgressPayload {
  serverName: string;
  current: number;
  total: number;
  status: 'started' | 'in_progress' | 'completed' | 'error';
}

export type LogStreamEvent =
  | {
      type: 'log';
      log: LogEntry;
    }
  | {
      type: 'embedding-sync-progress';
      progress: EmbeddingSyncProgressPayload;
    };

// ANSI color codes for console output
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  underscore: '\x1b[4m',
  blink: '\x1b[5m',
  reverse: '\x1b[7m',
  hidden: '\x1b[8m',

  black: '\x1b[30m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',

  bgBlack: '\x1b[40m',
  bgRed: '\x1b[41m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgBlue: '\x1b[44m',
  bgMagenta: '\x1b[45m',
  bgCyan: '\x1b[46m',
  bgWhite: '\x1b[47m',
};

// Level colors for different log types
const levelColors = {
  info: colors.green,
  error: colors.red,
  warn: colors.yellow,
  debug: colors.cyan,
};

const singleLine = (value: string): string =>
  value
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

// Maximum number of logs to keep in memory
const MAX_LOGS = 1000;

// Entries kept per upstream server on top of the shared buffer, so a busy hub
// cannot push one server's history out. `0` turns the per-server buffers off.
const DEFAULT_MAX_LOGS_PER_SERVER = 100;

// Entries kept across all per-server buffers, however many servers there are
// and whatever the per-server limit is.
const MAX_SERVER_LOGS_TOTAL = 20_000;

const resolveMaxLogsPerServer = (): number => {
  const raw = process.env.MCPHUB_SERVER_LOG_LIMIT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_LOGS_PER_SERVER;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_LOGS_PER_SERVER;
};

class LogService {
  private logs: LogEntry[] = [];
  private serverLogs = new Map<string, LogEntry[]>();
  private serverLogCount = 0;
  private maxLogsPerServer = resolveMaxLogsPerServer();
  private logEmitter = new EventEmitter();
  private mainProcessId: string;
  private hostname: string;

  constructor() {
    this.mainProcessId = process.pid.toString();
    this.hostname = os.hostname();
    this.overrideConsole();
  }

  // Format a timestamp for console display as ISO 8601 with the process-local
  // UTC offset (e.g. `2026-09-11T16:15:59.327+08:00`). Unlike `toISOString()`,
  // which is hardwired to UTC, this honors the `TZ` environment variable while
  // staying unambiguous and machine-parseable.
  private formatTimestamp(timestamp: number): string {
    const date = new Date(timestamp);
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const absOffset = Math.abs(offsetMinutes);
    const offsetHH = String(Math.floor(absOffset / 60)).padStart(2, '0');
    const offsetMM = String(absOffset % 60).padStart(2, '0');
    const localParts = new Date(timestamp + offsetMinutes * 60000).toISOString();
    return `${localParts.slice(0, 23)}${sign}${offsetHH}:${offsetMM}`;
  }

  // Format a log message for console output
  private formatLogMessage(
    type: 'info' | 'error' | 'warn' | 'debug',
    source: string,
    message: string,
    processId?: string,
  ): string {
    const timestamp = this.formatTimestamp(Date.now());
    const pid = processId || this.mainProcessId;
    const level = type.toUpperCase();
    const levelColor = levelColors[type];

    return `${colors.dim}[${timestamp}]${colors.reset} ${levelColor}${colors.bright}[${level}]${colors.reset} ${colors.blue}[${pid}]${colors.reset} ${colors.magenta}[${source}]${colors.reset} ${message}`;
  }

  // Override console methods to capture logs
  private overrideConsole() {
    const originalConsoleLog = console.log;
    const originalConsoleInfo = console.info;
    const originalConsoleError = console.error;
    const originalConsoleWarn = console.warn;
    const originalConsoleDebug = console.debug;

    // Helper method to handle common logic for all console methods
    const handleConsoleMethod = (
      type: 'info' | 'error' | 'warn' | 'debug',
      originalMethod: (...args: any[]) => void,
      ...args: any[]
    ) => {
      const firstArg = args.length > 0 ? this.formatArgument(args[0]) : { text: '' };
      const remainingArgs = args.slice(1).map((arg) => this.formatArgument(arg).text);
      const combinedMessage = singleLine([firstArg.text, ...remainingArgs].join(' '));
      const source = singleLine(firstArg.source || 'main');
      const processId = firstArg.processId && singleLine(firstArg.processId);
      this.addLog(type, source, combinedMessage, processId);
      originalMethod.apply(console, [
        this.formatLogMessage(type, source, combinedMessage, processId),
      ]);
    };

    console.log = (...args: any[]) => {
      handleConsoleMethod('info', originalConsoleLog, ...args);
    };

    console.info = (...args: any[]) => {
      handleConsoleMethod('info', originalConsoleInfo, ...args);
    };

    console.error = (...args: any[]) => {
      handleConsoleMethod('error', originalConsoleError, ...args);
    };

    console.warn = (...args: any[]) => {
      handleConsoleMethod('warn', originalConsoleWarn, ...args);
    };

    console.debug = (...args: any[]) => {
      handleConsoleMethod('debug', originalConsoleDebug, ...args);
    };
  }

  // Format an argument for logging and extract structured information
  private formatArgument(arg: any): { text: string; source?: string; processId?: string } {
    // Handle null and undefined
    if (arg === null) return { text: 'null' };
    if (arg === undefined) return { text: 'undefined' };

    // Handle objects
    if (typeof arg === 'object') {
      if (arg instanceof Error) {
        try {
          return { text: safeStringify(arg) };
        } catch (e) {
          return { text: arg.stack ?? `${arg.name}: ${arg.message}` };
        }
      }
      try {
        return { text: safeStringify(arg) };
      } catch (e) {
        return { text: String(arg) };
      }
    }

    // Handle strings with potential structured information
    const argStr = String(arg);

    // Check for patterns like [processId] [source] message or [processId] [source-processId] message
    const structuredPattern = /^\s*\[([^\]]+)\]\s*\[([^\]]+)\][ \t]*([\s\S]*)/;
    const match = argStr.match(structuredPattern);

    if (match) {
      const [_, firstBracket, secondBracket, remainingText] = match;

      // Check if the second bracket has a format like 'source-processId'
      const sourcePidPattern = /^([^-]+)-(.+)$/;
      const sourcePidMatch = secondBracket.match(sourcePidPattern);

      if (sourcePidMatch) {
        // If we have a 'source-processId' format in the second bracket
        const [_, source, _extractedProcessId] = sourcePidMatch;
        return {
          text: remainingText.trim(),
          source: source.trim(),
          processId: firstBracket.trim(),
        };
      }

      // Otherwise treat first bracket as processId and second as source
      return {
        text: remainingText.trim(),
        source: secondBracket.trim(),
        processId: firstBracket.trim(),
      };
    }

    // Return original string if no structured format is detected
    return { text: argStr };
  }

  // Add a log entry to the logs array
  private addLog(
    type: 'info' | 'error' | 'warn' | 'debug',
    source: string,
    message: string,
    processId?: string,
  ) {
    const serverName = getServerLogContext();
    const toolName = getToolLogContext();
    const log: LogEntry = {
      timestamp: Date.now(),
      type,
      source,
      message,
      processId: processId || this.mainProcessId,
      ...(serverName ? { serverName } : {}),
      ...(toolName ? { toolName } : {}),
    };

    this.logs.push(log);

    // Limit the number of logs kept in memory
    if (this.logs.length > MAX_LOGS) {
      this.logs.shift();
    }

    if (serverName && this.maxLogsPerServer > 0) {
      this.addServerLog(serverName, log);
    }

    // Emit the log event for SSE subscribers
    this.logEmitter.emit('log', log);
    this.logEmitter.emit('stream-event', { type: 'log', log } satisfies LogStreamEvent);
  }

  private addServerLog(serverName: string, log: LogEntry): void {
    let serverLogs = this.serverLogs.get(serverName);
    if (!serverLogs) {
      serverLogs = [];
      this.serverLogs.set(serverName, serverLogs);
    }
    serverLogs.push(log);
    if (serverLogs.length > this.maxLogsPerServer) {
      serverLogs.shift();
      return;
    }

    this.serverLogCount += 1;
    if (this.serverLogCount > MAX_SERVER_LOGS_TOTAL) {
      // Take from the longest history, so quiet servers keep theirs.
      let [longestName, longest] = [serverName, serverLogs];
      for (const [name, logs] of this.serverLogs) {
        if (logs.length > longest.length) [longestName, longest] = [name, logs];
      }
      longest.shift();
      if (longest.length === 0) this.serverLogs.delete(longestName);
      this.serverLogCount -= 1;
    }
  }

  // Drop the per-server logs of every server not listed, such as removed ones.
  // Their entries in the shared buffer age out as usual.
  public retainServerLogs(serverNames: Iterable<string>): void {
    const retained = new Set(serverNames);
    for (const [name, logs] of this.serverLogs) {
      if (retained.has(name)) continue;
      this.serverLogs.delete(name);
      this.serverLogCount -= logs.length;
    }
  }

  // Get all logs, or only those written for one upstream server
  public getLogs(serverName?: string): LogEntry[] {
    if (serverName === undefined) {
      return this.logs;
    }
    if (this.maxLogsPerServer === 0) {
      return this.logs.filter((log) => log.serverName === serverName);
    }
    return [...(this.serverLogs.get(serverName) ?? [])];
  }

  // Subscribe to log events
  public subscribe(callback: (log: LogEntry) => void): () => void {
    this.logEmitter.on('log', callback);
    return () => {
      this.logEmitter.off('log', callback);
    };
  }

  public subscribeToStream(callback: (event: LogStreamEvent) => void): () => void {
    this.logEmitter.on('stream-event', callback);
    return () => {
      this.logEmitter.off('stream-event', callback);
    };
  }

  public emitStreamEvent(event: Exclude<LogStreamEvent, { type: 'log' }>): void {
    this.logEmitter.emit('stream-event', event);
  }

  // Clear all logs
  public clearLogs(): void {
    this.logs = [];
    this.serverLogs.clear();
    this.serverLogCount = 0;
    this.logEmitter.emit('clear');
  }
}

// Export a singleton instance
const logService = new LogService();
export default logService;
