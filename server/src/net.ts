// Only Tailscale and localhost may reach the host (product decision 7, host 0001 decisions 2 and 10).
import { execFile } from "node:child_process";

function ipv4(addr: string): number[] | null {
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(addr);
  return m ? m.slice(1).map(Number) : null;
}

export function isLoopback(addr: string): boolean {
  const v4 = ipv4(addr);
  return v4 ? v4[0] === 127 : addr === "::1";
}

/** Tailscale addresses: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailscale(addr: string): boolean {
  const v4 = ipv4(addr);
  if (v4) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127;
  return /^fd7a:115c:a1e0:/i.test(addr);
}

/** The same IP, ignoring the IPv4-mapped IPv6 prefix (::ffff:1.2.3.4). */
export function sameAddress(a: string, b: string): boolean {
  const n = (x: string) => x.replace(/^::ffff:/i, "").toLowerCase();
  return n(a) === n(b);
}

export function isAllowedRemote(addr: string | undefined): boolean {
  return addr !== undefined && (isLoopback(addr) || isTailscale(addr));
}

/** This machine's Tailscale IPv4 address, or null when Tailscale isn't running. */
export function tailscaleIp(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("tailscale", ["ip", "-4"], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      const ip = err ? "" : stdout.split(/\r?\n/)[0]!.trim();
      resolve(ip && isTailscale(ip) ? ip : null);
    });
  });
}
