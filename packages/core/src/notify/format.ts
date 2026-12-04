// SPDX-License-Identifier: AGPL-3.0-or-later
export type AlertKind = "down" | "up" | "reminder" | "test";

export interface AlertPayload {
  kind: AlertKind;
  monitor: { id: string; name: string; kind: "heartbeat" | "job" };
  reason: string;
  at: number;
  incidentId?: string | null;
  url?: string | null; // link to the monitor in the dashboard
}

export function formatAlert(a: AlertPayload): { title: string; text: string; color: number; emoji: string } {
  const when = new Date(a.at).toISOString().replace(".000Z", "Z");
  const what = a.monitor.kind === "job" ? "Job" : "Heartbeat";
  switch (a.kind) {
    case "down":
      return { emoji: "🔴", color: 0xdc2626, title: `DOWN: ${a.monitor.name}`, text: `${what} "${a.monitor.name}" is DOWN since ${when}.\nReason: ${a.reason}` };
    case "up":
      return { emoji: "🟢", color: 0x16a34a, title: `RECOVERED: ${a.monitor.name}`, text: `${what} "${a.monitor.name}" is back UP at ${when}.\n${a.reason}` };
    case "reminder":
      return { emoji: "🟠", color: 0xea580c, title: `STILL DOWN: ${a.monitor.name}`, text: `${what} "${a.monitor.name}" is still DOWN (${when}).\nReason: ${a.reason}` };
    case "test":
      return { emoji: "🔔", color: 0x2563eb, title: "cronlatch test alert", text: `This is a test alert from cronlatch (${when}). If you can read this, the channel works.` };
  }
}
