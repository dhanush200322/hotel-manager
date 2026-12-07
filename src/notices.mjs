import { minutesUntil, parseHotelTimeToMinutes, formatMinutesToHotelTime } from "./time.mjs";

/**
 * Notice parser & tracker.
 * Requirement: "detect every notice, display full text and deadline immediately,
 * implement a solution based on the actual notice, never invent a solution."
 */
export function isNoticeEvent(event) {
  const type = String(event?.type || "").toLowerCase();
  return type === "notice" || type.includes("notice");
}

/**
 * Extract verifiable operational directives ONLY when explicitly stated in the notice text.
 * Never invents rules for unparsed notices.
 */
export function parseNoticeDirective(fullText) {
  const text = String(fullText || "");

  // Explicit floor-ceiling restriction: e.g.
  // "The fire door on floor 3 is stuck. Until it is fixed tomorrow, nobody can stay above that floor.
  //  Guests who are up there need another room by 17:10, and nobody new can be sent there."
  const floorMatch = text.match(/\bfloor\s+(\d+)\b[^.!?\n]*\b(?:stuck|closed|blocked|out of order)\b/i);
  const aboveBlocked =
    /\bnobody\s+can\s+stay\s+above\s+(?:that\s+floor|floor\s+(\d+))\b/i.exec(text);

  if (aboveBlocked) {
    const maxAllowedFloor = aboveBlocked[1]
      ? Number(aboveBlocked[1])
      : floorMatch
      ? Number(floorMatch[1])
      : null;
    if (Number.isFinite(maxAllowedFloor)) {
      return {
        kind: "floor_ceiling_restriction",
        maxAllowedFloor,
        evacuateAboveFloor: maxAllowedFloor,
      };
    }
  }

  return null;
}

export function extractNoticeDetails(event, currentHotelTime = null) {
  const eventId = event?.event_id ?? event?.id ?? "unknown";
  const data = event?.data;

  let fullText = "";
  let deadlineRaw = null;

  if (typeof data === "string") {
    fullText = data;
  } else if (data && typeof data === "object") {
    const title = data.title || data.subject || data.heading || "";
    const body = data.text || data.message || data.body || data.notice || data.description || data.content || "";
    if (title && body) {
      fullText = `${title}\n${body}`;
    } else {
      fullText = String(body || title || JSON.stringify(data, null, 2));
    }

    deadlineRaw =
      data.deadline ??
      data.due_at ??
      data.due ??
      data.by ??
      data.expires_at ??
      data.resolve_by ??
      null;
  } else {
    fullText = String(data ?? "");
  }

  if (!deadlineRaw && fullText) {
    const match = fullText.match(/\b(?:by|before|deadline[:\s]+)\s*(\d{1,2}:\d{2}(?:\s*(?:am|pm))?)\b/i);
    if (match) {
      deadlineRaw = match[1];
    }
  }

  const deadlineMin = parseHotelTimeToMinutes(deadlineRaw);
  const currentMin = parseHotelTimeToMinutes(currentHotelTime);
  const remainingMinutes =
    deadlineMin !== null && currentMin !== null ? minutesUntil(currentMin, deadlineMin) : null;

  const directive = parseNoticeDirective(fullText);

  return {
    eventId: String(eventId),
    noticeId: data && typeof data === "object" && data.notice_id !== undefined ? String(data.notice_id) : String(eventId),
    fullText,
    deadlineRaw: deadlineRaw !== null && deadlineRaw !== undefined ? String(deadlineRaw) : null,
    deadlineMin,
    deadlineFormatted: deadlineMin !== null ? formatMinutesToHotelTime(deadlineMin) : null,
    remainingMinutes,
    receivedHotelTime: event?.occurred_at ?? event?.hotel_time ?? currentHotelTime ?? "??:??",
    directive,
    rawData: data,
  };
}
