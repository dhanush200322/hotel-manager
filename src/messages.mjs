/**
 * Guest message topic classification, escalation rules, and policy-safe reply composition.
 * Rules:
 * - Reply exactly once per message_id.
 * - Normal within 2 hotel hours; safety within 30 hotel minutes.
 * - Classify all applicable topics.
 * - escalate=true for safety/refund ONLY.
 * - Never promise refunds.
 */

const NON_EMERGENCY_SMOKE_REGEX = /\b(?:non[- ]?smoking|smoking\s+(?:room|area|policy|allowed|permitted|balcony))\b/i;
const FIRE_EXIT_QUESTION_REGEX = /\bwhere\s+(?:is|are)\s+(?:the\s+)?fire\s+exit/i;

/**
 * Classify a guest message into all applicable topics.
 * Canonical topics:
 * - room_problem
 * - noise
 * - late_arrival
 * - early_checkin
 * - refund
 * - lost_property
 * - safety
 * - question
 */
export function classifyMessage(message) {
  const raw = String(message || "");
  const text = raw.toLowerCase();
  const topics = [];

  // 1. room_problem (supports English + Hinglish door-lock phrasing & thermal/HVAC descriptions;
  // evaluate per sentence/clause after stripping resolved phrases, "keep it down", and traffic "stuck")
  const problemClauses = text
    .replace(/\bkeep\s+it\s+down\b/gi, " ")
    .replace(/\bstuck\s+(?:in|behind|at|on)\s+(?:traffic|an?\s+accident|the\s+(?:airport|motorway|highway|road|train|station|work))\b/gi, " ")
    .replace(/\b(?:heating|ac|a\/c|air.?condition(?:ing|er)?|shower|toilet|wifi|wi-?fi|tv|light|water)\s+(?:is|are|works?|working)\s+(?:all\s+)?(?:fine|ok|okay|good|fixed|great)\b(?:\s+now)?/gi, " ")
    .split(/[.!?\n;]+/)
    .map(c => c.trim())
    .filter(Boolean);

  const hasRoomProblemClause = problemClauses.some(
    clause =>
      /\b(?:broken|not working|doesn'?t work|does not work|isn'?t working|is not working|won'?t (?:work|turn on|flush|close|open|lock|drain|heat|cool)|not\s+locking|not\s+cooling|not\s+heating|out of order)\b/i.test(clause) ||
      /\b(?:leak|leaking|leaked|flood|flooding|dripping|damage|damaged|fault|faulty|repair|malfunction|clogged|blocked|jammed|flicker(?:ing)?|cracked)\b/i.test(clause) ||
      /\b(?:window|door|lock|drawer|curtain|blind|tap|handle|valve|latch|shutter|heater|ac)\b[^.!?\n]*\bstuck\b|\bstuck\s+(?:open|shut|closed|in\s+the\s+lock)\b/i.test(clause) ||
      /\b(?:like\s+an\s+oven|boiling\s+(?:hot\s+)?in\s+here|freezing\s+in\s+here|blow(?:s|ing)\s+(?:warm|hot)\s+air|unit\s+on\s+the\s+wall)\b/i.test(clause) ||
      /\b(?:lock|darwaza|door|ac|heater|toilet|shower|sink|tap)\b[^.!?\n]*\b(?:nahi|kharab|toot|band|leak)\b/i.test(clause) ||
      (/\b(?:no hot water|cold water only|water is cold|air.?condition(?:ing|er)?|a\/c|heater|heating|radiator|thermostat|toilet|shower|sink|tap|faucet|drain|wi-?fi|television|tv\b|kettle|fridge|light bulb|lamp|window|door lock|key\s?card|mattress)\b/i.test(clause) &&
        /\b(?:broken|not|no|issue|problem|fix|repair|help|cold|hot|bad|weird|strange|dead|down|won'?t|can'?t|cannot|smell|damp|mould|mold|dirty|stain|fell\s+off|came\s+off|broken\s+off|(?:is|are|turned|shut|went)\s+off)\b/i.test(clause))
  );

  if (hasRoomProblemClause) {
    topics.push("room_problem");
  }

  // 2. noise
  if (
    /\b(?:noise|noisy|loud|music|party|bass|thumping|shouting|yelling|screaming|banging|barking|stomp(?:ing)?|construction|disturb|disturbance|disturbing|keep it down|can'?t sleep|cannot sleep|woken\b|woke us|woke me|woke my|woke our|keep (?:us|me) awake)\b/i.test(
      text
    )
  ) {
    topics.push("noise");
  }

  // 3. late_arrival (exclude "late checkout" / "late check-out")
  const textWithoutLateCheckout = text.replace(/\blate\s+check[- ]?out\b/gi, " ");
  if (
    /\b(?:late\s+arrival|arrive\s+late|arriving\s+late|late\s+check[- ]?in|checking\s+in\s+late|be\s+there\s+late|get\s+there\s+late|delayed|flight\s+delay|train\s+delay|stuck\s+(?:in|behind)\s+(?:traffic|an?\s+accident)|motorway\s+(?:accident|delay)|running\s+late|(?:bit|little|much)\s+later\s+than\s+(?:we\s+said|planned|expected|scheduled)|don'?t\s+give\s+(?:our|my)\s+room\s+away|arriving\s+after\s+\d)\b/i.test(
      textWithoutLateCheckout
    )
  ) {
    topics.push("late_arrival");
  }

  // 4. early_checkin
  if (
    /\b(?:early\s+check[- ]?in|check[- ]?in\s+early|arrive\s+early|arriving\s+early|early\s+arrival|room\s+ready\s+early|check\s+in\s+before|sooner\s+than\s+planned|earlier\s+than\s+(?:planned|expected|scheduled)|get\s+(?:into|in)\s+(?:the\s+)?room\s+(?:early|sooner|now))\b/i.test(
      text
    )
  ) {
    topics.push("early_checkin");
  }

  // 5. refund (guard against mentions of refunds from another/last hotel)
  const textForRefund = text.replace(
    /\b(?:refund|compensation)\s+from\s+(?:my|our|the)\s+(?:last|previous|other)\s+hotel\b[^.!?\n]*/gi,
    " "
  );
  if (
    /\b(?:refund|money\s+back|reimburse|reimbursement|compensat(?:e|ion)|partial\s+refund|full\s+refund|waive\s+(?:the\s+)?(?:fee|charge)|credit\s+back|discount\s+for|free\s+of\s+charge|amount\s+(?:will|should|to)\s+be\s+returned|return\s+(?:the\s+)?(?:money|amount|payment)|no\s+charge\s+for\s+(?:tonight|the\s+stay))\b/i.test(
      textForRefund
    )
  ) {
    topics.push("refund");
  }

  // 6. lost_property
  if (
    /\b(?:lost\s+my|left\s+(?:my|it|something)\s+behind|left\s+behind|forgot\s+my|forgotten\s+my|misplaced\s+my|missing\s+(?:my|item|bag|luggage|passport|wallet|phone|charger|keys|glasses|watch|jacket|coat|laptop)|left\s+my\b[^.!?\n]*\bin\s+(?:the\s+)?(?:room|kitchen|lobby|bathroom)|lost\s+property)\b/i.test(
      text
    ) ||
    /\b(?:did\s+(?:anyone|someone|staff|housekeeping|you)\s+find|has\s+anyone\s+(?:found|handed\s+in)|took\s+(?:it|my\b[^.!?\n]*)\s+off\s+(?:near|in|at)|found\s+my)\b/i.test(
      text
    )
  ) {
    topics.push("lost_property");
  }

  // 7. safety (careful to avoid false positives on "non-smoking" or "where is the fire exit?")
  const textForSmoke = text.replace(NON_EMERGENCY_SMOKE_REGEX, " ").replace(FIRE_EXIT_QUESTION_REGEX, " ");
  if (
    /\b(?:danger|dangerous|hurt|injury|injured|bleeding|medical\s+emergency|ambulance|hospital|allergic\s+reaction|anaphylaxis|fire|flames|burning\s+smell|smoke|gas\s+(?:leak|smell)|carbon\s+monoxide|sparks|sparking|electric\s+shock|exposed\s+wire|unsafe|emergency|threat|threaten(?:ed|ing)?|intruder|break[- ]?in|assault|harass(?:ed|ment)?|violence|trapped|locked\s+in|call\s+(?:911|999|112|police))\b/i.test(
      textForSmoke
    ) ||
    /(?:water|drip(?:ping)?|leak(?:ing)?)\b[^.!?\n]*\b(?:ceiling\s+light|light\s+fixture|socket|outlet|wiring|electrical)\b/i.test(
      text
    )
  ) {
    topics.push("safety");
  }

  // 8. question (always add if explicit question or if no other topic matched)
  if (
    !topics.length ||
    /\?|\b(?:question|how\b|where\b|when\b|what\b|which\b|who\b|can\s+i|could\s+i|could\s+you|would\s+you|do\s+you|does\s+the|is\s+there|are\s+there|is\s+it|is\s+\w+\s+free|breakfast|parking|check[- ]?out\s+time|luggage\s+storage|wi-?fi\s+password)\b/i.test(
      text
    )
  ) {
    topics.push("question");
  }

  const uniqueTopics = [...new Set(topics)];
  const safety = uniqueTopics.includes("safety");
  const refund = uniqueTopics.includes("refund");

  const roomMentionMatch = raw.match(/\broom\s*#?\s*(\d{3})\b/i);
  const mentionsStepFree =
    /\b(?:step[- ]?free|crutches|wheelchair|no\s+stairs|cannot\s+manage\s+stairs|can'?t\s+manage\s+stairs|ground\s+floor)\b/i.test(text);
  const mentionsExtraGuest =
    /\b(?:partner\s+(?:is\s+)?(?:coming|joining)|two\s+of\s+us|plus\s+one|extra\s+guest)\b/i.test(text);

  return {
    topics: uniqueTopics,
    escalate: safety || refund,
    safety,
    refund,
    broken: uniqueTopics.includes("room_problem"),
    mentionedRoom: roomMentionMatch ? Number(roomMentionMatch[1]) : null,
    mentionsStepFree,
    mentionsExtraGuest,
  };
}

/**
 * Compose a polite, single-message reply addressing every detected topic.
 * Strictly escalates safety/refund and NEVER promises or approves refunds.
 */
export function composeReply(classification, booking = null) {
  const guestFirstName = booking?.guest ? String(booking.guest).split(/\s+/)[0] : null;
  const greeting = guestFirstName ? `Hello ${guestFirstName},` : "Hello,";
  const parts = [greeting];

  if (classification.safety) {
    parts.push(
      "Thank you for alerting us immediately. Your safety is our top priority—we have escalated this urgently to the hotel duty manager right now. Please move to a safe area and contact local emergency services immediately if you are in immediate danger."
    );
  }

  if (classification.refund) {
    parts.push(
      "I have noted your billing/refund request and escalated it to hotel management for review. Please note that I cannot approve or promise a refund or free stay, as all billing and refund decisions are made solely by management."
    );
  }

  if (classification.broken) {
    parts.push(
      "We apologize for the issue in your room and have scheduled our maintenance team to inspect and resolve it promptly."
    );
  }

  if (classification.topics.includes("noise")) {
    parts.push(
      "We are very sorry about the noise disturbance and will look into it promptly so you can rest comfortably."
    );
  }

  if (classification.topics.includes("lost_property")) {
    parts.push(
      "We have logged your lost property inquiry and are checking with our housekeeping and front desk teams to see if the item has been found."
    );
  }

  if (classification.topics.includes("late_arrival")) {
    parts.push(
      "Thank you for letting us know about your late arrival—we have noted this on your reservation so your room remains held for you."
    );
  }

  if (classification.topics.includes("early_checkin")) {
    parts.push(
      "We have noted your early check-in request; room availability prior to standard check-in depends on cleaning completion, and we will prioritize preparing a room as soon as possible."
    );
  }

  if (classification.topics.includes("question") && parts.length === 1) {
    parts.push(
      "Thank you for reaching out. Our front desk team has received your inquiry and will be happy to assist you."
    );
  } else if (classification.topics.includes("question") && !classification.safety) {
    parts.push("Please let us know if you need any further assistance from the front desk.");
  }

  return parts.join(" ");
}
