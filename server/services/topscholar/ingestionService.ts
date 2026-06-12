import crypto from 'crypto';
import { db } from '../../db';
import { topscholarContentSync, topscholarEmbedJobs, topscholarEmbedStaging, topscholarCpMappings, topscholarPlanIds } from '@shared/schema';
import { and, eq } from 'drizzle-orm';
import { embeddingService } from '../embeddingService';
import { getContentBundles, type CpContentBundle } from './cmsConnector';
import { htmlToText, chunkText } from './htmlContent';
import { replaceCpChunks, type StoreChunk } from './chunkStore';
import { submitEmbeddingBatches } from './embeddingBatchService';
import { withCpLock } from './cpLock';
import type { TopscholarConfig } from './config';

interface ChunkRecord {
  contentType: 'note' | 'transcript' | 'ebook_page' | 'question';
  subject: string | null;
  chapter: string | null;
  title: string | null;
  contentHtml: string | null;
  contentText: string;
  sourceRef: string | null;
  mediaUrl: string | null;
  metadata: Record<string, unknown>;
}

export interface IngestResult {
  cpId: string;
  source: 'cms' | 'fixture';
  mode: 'sample' | 'full';
  storeType: 'pgvector' | 'mongodb';
  // For sample: chunks actually written now. For full: chunks queued to the Batch API.
  chunkCount: number;
  noteCount: number;
  transcriptCount: number;
  ebookPageCount: number;
  questionCount: number;
  mediaCount: number;
  jobId?: string; // present for full (async) sync
  batchCount?: number; // number of OpenAI batches submitted (full sync)
}

export const DEFAULT_SAMPLE_LIMIT = 50;

function hashContent(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

async function upsertSync(
  businessAccountId: string,
  cpId: string,
  patch: Partial<typeof topscholarContentSync.$inferInsert>,
): Promise<void> {
  const existing = await db
    .select({ id: topscholarContentSync.id })
    .from(topscholarContentSync)
    .where(and(eq(topscholarContentSync.businessAccountId, businessAccountId), eq(topscholarContentSync.cpId, cpId)));

  if (existing.length > 0) {
    await db
      .update(topscholarContentSync)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(topscholarContentSync.businessAccountId, businessAccountId), eq(topscholarContentSync.cpId, cpId)));
  } else {
    await db.insert(topscholarContentSync).values({ businessAccountId, cpId, ...patch });
  }
}

/** Subject label for a chunk: prefer the cpName, else board · grade · medium. */
function subjectLabel(bundle: CpContentBundle): string | null {
  if (bundle.cpName) return bundle.cpName;
  const parts = [bundle.board, bundle.grade, bundle.medium].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** Normalizes a content bundle into flat embeddable chunk records, carrying the
 * chapter/concept/subConcept hierarchy onto every chunk for proper labelling. */
function buildRecords(bundle: CpContentBundle): ChunkRecord[] {
  const records: ChunkRecord[] = [];
  const subject = subjectLabel(bundle);

  // Revision notes (HTML + MathML) -> linearized text, chunked.
  for (const note of bundle.notes) {
    const { text, images } = htmlToText(note.html);
    if (!text) continue;
    const baseTitle = note.title || note.subConcept || note.concept || 'Revision Notes';
    const pieces = chunkText(text);
    pieces.forEach((piece, idx) => {
      records.push({
        contentType: 'note',
        subject,
        chapter: note.chapter,
        title: pieces.length > 1 ? `${baseTitle} (part ${idx + 1})` : baseTitle,
        contentHtml: idx === 0 ? note.html : null,
        contentText: piece,
        sourceRef: note.contentId,
        mediaUrl: images[0] || null,
        metadata: { concept: note.concept, subConcept: note.subConcept, images },
      });
    });
  }

  // Video transcripts.
  for (const transcript of bundle.transcripts) {
    const baseTitle = transcript.title || transcript.subConcept || 'Video Transcript';
    const pieces = chunkText(transcript.text);
    pieces.forEach((piece, idx) => {
      records.push({
        contentType: 'transcript',
        subject,
        chapter: transcript.chapter,
        title: pieces.length > 1 ? `${baseTitle} (part ${idx + 1})` : baseTitle,
        contentHtml: null,
        contentText: piece,
        sourceRef: transcript.contentId || transcript.videoId,
        mediaUrl: transcript.videoUrl,
        metadata: {
          concept: transcript.concept,
          subConcept: transcript.subConcept,
          videoId: transcript.videoId,
          duration: transcript.duration,
        },
      });
    });
  }

  // PDFs / ebook pages — store the document name for discovery + its URL.
  for (const pdf of bundle.pdfs) {
    records.push({
      contentType: 'ebook_page',
      subject,
      chapter: pdf.chapter,
      title: pdf.name,
      contentHtml: null,
      contentText: pdf.name,
      sourceRef: pdf.id,
      mediaUrl: pdf.url,
      metadata: { concept: pdf.concept, subConcept: pdf.subConcept },
    });
  }

  // Questions.
  for (const q of bundle.questions) {
    records.push({
      contentType: 'question',
      subject,
      chapter: q.chapter,
      title: q.subConcept || q.concept || null,
      contentHtml: null,
      contentText: q.question,
      sourceRef: q.id,
      mediaUrl: null,
      metadata: {
        concept: q.concept,
        subConcept: q.subConcept,
        questionType: q.questionType,
        options: q.options,
        solution: q.solution,
        difficulty: q.difficulty,
      },
    });
  }

  return records;
}

function countByType(records: ChunkRecord[]) {
  return {
    noteCount: records.filter((r) => r.contentType === 'note').length,
    transcriptCount: records.filter((r) => r.contentType === 'transcript').length,
    ebookPageCount: records.filter((r) => r.contentType === 'ebook_page').length,
    questionCount: records.filter((r) => r.contentType === 'question').length,
    mediaCount: records.filter((r) => !!r.mediaUrl).length,
  };
}

/**
 * Ingest a single already-fetched content bundle (one cp_id).
 *
 * mode='sample': embed the first N chunks via the regular (synchronous) embeddings
 *   API and write them immediately. Used to validate the whole pipeline in seconds.
 *
 * mode='full': stage ALL chunks and submit them to the OpenAI Batch API (~50% cheaper,
 *   up to 24h). Returns immediately with a job id; a background poller writes the
 *   embeddings to the store when the batch completes (survives restarts).
 */
async function ingestBundle(
  businessAccountId: string,
  cfg: TopscholarConfig,
  bundle: CpContentBundle,
  mode: 'sample' | 'full',
  sampleLimit: number,
): Promise<IngestResult> {
  const cpId = bundle.cpId;

  await upsertSync(businessAccountId, cpId, {
    status: 'syncing',
    syncMode: mode,
    storeType: cfg.storeType,
    processedCount: 0,
    lastError: null,
    embedJobId: null,
  });

  try {
    let records = buildRecords(bundle);

    if (mode === 'sample') {
      records = records.slice(0, sampleLimit);
    }

    const counts = countByType(records);

    if (records.length === 0) {
      await upsertSync(businessAccountId, cpId, {
        status: 'completed',
        chunkCount: 0,
        totalCount: 0,
        processedCount: 0,
        ...counts,
        lastError: null,
        lastSyncedAt: new Date(),
        embedJobId: null,
      });
      // Clear the store so a now-empty cp_id doesn't keep stale chunks.
      await replaceCpChunks(cfg, businessAccountId, cpId, []);
      return {
        cpId, source: bundle.source, mode, storeType: cfg.storeType,
        chunkCount: 0, ...counts,
      };
    }

    if (mode === 'sample') {
      return ingestSampleSync(businessAccountId, cpId, cfg, bundle.source, records, counts);
    }
    return ingestFullBatch(businessAccountId, cpId, cfg, bundle.source, records, counts);
  } catch (error: any) {
    await upsertSync(businessAccountId, cpId, {
      status: 'failed',
      lastError: error?.message || String(error),
      embedJobId: null,
    });
    throw error;
  }
}

/** Auto-upsert a cp_id -> board/grade/medium mapping from the API response, so
 * admins never have to hand-maintain the mapping CSV for plan-driven content. */
async function upsertMappingFromBundle(businessAccountId: string, bundle: CpContentBundle): Promise<void> {
  const label = bundle.cpName || [bundle.board, bundle.grade, bundle.medium].filter(Boolean).join(' · ') || null;
  const existing = await db
    .select({ id: topscholarCpMappings.id })
    .from(topscholarCpMappings)
    .where(and(eq(topscholarCpMappings.businessAccountId, businessAccountId), eq(topscholarCpMappings.cpId, bundle.cpId)));

  const values = {
    board: bundle.board,
    medium: bundle.medium,
    grade: bundle.grade,
    label,
    cpName: bundle.cpName,
    planId: bundle.planId,
  };

  if (existing.length > 0) {
    await db
      .update(topscholarCpMappings)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(topscholarCpMappings.businessAccountId, businessAccountId), eq(topscholarCpMappings.cpId, bundle.cpId)));
  } else {
    await db.insert(topscholarCpMappings).values({ businessAccountId, cpId: bundle.cpId, ...values });
  }
}

/** Update a saved Plan ID row's status (no-op if the plan isn't in the master list). */
async function updatePlanStatus(
  businessAccountId: string,
  planId: string,
  patch: Partial<typeof topscholarPlanIds.$inferInsert>,
): Promise<void> {
  await db
    .update(topscholarPlanIds)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(topscholarPlanIds.businessAccountId, businessAccountId), eq(topscholarPlanIds.planId, planId)));
}

export interface PlanSyncResult {
  planId: string;
  cpId: string | null;
  status: 'completed' | 'syncing' | 'empty' | 'failed';
  result?: IngestResult;
  error?: string;
}

/**
 * Plan-driven ingestion: fetch the Content Bundle API for a set of Plan IDs
 * (batched), split each plan by cp_id, auto-upsert its mapping, then embed +
 * store. One API call returns multiple cp_ids; we ingest each independently so a
 * failure in one doesn't abort the rest. Also keeps the saved Plan ID master
 * list's per-plan status in sync.
 */
export async function ingestPlanIds(params: {
  businessAccountId: string;
  planIds: string[];
  cfg: TopscholarConfig;
  mode?: 'sample' | 'full';
  sampleLimit?: number;
  batchSize?: number;
}): Promise<PlanSyncResult[]> {
  const { businessAccountId, cfg } = params;
  const mode = params.mode || 'full';
  const sampleLimit = params.sampleLimit && params.sampleLimit > 0 ? params.sampleLimit : DEFAULT_SAMPLE_LIMIT;
  const batchSize = params.batchSize && params.batchSize > 0 ? params.batchSize : 10;

  const planIds = Array.from(new Set(params.planIds.map((p) => p.trim()).filter(Boolean)));
  if (planIds.length === 0) return [];

  // Mark all as syncing up front for immediate UI feedback.
  await Promise.all(planIds.map((pid) => updatePlanStatus(businessAccountId, pid, { lastStatus: 'syncing', lastError: null })));

  const out: PlanSyncResult[] = [];

  for (let i = 0; i < planIds.length; i += batchSize) {
    const batch = planIds.slice(i, i + batchSize);
    const resolved = new Set<string>();

    let bundles: CpContentBundle[];
    try {
      bundles = await getContentBundles(cfg, batch);
    } catch (error: any) {
      const msg = error?.message || String(error);
      for (const pid of batch) {
        await updatePlanStatus(businessAccountId, pid, { lastStatus: 'failed', lastError: msg });
        out.push({ planId: pid, cpId: null, status: 'failed', error: msg });
      }
      continue;
    }

    for (const bundle of bundles) {
      // A single cp_id can be reached by several requested plans (merged). Account
      // for EVERY requested plan that resolved to this cp_id, not just one.
      const pids = bundle.planIds.filter((p) => batch.includes(p));
      for (const pid of pids) resolved.add(pid);
      const reportId = pids[0] || bundle.cpId;
      try {
        await upsertMappingFromBundle(businessAccountId, bundle);
        const result = await ingestBundle(businessAccountId, cfg, bundle, mode, sampleLimit);
        const status: PlanSyncResult['status'] = mode === 'full' && result.jobId ? 'syncing' : 'completed';
        for (const pid of pids) {
          await updatePlanStatus(businessAccountId, pid, {
            lastStatus: status,
            lastError: null,
            lastCpId: bundle.cpId,
            lastCpName: bundle.cpName,
            lastSyncedAt: new Date(),
          });
        }
        out.push({ planId: reportId, cpId: bundle.cpId, status, result });
      } catch (error: any) {
        const msg = error?.message || String(error);
        for (const pid of pids) {
          await updatePlanStatus(businessAccountId, pid, { lastStatus: 'failed', lastError: msg, lastCpId: bundle.cpId });
        }
        out.push({ planId: reportId, cpId: bundle.cpId, status: 'failed', error: msg });
      }
    }

    // Requested plans that returned no bundle at all.
    for (const pid of batch) {
      if (resolved.has(pid)) continue;
      await updatePlanStatus(businessAccountId, pid, { lastStatus: 'empty', lastError: 'No content returned for this Plan ID.', lastSyncedAt: new Date() });
      out.push({ planId: pid, cpId: null, status: 'empty', error: 'No content returned for this Plan ID.' });
    }
  }

  return out;
}

/** SAMPLE: synchronous embeddings + immediate store write. */
async function ingestSampleSync(
  businessAccountId: string,
  cpId: string,
  cfg: TopscholarConfig,
  source: 'cms' | 'fixture',
  records: ChunkRecord[],
  counts: ReturnType<typeof countByType>,
): Promise<IngestResult> {
  const embeddings = await embeddingService.generateBatchEmbeddings(
    records.map((r) => r.contentText),
    businessAccountId,
  );

  const chunks: StoreChunk[] = records.map((r, i) => ({
    contentType: r.contentType,
    subject: r.subject,
    chapter: r.chapter,
    title: r.title,
    contentHtml: r.contentHtml,
    contentText: r.contentText,
    sourceRef: r.sourceRef,
    mediaUrl: r.mediaUrl,
    metadata: r.metadata,
    contentHash: hashContent(r.contentText),
    embedding: embeddings[i] || [],
  }));

  const written = await replaceCpChunks(cfg, businessAccountId, cpId, chunks);

  await upsertSync(businessAccountId, cpId, {
    status: 'completed',
    chunkCount: written,
    totalCount: records.length,
    processedCount: written,
    ...counts,
    lastError: null,
    lastSyncedAt: new Date(),
    embedJobId: null,
  });

  return {
    cpId, source, mode: 'sample', storeType: cfg.storeType,
    chunkCount: written, ...counts,
  };
}

/** FULL: stage all chunks, submit to the OpenAI Batch API, return a job id. */
async function ingestFullBatch(
  businessAccountId: string,
  cpId: string,
  cfg: TopscholarConfig,
  source: 'cms' | 'fixture',
  records: ChunkRecord[],
  counts: ReturnType<typeof countByType>,
): Promise<IngestResult> {
  // SERIALIZE the replace against any in-flight LANDING for this cp_id (see cpLock.ts).
  // Holding the lock while we delete the prior job (which cascade-deletes its staging) and
  // stage the new run guarantees we never yank staging out from under a poller that is mid
  // landing — which would otherwise let a stale landing wipe content. The poller's
  // completeJob takes the same lock, so the two are strictly mutually exclusive per cp_id.
  const jobId = await withCpLock(businessAccountId, cpId, async () => {
    // Cancel/replace any prior in-flight job for this cp_id so we never run two at once.
    await db
      .delete(topscholarEmbedJobs)
      .where(and(eq(topscholarEmbedJobs.businessAccountId, businessAccountId), eq(topscholarEmbedJobs.cpId, cpId)));

    // 1. Create the job row (preparing).
    const [job] = await db
      .insert(topscholarEmbedJobs)
      .values({
        businessAccountId,
        cpId,
        status: 'preparing',
        storeType: cfg.storeType,
        syncMode: 'full',
        totalCount: records.length,
      })
      .returning({ id: topscholarEmbedJobs.id });

    const newJobId = job.id;

    // 2. Stage every record with a stable custom_id so we can join embeddings back later.
    const stagingRows = records.map((r, idx) => ({
      jobId: newJobId,
      customId: `${newJobId}__${idx}`,
      businessAccountId,
      cpId,
      contentType: r.contentType,
      subject: r.subject,
      chapter: r.chapter,
      title: r.title,
      contentHtml: r.contentHtml,
      contentText: r.contentText,
      sourceRef: r.sourceRef,
      mediaUrl: r.mediaUrl,
      metadata: r.metadata,
      contentHash: hashContent(r.contentText),
    }));

    const STAGE_BATCH = 1000;
    for (let i = 0; i < stagingRows.length; i += STAGE_BATCH) {
      await db.insert(topscholarEmbedStaging).values(stagingRows.slice(i, i + STAGE_BATCH));
    }
    return newJobId;
  });

  // 3. Submit to the Batch API (split into <=40k-request batches).
  const submitted = await submitEmbeddingBatches(
    businessAccountId,
    records.map((r, idx) => ({ customId: `${jobId}__${idx}`, text: r.contentText })),
  );

  await db
    .update(topscholarEmbedJobs)
    .set({
      status: 'submitted',
      batches: submitted.map((b) => ({
        batchId: b.batchId,
        inputFileId: b.inputFileId,
        outputFileId: null,
        status: 'validating',
        count: b.count,
      })),
      updatedAt: new Date(),
    })
    .where(eq(topscholarEmbedJobs.id, jobId));

  await upsertSync(businessAccountId, cpId, {
    status: 'syncing',
    syncMode: 'full',
    storeType: cfg.storeType,
    chunkCount: 0,
    totalCount: records.length,
    processedCount: 0,
    ...counts,
    lastError: null,
    embedJobId: jobId,
  });

  return {
    cpId, source, mode: 'full', storeType: cfg.storeType,
    chunkCount: records.length, ...counts,
    jobId, batchCount: submitted.length,
  };
}
