import { db, pool } from "../db";
import {
  marketingCampaigns,
  marketingCampaignRecipients,
  marketingCampaignMessages,
  whatsappTemplates,
  whatsappOptOuts,
  type MarketingCampaign,
  type MarketingCampaignRecipient,
  type WhatsappTemplate,
} from "@shared/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { contactGroupService, normalizePhone, applyCountryCode } from "./contactGroupService";
import { contactGroups } from "@shared/schema";
import { sendTemplateMessage } from "./whatsappSessionService";
import { whatsappService } from "./whatsappService";

// In-memory locks are a fast-path optimization only — true coordination is the DB.
const inFlight = new Set<string>();

/**
 * Fetch WhatsApp message reports from MSG91's bulk reports endpoint.
 *
 *   POST https://control.msg91.com/api/v5/report/logs/wa
 *        ?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
 *
 * Returns the full activity log for the tenant in the given window
 * (max 3 days per call, per MSG91 docs). Each row carries `requestId`
 * (== our msg91MessageId), `status`, `failureReason`, `customerNumber`,
 * etc. This is the only working pull-status API for MSG91 v5 WhatsApp —
 * verified empirically against the live tenant. There is no per-UUID
 * GET endpoint; an earlier guess at one returned 404 silently and is
 * the reason the previous reconciler appeared to do nothing.
 */
type Msg91ReportRow = {
  requestId: string;
  status: string;
  failureReason?: string | null;
  customerNumber?: string | null;
  templateName?: string | null;
  metaErrorCode?: string | null;
  sentTime?: string | null;
  deliveryTime?: string | null;
  readTime?: string | null;
};

function ymd(d: Date): string {
  // MSG91 buckets activity by IST calendar day. We render the date in IST
  // (UTC+5:30) so requests like "give me May 4" match what MSG91 has filed
  // under May 4. Using UTC slicing here causes a silent miss for any
  // message sent between 18:30 and 23:59 UTC (00:00–05:29 IST next day).
  const istMs = d.getTime() + (5 * 60 + 30) * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

async function fetchMsg91Reports(
  authKey: string,
  startDate: Date,
  endDate: Date,
): Promise<Msg91ReportRow[]> {
  const url = `https://control.msg91.com/api/v5/report/logs/wa?startDate=${ymd(startDate)}&endDate=${ymd(endDate)}`;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        authkey: authKey,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      console.warn(`[Campaign] MSG91 reports HTTP ${resp.status} for ${ymd(startDate)}..${ymd(endDate)}: ${errBody.substring(0, 300)}`);
      return [];
    }
    const data: any = await resp.json().catch(() => null);
    const rows: any[] = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    return rows.map((r) => ({
      requestId: (r?.requestId ?? r?.request_id ?? "").toString(),
      status: (r?.status ?? "").toString(),
      failureReason: r?.failureReason ?? r?.failure_reason ?? null,
      customerNumber: r?.customerNumber ?? null,
      templateName: r?.templateName ?? null,
      metaErrorCode: r?.metaErrorCode ?? null,
      sentTime: r?.sentTime ?? null,
      deliveryTime: r?.deliveryTime ?? null,
      readTime: r?.readTime ?? null,
    })).filter(r => r.requestId);
  } catch (err) {
    console.error(`[Campaign] fetchMsg91Reports error:`, err);
    return [];
  }
}

function mapMsg91StatusToKind(status: string): "sent" | "delivered" | "read" | "failed" | null {
  const s = (status || "").toLowerCase();
  if (!s) return null;
  if (s.includes("read")) return "read";
  if (s.includes("fail") || s.includes("undeliv") || s.includes("reject")) return "failed";
  if (s.includes("deliv")) return "delivered";
  if (s.includes("sent") || s.includes("submit") || s.includes("accept") || s === "enroute") return "sent";
  return null;
}

// Heartbeat / recovery tuning
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const STALE_CAMPAIGN_HEARTBEAT_MS = 3 * 60 * 1000; // No heartbeat for 3 min ⇒ campaign considered crashed
const STALE_RECIPIENT_CLAIM_MS = 5 * 60 * 1000;     // claimedAt older than 5 min ⇒ release back to pending
const SEND_BATCH_SIZE = 20;
const SEND_DELAY_MS = 250;

interface CreatePayload {
  name: string;
  templateId: string;
  templateParams?: string[];
  groupIds: string[];
  scheduledAt?: Date | null;
  aiEnabled?: boolean;
  aiAgentName?: string;
  aiSystemPrompt?: string;
  aiUseFaqs?: boolean;
  aiUseDocs?: boolean;
  aiUseProducts?: boolean;
  aiKnowledgeDocIds?: string[];
  aiDailyTokenBudget?: number;
  aiMaxRepliesPerRecipient?: number;
}

function toFlag(v: boolean | undefined, fallback = "true"): string {
  if (v === undefined) return fallback;
  return v ? "true" : "false";
}

function todayBucket(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
}

// 64-bit signed int derived from a string for pg_advisory_lock keys
function advisoryLockKey(str: string): bigint {
  // BigInt FNV-1a 64-bit; result fits in PostgreSQL bigint
  let hash = BigInt("0xcbf29ce484222325");
  const prime = BigInt("0x100000001b3");
  for (let i = 0; i < str.length; i++) {
    hash ^= BigInt(str.charCodeAt(i));
    hash = (hash * prime) & BigInt("0xffffffffffffffff");
  }
  // Convert to signed 64-bit
  const SIGN_BIT = BigInt("0x8000000000000000");
  const TWO_64 = BigInt("0x10000000000000000");
  if (hash >= SIGN_BIT) hash -= TWO_64;
  return hash;
}

function resolveParams(template: WhatsappTemplate, campaign: MarketingCampaign, recipient: MarketingCampaignRecipient): Record<string, string> {
  const out: Record<string, string> = {};
  const params = (campaign.templateParams || []) as string[];
  for (let i = 0; i < (template.paramCount || 0); i++) {
    const raw = params[i] ?? "";
    let resolved = raw;
    resolved = resolved.replace(/\{\{\s*name\s*\}\}/gi, recipient.name || "");
    resolved = resolved.replace(/\{\{\s*phone\s*\}\}/gi, recipient.phone || "");
    const attrs = (recipient.attributes || {}) as Record<string, string>;
    for (const [k, v] of Object.entries(attrs)) {
      const re = new RegExp(`\\{\\{\\s*${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}\\}`, "gi");
      resolved = resolved.replace(re, v ?? "");
    }
    out[String(i + 1)] = resolved.trim();
  }
  return out;
}

export const marketingCampaignService = {
  async list(businessAccountId: string): Promise<MarketingCampaign[]> {
    return db
      .select()
      .from(marketingCampaigns)
      .where(eq(marketingCampaigns.businessAccountId, businessAccountId))
      .orderBy(desc(marketingCampaigns.createdAt));
  },

  async get(businessAccountId: string, id: string): Promise<MarketingCampaign | undefined> {
    const [row] = await db
      .select()
      .from(marketingCampaigns)
      .where(and(eq(marketingCampaigns.id, id), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .limit(1);
    return row;
  },

  async create(businessAccountId: string, payload: CreatePayload): Promise<MarketingCampaign> {
    if (!payload.templateId) throw new Error("templateId required");
    if (!payload.groupIds || payload.groupIds.length === 0) throw new Error("At least one contact group is required");

    const [tpl] = await db
      .select()
      .from(whatsappTemplates)
      .where(and(eq(whatsappTemplates.id, payload.templateId), eq(whatsappTemplates.businessAccountId, businessAccountId)))
      .limit(1);
    if (!tpl) throw new Error("Template not found for this business");

    const [row] = await db
      .insert(marketingCampaigns)
      .values({
        businessAccountId,
        name: payload.name.trim(),
        templateId: payload.templateId,
        templateParams: payload.templateParams || [],
        groupIds: payload.groupIds,
        status: payload.scheduledAt ? "scheduled" : "draft",
        scheduledAt: payload.scheduledAt || null,
        aiEnabled: toFlag(payload.aiEnabled, "true"),
        aiAgentName: payload.aiAgentName || "Sales Agent",
        aiSystemPrompt: payload.aiSystemPrompt || "",
        aiUseFaqs: toFlag(payload.aiUseFaqs, "true"),
        aiUseDocs: toFlag(payload.aiUseDocs, "true"),
        aiUseProducts: toFlag(payload.aiUseProducts, "true"),
        aiKnowledgeDocIds: payload.aiKnowledgeDocIds || [],
        aiDailyTokenBudget: payload.aiDailyTokenBudget ?? 50000,
        aiMaxRepliesPerRecipient: payload.aiMaxRepliesPerRecipient ?? 20,
      })
      .returning();
    return row;
  },

  async update(businessAccountId: string, id: string, payload: Partial<CreatePayload> & { status?: string }): Promise<MarketingCampaign | undefined> {
    const set: any = { updatedAt: new Date() };
    const fields: (keyof CreatePayload)[] = [
      "name", "templateId", "templateParams", "groupIds",
      "aiAgentName", "aiSystemPrompt", "aiKnowledgeDocIds",
      "aiDailyTokenBudget", "aiMaxRepliesPerRecipient",
    ];
    for (const f of fields) {
      if ((payload as any)[f] !== undefined) (set as any)[f] = (payload as any)[f];
    }
    if (payload.scheduledAt !== undefined) set.scheduledAt = payload.scheduledAt;
    if (payload.aiEnabled !== undefined) set.aiEnabled = toFlag(payload.aiEnabled, "true");
    if (payload.aiUseFaqs !== undefined) set.aiUseFaqs = toFlag(payload.aiUseFaqs, "true");
    if (payload.aiUseDocs !== undefined) set.aiUseDocs = toFlag(payload.aiUseDocs, "true");
    if (payload.aiUseProducts !== undefined) set.aiUseProducts = toFlag(payload.aiUseProducts, "true");
    if (payload.status !== undefined) set.status = payload.status;
    const [row] = await db
      .update(marketingCampaigns)
      .set(set)
      .where(and(eq(marketingCampaigns.id, id), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .returning();
    return row;
  },

  async remove(businessAccountId: string, id: string): Promise<boolean> {
    const result = await db
      .delete(marketingCampaigns)
      .where(and(eq(marketingCampaigns.id, id), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .returning({ id: marketingCampaigns.id });
    return result.length > 0;
  },

  async listRecipients(businessAccountId: string, campaignId: string, opts?: { limit?: number; offset?: number; status?: string }): Promise<MarketingCampaignRecipient[]> {
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 1000);
    const offset = Math.max(opts?.offset ?? 0, 0);
    const where = opts?.status
      ? and(
          eq(marketingCampaignRecipients.campaignId, campaignId),
          eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
          eq(marketingCampaignRecipients.status, opts.status),
        )
      : and(
          eq(marketingCampaignRecipients.campaignId, campaignId),
          eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
        );
    return db
      .select()
      .from(marketingCampaignRecipients)
      .where(where)
      .orderBy(desc(marketingCampaignRecipients.createdAt))
      .limit(limit)
      .offset(offset);
  },

  async countRecipients(businessAccountId: string, campaignId: string): Promise<{ total: number; pending: number; queued: number; sent: number; delivered: number; read: number; failed: number; expired: number; replied: number; opted_out: number }> {
    const rows = await db
      .select({
        status: marketingCampaignRecipients.status,
        cnt: sql<number>`COUNT(*)::int`,
      })
      .from(marketingCampaignRecipients)
      .where(and(
        eq(marketingCampaignRecipients.campaignId, campaignId),
        eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
      ))
      .groupBy(marketingCampaignRecipients.status);
    const out: any = { total: 0, pending: 0, queued: 0, sent: 0, delivered: 0, read: 0, failed: 0, expired: 0, replied: 0, opted_out: 0 };
    for (const r of rows) {
      out.total += r.cnt as number;
      if (out[r.status] !== undefined) out[r.status] = r.cnt as number;
      if (r.status === "claimed") out.pending += r.cnt as number; // present claimed as pending in dashboards
    }
    return out;
  },

  /**
   * Tenant-safe recipient transcript fetch. Verifies campaign ownership AND that the
   * recipient belongs to this campaign+business — closes the IDOR gap in the previous version.
   */
  async getMessagesForRecipient(businessAccountId: string, campaignId: string, recipientId: string) {
    const [campaign] = await db
      .select({ id: marketingCampaigns.id })
      .from(marketingCampaigns)
      .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .limit(1);
    if (!campaign) return null;

    const [recipient] = await db
      .select({ id: marketingCampaignRecipients.id })
      .from(marketingCampaignRecipients)
      .where(and(
        eq(marketingCampaignRecipients.id, recipientId),
        eq(marketingCampaignRecipients.campaignId, campaignId),
        eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
      ))
      .limit(1);
    if (!recipient) return null;

    return db
      .select()
      .from(marketingCampaignMessages)
      .where(and(
        eq(marketingCampaignMessages.recipientId, recipientId),
        eq(marketingCampaignMessages.campaignId, campaignId),
        eq(marketingCampaignMessages.businessAccountId, businessAccountId),
      ))
      .orderBy(marketingCampaignMessages.createdAt);
  },

  async snapshotRecipients(campaign: MarketingCampaign): Promise<number> {
    const optOuts = await contactGroupService.getOptOutSet(campaign.businessAccountId);
    const contacts = await contactGroupService.getContactsForGroups(campaign.businessAccountId, (campaign.groupIds || []) as string[]);
    const seen = new Set<string>();
    const rows: any[] = [];
    for (const c of contacts) {
      if (seen.has(c.phone) || optOuts.has(c.phone)) continue;
      seen.add(c.phone);
      rows.push({
        campaignId: campaign.id,
        businessAccountId: campaign.businessAccountId,
        groupId: c.groupId,
        phone: c.phone,
        name: c.name || "",
        attributes: c.attributes || {},
        status: "pending",
      });
    }
    if (rows.length > 0) {
      const CHUNK = 500;
      for (let i = 0; i < rows.length; i += CHUNK) {
        await db.insert(marketingCampaignRecipients).values(rows.slice(i, i + CHUNK));
      }
    }
    await db
      .update(marketingCampaigns)
      .set({ totalRecipients: rows.length, updatedAt: new Date() })
      .where(eq(marketingCampaigns.id, campaign.id));
    return rows.length;
  },

  /**
   * Atomically claim up to `limit` pending recipients for this campaign using
   * `FOR UPDATE SKIP LOCKED`. Returns the freshly-claimed rows. This guarantees no
   * two workers (across pods) ever pick the same recipient.
   */
  async claimNextBatch(campaignId: string, limit = SEND_BATCH_SIZE): Promise<MarketingCampaignRecipient[]> {
    // Drizzle's raw sql template returns whatever we ask via RETURNING.
    const result: any = await db.execute(sql`
      WITH picked AS (
        SELECT id
        FROM ${marketingCampaignRecipients}
        WHERE campaign_id = ${campaignId}
          AND status = 'pending'
        ORDER BY created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ${marketingCampaignRecipients} AS r
      SET status = 'claimed', claimed_at = NOW()
      FROM picked
      WHERE r.id = picked.id
      RETURNING r.*;
    `);
    // node-postgres puts rows on .rows
    const rows: any[] = (result?.rows as any[]) ?? (Array.isArray(result) ? (result as any[]) : []);
    // Map snake_case to camelCase to match Drizzle inferred type expectations
    return rows.map((r: any) => ({
      id: r.id,
      campaignId: r.campaign_id,
      businessAccountId: r.business_account_id,
      groupId: r.group_id,
      phone: r.phone,
      name: r.name,
      attributes: r.attributes,
      status: r.status,
      msg91MessageId: r.msg91_message_id,
      errorMessage: r.error_message,
      sendPhone: r.send_phone,
      providerResponse: r.provider_response,
      sentAt: r.sent_at,
      deliveredAt: r.delivered_at,
      readAt: r.read_at,
      firstReplyAt: r.first_reply_at,
      replyCount: r.reply_count,
      aiReplyCount: r.ai_reply_count,
      claimedAt: r.claimed_at,
      createdAt: r.created_at,
    })) as MarketingCampaignRecipient[];
  },

  /**
   * Release recipient rows still in the 'claimed' state. By default uses the
   * normal stale-claim cutoff. Pass `cutoffMs: 0` (or any small value) to
   * release ALL claims for a campaign — used during forceResume recovery so
   * the new worker can re-claim rows the crashed worker left behind.
   */
  async releaseStaleClaims(campaignId?: string, cutoffMs: number = STALE_RECIPIENT_CLAIM_MS): Promise<number> {
    const cutoff = new Date(Date.now() - cutoffMs);
    const result: any = await db.execute(
      campaignId
        ? sql`
            UPDATE ${marketingCampaignRecipients}
            SET status = 'pending', claimed_at = NULL,
                error_message = COALESCE(error_message, '') || ' [recovered_stale_claim]'
            WHERE campaign_id = ${campaignId}
              AND status = 'claimed'
              AND (claimed_at IS NULL OR claimed_at <= ${cutoff})
            RETURNING id;
          `
        : sql`
            UPDATE ${marketingCampaignRecipients}
            SET status = 'pending', claimed_at = NULL,
                error_message = COALESCE(error_message, '') || ' [recovered_stale_claim]'
            WHERE status = 'claimed'
              AND (claimed_at IS NULL OR claimed_at <= ${cutoff})
            RETURNING id;
          `
    );
    const rows: any[] = (result?.rows as any[]) ?? [];
    return rows.length;
  },

  async startSend(businessAccountId: string, campaignId: string, opts?: { forceResume?: boolean }): Promise<{ started: boolean; reason?: string }> {
    const key = `${businessAccountId}:${campaignId}`;
    if (inFlight.has(key)) return { started: false, reason: "Campaign send is already in progress on this node" };

    const campaign = await this.get(businessAccountId, campaignId);
    if (!campaign) return { started: false, reason: "Campaign not found" };
    if (campaign.status === "completed") return { started: false, reason: "Already completed" };
    if (campaign.status === "cancelled") return { started: false, reason: "Campaign cancelled" };
    if (campaign.status === "sending" && !opts?.forceResume) {
      return { started: false, reason: "Already sending" };
    }

    const settings = await whatsappService.getSettings(businessAccountId);
    if (!settings?.msg91AuthKey || !settings?.msg91IntegratedNumberId) {
      return { started: false, reason: "MSG91 credentials not configured. Configure them in WhatsApp settings first." };
    }

    const [tpl] = await db
      .select()
      .from(whatsappTemplates)
      .where(eq(whatsappTemplates.id, campaign.templateId))
      .limit(1);
    if (!tpl) return { started: false, reason: "Template not found" };

    const existing = await db
      .select({ id: marketingCampaignRecipients.id })
      .from(marketingCampaignRecipients)
      .where(eq(marketingCampaignRecipients.campaignId, campaignId))
      .limit(1);
    if (existing.length === 0) {
      const total = await this.snapshotRecipients(campaign);
      if (total === 0) return { started: false, reason: "No eligible recipients (after de-dup and opt-outs)" };
    } else if (opts?.forceResume) {
      // On recovery, release ALL rows stuck in 'claimed' for this campaign immediately
      // (cutoff=0). The previous worker is gone — the heartbeat said so — so any 'claimed'
      // row is by definition orphaned. Using the normal 5-min cutoff would let the new
      // worker exit early, then mark the campaign 'completed' with un-sent rows stranded.
      const released = await this.releaseStaleClaims(campaignId, 0);
      if (released > 0) console.log(`[Campaign] ${campaignId} recovery: released ${released} stale claims`);
    }

    inFlight.add(key);
    await db
      .update(marketingCampaigns)
      .set({
        status: "sending",
        startedAt: campaign.startedAt || new Date(),
        heartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(marketingCampaigns.id, campaignId));

    setImmediate(() => {
      this.runSendLoop(businessAccountId, campaignId, tpl, settings)
        .catch(err => console.error("[Campaign] runSendLoop error:", err))
        .finally(() => inFlight.delete(key));
    });

    return { started: true };
  },

  async runSendLoop(
    businessAccountId: string,
    campaignId: string,
    tpl: WhatsappTemplate,
    settings: any
  ): Promise<void> {
    // Acquire a per-campaign Postgres advisory lock so only one node ever sends.
    // CRITICAL: lock + unlock MUST happen on the same physical connection. With a pg Pool,
    // db.execute() can land on different connections, so we check out a dedicated client
    // and pin both pg_try_advisory_lock and pg_advisory_unlock to it. The send-loop's
    // ordinary queries continue to use the regular `db` (Drizzle on the pool).
    const lockKeyStr = `mkt_campaign:${campaignId}`;
    const lockKey = advisoryLockKey(lockKeyStr);
    const lockClient = await pool.connect();
    let acquired = false;
    try {
      const lockResult = await lockClient.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [lockKey.toString()]);
      acquired = lockResult.rows?.[0]?.acquired === true;
    } catch (err) {
      console.error(`[Campaign] ${campaignId} lock acquire error:`, err);
      lockClient.release();
      return;
    }
    if (!acquired) {
      console.log(`[Campaign] ${campaignId} lock not acquired — another worker is sending. Exiting.`);
      lockClient.release();
      return;
    }

    // Pre-load each source group's default country code once. Recipients carry
    // their originating groupId, so we can apply the right code per-row at
    // send time without hitting the DB inside the inner loop.
    const groupCodeMap = new Map<string, string | null>();
    try {
      const refreshedCampaign = await this.get(businessAccountId, campaignId);
      const groupIds = ((refreshedCampaign?.groupIds || []) as string[]).filter(Boolean);
      if (groupIds.length > 0) {
        const groups = await db
          .select({ id: contactGroups.id, code: contactGroups.defaultCountryCode })
          .from(contactGroups)
          .where(and(
            eq(contactGroups.businessAccountId, businessAccountId),
            inArray(contactGroups.id, groupIds),
          ));
        for (const g of groups) groupCodeMap.set(g.id, g.code ?? null);
      }
    } catch (err) {
      console.error(`[Campaign] ${campaignId} could not load group country codes:`, err);
    }

    let sent = 0;
    let failed = 0;
    let lastHeartbeat = 0;
    try {
      while (true) {
        // Liveness check + cancellation
        const refreshed = await this.get(businessAccountId, campaignId);
        if (!refreshed || refreshed.status === "cancelled") {
          console.log(`[Campaign] ${campaignId} cancelled, stopping send loop`);
          return;
        }

        const batch = await this.claimNextBatch(campaignId, SEND_BATCH_SIZE);
        if (batch.length === 0) break;

        for (const r of batch) {
          // Heartbeat throttled
          const now = Date.now();
          if (now - lastHeartbeat > HEARTBEAT_INTERVAL_MS) {
            lastHeartbeat = now;
            await db.update(marketingCampaigns)
              .set({ heartbeatAt: new Date(), updatedAt: new Date() })
              .where(eq(marketingCampaigns.id, campaignId));
          }

          try {
            const optOuts = await contactGroupService.getOptOutSet(businessAccountId);
            if (optOuts.has(r.phone)) {
              await db.update(marketingCampaignRecipients)
                .set({ status: "opted_out", claimedAt: null })
                .where(eq(marketingCampaignRecipients.id, r.id));
              continue;
            }
            // Apply the group's default country code (if any). In Mixed mode
            // (no default code on the group) and a too-short phone, fail the
            // recipient up-front instead of letting MSG91 swallow a malformed
            // `to` field and silently drop the message.
            const groupCode = r.groupId ? groupCodeMap.get(r.groupId) ?? null : null;
            const normalized = applyCountryCode(r.phone, groupCode);
            if (!normalized.phone) {
              await db.update(marketingCampaignRecipients)
                .set({
                  status: "failed",
                  claimedAt: null,
                  errorMessage: normalized.error || "Invalid phone number",
                })
                .where(eq(marketingCampaignRecipients.id, r.id));
              failed++;
              await new Promise(res => setTimeout(res, SEND_DELAY_MS));
              continue;
            }
            const sendPhone = normalized.phone;
            const params = resolveParams(tpl, refreshed!, r);
            const result = await sendTemplateMessage(settings, sendPhone, tpl.name, params, {
              language: tpl.language,
              namespace: tpl.namespace,
            });
            if (result.success) {
              // Per industry-standard BSP integrations (Twilio, Infobip, Meta
              // Cloud API), a 2xx response from the provider only proves the
              // provider accepted the request — Meta has NOT yet confirmed.
              // Park the recipient in 'queued' and let applyDeliveryReceipt
              // promote it to 'sent' once Meta's async webhook lands.
              // sentAt stays null until that confirmation arrives.
              await db.update(marketingCampaignRecipients)
                .set({
                  status: "queued",
                  msg91MessageId: result.messageId || null,
                  providerResponse: result.raw ?? null,
                  sendPhone,
                  errorMessage: null,
                  claimedAt: null,
                })
                .where(eq(marketingCampaignRecipients.id, r.id));

              const renderedBody = (tpl.bodyText || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => params[String(n)] ?? `{{${n}}}`);
              await db.insert(marketingCampaignMessages).values({
                campaignId,
                recipientId: r.id,
                businessAccountId,
                direction: "outbound_template",
                body: renderedBody,
                metadata: { templateName: tpl.name, msg91MessageId: result.messageId || null, sendPhone, buttons: tpl.buttons ?? [] },
              });
              sent++;
            } else {
              await db.update(marketingCampaignRecipients)
                .set({
                  status: "failed",
                  claimedAt: null,
                  providerResponse: result.raw ?? null,
                  sendPhone,
                  errorMessage: typeof result.error === "string" ? result.error : JSON.stringify(result.error || {}).substring(0, 500),
                })
                .where(eq(marketingCampaignRecipients.id, r.id));
              failed++;
            }
          } catch (err: any) {
            await db.update(marketingCampaignRecipients)
              .set({
                status: "failed",
                claimedAt: null,
                errorMessage: (err?.message || String(err)).substring(0, 500),
              })
              .where(eq(marketingCampaignRecipients.id, r.id));
            failed++;
          }
          await new Promise(res => setTimeout(res, SEND_DELAY_MS));
        }

        await db
          .update(marketingCampaigns)
          .set({
            sentCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status IN ('sent','delivered','read','replied'))`,
            failedCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status IN ('failed','expired'))`,
            optedOutCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status = 'opted_out')`,
            heartbeatAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(marketingCampaigns.id, campaignId));
      }

      // Before declaring completion, double-check no rows are still pending/claimed.
      // This guards against the race where claimNextBatch returned 0 because of a transient
      // empty window (e.g. all rows claimed by a now-dead worker that wasn't yet swept).
      // If anything is left, leave the campaign in 'sending' state and let the scheduler
      // re-recover it on the next tick — never strand recipients in a 'completed' campaign.
      const [{ leftover }] = await db
        .select({ leftover: sql<number>`COUNT(*)::int` })
        .from(marketingCampaignRecipients)
        .where(and(
          eq(marketingCampaignRecipients.campaignId, campaignId),
          inArray(marketingCampaignRecipients.status, ["pending", "claimed"]),
        ));
      if ((leftover as number) > 0) {
        console.warn(`[Campaign] ${campaignId} loop ended with ${leftover} rows still pending/claimed — leaving status='sending' for scheduler recovery`);
        await db
          .update(marketingCampaigns)
          .set({ heartbeatAt: new Date(), updatedAt: new Date() })
          .where(eq(marketingCampaigns.id, campaignId));
      } else {
        await db
          .update(marketingCampaigns)
          .set({ status: "completed", completedAt: new Date(), heartbeatAt: new Date(), updatedAt: new Date() })
          .where(eq(marketingCampaigns.id, campaignId));
        console.log(`[Campaign] ${campaignId} complete — sent=${sent} failed=${failed}`);
      }
    } finally {
      try {
        await lockClient.query("SELECT pg_advisory_unlock($1::bigint)", [lockKey.toString()]);
      } catch (err) {
        console.error(`[Campaign] ${campaignId} lock release error:`, err);
      } finally {
        lockClient.release();
      }
    }
  },

  async cancel(businessAccountId: string, campaignId: string): Promise<boolean> {
    const result = await db
      .update(marketingCampaigns)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .returning({ id: marketingCampaigns.id });
    return result.length > 0;
  },

  /**
   * Look up the most recent active campaign recipient for an inbound phone.
   * Active = the parent campaign is sending or completed within the last 14 days
   * AND the recipient has been sent the template.
   */
  async findActiveRecipientForInbound(businessAccountId: string, phone: string): Promise<{ campaign: MarketingCampaign; recipient: MarketingCampaignRecipient } | null> {
    const normalized = normalizePhone(phone);
    if (!normalized) return null;
    // Inbound webhooks always carry the full international sender number
    // (e.g. "919810560800"), but the recipient row may have been stored as
    // a local 10-digit (the contact group entry) when the group has a
    // default country code applied at send time. Match against:
    //   - send_phone = the canonical international form we shipped to MSG91
    //   - phone      = exact match (mixed-mode groups already store intl)
    //   - phone      = the last-10 fallback for legacy / local-only rows
    const last10 = normalized.slice(-10);
    const recipients = await db
      .select()
      .from(marketingCampaignRecipients)
      .where(and(
        eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
        // 'queued' is included so that a fast inbound reply (which can land before
        // Meta's "sent" webhook) still attributes to the right recipient row.
        inArray(marketingCampaignRecipients.status, ["queued", "sent", "delivered", "read", "replied"]),
        sql`(${marketingCampaignRecipients.sendPhone} = ${normalized}
             OR ${marketingCampaignRecipients.phone} = ${normalized}
             OR ${marketingCampaignRecipients.phone} = ${last10})`,
      ))
      .orderBy(desc(marketingCampaignRecipients.createdAt))
      .limit(5);

    for (const r of recipients) {
      const [c] = await db
        .select()
        .from(marketingCampaigns)
        .where(eq(marketingCampaigns.id, r.campaignId))
        .limit(1);
      if (!c) continue;
      if (c.status === "cancelled" || c.status === "draft" || c.status === "scheduled") continue;
      const sentAt = r.sentAt ? new Date(r.sentAt).getTime() : 0;
      const ageMs = Date.now() - sentAt;
      const FOURTEEN_DAYS = 14 * 24 * 60 * 60 * 1000;
      if (sentAt && ageMs > FOURTEEN_DAYS) continue;
      return { campaign: c, recipient: r };
    }
    return null;
  },

  /**
   * Recompute persisted campaign aggregate counters (sent/failed/opted_out)
   * from the recipient table. Webhook-driven status updates land outside the
   * send-loop, so the only way to keep `marketingCampaigns.sentCount` /
   * `failedCount` honest after a campaign has finished sending is to refresh
   * them on every receipt-driven mutation.
   *
   * Cheap COUNT() against the campaign_status index — safe to call frequently.
   */
  async recomputeCampaignAggregates(campaignId: string): Promise<void> {
    await db
      .update(marketingCampaigns)
      .set({
        sentCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status IN ('sent','delivered','read','replied'))`,
        failedCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status IN ('failed','expired'))`,
        optedOutCount: sql`(SELECT COUNT(*)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND status = 'opted_out')`,
        repliedCount: sql`(SELECT COUNT(DISTINCT id)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND first_reply_at IS NOT NULL)`,
        updatedAt: new Date(),
      })
      .where(eq(marketingCampaigns.id, campaignId));
  },

  /**
   * Process a delivery / read / failed receipt from the provider, keyed by msg91MessageId.
   * Idempotent + atomic: we never downgrade a status (read > delivered > sent > queued)
   * and we always scope by businessAccountId. The recipient row is locked
   * SELECT FOR UPDATE inside a transaction so concurrent webhooks for the
   * same message can't race past each other.
   */
  async applyDeliveryReceipt(
    businessAccountId: string,
    msg91MessageId: string,
    kind: "sent" | "delivered" | "read" | "failed",
    errorMessage?: string,
  ): Promise<boolean> {
    if (!msg91MessageId) return false;
    const result = await db.transaction(async (tx) => {
    const [r] = await tx
      .select()
      .from(marketingCampaignRecipients)
      .where(and(
        eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
        eq(marketingCampaignRecipients.msg91MessageId, msg91MessageId),
      ))
      .for("update")
      .limit(1);
    if (!r) return { changed: false, campaignId: null as string | null };

    // Forward-progress ranking. 'queued' sits between 'claimed' and 'sent' —
    // provider accepted our POST but Meta has not yet confirmed. 'sent' means
    // Meta accepted via webhook. 'failed' / 'expired' sit at the same level as
    // 'sent' (post-attempt terminal-ish states), so a later 'delivered' / 'read'
    // — which proves the message actually arrived — can still promote past
    // them. 'opted_out' is a true sink ranked above all to prevent re-marketing.
    const STATUS_RANK: Record<string, number> = {
      pending: 0, claimed: 1, queued: 1.5, sent: 2, failed: 2, expired: 2,
      delivered: 3, read: 4, replied: 5, opted_out: 99,
    };
    const cur = STATUS_RANK[r.status] ?? 0;

    const updates: any = { };
    if (kind === "sent") {
      if (cur < STATUS_RANK.sent) {
        updates.status = "sent";
        if (r.status === "failed" || r.status === "expired") updates.errorMessage = null;
      }
      if (!r.sentAt) updates.sentAt = new Date();
    } else if (kind === "delivered") {
      if (cur < STATUS_RANK.delivered) {
        updates.status = "delivered";
        // Promoting past 'failed' / 'expired' — clear stale error context
        if (r.status === "failed" || r.status === "expired") updates.errorMessage = null;
      }
      // Delivery implies the prior 'sent' moment too — backfill if we never got the sent webhook.
      if (!r.sentAt) updates.sentAt = new Date();
      if (!r.deliveredAt) updates.deliveredAt = new Date();
    } else if (kind === "read") {
      if (cur < STATUS_RANK.read) {
        updates.status = "read";
        if (r.status === "failed" || r.status === "expired") updates.errorMessage = null;
      }
      if (!r.sentAt) updates.sentAt = new Date();
      if (!r.readAt) updates.readAt = new Date();
      if (!r.deliveredAt) updates.deliveredAt = new Date();
    } else if (kind === "failed") {
      // A 'failed' receipt must never downgrade a row that has already been
      // successfully delivered/read/replied or that the user opted out of.
      if (cur >= STATUS_RANK.delivered) {
        console.log(`[Campaign] Ignoring late 'failed' receipt for ${r.id} — already at status=${r.status}`);
        return { changed: false, campaignId: r.campaignId };
      }
      updates.status = "failed";
      if (errorMessage) updates.errorMessage = errorMessage.substring(0, 500);
    }
    if (Object.keys(updates).length === 0) return { changed: false, campaignId: r.campaignId };
    await tx.update(marketingCampaignRecipients)
      .set(updates)
      .where(eq(marketingCampaignRecipients.id, r.id));
      return { changed: true, campaignId: r.campaignId };
    });

    if (result.changed && result.campaignId) {
      // Refresh persisted campaign counters so the dashboard tiles
      // (sentCount/failedCount/repliedCount/optedOutCount) reflect this
      // webhook-driven transition. Done outside the recipient transaction to
      // keep that lock window tiny.
      try {
        await this.recomputeCampaignAggregates(result.campaignId);
      } catch (err) {
        console.error(`[Campaign] recomputeCampaignAggregates(${result.campaignId}) failed:`, err);
      }
    }
    return result.changed;
  },

  /**
   * Reconciliation sweep: any recipient stuck in 'queued' (provider accepted
   * but never sent a status webhook) for longer than the TTL is flipped to
   * 'expired'. WhatsApp template messages have a 24h provider-side delivery
   * window, so beyond that any pending status is, in practice, lost.
   * This is the safety net BSP customers run on every other platform — it
   * ensures the user-visible "Sent" / "Failed" counts reflect reality instead
   * of optimistically counting "MSG91 accepted our POST".
   */
  async expireStaleQueued(ttlMs: number = 24 * 60 * 60 * 1000): Promise<number> {
    const cutoff = new Date(Date.now() - ttlMs);
    const result: any = await db.execute(sql`
      UPDATE ${marketingCampaignRecipients}
      SET status = 'expired',
          error_message = 'Provider did not confirm delivery within TTL'
      WHERE status = 'queued'
        AND created_at <= ${cutoff}
      RETURNING id, campaign_id;
    `);
    const rows: any[] = (result?.rows as any[]) ?? [];
    // Recompute aggregates for every campaign that had at least one row expired,
    // so the persisted failedCount on those campaigns includes the new 'expired' rows.
    const campaignIds = Array.from(new Set(rows.map((row: any) => row.campaign_id).filter(Boolean)));
    for (const cid of campaignIds) {
      try {
        await this.recomputeCampaignAggregates(cid);
      } catch (err) {
        console.error(`[Campaign] recomputeCampaignAggregates(${cid}) after expire failed:`, err);
      }
    }
    return rows.length;
  },

  async recordInbound(campaignId: string, recipientId: string, businessAccountId: string, body: string): Promise<void> {
    await db.insert(marketingCampaignMessages).values({
      campaignId,
      recipientId,
      businessAccountId,
      direction: "inbound",
      body,
    });
    const [r] = await db
      .select({ status: marketingCampaignRecipients.status, firstReplyAt: marketingCampaignRecipients.firstReplyAt })
      .from(marketingCampaignRecipients)
      .where(eq(marketingCampaignRecipients.id, recipientId))
      .limit(1);
    const updates: any = {
      replyCount: sql`${marketingCampaignRecipients.replyCount} + 1`,
    };
    if (!r?.firstReplyAt) updates.firstReplyAt = new Date();
    if (r?.status === "queued" || r?.status === "sent" || r?.status === "delivered" || r?.status === "read") updates.status = "replied";
    await db.update(marketingCampaignRecipients)
      .set(updates)
      .where(eq(marketingCampaignRecipients.id, recipientId));
    await db
      .update(marketingCampaigns)
      .set({
        repliedCount: sql`(SELECT COUNT(DISTINCT id)::int FROM ${marketingCampaignRecipients} WHERE campaign_id = ${campaignId} AND first_reply_at IS NOT NULL)`,
        updatedAt: new Date(),
      })
      .where(eq(marketingCampaigns.id, campaignId));
  },

  async recordOutboundAi(campaignId: string, recipientId: string, businessAccountId: string, body: string, metadata?: Record<string, any>): Promise<void> {
    await db.insert(marketingCampaignMessages).values({
      campaignId,
      recipientId,
      businessAccountId,
      direction: "outbound_ai",
      body,
      metadata: metadata || {},
    });
    await db.update(marketingCampaignRecipients)
      .set({ aiReplyCount: sql`${marketingCampaignRecipients.aiReplyCount} + 1` })
      .where(eq(marketingCampaignRecipients.id, recipientId));
  },

  /**
   * AI guardrails — must be called BEFORE generating a reply.
   * Resets daily token bucket atomically when the day rolls over.
   */
  async checkAiBudget(campaignId: string, recipientId: string): Promise<{ allowed: boolean; reason?: string }> {
    const [campaign] = await db
      .select()
      .from(marketingCampaigns)
      .where(eq(marketingCampaigns.id, campaignId))
      .limit(1);
    if (!campaign) return { allowed: false, reason: "campaign_missing" };
    if (campaign.aiEnabled !== "true") return { allowed: false, reason: "ai_disabled" };

    // Daily reset
    const today = todayBucket();
    if (campaign.aiUsageDate !== today) {
      await db.update(marketingCampaigns)
        .set({ aiUsageDate: today, aiTokensUsedToday: 0 })
        .where(eq(marketingCampaigns.id, campaignId));
      campaign.aiTokensUsedToday = 0;
      campaign.aiUsageDate = today;
    }

    if ((campaign.aiTokensUsedToday ?? 0) >= (campaign.aiDailyTokenBudget ?? 0)) {
      return { allowed: false, reason: "daily_token_budget_exhausted" };
    }

    const [recipient] = await db
      .select({ aiReplyCount: marketingCampaignRecipients.aiReplyCount })
      .from(marketingCampaignRecipients)
      .where(eq(marketingCampaignRecipients.id, recipientId))
      .limit(1);
    if (!recipient) return { allowed: false, reason: "recipient_missing" };
    if ((recipient.aiReplyCount ?? 0) >= (campaign.aiMaxRepliesPerRecipient ?? 0)) {
      return { allowed: false, reason: "per_recipient_cap_reached" };
    }
    return { allowed: true };
  },

  async addAiTokensUsed(campaignId: string, tokens: number): Promise<void> {
    if (!tokens || tokens <= 0) return;
    await db.update(marketingCampaigns)
      .set({ aiTokensUsedToday: sql`${marketingCampaigns.aiTokensUsedToday} + ${Math.floor(tokens)}` })
      .where(eq(marketingCampaigns.id, campaignId));
  },

  /**
   * Operator-initiated retry for a single recipient row. Flips a 'failed' or
   * 'expired' row back to 'pending', clears prior error/UUID/timestamps so the
   * send loop sees it as a fresh attempt, then refreshes the campaign's
   * persisted aggregates so the dashboard tiles update immediately. Idempotent
   * — calling on a row in any other state is a no-op (returns 0).
   *
   * Tenant scoped: every WHERE clause includes businessAccountId so a request
   * can never resurrect a row outside the caller's tenant.
   */
  async requeueRecipient(businessAccountId: string, campaignId: string, recipientId: string): Promise<{ requeued: number }> {
    const result: any = await db.execute(sql`
      UPDATE ${marketingCampaignRecipients}
      SET status = 'pending',
          claimed_at = NULL,
          error_message = NULL,
          provider_response = NULL,
          msg91_message_id = NULL,
          sent_at = NULL,
          delivered_at = NULL,
          read_at = NULL
      WHERE id = ${recipientId}
        AND campaign_id = ${campaignId}
        AND business_account_id = ${businessAccountId}
        AND status IN ('failed', 'expired')
      RETURNING id;
    `);
    const rows: any[] = (result?.rows as any[]) ?? [];
    if (rows.length > 0) {
      await this.recomputeCampaignAggregates(campaignId);
      // Same completed→sending bump as requeueAllFailed. Without this, the
      // route's startSend(forceResume:true) call gets rejected by the
      // "Already completed" guard, and the freshly-pending row sits forever.
      const [c] = await db
        .select({ status: marketingCampaigns.status })
        .from(marketingCampaigns)
        .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)))
        .limit(1);
      if (c && (c.status === "completed" || c.status === "draft" || c.status === "scheduled")) {
        await db
          .update(marketingCampaigns)
          .set({ status: "sending", completedAt: null, heartbeatAt: new Date(), updatedAt: new Date() })
          .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)));
      }
    }
    return { requeued: rows.length };
  },

  /**
   * Bulk variant of requeueRecipient. Flips every 'failed' / 'expired' row in
   * a campaign back to 'pending', refreshes aggregates, and — if the campaign
   * had already settled to 'completed' — bumps it back to 'sending' and kicks
   * the send loop with forceResume so the freshly-pending rows actually go
   * out instead of sitting forever.
   */
  async requeueAllFailed(businessAccountId: string, campaignId: string): Promise<{ requeued: number }> {
    const result: any = await db.execute(sql`
      UPDATE ${marketingCampaignRecipients}
      SET status = 'pending',
          claimed_at = NULL,
          error_message = NULL,
          provider_response = NULL,
          msg91_message_id = NULL,
          sent_at = NULL,
          delivered_at = NULL,
          read_at = NULL
      WHERE campaign_id = ${campaignId}
        AND business_account_id = ${businessAccountId}
        AND status IN ('failed', 'expired')
      RETURNING id;
    `);
    const rows: any[] = (result?.rows as any[]) ?? [];
    if (rows.length === 0) return { requeued: 0 };

    await this.recomputeCampaignAggregates(campaignId);

    // Wake the campaign up if it had already declared completion. Status flip
    // happens BEFORE startSend so the in-flight guard inside startSend sees a
    // valid sending campaign rather than rejecting it as 'completed'.
    const [c] = await db
      .select({ status: marketingCampaigns.status })
      .from(marketingCampaigns)
      .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)))
      .limit(1);
    if (c && (c.status === "completed" || c.status === "draft" || c.status === "scheduled")) {
      await db
        .update(marketingCampaigns)
        .set({ status: "sending", completedAt: null, heartbeatAt: new Date(), updatedAt: new Date() })
        .where(and(eq(marketingCampaigns.id, campaignId), eq(marketingCampaigns.businessAccountId, businessAccountId)));
    }
    // Don't await — startSend runs the send loop in the background and would
    // otherwise hold the HTTP response open until the entire batch finishes.
    this.startSend(businessAccountId, campaignId, { forceResume: true }).catch(err => {
      console.error(`[Campaign] requeueAllFailed → startSend(${campaignId}) error:`, err);
    });
    return { requeued: rows.length };
  },

  /**
   * Pull-API reconciler. For every non-terminal recipient with a stored
   * msg91MessageId, fetch the current status from MSG91 and apply it via
   * applyDeliveryReceipt. This is the safety net for missed/lost webhooks
   * — it scales to thousands of recipients in a single user click because
   * each row is one cheap GET against MSG91 and we batch with bounded
   * concurrency. Idempotent + safe to run repeatedly.
   */
  async reconcileCampaign(businessAccountId: string, campaignId: string): Promise<{ checked: number; updated: number }> {
    const settings = await whatsappService.getSettings(businessAccountId);
    if (!settings?.msg91AuthKey) {
      console.warn(`[Campaign] reconcileCampaign(${campaignId}) — no MSG91 auth key, skipping`);
      return { checked: 0, updated: 0 };
    }
    const rows = await db
      .select({
        id: marketingCampaignRecipients.id,
        msgId: marketingCampaignRecipients.msg91MessageId,
        createdAt: marketingCampaignRecipients.createdAt,
      })
      .from(marketingCampaignRecipients)
      .where(and(
        eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
        eq(marketingCampaignRecipients.campaignId, campaignId),
        inArray(marketingCampaignRecipients.status, ["queued", "sent"]),
        sql`${marketingCampaignRecipients.msg91MessageId} IS NOT NULL`,
      ));
    if (rows.length === 0) return { checked: 0, updated: 0 };

    // Build the date window we need to query MSG91 for. MSG91 caps each
    // /report/logs/wa call at a 3-day window, so chunk if necessary.
    const wanted = new Map<string, string>(); // msg91MessageId → recipient id
    let earliest = new Date();
    for (const r of rows) {
      if (!r.msgId) continue;
      wanted.set(r.msgId, r.id);
      if (r.createdAt && r.createdAt < earliest) earliest = r.createdAt;
    }
    // Pad the window by 1 day on each side so messages that straddle the
    // UTC↔IST midnight boundary are still found regardless of which
    // calendar day MSG91 filed them under.
    const ONE_DAY = 24 * 60 * 60 * 1000;
    const today = new Date(Date.now() + ONE_DAY);
    earliest = new Date(earliest.getTime() - ONE_DAY);
    // Cap how far back we look — older campaigns past MSG91's retention
    // are not retrievable anyway.
    const MAX_LOOKBACK_DAYS = 30;
    const lookbackCap = new Date(Date.now() - MAX_LOOKBACK_DAYS * ONE_DAY);
    if (earliest < lookbackCap) earliest = lookbackCap;

    const allReports: Msg91ReportRow[] = [];
    let cursor = new Date(earliest);
    while (cursor <= today) {
      const windowEnd = new Date(Math.min(cursor.getTime() + 2 * 24 * 60 * 60 * 1000, today.getTime()));
      const chunk = await fetchMsg91Reports(settings.msg91AuthKey!, cursor, windowEnd);
      console.log(`[Campaign] reconcileCampaign(${campaignId}) MSG91 ${ymd(cursor)}..${ymd(windowEnd)} → ${chunk.length} rows`);
      allReports.push(...chunk);
      cursor = new Date(windowEnd.getTime() + 24 * 60 * 60 * 1000);
    }

    let updated = 0;
    for (const report of allReports) {
      if (!wanted.has(report.requestId)) continue;
      const kind = mapMsg91StatusToKind(report.status);
      if (!kind) continue;
      const errMsg = kind === "failed"
        ? (report.failureReason || (report.metaErrorCode ? `Meta error ${report.metaErrorCode}` : undefined))
        : undefined;
      try {
        const ok = await this.applyDeliveryReceipt(businessAccountId, report.requestId, kind, errMsg ?? undefined);
        if (ok) updated++;
      } catch (err) {
        console.error(`[Campaign] applyDeliveryReceipt(${report.requestId}) error:`, err);
      }
    }
    console.log(`[Campaign] reconcileCampaign(${campaignId}) — wanted=${wanted.size}, fetched=${allReports.length}, updated=${updated}`);
    return { checked: rows.length, updated };
  },

  /**
   * Background sweep: find campaigns that have non-terminal recipient rows
   * older than `staleMs` and reconcile each via the MSG91 pull-API. This
   * is the scaled equivalent of the per-row "refresh status" button —
   * fully automatic, runs on a schedule, self-heals lost webhooks.
   */
  async reconcileAllStale(staleMs: number = 5 * 60 * 1000): Promise<{ campaigns: number; updated: number }> {
    const cutoff = new Date(Date.now() - staleMs);
    const result: any = await db.execute(sql`
      SELECT DISTINCT business_account_id AS biz, campaign_id AS cid
      FROM ${marketingCampaignRecipients}
      WHERE status IN ('queued', 'sent')
        AND msg91_message_id IS NOT NULL
        AND created_at <= ${cutoff}
      LIMIT 50;
    `);
    const stale: Array<{ biz: string; cid: string }> = (result?.rows as any[]) ?? [];
    let totalUpdated = 0;
    for (const row of stale) {
      try {
        const r = await this.reconcileCampaign(row.biz, row.cid);
        totalUpdated += r.updated;
      } catch (err) {
        console.error(`[CampaignScheduler] reconcileCampaign(${row.cid}) error:`, err);
      }
    }
    return { campaigns: stale.length, updated: totalUpdated };
  },

  async runScheduler(): Promise<void> {
    const now = new Date();

    // 0. Release any recipient claims older than the stale cutoff (cross-campaign sweep).
    try {
      const released = await this.releaseStaleClaims();
      if (released > 0) console.log(`[CampaignScheduler] Released ${released} stale recipient claims`);
    } catch (err) {
      console.error("[CampaignScheduler] releaseStaleClaims error:", err);
    }

    // 0a. Expire 'queued' rows older than the WhatsApp 24h delivery window.
    // Without this, a row whose provider/Meta webhook never arrives would sit
    // in 'queued' forever and silently inflate the campaign's progress UI.
    try {
      const expired = await this.expireStaleQueued();
      if (expired > 0) console.log(`[CampaignScheduler] Expired ${expired} queued recipients past the 24h provider TTL`);
    } catch (err) {
      console.error("[CampaignScheduler] expireStaleQueued error:", err);
    }

    // 1. Auto-launch scheduled campaigns whose scheduledAt has passed
    const due = await db
      .select()
      .from(marketingCampaigns)
      .where(and(
        eq(marketingCampaigns.status, "scheduled"),
        sql`${marketingCampaigns.scheduledAt} <= ${now}`,
      ))
      .limit(20);
    for (const c of due) {
      console.log(`[CampaignScheduler] Auto-launching campaign ${c.id} (scheduled at ${c.scheduledAt})`);
      try {
        await this.startSend(c.businessAccountId, c.id);
      } catch (err) {
        console.error(`[CampaignScheduler] Failed to launch ${c.id}:`, err);
      }
    }

    // 2. Recover stuck "sending" campaigns whose heartbeat is stale (server restart / pod crash)
    const heartbeatCutoff = new Date(Date.now() - STALE_CAMPAIGN_HEARTBEAT_MS);
    const stuck = await db
      .select()
      .from(marketingCampaigns)
      .where(and(
        eq(marketingCampaigns.status, "sending"),
        sql`(${marketingCampaigns.heartbeatAt} IS NULL OR ${marketingCampaigns.heartbeatAt} <= ${heartbeatCutoff})`,
      ))
      .limit(20);
    for (const c of stuck) {
      const key = `${c.businessAccountId}:${c.id}`;
      if (inFlight.has(key)) continue;
      console.log(`[CampaignScheduler] Recovering stuck sending campaign ${c.id} (heartbeatAt=${c.heartbeatAt})`);
      try {
        await this.startSend(c.businessAccountId, c.id, { forceResume: true });
      } catch (err) {
        console.error(`[CampaignScheduler] Failed to recover ${c.id}:`, err);
      }
    }
  },
};

export async function recordOptOut(businessAccountId: string, phone: string, reason: string = "user_stop", campaignId?: string | null): Promise<void> {
  const normalized = normalizePhone(phone);
  if (!normalized) return;
  // Store the canonical international form in whatsapp_optouts (that's what
  // inbound webhooks always carry). The recipient-row update has to match
  // BOTH the international form and the local 10-digit form so a STOP from
  // a country-coded sender flips a recipient row that was stored as local.
  const last10 = normalized.slice(-10);
  const existing = await db
    .select()
    .from(whatsappOptOuts)
    .where(and(eq(whatsappOptOuts.businessAccountId, businessAccountId), eq(whatsappOptOuts.phone, normalized)))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(whatsappOptOuts).values({
      businessAccountId,
      phone: normalized,
      reason,
      campaignId: campaignId || null,
    });
  }
  await db
    .update(marketingCampaignRecipients)
    .set({ status: "opted_out" })
    .where(and(
      eq(marketingCampaignRecipients.businessAccountId, businessAccountId),
      inArray(marketingCampaignRecipients.status, ["pending", "claimed", "queued", "sent", "delivered", "read", "replied"]),
      sql`(${marketingCampaignRecipients.sendPhone} = ${normalized}
           OR ${marketingCampaignRecipients.phone} = ${normalized}
           OR ${marketingCampaignRecipients.phone} = ${last10})`,
    ));
}

let schedulerStarted = false;
export function startCampaignScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const interval = 60 * 1000;
  setInterval(() => {
    marketingCampaignService.runScheduler().catch(err => console.error("[CampaignScheduler] tick error:", err));
  }, interval);
  console.log("[CampaignScheduler] Started (60s interval)");

  // Pull-API reconciler — runs every 3 minutes and reconciles any campaign
  // with non-terminal rows older than 5 minutes against MSG91's status API.
  // This is the safety net for lost / mis-routed delivery webhooks. Without
  // it, rows can sit in 'queued' for up to 24h before the TTL sweep flips
  // them to 'expired'.
  const reconcileInterval = 3 * 60 * 1000;
  setInterval(() => {
    marketingCampaignService.reconcileAllStale().catch(err => console.error("[CampaignScheduler] reconcile tick error:", err));
  }, reconcileInterval);
  console.log("[CampaignScheduler] Pull-API reconciler started (3 min interval)");
}
