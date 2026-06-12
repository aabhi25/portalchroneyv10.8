import { Router, Request, Response } from "express";
import { db } from "../db";
import {
  businessAccounts,
  topscholarCpMappings,
  topscholarContentSync,
  topscholarPlanIds,
  conversations,
} from "@shared/schema";
import { and, eq, desc, isNotNull, inArray } from "drizzle-orm";
import { requireAuth, requireBusinessAccount, requireRole } from "../auth";
import {
  getTopscholarConfig,
  isTopscholarAccount,
  assertSafeCmsBaseUrl,
  isMongoConnectionString,
} from "../services/topscholar/config";
import { ingestPlanIds, DEFAULT_SAMPLE_LIMIT } from "../services/topscholar/ingestionService";
import { testMongoConnection } from "../services/topscholar/mongoContentDb";
import { getContentOverview, getChapters, getChunks } from "../services/topscholar/contentReader";
import { testContentBundleConnection } from "../services/topscholar/cmsConnector";

const router = Router();

// Shared guard stack for every TopScholar admin route: authenticated, has a
// business account, has an admin-level role, AND is the single allowed tenant.
const requireTopscholarAccount = (req: Request, res: Response, next: Function) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId || !isTopscholarAccount(businessAccountId)) {
    return res.status(403).json({ error: "TopScholar curriculum mode is not available for this account." });
  }
  next();
};

const topscholarGuards = [
  requireAuth,
  requireBusinessAccount,
  requireRole("business_user", "super_admin"),
  requireTopscholarAccount,
] as const;

function getBusinessAccountId(req: Request): string | null {
  const user = (req as any).user;
  if (!user) return null;
  return user.businessAccountId || null;
}

async function loadAccount(businessAccountId: string) {
  const [account] = await db
    .select()
    .from(businessAccounts)
    .where(eq(businessAccounts.id, businessAccountId));
  return account || null;
}

function buildLabel(board?: string | null, medium?: string | null, grade?: string | null): string {
  return [board, medium, grade].filter(Boolean).join(" · ");
}

function configResponse(cfg: ReturnType<typeof getTopscholarConfig>) {
  return {
    ragEnabled: cfg.ragEnabled,
    uatPlainCpId: cfg.uatPlainCpId,
    contentDbUrl: cfg.contentDbUrl || "",
    contentDbName: cfg.contentDbName || "",
    contentDbIndex: cfg.contentDbIndex || "",
    storeType: cfg.storeType,
    apiBaseUrl: cfg.apiBaseUrl || "",
    hasApiToken: !!cfg.apiToken,
    autoSyncEnabled: cfg.autoSyncEnabled,
    syncMode: cfg.syncMode,
    syncIntervalMinutes: cfg.syncIntervalMinutes,
    hasTokenSecret: !!cfg.tokenSecret,
  };
}

// ---- Config ---------------------------------------------------------------

router.get("/api/topscholar/config", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  // Never return secrets — only whether they are set.
  res.json(configResponse(cfg));
});

router.put("/api/topscholar/config", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const {
    uatPlainCpId, contentDbUrl, contentDbName, contentDbIndex,
    tokenSecret,
    apiBaseUrl, apiToken, autoSyncEnabled, syncMode, syncIntervalMinutes,
  } = req.body || {};

  // Curriculum mode is hardcoded ON for the TopScholar account (see
  // getTopscholarConfig); there is no enable flag to read or persist here.
  const patch: Record<string, any> = { updatedAt: new Date() };
  if (typeof uatPlainCpId === "boolean") patch.topscholarUatPlainCpId = uatPlainCpId ? "true" : "false";
  if (typeof contentDbUrl === "string") patch.topscholarContentDbUrl = contentDbUrl.trim() || null;
  if (typeof contentDbName === "string") patch.topscholarContentDbName = contentDbName.trim() || null;
  if (typeof contentDbIndex === "string") patch.topscholarContentDbIndex = contentDbIndex.trim() || null;
  if (typeof apiBaseUrl === "string") {
    const trimmed = apiBaseUrl.trim();
    if (trimmed) {
      try {
        assertSafeCmsBaseUrl(trimmed);
      } catch (e: any) {
        return res.status(400).json({ error: e?.message || "Invalid Content Bundle API base URL." });
      }
    }
    patch.topscholarApiBaseUrl = trimmed || null;
  }
  if (typeof autoSyncEnabled === "boolean") patch.topscholarAutoSyncEnabled = autoSyncEnabled ? "true" : "false";
  if (syncMode === "sample" || syncMode === "full") patch.topscholarSyncMode = syncMode;
  if (syncIntervalMinutes !== undefined) {
    const n = Number(syncIntervalMinutes);
    if (!Number.isFinite(n) || n < 5) {
      return res.status(400).json({ error: "Sync interval must be at least 5 minutes." });
    }
    patch.topscholarSyncIntervalMinutes = Math.floor(n);
  }
  // Secrets: only overwrite when a non-empty value is provided so a blank field
  // in the UI doesn't accidentally wipe an existing secret.
  if (typeof tokenSecret === "string" && tokenSecret.trim()) patch.topscholarTokenSecret = tokenSecret.trim();
  if (typeof apiToken === "string" && apiToken.trim()) patch.topscholarApiToken = apiToken.trim();

  await db.update(businessAccounts).set(patch).where(eq(businessAccounts.id, businessAccountId));

  const updated = await loadAccount(businessAccountId);
  const cfg = getTopscholarConfig(updated!);
  res.json(configResponse(cfg));
});

// ---- Test MongoDB Atlas connection ---------------------------------------

router.post("/api/topscholar/test-mongo", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  // Allow testing a not-yet-saved connection string from the form; fall back to stored.
  const bodyUrl = typeof req.body?.contentDbUrl === "string" ? req.body.contentDbUrl.trim() : "";
  const bodyName = typeof req.body?.contentDbName === "string" ? req.body.contentDbName.trim() : "";
  const connectionString = bodyUrl || cfg.contentDbUrl || "";
  const dbName = (bodyName || cfg.contentDbName || "") || null;

  if (!connectionString) {
    return res.status(400).json({ success: false, message: "No content DB connection string provided." });
  }
  if (!isMongoConnectionString(connectionString)) {
    return res.status(400).json({ success: false, message: "Connection string is not a MongoDB URL (expected mongodb:// or mongodb+srv://)." });
  }

  const result = await testMongoConnection({ connectionString, dbName });
  res.json(result);
});

// Probe the Content Bundle API (plan-and-promo). Tests a not-yet-saved URL/token
// from the form, falling back to stored config. Uses one saved Plan ID as a
// sample when available so the admin gets a meaningful round-trip result.
router.post("/api/topscholar/test-content-bundle", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  const bodyUrl = typeof req.body?.apiBaseUrl === "string" ? req.body.apiBaseUrl.trim() : "";
  const bodyToken = typeof req.body?.apiToken === "string" ? req.body.apiToken.trim() : "";
  const apiBaseUrl = bodyUrl || cfg.apiBaseUrl || "";
  const apiToken = bodyToken || cfg.apiToken || null;

  if (!apiBaseUrl) {
    return res.status(400).json({ success: false, message: "No API Base URL provided." });
  }

  const [samplePlan] = await db
    .select({ planId: topscholarPlanIds.planId })
    .from(topscholarPlanIds)
    .where(eq(topscholarPlanIds.businessAccountId, businessAccountId))
    .orderBy(desc(topscholarPlanIds.updatedAt))
    .limit(1);

  const result = await testContentBundleConnection(apiBaseUrl, apiToken, samplePlan?.planId ?? null);
  res.json(result);
});

// ---- cp_id mappings -------------------------------------------------------

router.get("/api/topscholar/mappings", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId))
    .orderBy(desc(topscholarCpMappings.updatedAt));
  res.json(mappings);
});

interface MappingRow {
  cpId: string;
  board?: string | null;
  medium?: string | null;
  grade?: string | null;
  label?: string | null;
}

// Accepts either { rows: MappingRow[] } or { csv: string } (header: cpId,board,medium,grade,label).
function parseMappingInput(body: any): { rows: MappingRow[]; errors: string[] } {
  const errors: string[] = [];
  let rows: MappingRow[] = [];

  if (Array.isArray(body?.rows)) {
    rows = body.rows;
  } else if (typeof body?.csv === "string" && body.csv.trim()) {
    const lines = body.csv.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean);
    if (lines.length > 0) {
      const header = lines[0].toLowerCase().split(",").map((h: string) => h.trim());
      const idx = (name: string) => header.indexOf(name);
      const cpIdx = idx("cpid") >= 0 ? idx("cpid") : idx("cp_id");
      const boardIdx = idx("board");
      const mediumIdx = idx("medium");
      const gradeIdx = idx("grade");
      const labelIdx = idx("label");
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",").map((c: string) => c.trim());
        rows.push({
          cpId: cpIdx >= 0 ? cols[cpIdx] : cols[0],
          board: boardIdx >= 0 ? cols[boardIdx] : null,
          medium: mediumIdx >= 0 ? cols[mediumIdx] : null,
          grade: gradeIdx >= 0 ? cols[gradeIdx] : null,
          label: labelIdx >= 0 ? cols[labelIdx] : null,
        });
      }
    }
  } else {
    errors.push("Provide either a 'rows' array or a 'csv' string.");
  }

  const seen = new Set<string>();
  const cleaned: MappingRow[] = [];
  for (const r of rows) {
    const cpId = (r.cpId || "").trim();
    if (!cpId) {
      errors.push("Row missing cpId — skipped.");
      continue;
    }
    if (seen.has(cpId)) {
      errors.push(`Duplicate cpId in upload: ${cpId} — last one wins.`);
    }
    seen.add(cpId);
    const board = (r.board || "").trim() || null;
    const medium = (r.medium || "").trim() || null;
    const grade = (r.grade || "").trim() || null;
    const label = (r.label || "").trim() || buildLabel(board, medium, grade) || null;
    // De-dupe by cpId keeping the latest occurrence.
    const existingIdx = cleaned.findIndex((c) => c.cpId === cpId);
    const row = { cpId, board, medium, grade, label };
    if (existingIdx >= 0) cleaned[existingIdx] = row;
    else cleaned.push(row);
  }

  return { rows: cleaned, errors };
}

router.post("/api/topscholar/mappings/preview", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const { rows, errors } = parseMappingInput(req.body);
  res.json({ rows, errors, count: rows.length });
});

router.post("/api/topscholar/mappings/apply", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const { rows, errors } = parseMappingInput(req.body);
  if (rows.length === 0) {
    return res.status(400).json({ error: "No valid rows to apply.", errors });
  }

  let upserted = 0;
  for (const r of rows) {
    await db
      .insert(topscholarCpMappings)
      .values({
        businessAccountId,
        cpId: r.cpId,
        board: r.board ?? null,
        medium: r.medium ?? null,
        grade: r.grade ?? null,
        label: r.label ?? null,
      })
      .onConflictDoUpdate({
        target: [topscholarCpMappings.businessAccountId, topscholarCpMappings.cpId],
        set: {
          board: r.board ?? null,
          medium: r.medium ?? null,
          grade: r.grade ?? null,
          label: r.label ?? null,
          updatedAt: new Date(),
        },
      });
    upserted++;
  }

  res.json({ success: true, upserted, errors });
});

// ---- Sync -----------------------------------------------------------------

router.get("/api/topscholar/sync", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const rows = await db
    .select()
    .from(topscholarContentSync)
    .where(eq(topscholarContentSync.businessAccountId, businessAccountId))
    .orderBy(desc(topscholarContentSync.updatedAt));
  res.json(rows);
});

router.post("/api/topscholar/sync", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  if (!cfg.ragEnabled) {
    return res.status(400).json({ error: "TopScholar RAG mode is not enabled for this account." });
  }

  // Sync mode: 'sample' (regular API, instant, first N chunks) or 'full' (Batch API, async).
  const mode: "sample" | "full" = req.body?.mode === "sample" ? "sample" : "full";
  let sampleLimit = DEFAULT_SAMPLE_LIMIT;
  if (mode === "sample") {
    const raw = Number(req.body?.sampleLimit);
    if (Number.isFinite(raw) && raw > 0) sampleLimit = Math.min(Math.floor(raw), 500);
  }

  // Full (Batch API) requires an OpenAI key and a configured store; sample also needs the key.
  if (!account.openaiApiKey) {
    return res.status(400).json({ error: "An OpenAI API key must be configured for this account before syncing." });
  }

  // Resolve the Plan ID to fetch. Accept an explicit planId, otherwise derive it
  // from a cpId via the saved mapping / plan list (re-sync a single curriculum).
  let planId = (req.body?.planId || "").trim();
  const cpId = (req.body?.cpId || "").trim();
  if (!planId && cpId) {
    const [mapping] = await db
      .select({ planId: topscholarCpMappings.planId })
      .from(topscholarCpMappings)
      .where(and(eq(topscholarCpMappings.businessAccountId, businessAccountId), eq(topscholarCpMappings.cpId, cpId)));
    if (mapping?.planId) {
      planId = mapping.planId;
    } else {
      const [plan] = await db
        .select({ planId: topscholarPlanIds.planId })
        .from(topscholarPlanIds)
        .where(and(eq(topscholarPlanIds.businessAccountId, businessAccountId), eq(topscholarPlanIds.lastCpId, cpId)));
      if (plan?.planId) planId = plan.planId;
    }
  }
  if (!planId) {
    return res.status(400).json({ error: "A planId is required (or a cpId that maps to a known Plan ID)." });
  }

  try {
    const results = await ingestPlanIds({ businessAccountId, planIds: [planId], cfg, mode, sampleLimit });
    res.json({ success: true, result: results[0] || null, results });
  } catch (error: any) {
    console.error("[TopScholar Sync] Failed:", error);
    res.status(500).json({ error: error?.message || "Sync failed." });
  }
});

// ---- Plan IDs (master list) + Sync now ------------------------------------

router.get("/api/topscholar/plan-ids", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const rows = await db
    .select()
    .from(topscholarPlanIds)
    .where(eq(topscholarPlanIds.businessAccountId, businessAccountId))
    .orderBy(desc(topscholarPlanIds.updatedAt));
  res.json(rows);
});

// Replace the saved master list with the supplied set. Accepts { planIds: string[] }
// or { text: "one-per-line" }. Plans dropped from the list are removed.
router.put("/api/topscholar/plan-ids", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  let raw: string[] = [];
  if (Array.isArray(req.body?.planIds)) {
    raw = req.body.planIds.map((p: any) => String(p));
  } else if (typeof req.body?.text === "string") {
    raw = req.body.text.split(/[\r\n,]+/);
  } else {
    return res.status(400).json({ error: "Provide 'planIds' (array) or 'text' (newline/comma separated)." });
  }
  const planIds = Array.from(new Set(raw.map((p) => p.trim()).filter(Boolean)));

  await db.transaction(async (tx) => {
    if (planIds.length === 0) {
      await tx.delete(topscholarPlanIds).where(eq(topscholarPlanIds.businessAccountId, businessAccountId));
      return;
    }
    // Remove plans no longer in the list.
    const existing = await tx
      .select({ planId: topscholarPlanIds.planId })
      .from(topscholarPlanIds)
      .where(eq(topscholarPlanIds.businessAccountId, businessAccountId));
    const toDelete = existing.map((e) => e.planId).filter((p) => !planIds.includes(p));
    if (toDelete.length > 0) {
      await tx
        .delete(topscholarPlanIds)
        .where(and(eq(topscholarPlanIds.businessAccountId, businessAccountId), inArray(topscholarPlanIds.planId, toDelete)));
    }
    // Insert any new plans (keep status of existing ones).
    for (const planId of planIds) {
      await tx
        .insert(topscholarPlanIds)
        .values({ businessAccountId, planId })
        .onConflictDoNothing({ target: [topscholarPlanIds.businessAccountId, topscholarPlanIds.planId] });
    }
  });

  const rows = await db
    .select()
    .from(topscholarPlanIds)
    .where(eq(topscholarPlanIds.businessAccountId, businessAccountId))
    .orderBy(desc(topscholarPlanIds.updatedAt));
  res.json({ success: true, count: rows.length, rows });
});

// Sync now: run plan-driven ingestion for the saved master list (or an explicit
// subset passed as { planIds }). Uses the configured sync mode by default.
router.post("/api/topscholar/sync-now", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  if (!cfg.ragEnabled) {
    return res.status(400).json({ error: "TopScholar RAG mode is not enabled for this account." });
  }
  if (!account.openaiApiKey) {
    return res.status(400).json({ error: "An OpenAI API key must be configured for this account before syncing." });
  }

  const mode: "sample" | "full" = req.body?.mode === "sample" ? "sample" : req.body?.mode === "full" ? "full" : cfg.syncMode;
  let sampleLimit = DEFAULT_SAMPLE_LIMIT;
  if (mode === "sample") {
    const rawLimit = Number(req.body?.sampleLimit);
    if (Number.isFinite(rawLimit) && rawLimit > 0) sampleLimit = Math.min(Math.floor(rawLimit), 500);
  }

  let planIds: string[];
  if (Array.isArray(req.body?.planIds) && req.body.planIds.length > 0) {
    planIds = req.body.planIds.map((p: any) => String(p).trim()).filter(Boolean);
  } else {
    const saved = await db
      .select({ planId: topscholarPlanIds.planId })
      .from(topscholarPlanIds)
      .where(and(eq(topscholarPlanIds.businessAccountId, businessAccountId), eq(topscholarPlanIds.enabled, "true")));
    planIds = saved.map((s) => s.planId);
  }
  if (planIds.length === 0) {
    return res.status(400).json({ error: "No Plan IDs to sync. Save a Plan ID list first." });
  }

  try {
    const results = await ingestPlanIds({ businessAccountId, planIds, cfg, mode, sampleLimit });
    await db
      .update(businessAccounts)
      .set({ topscholarLastAutoSyncAt: new Date(), updatedAt: new Date() })
      .where(eq(businessAccounts.id, businessAccountId));
    res.json({ success: true, mode, planCount: planIds.length, results });
  } catch (error: any) {
    console.error("[TopScholar SyncNow] Failed:", error);
    res.status(500).json({ error: error?.message || "Sync failed." });
  }
});

// ---- Extracted content viewer (read-only) ---------------------------------

// All three endpoints are hard-gated by topscholarGuards (auth + role + single-tenant)
// and scoped by businessAccountId. They read through the same content pool the sync
// writes to and never expose the embedding vector column.

router.get("/api/topscholar/content/overview", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  if (cfg.storeType === "mongodb") {
    return res.status(501).json({ error: "The content viewer is not available for MongoDB content stores yet." });
  }

  try {
    const packs = await getContentOverview(cfg, businessAccountId);
    res.json({ packs });
  } catch (error: any) {
    console.error("[TopScholar Content] overview failed:", error);
    res.status(500).json({ error: error?.message || "Failed to load content overview." });
  }
});

router.get("/api/topscholar/content/chapters", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const cpId = String(req.query.cpId || "").trim();
  if (!cpId) return res.status(400).json({ error: "cpId is required." });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  if (cfg.storeType === "mongodb") {
    return res.status(501).json({ error: "The content viewer is not available for MongoDB content stores yet." });
  }

  try {
    const chapters = await getChapters(cfg, businessAccountId, cpId);
    res.json({ chapters });
  } catch (error: any) {
    console.error("[TopScholar Content] chapters failed:", error);
    res.status(500).json({ error: error?.message || "Failed to load chapters." });
  }
});

router.get("/api/topscholar/content/chunks", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const cpId = String(req.query.cpId || "").trim();
  if (!cpId) return res.status(400).json({ error: "cpId is required." });

  const account = await loadAccount(businessAccountId);
  if (!account) return res.status(404).json({ error: "Business account not found" });

  const cfg = getTopscholarConfig(account);
  if (cfg.storeType === "mongodb") {
    return res.status(501).json({ error: "The content viewer is not available for MongoDB content stores yet." });
  }

  const contentType = String(req.query.contentType || "").trim() || undefined;
  const chapterRaw = req.query.chapter;
  const chapter = chapterRaw === undefined ? undefined : String(chapterRaw);
  const q = String(req.query.q || "").trim() || undefined;
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 50;

  try {
    const result = await getChunks(cfg, businessAccountId, { cpId, contentType, chapter, q, page, pageSize });
    res.json(result);
  } catch (error: any) {
    console.error("[TopScholar Content] chunks failed:", error);
    res.status(500).json({ error: error?.message || "Failed to load content." });
  }
});

// ---- Students (bound conversations) ---------------------------------------

router.get("/api/topscholar/students", ...topscholarGuards, async (req: Request, res: Response) => {
  const businessAccountId = getBusinessAccountId(req);
  if (!businessAccountId) return res.status(401).json({ error: "Unauthorized" });

  const rows = await db
    .select({
      id: conversations.id,
      studentName: conversations.studentName,
      studentId: conversations.studentId,
      cpId: conversations.topscholarCpId,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .where(and(eq(conversations.businessAccountId, businessAccountId), isNotNull(conversations.topscholarCpId)))
    .orderBy(desc(conversations.updatedAt))
    .limit(200);

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));

  const students = rows.map((r) => {
    const m = r.cpId ? byCp.get(r.cpId) : undefined;
    const label = m?.label || buildLabel(m?.board, m?.medium, m?.grade) || (r.cpId ? "Unmapped curriculum" : "");
    return {
      conversationId: r.id,
      studentName: r.studentName,
      studentId: r.studentId,
      cpId: r.cpId,
      curriculumLabel: label,
      board: m?.board ?? null,
      medium: m?.medium ?? null,
      grade: m?.grade ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });

  res.json(students);
});

export default router;
