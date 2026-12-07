/**
 * Room classification, booking comment constraint parsing, and scarcity-aware room assignment.
 */

export const TIER_SINGLE = 1;
export const TIER_DOUBLE = 2;
export const TIER_FAMILY = 3;

export function roomTypeToTier(roomType) {
  const value = String(roomType || "").toLowerCase();
  if (value.includes("family")) return TIER_FAMILY;
  if (value.includes("double") || value.includes("twin")) return TIER_DOUBLE;
  if (value.includes("single")) return TIER_SINGLE;
  return 0;
}

export function tierToName(tier) {
  if (tier >= TIER_FAMILY) return "family";
  if (tier === TIER_DOUBLE) return "double";
  if (tier === TIER_SINGLE) return "single";
  return "unknown";
}

/**
 * Rule: rooms ending 1/2 single, 3/4 double, 5 family.
 */
export function getActualRoomTier(room) {
  const numStr = String(room?.room ?? "").trim();
  const lastDigit = Number(numStr.slice(-1));
  if (lastDigit === 5) return TIER_FAMILY;
  if (lastDigit === 3 || lastDigit === 4) return TIER_DOUBLE;
  if (lastDigit === 1 || lastDigit === 2) return TIER_SINGLE;
  return roomTypeToTier(room?.type);
}

/**
 * Remove negated/retracted phrases about stairs or step-free access before scanning positive cues.
 */
function stripRetractedStepFreePhrases(text) {
  return text
    .replace(/ignore\b[^.!?\n]*\b(stairs|steps|step[- ]?free|ground\s*floor|floor\s*1|knee|crutches)\b/gi, " ")
    .replace(/(?:no longer|don'?t|do not)\s+need\b[^.!?\n]*\b(step[- ]?free|ground\s*floor|floor\s*1|no\s*stairs|no\s*steps|lift|elevator)\b/gi, " ")
    .replace(/(?:not|avoid|no|don'?t want|do not want|away from)\s+(?:the\s+)?(?:ground\s+floor|first\s+floor|1st\s+floor|floor\s*1)\b/gi, " ")
    .replace(/\b(stairs|steps)\s+(?:are|is)\s+(?:completely\s+)?(?:fine|ok|okay|not a problem|no problem)\b/gi, " ")
    .replace(/\bcan\s+(?:manage|do|climb|use)\s+(?:the\s+)?(?:stairs|steps)\b/gi, " ");
}

function getFloorBounds(rooms) {
  const floors = (rooms || [])
    .map(r => Number(r.floor))
    .filter(f => Number.isFinite(f));
  if (!floors.length) return { minFloor: 1, maxFloor: 4, topHalfStart: 3 };
  const minFloor = Math.min(...floors);
  const maxFloor = Math.max(...floors);
  const topHalfStart = Math.ceil((minFloor + maxFloor) / 2);
  return { minFloor, maxFloor, topHalfStart };
}

/**
 * Parse hard and soft constraints from a booking's structured fields, comment, and any message overrides.
 */
export function parseBookingConstraints(booking, { override = null, rooms = [] } = {}) {
  const { minFloor, maxFloor, topHalfStart } = getFloorBounds(rooms);
  const commentRaw = String(booking?.comment || "");
  const commentLower = commentRaw.toLowerCase();
  const strippedStepFreeText = stripRetractedStepFreePhrases(commentLower);

  let requiredTier = roomTypeToTier(booking?.room_type) || TIER_SINGLE;
  const children = Number(booking?.children || 0);
  if (children >= 2) {
    requiredTier = Math.max(requiredTier, TIER_FAMILY);
  } else if (children === 1) {
    requiredTier = Math.max(requiredTier, TIER_DOUBLE);
  }

  // Upgrade cues from comment (e.g. partner joining a single booking)
  if (
    /\bpartner\b[^.!?\n]*\b(days off|coming|joining|staying|with me|too)\b/i.test(commentLower) ||
    /\b(two|2)\s+of\s+us\b|\b(two|2)\s+(adults|people|guests)\b|\bplus\s+one\b|\bextra\s+guest\b/i.test(commentLower) ||
    /\bbringing\s+my\s+(partner|wife|husband|spouse|friend)\b/i.test(commentLower) ||
    /\b(?:need|want|prefer|upgrade\s+to)\s+(?:a\s+)?double\b/i.test(commentLower)
  ) {
    requiredTier = Math.max(requiredTier, TIER_DOUBLE);
  }

  if (
    /\b(three|3|four|4|five|5)\s+(of\s+us|people|guests)\b/i.test(commentLower) ||
    /\b(?:need|want|prefer|upgrade\s+to)\s+(?:a\s+)?family\b/i.test(commentLower)
  ) {
    requiredTier = Math.max(requiredTier, TIER_FAMILY);
  }

  if (override?.minTier) {
    requiredTier = Math.max(requiredTier, override.minTier);
  }

  // Step-free hard requirement: booking flag OR un-retracted comment OR message override
  const commentRequiresStepFree =
    /\bstep[- ]?free\b/i.test(strippedStepFreeText) ||
    /\bno\s+(stairs|steps)\b/i.test(strippedStepFreeText) ||
    /\bavoid\s+(stairs|steps)\b/i.test(strippedStepFreeText) ||
    /\b(?:can'?t|cannot|unable\s+to)\s+(?:manage|climb|do|use)\s+(?:a\s+single\s+|any\s+)?(?:step|steps|stair|stairs)\b/i.test(strippedStepFreeText) ||
    /\b(?:wheelchair|crutches|mobility\s+(?:issue|impairment|aid)|walker|zimmer)\b/i.test(strippedStepFreeText) ||
    /\b(?:ground|first|1st|lowest|bottom)\s+floor\b/i.test(strippedStepFreeText) ||
    /\bfloor\s*1\b/i.test(strippedStepFreeText);

  const stepFree = Boolean(booking?.step_free) || Boolean(override?.stepFree) || commentRequiresStepFree;

  // Soft floor preferences (ignored if stepFree already mandates floor 1)
  let preferredFloor = null;
  let minPreferredFloor = null;
  let maxPreferredFloor = null;
  let avoidFloor = null;

  if (!stepFree) {
    if (/\b(?:top|highest)\s+floor\b/i.test(commentLower)) {
      preferredFloor = maxFloor;
      minPreferredFloor = topHalfStart;
    } else if (
      /\b(?:top\s+half|upper\s+half|upper\s+floor|high(?:er)?\s+floor|higher\s+up)\b/i.test(commentLower) ||
      /\baway\s+from\b[^.!?\n]*\b(?:bins|buses|street|road|traffic|noise|ground)\b/i.test(commentLower) ||
      /\bquiet(?:er)?\s+(?:room|floor)\b/i.test(commentLower)
    ) {
      minPreferredFloor = topHalfStart;
    } else if (
      /\b(?:low(?:er)?\s+floor|lower\s+half|(?:two|2)\s+lowest\s+(?:levels|floors)|bottom\s+(?:two|2)\s+(?:levels|floors)|lowest\s+(?:levels|floors))\b/i.test(commentLower) ||
      /\b(?:panics?\s+when\s+(?:she|he|they|i)\s+looks?\s+down|afraid\s+of\s+heights|fear\s+of\s+heights|vertigo)\b/i.test(commentLower)
    ) {
      maxPreferredFloor = Math.max(minFloor, Math.min(Math.floor((minFloor + maxFloor) / 2), minFloor + 1));
    }

    const explicitFloor = commentLower.match(/\bfloor\s*([2-9])\b|\b([2-9])(?:nd|rd|th)\s+floor\b/i);
    if (explicitFloor) {
      const f = Number(explicitFloor[1] || explicitFloor[2]);
      if (f >= minFloor && f <= maxFloor) {
        preferredFloor = f;
      }
    }

    const avoidMatch = commentLower.match(/\b(?:not|avoid|no)\s+(?:the\s+)?(?:ground\s+floor|floor\s*(\d+))\b/i);
    if (avoidMatch) {
      avoidFloor = avoidMatch[1] ? Number(avoidMatch[1]) : minFloor;
    }
  }

  return {
    requiredTier,
    stepFree,
    preferredFloor,
    minPreferredFloor,
    maxPreferredFloor,
    avoidFloor,
    minFloor,
    maxFloor,
    topHalfStart,
  };
}

/**
 * Determine if an existing in-house booking already occupies a room.
 */
export function findCurrentRoomForBooking(booking, rooms) {
  if (!booking) return null;
  const bookingIdStr = String(booking.booking_id);
  const occupied = (rooms || []).find(r => r.occupied_by !== null && r.occupied_by !== undefined && String(r.occupied_by) === bookingIdStr);
  if (occupied) return occupied;

  if ((booking.status === "in_house" || booking.status === "checked_in") && booking.room !== null && booking.room !== undefined) {
    const matching = (rooms || []).find(r => String(r.room) === String(booking.room));
    if (matching) return matching;
  }
  return null;
}

/**
 * Check whether an already-occupied room still satisfies a booking's hard constraints.
 */
export function roomSatisfiesHardConstraints(room, constraints, { maxAllowedFloor = null } = {}) {
  if (!room) return false;
  if (getActualRoomTier(room) < constraints.requiredTier) return false;
  if (constraints.stepFree && Number(room.floor) !== 1) return false;
  if (maxAllowedFloor !== null && Number(room.floor) > Number(maxAllowedFloor)) return false;
  return true;
}

/**
 * Select the best free, clean, non-blocked room for a booking, protecting scarce Floor 1 / Top Half rooms
 * for upcoming expected guests who genuinely require them.
 */
export function selectBestRoom({
  booking,
  rooms,
  allBookings = [],
  blockedRooms = new Set(),
  bookingOverrides = new Map(),
  allowUpgrade = true,
  maxAllowedFloor = null,
}) {
  const override = bookingOverrides.get(String(booking.booking_id)) || null;
  const constraints = parseBookingConstraints(booking, { override, rooms });

  // Also ensure no other in_house booking claims the room even if /rooms lags slightly
  const roomsClaimedByInHouse = new Set(
    (allBookings || [])
      .filter(b => b.status === "in_house" && b.room != null && String(b.booking_id) !== String(booking.booking_id))
      .map(b => Number(b.room))
  );

  const hardEligible = (rooms || []).filter(room => {
    const roomNum = Number(room.room);
    if (room.occupied_by !== null && room.occupied_by !== undefined && room.occupied_by !== "") return false;
    if (roomsClaimedByInHouse.has(roomNum)) return false;
    if (room.clean !== true) return false;
    if (room.cleaner_inside === true) return false;
    if (blockedRooms.has(roomNum)) return false;

    const actualTier = getActualRoomTier(room);
    if (actualTier < constraints.requiredTier) return false;
    if (!allowUpgrade && actualTier > constraints.requiredTier) return false;
    if (constraints.stepFree && Number(room.floor) !== 1) return false;
    if (maxAllowedFloor !== null && Number(room.floor) > Number(maxAllowedFloor)) return false;
    return true;
  });

  if (!hardEligible.length) {
    return { selected: null, constraints, reason: "no_hard_eligible_room" };
  }

  // Apply soft floor preferences with progressive fallback
  let candidates = hardEligible;
  if (constraints.avoidFloor !== null) {
    const filtered = candidates.filter(r => Number(r.floor) !== constraints.avoidFloor);
    if (filtered.length) candidates = filtered;
  }

  if (constraints.preferredFloor !== null) {
    const exactFloor = candidates.filter(r => Number(r.floor) === constraints.preferredFloor);
    if (exactFloor.length) {
      candidates = exactFloor;
    } else if (constraints.minPreferredFloor !== null) {
      const upper = candidates.filter(r => Number(r.floor) >= constraints.minPreferredFloor);
      if (upper.length) candidates = upper;
    }
  } else if (constraints.minPreferredFloor !== null) {
    const upper = candidates.filter(r => Number(r.floor) >= constraints.minPreferredFloor);
    if (upper.length) candidates = upper;
  } else if (constraints.maxPreferredFloor !== null) {
    const lower = candidates.filter(r => Number(r.floor) <= constraints.maxPreferredFloor);
    if (lower.length) candidates = lower;
  }

  // Compute future demand among unassigned expected guests
  const expectedOthers = (allBookings || []).filter(
    b => b.status === "expected" && b.room == null && String(b.booking_id) !== String(booking.booking_id)
  );

  const futureStepFreeDemandByTier = { 1: 0, 2: 0, 3: 0 };
  const futureTopHalfDemandByTier = { 1: 0, 2: 0, 3: 0 };
  const futureTierDemand = { 1: 0, 2: 0, 3: 0 };

  for (const other of expectedOthers) {
    const otherOverride = bookingOverrides.get(String(other.booking_id)) || null;
    const c = parseBookingConstraints(other, { override: otherOverride, rooms });
    futureTierDemand[c.requiredTier] = (futureTierDemand[c.requiredTier] || 0) + 1;
    if (c.stepFree) {
      futureStepFreeDemandByTier[c.requiredTier] = (futureStepFreeDemandByTier[c.requiredTier] || 0) + 1;
    }
    if (c.minPreferredFloor !== null && c.minPreferredFloor >= constraints.topHalfStart) {
      futureTopHalfDemandByTier[c.requiredTier] = (futureTopHalfDemandByTier[c.requiredTier] || 0) + 1;
    }
  }

  // Score candidates (lower is better)
  const scored = candidates.map(room => {
    const floor = Number(room.floor);
    const actualTier = getActualRoomTier(room);
    const tierWaste = actualTier - constraints.requiredTier;

    let score = tierWaste * 1000;

    // Penalize consuming Floor 1 when the guest didn't ask for step-free
    if (!constraints.stepFree && floor === 1) {
      score += 500;
      const stepFreeDemand = futureStepFreeDemandByTier[actualTier] || 0;
      if (stepFreeDemand > 0) {
        score += 5000;
      }
    }

    // Prefer floor 2 over top-half (3/4) when the guest has no high-floor preference,
    // preserving top-half rooms for quiet/bins/top-half requests.
    if (constraints.minPreferredFloor === null && constraints.preferredFloor === null) {
      if (floor >= constraints.topHalfStart) {
        score += 40;
        if ((futureTopHalfDemandByTier[actualTier] || 0) > 0) {
          score += 500;
        }
      } else if (floor === 2) {
        score += 0;
      }
    }

    // Prefer leaving scarce higher-tier rooms for expected higher-tier guests
    if (tierWaste > 0 && (futureTierDemand[actualTier] || 0) > 0) {
      score += 1000;
    }

    score += Number(room.room) * 0.001;
    return { room, score };
  });

  scored.sort((a, b) => a.score - b.score);

  return {
    selected: scored[0].room,
    constraints,
    reason: "matched",
  };
}
