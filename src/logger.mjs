import { formatMinutesToHotelTime } from "./time.mjs";

/**
 * Structured logger that always surfaces hotel time, event type, guest, room, actions, errors, and deadlines.
 * Never logs secrets or Authorization headers.
 */
export class HotelLogger {
  constructor({ secretValues = [], sink = console } = {}) {
    this.hotelTime = "??:??";
    this.hotelMinutes = null;
    this.sink = sink;
    this.secrets = secretValues.filter(Boolean).map(String);
  }

  setHotelTime(hotelTime, hotelMinutes = null) {
    if (hotelTime) {
      this.hotelTime = String(hotelTime);
    } else if (Number.isFinite(hotelMinutes)) {
      this.hotelTime = formatMinutesToHotelTime(hotelMinutes);
    }
    if (Number.isFinite(hotelMinutes)) {
      this.hotelMinutes = hotelMinutes;
    }
  }

  sanitize(text) {
    let out = String(text ?? "");
    for (const secret of this.secrets) {
      if (secret.length >= 4) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
    return out;
  }

  formatFields(fields = {}) {
    const parts = [];
    for (const [key, val] of Object.entries(fields)) {
      if (val === undefined || val === null || val === "") continue;
      const rendered = typeof val === "object" ? JSON.stringify(val) : String(val);
      parts.push(`${key}=${this.sanitize(rendered)}`);
    }
    return parts.length ? ` | ${parts.join(" | ")}` : "";
  }

  info(category, message, fields = {}) {
    const line = `[HOTEL ${this.hotelTime}] [${category}] ${this.sanitize(message)}${this.formatFields(fields)}`;
    this.sink.log(line);
  }

  warn(category, message, fields = {}) {
    const line = `[HOTEL ${this.hotelTime}] [WARN:${category}] ${this.sanitize(message)}${this.formatFields(fields)}`;
    this.sink.warn(line);
  }

  error(category, message, fields = {}) {
    const line = `[HOTEL ${this.hotelTime}] [ERROR:${category}] ${this.sanitize(message)}${this.formatFields(fields)}`;
    this.sink.error(line);
  }

  notice(noticeRecord) {
    const {
      eventId,
      deadlineRaw,
      deadlineFormatted,
      remainingMinutes,
      fullText,
      rawData,
    } = noticeRecord;

    const border = "=".repeat(72);
    this.sink.log(border);
    this.sink.log(`[HOTEL ${this.hotelTime}] [URGENT NOTICE] event_id=${eventId}`);
    this.sink.log(`DEADLINE: ${deadlineRaw ?? "not explicitly provided"}` +
      (deadlineFormatted ? ` (parsed=${deadlineFormatted}` +
        (remainingMinutes !== null ? `, remaining=${remainingMinutes} hotel min` : "") + ")" : ""));
    this.sink.log(`FULL TEXT:\n${this.sanitize(fullText)}`);
    if (rawData && typeof rawData === "object") {
      this.sink.log(`RAW PAYLOAD: ${this.sanitize(JSON.stringify(rawData))}`);
    }
    this.sink.log(border);
  }
}
