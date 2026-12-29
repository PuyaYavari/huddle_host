// The host's log (product decision 27): one line per event, to the console and to
// huddle.log in the data folder. No transcripts, no tokens or codes.
import { appendFileSync } from "node:fs";

export type Logger = (level: "info" | "warn" | "error", message: string) => void;

export function createLogger(file?: string): Logger {
  return (level, message) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
    (level === "info" ? console.log : console.error)(line);
    if (file) {
      try {
        appendFileSync(file, line + "\n");
      } catch {
        // logging must never take the host down
      }
    }
  };
}

export const silentLogger: Logger = () => {};
