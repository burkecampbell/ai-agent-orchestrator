/**
 * governance.js
 *
 * The layer between "the agent drafted it" and "it went out the door."
 * These gates are code, not prompt instructions, because prompts drift
 * and gates do not. Every rule here was paid for by a real incident.
 */

export class GovernanceViolation extends Error {
  constructor(message, { gate, contact = null } = {}) {
    super(message);
    this.name = 'GovernanceViolation';
    this.gate = gate;
    this.contact = contact;
  }
}

const normalizeEmail = (e) => (e ?? '').trim().toLowerCase();
const normalizePhone = (p) => (p ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const normalizeDomain = (d) =>
  (d ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
const emailDomain = (e) => normalizeEmail(e).split('@')[1] ?? '';

/**
 * Client roster gate.
 *
 * Why this exists: automation that contacts existing clients destroys
 * trust. One cold pitch landing in a paying client's inbox reads as
 * "this agency does not know who I am," and no open rate justifies that.
 * The gate is a hard check against the full roster (active AND recently
 * churned) before ANY outbound action. If the roster cannot be loaded,
 * the gate fails closed: no roster, no outbound.
 */
export class ClientRosterGate {
  constructor(roster = null) {
    this.roster = null;
    if (roster) this.load(roster);
  }

  /**
   * @param {Array<{name?: string, email?: string, phone?: string, domain?: string, status?: string}>} roster
   */
  load(roster) {
    if (!Array.isArray(roster)) {
      throw new GovernanceViolation('Roster must be an array; refusing to guess', { gate: 'roster' });
    }
    this.roster = roster;
    this.emails = new Set(roster.map((c) => normalizeEmail(c.email)).filter(Boolean));
    this.phones = new Set(roster.map((c) => normalizePhone(c.phone)).filter(Boolean));
    this.domains = new Set(
      roster.flatMap((c) => [normalizeDomain(c.domain), emailDomain(c.email)]).filter(Boolean)
    );
    return this;
  }

  matchClient(contact) {
    if (!this.roster) {
      // Fail closed. An unloaded roster means every contact is a potential client.
      throw new GovernanceViolation(
        'Client roster not loaded. Outbound is HALTED until it is.',
        { gate: 'roster', contact }
      );
    }
    const email = normalizeEmail(contact.email);
    const phone = normalizePhone(contact.phone);
    const domains = [normalizeDomain(contact.domain), emailDomain(contact.email)].filter(Boolean);

    if (email && this.emails.has(email)) return { matched: true, on: 'email' };
    if (phone && this.phones.has(phone)) return { matched: true, on: 'phone' };
    for (const d of domains) {
      if (this.domains.has(d)) return { matched: true, on: 'domain' };
    }
    return { matched: false };
  }

  /**
   * The gate itself. Call before EVERY outbound action. Throws on match.
   */
  assertNotClient(contact) {
    const match = this.matchClient(contact);
    if (match.matched) {
      throw new GovernanceViolation(
        `BLOCKED: ${contact.email ?? contact.name ?? 'contact'} matches the client roster (on ${match.on}). ` +
        'Existing clients never receive cold outbound.',
        { gate: 'roster', contact }
      );
    }
    return true;
  }
}

/**
 * Disposition tracking.
 *
 * Negative dispositions are FINAL. A contact who said no, asked not to be
 * contacted, or churned on bad terms stays closed no matter what engagement
 * signals show up later. Opens and clicks are curiosity, not consent.
 * Only an explicit operator override, recorded with a reason, reopens one.
 */
export const FINAL_NEGATIVE = new Set([
  'do-not-contact',
  'dnc',
  'declined',
  'churned-hostile',
  'unsubscribed',
  'legal-risk'
]);

export class DispositionLedger {
  constructor() {
    this.ledger = new Map(); // contactKey -> [{ disposition, reason, by, at }]
  }

  static key(contact) {
    return normalizeEmail(contact.email) || normalizePhone(contact.phone) || contact.id;
  }

  record(contact, disposition, { reason = null, by = 'system' } = {}) {
    const key = DispositionLedger.key(contact);
    if (!key) throw new GovernanceViolation('Contact has no identifying key', { gate: 'disposition', contact });

    const current = this.current(contact);
    if (current && FINAL_NEGATIVE.has(current.disposition) && !FINAL_NEGATIVE.has(disposition)) {
      // The only path out of a final negative is an explicit operator action.
      if (by !== 'operator') {
        throw new GovernanceViolation(
          `BLOCKED: attempt to override final disposition "${current.disposition}" with "${disposition}" by "${by}". ` +
          'Engagement signals never reopen a closed contact. Operator override only.',
          { gate: 'disposition', contact }
        );
      }
    }

    const entry = { disposition, reason, by, at: Date.now() };
    if (!this.ledger.has(key)) this.ledger.set(key, []);
    this.ledger.get(key).push(entry);
    return entry;
  }

  current(contact) {
    const history = this.ledger.get(DispositionLedger.key(contact));
    return history?.[history.length - 1] ?? null;
  }

  canContact(contact) {
    const current = this.current(contact);
    if (!current) return { allowed: true };
    if (FINAL_NEGATIVE.has(current.disposition)) {
      return {
        allowed: false,
        reason: `Final disposition "${current.disposition}"${current.reason ? `: ${current.reason}` : ''}`
      };
    }
    return { allowed: true, disposition: current.disposition };
  }

  assertContactable(contact) {
    const check = this.canContact(contact);
    if (!check.allowed) {
      throw new GovernanceViolation(
        `BLOCKED: ${contact.email ?? contact.name ?? 'contact'} is closed. ${check.reason}`,
        { gate: 'disposition', contact }
      );
    }
    return true;
  }
}

/**
 * Verify before claiming.
 *
 * A claim without evidence is a draft, not a finding. Anything an agent
 * asserts about the world (a site has no tracking pixel, a build passes,
 * a page is down) must carry the check that produced it. Unverified
 * claims can be created and passed around, but asserting one throws.
 */
export function makeClaim(statement, { evidence = null, checkedAgainst = null, by = null } = {}) {
  return {
    statement,
    evidence,
    checkedAgainst, // the source of truth consulted: URL, file, API endpoint
    by,
    verified: Boolean(evidence && checkedAgainst),
    at: Date.now()
  };
}

export function assertVerified(claim) {
  if (!claim.verified) {
    throw new GovernanceViolation(
      `UNVERIFIED CLAIM: "${claim.statement}". ` +
      'No claim ships without evidence and a named source of truth. Check first, claim second.',
      { gate: 'verify' }
    );
  }
  return claim;
}

/**
 * Sweep a batch of claims (e.g. every factual assertion in a cold email)
 * and fail loudly on the first unverified one. Used as the final gate
 * before customer-facing copy leaves the system.
 */
export function assertAllVerified(claims) {
  claims.forEach(assertVerified);
  return true;
}
