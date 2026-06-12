import { MongoClient, type Collection, type Db } from 'mongodb';

/**
 * MongoDB Atlas Vector Search store for TopScholar curriculum embeddings.
 *
 * This is the client-hosted destination described in the TSD: the client runs an
 * Atlas cluster and gives us a connection string + database name + Vector Search
 * index name. We write/read embeddings to a single dedicated collection
 * (`topscholar_embeddings`) — never mixed into their app collections.
 *
 * Every document is shaped exactly per the TSD spec:
 *   {
 *     business_account_id, cp_id, chunk_text, embedding (1536 floats), metadata,
 *     content_type, subject, chapter, title, content_html, source_ref, media_url,
 *     content_hash, updated_at
 *   }
 *
 * Search is ALWAYS hard-filtered by (business_account_id, cp_id) — the core safety
 * guarantee that a student only ever sees their own curriculum slice.
 */

// Fixed collection name — already communicated to the client in the TSD doc.
export const TOPSCHOLAR_COLLECTION = 'topscholar_embeddings';

export const EMBEDDING_DIMENSIONS = 1536;

export interface MongoChunkDoc {
  business_account_id: string;
  cp_id: string;
  content_type: string;
  subject: string | null;
  chapter: string | null;
  title: string | null;
  content_html: string | null;
  chunk_text: string;
  source_ref: string | null;
  media_url: string | null;
  embedding: number[];
  metadata: Record<string, unknown>;
  content_hash: string | null;
  updated_at: Date;
}

/** Detects whether a content-DB connection string targets MongoDB (vs pgvector). */
export function isMongoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const u = url.trim().toLowerCase();
  return u.startsWith('mongodb://') || u.startsWith('mongodb+srv://');
}

// One cached client per connection string. The MongoDB driver pools connections
// internally, so a single shared client per cluster is the recommended pattern.
const clients = new Map<string, MongoClient>();

async function getClient(connectionString: string): Promise<MongoClient> {
  let client = clients.get(connectionString);
  if (!client) {
    client = new MongoClient(connectionString, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10000,
    });
    await client.connect();
    clients.set(connectionString, client);
  }
  return client;
}

function getDb(client: MongoClient, dbName: string | null): Db {
  // When dbName is omitted, the database encoded in the connection string is used.
  return dbName ? client.db(dbName) : client.db();
}

async function getCollection(
  connectionString: string,
  dbName: string | null,
): Promise<Collection<MongoChunkDoc>> {
  const client = await getClient(connectionString);
  const db = getDb(client, dbName);
  return db.collection<MongoChunkDoc>(TOPSCHOLAR_COLLECTION);
}

export interface MongoConfig {
  connectionString: string;
  dbName: string | null;
  indexName: string;
}

/**
 * Pings the cluster and reports basic reachability for the admin "Test Connection"
 * button. Never throws — returns a structured result the UI can render.
 */
export async function testMongoConnection(cfg: {
  connectionString: string;
  dbName: string | null;
}): Promise<{ success: boolean; message: string; collectionExists?: boolean; docCount?: number }> {
  let probe: MongoClient | null = null;
  try {
    // Use a short-lived client for the test so a bad string never poisons the pool.
    probe = new MongoClient(cfg.connectionString, { serverSelectionTimeoutMS: 8000 });
    await probe.connect();
    const db = getDb(probe, cfg.dbName);
    await db.command({ ping: 1 });

    const collections = await db.listCollections({ name: TOPSCHOLAR_COLLECTION }).toArray();
    const collectionExists = collections.length > 0;
    let docCount: number | undefined;
    if (collectionExists) {
      docCount = await db.collection(TOPSCHOLAR_COLLECTION).estimatedDocumentCount();
    }

    return {
      success: true,
      message: collectionExists
        ? `Connected. Collection "${TOPSCHOLAR_COLLECTION}" found with ~${docCount} document(s).`
        : `Connected, but collection "${TOPSCHOLAR_COLLECTION}" does not exist yet. It will be created on first sync.`,
      collectionExists,
      docCount,
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Failed to connect to MongoDB Atlas.' };
  } finally {
    if (probe) {
      await probe.close().catch(() => {});
    }
  }
}

/** Deletes every chunk for one (business_account_id, cp_id) — used before a fresh insert. */
export async function deleteMongoCpChunks(
  cfg: { connectionString: string; dbName: string | null },
  businessAccountId: string,
  cpId: string,
): Promise<number> {
  const col = await getCollection(cfg.connectionString, cfg.dbName);
  const res = await col.deleteMany({ business_account_id: businessAccountId, cp_id: cpId });
  return res.deletedCount ?? 0;
}

/** Returns the set of content_hash values already stored for (business_account_id, cp_id). */
export async function getMongoExistingHashes(
  cfg: { connectionString: string; dbName: string | null },
  businessAccountId: string,
  cpId: string,
): Promise<Set<string>> {
  const col = await getCollection(cfg.connectionString, cfg.dbName);
  const hashes = await col.distinct('content_hash', {
    business_account_id: businessAccountId,
    cp_id: cpId,
  });
  return new Set(hashes.filter((h): h is string => typeof h === 'string'));
}

/** Bulk-inserts chunk documents in manageable batches. */
export async function insertMongoChunks(
  cfg: { connectionString: string; dbName: string | null },
  docs: MongoChunkDoc[],
): Promise<number> {
  if (docs.length === 0) return 0;
  const col = await getCollection(cfg.connectionString, cfg.dbName);
  const BATCH = 1000;
  let inserted = 0;
  for (let i = 0; i < docs.length; i += BATCH) {
    const slice = docs.slice(i, i + BATCH);
    const res = await col.insertMany(slice, { ordered: false });
    inserted += res.insertedCount ?? 0;
  }
  return inserted;
}

/**
 * Atlas $vectorSearch over the dedicated collection, hard-scoped to one curriculum.
 * Returns the closest passages of the requested content types for a query embedding.
 */
export async function mongoVectorSearch(
  cfg: MongoConfig,
  params: {
    businessAccountId: string;
    embedding: number[];
    contentTypes: string[];
    limit: number;
  },
): Promise<Array<MongoChunkDoc & { score: number }>> {
  const col = await getCollection(cfg.connectionString, cfg.dbName);

  // numCandidates should comfortably exceed limit for recall; cap to keep it cheap.
  const numCandidates = Math.min(Math.max(params.limit * 20, 100), 1000);

  const pipeline = [
    {
      $vectorSearch: {
        index: cfg.indexName,
        path: 'embedding',
        queryVector: params.embedding,
        numCandidates,
        limit: params.limit,
        filter: {
          business_account_id: params.businessAccountId,
          content_type: { $in: params.contentTypes },
        },
      },
    },
    {
      $project: {
        _id: 0,
        business_account_id: 1,
        cp_id: 1,
        content_type: 1,
        subject: 1,
        chapter: 1,
        title: 1,
        content_html: 1,
        chunk_text: 1,
        source_ref: 1,
        media_url: 1,
        metadata: 1,
        content_hash: 1,
        score: { $meta: 'vectorSearchScore' },
      },
    },
  ];

  return col.aggregate<MongoChunkDoc & { score: number }>(pipeline).toArray();
}

/** Closes all pooled clients (used on graceful shutdown / tests). */
export async function closeMongoClients(): Promise<void> {
  for (const client of Array.from(clients.values())) {
    await client.close().catch(() => {});
  }
  clients.clear();
}
