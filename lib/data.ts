import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  domainFromUrl,
  looksLikeRealEmail,
  normalizeName,
  orgDomainOfEmail,
  registrableDomain,
} from "@/lib/utils";
import {
  ALREADY_IN_CONTACT_PREFIX,
  crmBlockReasons,
  selectAll,
  markLeadAlreadyInContact,
} from "@/lib/outreach/guard";
import { MAX_CONTACT_ROWS_PER_LEAD } from "@/lib/contacts/multiSource";
import { draftTargets } from "@/lib/outreach/draft";
import { sendHoldReason } from "@/lib/contacts/deliverability";
import type { CandidateRecord, StopReason } from "@/lib/claude/discovery";
import type {
  ContactStatus,
  Booking,
  Contact,
  EmailInsight,
  EnrichStatus,
  FollowupSequence,
  Interaction,
  Lead,
  LeadMessage,
  LeadStatus,
  LeadType,
  LeadWithRelations,
  Outreach,
  OutreachChannel,
  TailoringRule,
  VoiceProfile,
} from "@/lib/types";
import { LEAD_STATUSES, PIPELINE_STATUSES } from "@/lib/types";
import type { InquiryType, LeadKind } from "@/lib/types";
import { leadKindAvailable, speakingOnly } from "@/lib/leads/kind";
import { bookedYears, isPastClient, type BookedYear } from "@/lib/engagements";
import {
  REVISIT_LOOKAHEAD_DAYS,
  REVISIT_TERMINAL_STATUSES,
  effectiveOrigin,
  localDatePlus,
  type EffectiveOrigin,
} from "@/lib/attribution";

// Readers that also run in background jobs (no operator cookies) accept an
// explicit client; without one they use the request's cookie-bound client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = SupabaseClient<any, any, any>;

export interface LeadListRow extends Lead {
  contactsCount: number;
  /**
   * Latest ooo_until (YYYY-MM-DD) among this lead's contacts that is today or
   * later: someone here is out for the holidays. Null otherwise (or before
   * migration 0035).
   */
  holidayOooUntil: string | null;
  /** True when at least one contact has a usable email address. */
  hasContactEmail: boolean;
  lastActivity: string;
  /** True when the lead has at least one draft (unsent) outreach. */
  hasUnsentDraft: boolean;
  /** Emails to this lead sitting in the send queue (status 'queued'). */
  queuedCount: number;
  /** When the next queued email to this lead is scheduled to go out. */
  nextScheduledAt: string | null;
  /** Unsent drafts held because the contact's address needs verification. */
  needsVerificationCount: number;
  /** Contacts with a usable email address. */
  emailableContacts: number;
  /**
   * Of the emailable contacts, how many already have an outreach row (draft,
   * queued, or sent). Matches the rule draftForAllContacts uses to decide who
   * still needs a draft.
   */
  draftedContacts: number;
  /**
   * Channel of the EARLIEST sent outreach to this lead, or null if nothing has
   * been sent. This is who gets the commission: "app" means the operator
   * started the conversation, "gmail" means it was started by hand.
   */
  originatedVia: OutreachChannel | null;
  /**
   * What badges, filters and sorting show: the attribution override when one
   * is set, else originatedVia. originatedVia stays the raw "has anything
   * been sent" signal that bulk runs rely on.
   */
  origin: EffectiveOrigin;
  /**
   * Why the engagement guard refuses this lead (the organization is already
   * in a conversation), or null. Set from the CRM check that blocks drafting,
   * from drafts the send-time mailbox check parked as 'blocked', and from the
   * "Already in a conversation" activity entry on a blocked lead. Bulk
   * runs skip these instead of retrying them every day.
   */
  blockedReason: string | null;
  /** Every contact search came back without a usable email; stopped looking. */
  contactSearchExhausted: boolean;
  /** Years with a non-canceled engagement (migration 0037), ascending. */
  bookedYears: BookedYear[];
  /** At least one completed engagement. */
  pastClient: boolean;
}

export interface LeadFilters {
  /** Default 'speaking': inquiries only show when asked for. */
  kind?: LeadKind;
  status?: LeadStatus;
  country?: string;
  type?: LeadType;
  search?: string;
}

export async function getPipelineCounts(): Promise<Record<LeadStatus, number>> {
  const supabase = await createClient();
  // Pipeline stats count speaking leads only; inquiries have their own view.
  const { data } = await speakingOnly(
    supabase.from("leads").select("status"),
    await leadKindAvailable(supabase),
  );
  const counts = Object.fromEntries(
    LEAD_STATUSES.map((s) => [s, 0]),
  ) as Record<LeadStatus, number>;
  for (const row of data ?? []) {
    const s = (row as { status: LeadStatus }).status;
    if (s in counts) counts[s] += 1;
  }
  return counts;
}

export { PIPELINE_STATUSES };

export async function getRecentInteractions(
  limit = 15,
): Promise<Array<Interaction & { lead: { name: string } | null }>> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("interactions")
    .select("*, lead:leads(name)")
    .order("created_at", { ascending: false })
    .limit(limit);
  return (data as Array<Interaction & { lead: { name: string } | null }>) ?? [];
}

export async function listLeads(filters: LeadFilters): Promise<LeadListRow[]> {
  const supabase = await createClient();
  const kindAvailable = await leadKindAvailable(supabase);
  // Before migration 0036 there are no inquiries to show.
  if (filters.kind === "inquiry" && !kindAvailable) return [];
  const build = (contactCols: string) => {
    let query = supabase
      .from("leads")
      .select(
        `*, contacts(${contactCols}), interactions(created_at), outreach(status, sent_via, sent_at, contact_id, error, scheduled_for)`,
      )
      .order("created_at", { ascending: false });
    if (kindAvailable) query = query.eq("kind", filters.kind ?? "speaking");
    if (filters.status) query = query.eq("status", filters.status);
    if (filters.type) query = query.eq("type", filters.type);
    if (filters.country) query = query.eq("location_country", filters.country);
    if (filters.search) query = query.ilike("name", `%${filters.search}%`);
    return query;
  };

  // ooo_until arrives with migration 0035 and referred_by_contact_id with
  // 0034; fall back without them.
  const withOoo = await build("id, email, contact_status, referred_by_contact_id, ooo_until");
  const withReferrals = withOoo.error
    ? await build("id, email, contact_status, referred_by_contact_id")
    : withOoo;
  const { data } = withReferrals.error
    ? await build("id, email, contact_status")
    : withReferrals;
  const today = localDatePlus(0);
  type Row = Lead & {
    contacts: {
      id: string;
      email: string | null;
      contact_status: ContactStatus;
      referred_by_contact_id?: string | null;
      ooo_until?: string | null;
    }[];
    interactions: { created_at: string }[];
    outreach: {
      status: string;
      sent_via: OutreachChannel;
      sent_at: string | null;
      contact_id: string | null;
      error: string | null;
      scheduled_for: string | null;
    }[];
  };
  const rows = (data as unknown as Row[] | null) ?? [];
  // Only leads nothing has been sent to yet can be stuck behind the guard.
  let crmBlocked = new Map<string, string>();
  try {
    crmBlocked = await crmBlockReasons(
      supabase,
      rows
        .filter((r) => !(r.outreach ?? []).some((o) => o.status === "sent"))
        .map((r) => r.id),
    );
  } catch {
    // Advisory only: the list still renders, and drafting/sending re-check.
  }
  const engagementsByLead = await bookingYearsByLead(supabase);
  const listed = rows.map((row) => {
    const firstSent = (row.outreach ?? [])
      .filter((o) => o.status === "sent" && o.sent_at)
      .sort((a, b) => (a.sent_at as string).localeCompare(b.sent_at as string))[0];
    const activityTimes = (row.interactions ?? []).map((i) =>
      new Date(i.created_at).getTime(),
    );
    const last = activityTimes.length
      ? new Date(Math.max(...activityTimes)).toISOString()
      : row.updated_at;
    const allContacts = row.contacts ?? [];
    // Referred contacts are emailed by hand, never drafted, so they don't
    // count toward draft coverage.
    const contacts = allContacts.filter((c) => !c.referred_by_contact_id);
    // Counted per email address, the way drafting works: two contact rows
    // sharing an inbox need one draft, not two.
    const emailable = new Set(
      contacts
        .filter((c) => looksLikeRealEmail(c.email))
        .map((c) => (c.email as string).trim().toLowerCase()),
    );
    const undrafted = draftTargets(contacts, row.outreach ?? []).length;
    return {
      ...row,
      contactsCount: allContacts.length,
      holidayOooUntil:
        allContacts
          .map((c) => c.ooo_until ?? null)
          .filter((d): d is string => Boolean(d && d >= today))
          .sort()
          .at(-1) ?? null,
      hasContactEmail:
        emailable.size > 0 || allContacts.some((c) => looksLikeRealEmail(c.email)),
      emailableContacts: emailable.size,
      draftedContacts: Math.max(0, emailable.size - undrafted),
      lastActivity: last,
      hasUnsentDraft: (row.outreach ?? []).some((o) => o.status === "draft"),
      queuedCount: (row.outreach ?? []).filter((o) => o.status === "queued").length,
      nextScheduledAt:
        (row.outreach ?? [])
          .filter((o) => o.status === "queued" && o.scheduled_for)
          .map((o) => o.scheduled_for as string)
          .sort()[0] ?? null,
      needsVerificationCount: (row.outreach ?? []).filter((o) => {
        if (o.status !== "draft" && o.status !== "failed") return false;
        const c = contacts.find((x) => x.id === o.contact_id);
        return sendHoldReason(c) === "needs_verification";
      }).length,
      originatedVia: firstSent?.sent_via ?? null,
      origin: effectiveOrigin(row, firstSent?.sent_via ?? null),
      blockedReason:
        crmBlocked.get(row.id) ??
        (row.outreach ?? []).find((o) => o.status === "blocked")?.error ??
        null,
      contactSearchExhausted:
        emailable.size === 0 && contacts.length >= MAX_CONTACT_ROWS_PER_LEAD,
      bookedYears: bookedYears(engagementsByLead.get(row.id)),
      pastClient: isPastClient(engagementsByLead.get(row.id)),
    };
  });

  // A new lead the guard refuses becomes "blocked" (Already in contact), with
  // the reason in its activity log. Blocked is sticky: nothing here moves a
  // lead back to "new"; only a human changing the status does.
  const toBlock = listed.filter((r) => r.status === "new" && r.blockedReason);
  const moved = await Promise.all(
    toBlock.map((r) =>
      markLeadAlreadyInContact(supabase, r.id, r.blockedReason as string),
    ),
  );
  toBlock.forEach((r, i) => {
    if (moved[i]) r.status = "blocked";
  });

  // Blocked leads whose conflict lives only in the mailbox carry their reason
  // in the activity log rather than in a CRM check or a parked draft.
  const unexplained = listed.filter((r) => r.status === "blocked" && !r.blockedReason);
  if (unexplained.length > 0) {
    const reasons = await alreadyInContactReasons(
      supabase,
      unexplained.map((r) => r.id),
    );
    for (const r of unexplained) r.blockedReason = reasons.get(r.id) ?? null;
  }
  return listed;
}

/**
 * Every booking's (lead_id, event_year, outcome) in one paged query, grouped
 * by lead: the source of the "Booked 2025" chips and the Booked year filter.
 * Empty (not an error) before migration 0037.
 */
export async function bookingYearsByLead(
  db: Db,
): Promise<Map<string, Array<Pick<Booking, "event_year" | "outcome">>>> {
  const out = new Map<string, Array<Pick<Booking, "event_year" | "outcome">>>();
  try {
    const rows = await selectAll<{ lead_id: string; event_year: number | null; outcome: Booking["outcome"] }>(
      () => db.from("bookings").select("id, lead_id, event_year, outcome"),
    );
    for (const r of rows) {
      const list = out.get(r.lead_id) ?? [];
      list.push({ event_year: r.event_year, outcome: r.outcome });
      out.set(r.lead_id, list);
    }
  } catch {
    // Columns missing (migration 0037 not applied): no chips.
  }
  return out;
}

/** A lead's imported correspondence (lead_messages), oldest first. */
export async function getLeadMessages(leadId: string, limit = 500): Promise<LeadMessage[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lead_messages")
    .select("*")
    .eq("lead_id", leadId)
    .order("sent_at", { ascending: true })
    .limit(limit);
  if (error) return [];
  return (data as LeadMessage[]) ?? [];
}

/**
 * The newest "Already in contact" activity entry per lead: why the guard
 * took the lead out of sending.
 */
export async function alreadyInContactReasons(
  db: Db,
  leadIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (leadIds.length === 0) return out;
  const { data } = await db
    .from("interactions")
    .select("lead_id, detail, created_at")
    .in("lead_id", leadIds)
    .like("detail", `${ALREADY_IN_CONTACT_PREFIX}%`)
    .order("created_at", { ascending: false });
  for (const row of (data ?? []) as Array<{ lead_id: string; detail: string }>) {
    if (!out.has(row.lead_id)) out.set(row.lead_id, row.detail);
  }
  return out;
}

export async function listCountries(): Promise<string[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("leads")
    .select("location_country")
    .not("location_country", "is", null);
  const set = new Set<string>();
  for (const row of data ?? []) {
    const c = (row as { location_country: string | null }).location_country;
    if (c) set.add(c);
  }
  return Array.from(set).sort();
}

export async function getLead(
  id: string,
  db?: Db,
): Promise<LeadWithRelations | null> {
  const supabase = db ?? (await createClient());
  const { data } = await supabase
    .from("leads")
    .select("*, contacts(*), outreach(*), bookings(*)")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;
  const lead = data as Lead & {
    contacts: Contact[];
    outreach: Outreach[];
    bookings: Booking[];
  };
  return {
    ...lead,
    contacts: (lead.contacts ?? []).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    ),
    outreach: (lead.outreach ?? []).sort((a, b) =>
      b.created_at.localeCompare(a.created_at),
    ),
    // Engagement history: newest year first, undated last within a year.
    bookings: (lead.bookings ?? []).sort(
      (a, b) =>
        (b.event_year ?? 0) - (a.event_year ?? 0) ||
        (b.event_date ?? "").localeCompare(a.event_date ?? "") ||
        b.created_at.localeCompare(a.created_at),
    ),
  };
}

export async function getLeadInteractions(
  leadId: string,
): Promise<Interaction[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("interactions")
    .select("*")
    .eq("lead_id", leadId)
    .order("created_at", { ascending: false });
  return (data as Interaction[]) ?? [];
}

export async function getLeadFollowups(
  leadId: string,
): Promise<FollowupSequence[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("followup_sequences")
    .select("*")
    .eq("lead_id", leadId)
    .order("created_at", { ascending: true });
  return (data as FollowupSequence[]) ?? [];
}

/** Count of follow-ups the scheduler would send right now (dashboard hint). */
export async function getDueFollowupCount(): Promise<number> {
  const supabase = await createClient();
  const { count } = await supabase
    .from("followup_sequences")
    .select("id", { count: "exact", head: true })
    .eq("status", "active")
    .lte("next_due_at", new Date().toISOString());
  return count ?? 0;
}

export type DueRevisit = Pick<
  Lead,
  "id" | "name" | "status" | "revisit_on" | "revisit_note"
> & { overdue: boolean; holidayOooUntil: string | null };

/**
 * Leads with a revisit date up to REVISIT_LOOKAHEAD_DAYS ahead (overdue
 * ones included), any status except closed / junk / merged, soonest first.
 * Only surfaces them: nothing is ever sent because a date arrived.
 * Returns [] (rather than throwing) if the columns are missing.
 */
export async function getDueRevisits(): Promise<DueRevisit[]> {
  const supabase = await createClient();
  const today = localDatePlus(0);
  const horizon = localDatePlus(REVISIT_LOOKAHEAD_DAYS);
  const kindAvailable = await leadKindAvailable(supabase);
  const build = (select: string) =>
    speakingOnly(supabase.from("leads").select(select), kindAvailable)
      .not("revisit_on", "is", null)
      .lte("revisit_on", horizon)
      .not("status", "in", `(${REVISIT_TERMINAL_STATUSES.join(",")})`)
      .order("revisit_on", { ascending: true });
  // contacts.ooo_until arrives with migration 0035; fall back without it.
  const withOoo = await build("*, contacts(ooo_until)");
  const { data } = withOoo.error ? await build("*") : withOoo;
  type Row = Lead & { contacts?: { ooo_until?: string | null }[] };
  return ((data as unknown as Row[] | null) ?? [])
    .filter((l) => !l.merged_into_id)
    .map((l) => ({
      holidayOooUntil:
        (l.contacts ?? [])
          .map((c) => c.ooo_until ?? null)
          .filter((d): d is string => Boolean(d && d >= today))
          .sort()
          .at(-1) ?? null,
      id: l.id,
      name: l.name,
      status: l.status,
      revisit_on: l.revisit_on,
      revisit_note: l.revisit_note ?? null,
      overdue: (l.revisit_on as string) <= today,
    }));
}

export async function getActiveRules(db?: Db): Promise<TailoringRule[]> {
  const supabase = db ?? (await createClient());
  const { data } = await supabase
    .from("tailoring_rules")
    .select("*")
    .eq("is_active", true)
    .order("created_at", { ascending: false });
  return (data as TailoringRule[]) ?? [];
}

export async function getAllRules(): Promise<TailoringRule[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("tailoring_rules")
    .select("*")
    .order("created_at", { ascending: false });
  return (data as TailoringRule[]) ?? [];
}

// ---- Voice & Insights ------------------------------------------------------

export async function getActiveVoiceProfile(db?: Db): Promise<VoiceProfile | null> {
  const supabase = db ?? (await createClient());
  const { data } = await supabase
    .from("voice_profile")
    .select("*")
    .eq("is_active", true)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as VoiceProfile) ?? null;
}

export async function getVoiceInsights(
  profileId: string,
): Promise<EmailInsight[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("email_insights")
    .select("*")
    .eq("voice_profile_id", profileId)
    .order("created_at", { ascending: true });
  return (data as EmailInsight[]) ?? [];
}

/** The active learned voice block injected into outreach generation. */
export async function getActiveVoiceInjection(db?: Db): Promise<string | null> {
  const profile = await getActiveVoiceProfile(db);
  return profile?.prompt_injection ?? null;
}

/** All processed Gmail message IDs, for incremental-analysis dedup. */
export async function getProcessedMessageIds(): Promise<Set<string>> {
  const admin = createAdminClient();
  const ids = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await admin
      .from("processed_messages")
      .select("gmail_message_id")
      .range(from, from + pageSize - 1);
    if (error || !data || data.length === 0) break;
    for (const row of data)
      ids.add((row as { gmail_message_id: string }).gmail_message_id);
    if (data.length < pageSize) break;
  }
  return ids;
}

/**
 * All Gmail message IDs the reply scanner has already examined. Kept separate
 * from getProcessedMessageIds (Voice analysis) so the two features never hide
 * inbound mail from each other.
 */
export async function getScannedReplyIds(): Promise<Set<string>> {
  const admin = createAdminClient();
  const ids = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await admin
      .from("reply_scan_messages")
      .select("gmail_message_id")
      .order("gmail_message_id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error || !data || data.length === 0) break;
    for (const row of data)
      ids.add((row as { gmail_message_id: string }).gmail_message_id);
    if (data.length < pageSize) break;
  }
  return ids;
}

/**
 * Existing-organization keys for dedup during discovery. Uses the service-role
 * client so it works from a background context without a user session.
 *
 * Discovery must not resurface an org we already know about, so this pulls from
 * EVERY place an org can live, not just the CRM `leads` table:
 *   - `leads`            — discovered + inbound leads already in the pipeline
 *   - `site_content`     — venues Jeff has spoken at / is booked at (the public
 *                          "Recent & upcoming engagements" list)
 *   - `inbound_leads`    — website form captures, which may not be mirrored into
 *                          `leads` yet (crm_lead_id still null)
 */
export async function getExistingLeadKeys(): Promise<{
  names: Set<string>;
  domains: Set<string>;
  /** Every contact email in the CRM, lowercased. */
  emails: Set<string>;
  displayNames: string[];
}> {
  const admin = createAdminClient();
  const names = new Set<string>();
  const domains = new Set<string>();
  const emails = new Set<string>();
  const displayNames: string[] = [];

  const addName = (name: string | null | undefined) => {
    if (!name) return;
    const key = normalizeName(name);
    if (!key) return;
    if (!names.has(key)) displayNames.push(name);
    names.add(key);
  };

  // Every lead in every status counts (blocked, junk, closed...): an org
  // already in the CRM is never pulled again. Paged, because Supabase caps a
  // plain select at 1,000 rows and contacts passed that; and a failed read
  // throws rather than dedupe against a partial list.
  const kindAvailable = await leadKindAvailable(admin);
  const [leadRows, engagements, inbound, contactRows, inquiryRows] = await Promise.all([
    selectAll<{ name: string; name_normalized: string | null; website: string | null }>(
      () => admin.from("leads").select("id, name, name_normalized, website"),
    ),
    admin
      .from("site_content")
      .select("data")
      .eq("section_key", "engagement"),
    admin.from("inbound_leads").select("organization"),
    selectAll<{ email: string | null; lead_id: string }>(() =>
      admin.from("contacts").select("id, email, lead_id"),
    ),
    kindAvailable
      ? selectAll<{ id: string }>(() =>
          admin.from("leads").select("id").eq("kind", "inquiry"),
        )
      : Promise.resolve([] as { id: string }[]),
  ]);
  // Non-booking inquiries (press, students) are people, not prospects: their
  // email domain (a student's university) must not hide that org from
  // Discover. Their names and addresses still dedupe.
  const inquiryIds = new Set(inquiryRows.map((r) => r.id));
  if (engagements.error) throw new Error(engagements.error.message);
  if (inbound.error) throw new Error(inbound.error.message);

  // A contact's institutional email identifies the org as well as its
  // website does; without this, "X University" and "Lecture Series at X"
  // can both land in the CRM.
  for (const row of contactRows) {
    const email = (row as { email: string | null }).email;
    if (email) emails.add(email.trim().toLowerCase());
    if (inquiryIds.has(row.lead_id)) continue;
    const d = orgDomainOfEmail(email);
    if (d) domains.add(d);
  }

  for (const row of leadRows) {
    const r = row as {
      name: string;
      name_normalized: string | null;
      website: string | null;
    };
    addName(r.name);
    if (r.name_normalized) names.add(r.name_normalized);
    const d = domainFromUrl(r.website);
    if (d) {
      domains.add(d);
      const reg = registrableDomain(d);
      if (reg) domains.add(reg);
    }
  }

  for (const row of engagements.data ?? []) {
    const data = (row as { data: { name?: string | null } | null }).data;
    addName(data?.name);
  }

  for (const row of inbound.data ?? []) {
    addName((row as { organization: string | null }).organization);
  }

  return { names, domains, emails, displayNames };
}

export interface DiscoveryRunLead {
  id: string;
  name: string;
  type: LeadType;
  status: LeadStatus;
  location_country: string | null;
  location_region: string | null;
  contactsCount: number;
  emailableContacts: number;
  draftedContacts: number;
  hasUnsentDraft: boolean;
  /** Contact finding + drafting queue state (null = never queued). */
  enrichStatus: EnrichStatus | null;
  enrichError: string | null;
}

export interface DiscoveryRun {
  id: string;
  created_at: string;
  finished_at: string | null;
  requested: number;
  focus: string | null;
  /** "interrupted" = still marked running after the function timeout. */
  status: "running" | "done" | "error" | "interrupted";
  inserted: number;
  raw_count: number | null;
  failed_batches: number | null;
  duplicates: number | null;
  repeats: number | null;
  rule_filtered: number | null;
  surplus: number | null;
  /** Leads added from earlier runs' saved extras (migration 0033). */
  reused?: number | null;
  rounds: number | null;
  searches: number | null;
  stop_reason: StopReason | null;
  candidates: CandidateRecord[] | null;
  auto_enrich: boolean;
  cancel_requested: boolean;
  error: string | null;
  leads: DiscoveryRunLead[];
}

export interface DiscoveryHistoryData {
  /** False until migration 0030 is applied: runs are not being recorded. */
  available: boolean;
  runs: DiscoveryRun[];
}

// Discovery is capped at 300s (maxDuration); a run still "running" well past
// that was cut off before it could record its outcome.
const RUN_STALE_MS = 6 * 60 * 1000;

/**
 * Discover runs from the last `hours`, newest first, each with the leads it
 * inserted and their contact/draft coverage. `available` is false when the
 * tracking tables are missing (migration 0030 not applied).
 */
export async function getRecentDiscoveryRuns(
  hours = 24,
): Promise<DiscoveryHistoryData> {
  const admin = createAdminClient();
  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const { data, error } = await admin
    .from("discovery_runs")
    .select(
      "*, leads(id, name, type, status, location_country, location_region, created_at, enrich_status, enrich_error, contacts(id, email), outreach(status, contact_id))",
    )
    .gte("created_at", since)
    .order("created_at", { ascending: false });
  if (error || !data) return { available: false, runs: [] };

  type Row = Omit<DiscoveryRun, "leads" | "status"> & {
    status: "running" | "done" | "error";
    leads: Array<
      Pick<
        Lead,
        "id" | "name" | "type" | "status" | "location_country" | "location_region"
      > & {
        created_at: string;
        enrich_status: EnrichStatus | null;
        enrich_error: string | null;
        contacts: { id: string; email: string | null }[];
        outreach: { status: string; contact_id: string | null }[];
      }
    >;
  };
  const runs = (data as Row[]).map((run) => {
    const stale =
      run.status === "running" &&
      Date.now() - new Date(run.created_at).getTime() > RUN_STALE_MS;
    const leads = [...(run.leads ?? [])]
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((l) => {
        const contacts = l.contacts ?? [];
        const outreach = l.outreach ?? [];
        // One per email address, the way drafting counts them: two contact
        // rows sharing an inbox need one draft, not two.
        const emails = new Set(
          contacts
            .filter((c) => looksLikeRealEmail(c.email))
            .map((c) => (c.email as string).trim().toLowerCase()),
        );
        const missing = draftTargets(contacts, outreach).length;
        return {
          id: l.id,
          name: l.name,
          type: l.type,
          status: l.status,
          location_country: l.location_country,
          location_region: l.location_region,
          contactsCount: contacts.length,
          emailableContacts: emails.size,
          draftedContacts: Math.max(0, emails.size - missing),
          hasUnsentDraft: outreach.some((o) => o.status === "draft"),
          enrichStatus: l.enrich_status,
          enrichError: l.enrich_error,
        };
      });
    return {
      ...run,
      status: stale ? ("interrupted" as const) : run.status,
      // The counter is updated per lead, but count the tagged leads too in
      // case a progress write was missed.
      inserted: Math.max(run.inserted, leads.length),
      leads,
    };
  });
  return { available: true, runs };
}

// ---- Non-booking inquiries (migration 0036) --------------------------------

export interface InquiryRow {
  id: string;
  name: string;
  status: LeadStatus;
  inquiry_type: InquiryType | null;
  created_at: string;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  /** The submitter's message, from the "Website ... inquiry." note. */
  message: string | null;
}

/** Inquiry leads, newest first. Empty before migration 0036. */
export async function listInquiries(): Promise<InquiryRow[]> {
  const supabase = await createClient();
  if (!(await leadKindAvailable(supabase))) return [];
  const { data } = await supabase
    .from("leads")
    .select("*, contacts(*), interactions(kind, detail, created_at)")
    .eq("kind", "inquiry")
    .order("created_at", { ascending: false });
  type Row = Lead & {
    contacts: Contact[];
    interactions: Array<{ kind: string; detail: string | null; created_at: string }>;
  };
  return ((data as unknown as Row[] | null) ?? []).map((l) => {
    const contact = [...(l.contacts ?? [])].sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    )[0];
    const note = [...(l.interactions ?? [])]
      .filter((i) => i.kind === "note" && /^Website .* inquiry\./.test(i.detail ?? ""))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    const message = note?.detail?.match(/Message: ([\s\S]*)$/)?.[1]?.trim() ?? null;
    return {
      id: l.id,
      name: l.name,
      status: l.status,
      inquiry_type: l.inquiry_type ?? null,
      created_at: l.created_at,
      contactName: contact?.name ?? null,
      email: contact?.email ?? null,
      phone: contact?.phone ?? null,
      message: message ?? l.fit_rationale ?? null,
    };
  });
}

/** Inquiry leads still at status 'new' (nav badge). 0 before migration 0036. */
export async function countNewInquiries(): Promise<number> {
  const supabase = await createClient();
  if (!(await leadKindAvailable(supabase))) return 0;
  const { count } = await supabase
    .from("leads")
    .select("id", { count: "exact", head: true })
    .eq("kind", "inquiry")
    .eq("status", "new");
  return count ?? 0;
}
