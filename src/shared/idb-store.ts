import type {
  CapturedAsset,
  CapturedNetworkCall,
  CapturedScriptChunk,
  CapturedSnapshot,
  CapturedStorageSchema,
  CapturedStyleSheet,
  FullRecordingDataset,
  RecordingSessionMetadata,
  UserInteractionEvent,
} from './types';

const DB_NAME = 'webapp-reconstructor-idb-v1';
const DB_VERSION = 1;
const CHUNK_CHAR_SIZE = 256 * 1024; // 256 KB per IndexedDB chunk
const CHUNK_SENTINEL_PREFIX = '__IDB_CHUNKED__:';

interface PayloadChunkEntry {
  chunkKey: string;
  sessionId: string;
  ownerId: string;
  field: string;
  index: number;
  total: number;
  segment: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openReconstructorDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'sessionId' });
      }
      const sessionScopedStores = [
        'scripts',
        'stylesheets',
        'assets',
        'snapshots',
        'interactions',
        'networkCalls',
      ];
      for (const name of sessionScopedStores) {
        if (!db.objectStoreNames.contains(name)) {
          const store = db.createObjectStore(name, { keyPath: 'id' });
          store.createIndex('bySession', 'sessionId', { unique: false });
        }
      }
      if (!db.objectStoreNames.contains('storageSchemas')) {
        db.createObjectStore('storageSchemas', { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains('payloadChunks')) {
        const chunkStore = db.createObjectStore('payloadChunks', {
          keyPath: 'chunkKey',
        });
        chunkStore.createIndex('byOwnerField', ['ownerId', 'field'], {
          unique: false,
        });
        chunkStore.createIndex('bySession', 'sessionId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function txPromise<T>(
  tx: IDBTransaction,
  resultGetter: () => T
): Promise<T> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(resultGetter());
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function splitIntoChunks(
  sessionId: string,
  ownerId: string,
  field: string,
  text: string | undefined
): { storedValue: string | undefined; chunks: PayloadChunkEntry[] } {
  if (!text || text.length <= CHUNK_CHAR_SIZE) {
    return { storedValue: text, chunks: [] };
  }
  const total = Math.ceil(text.length / CHUNK_CHAR_SIZE);
  const chunks: PayloadChunkEntry[] = [];
  for (let i = 0; i < total; i++) {
    const segment = text.slice(i * CHUNK_CHAR_SIZE, (i + 1) * CHUNK_CHAR_SIZE);
    chunks.push({
      chunkKey: `${ownerId}:${field}:${i}`,
      sessionId,
      ownerId,
      field,
      index: i,
      total,
      segment,
    });
  }
  return {
    storedValue: `${CHUNK_SENTINEL_PREFIX}${total}`,
    chunks,
  };
}

async function rehydrateChunkedField(
  db: IDBDatabase,
  ownerId: string,
  field: string,
  storedValue: string | undefined
): Promise<string | undefined> {
  if (!storedValue || !storedValue.startsWith(CHUNK_SENTINEL_PREFIX)) {
    return storedValue;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('payloadChunks', 'readonly');
    const index = tx.objectStore('payloadChunks').index('byOwnerField');
    const req = index.getAll(IDBKeyRange.only([ownerId, field]));
    req.onsuccess = () => {
      const entries = (req.result as PayloadChunkEntry[]).sort(
        (a, b) => a.index - b.index
      );
      resolve(entries.map((e) => e.segment).join(''));
    };
    req.onerror = () => reject(req.error);
  });
}

async function putChunkedRecord<T extends { id: string; sessionId: string }>(
  storeName: string,
  record: T,
  largeFields: Array<keyof T & string>
): Promise<void> {
  const db = await openReconstructorDb();
  const clone: Record<string, unknown> = { ...record };
  const allChunks: PayloadChunkEntry[] = [];

  for (const field of largeFields) {
    const val = record[field];
    if (typeof val === 'string') {
      const { storedValue, chunks } = splitIntoChunks(
        record.sessionId,
        record.id,
        field,
        val
      );
      clone[field] = storedValue;
      allChunks.push(...chunks);
    }
  }

  const storeNames =
    allChunks.length > 0 ? [storeName, 'payloadChunks'] : [storeName];
  const tx = db.transaction(storeNames, 'readwrite');
  tx.objectStore(storeName).put(clone);
  if (allChunks.length > 0) {
    const chunkStore = tx.objectStore('payloadChunks');
    for (const chunk of allChunks) {
      chunkStore.put(chunk);
    }
  }
  await txPromise(tx, () => undefined);
}

async function querySessionRecords<T extends { id: string; sessionId: string }>(
  storeName: string,
  sessionId: string,
  largeFields: Array<keyof T & string>
): Promise<T[]> {
  const db = await openReconstructorDb();
  const rawRecords = await new Promise<T[]>((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const index = tx.objectStore(storeName).index('bySession');
    const req = index.getAll(IDBKeyRange.only(sessionId));
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });

  if (largeFields.length === 0) return rawRecords;

  for (const rec of rawRecords) {
    const mutable = rec as Record<string, unknown>;
    for (const field of largeFields) {
      const val = mutable[field];
      if (typeof val === 'string' && val.startsWith(CHUNK_SENTINEL_PREFIX)) {
        mutable[field] = await rehydrateChunkedField(db, rec.id, field, val);
      }
    }
  }
  return rawRecords;
}

export async function saveSessionMetadata(
  metadata: RecordingSessionMetadata
): Promise<void> {
  const db = await openReconstructorDb();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(metadata);
  await txPromise(tx, () => undefined);
}

export async function getSessionMetadata(
  sessionId: string
): Promise<RecordingSessionMetadata | undefined> {
  const db = await openReconstructorDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('sessions', 'readonly');
    const req = tx.objectStore('sessions').get(sessionId);
    req.onsuccess = () => resolve(req.result as RecordingSessionMetadata | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function saveScriptChunk(chunk: CapturedScriptChunk): Promise<void> {
  await putChunkedRecord('scripts', chunk, ['source', 'sourceMapRaw']);
}

export async function saveStyleSheet(sheet: CapturedStyleSheet): Promise<void> {
  await putChunkedRecord('stylesheets', sheet, ['cssText', 'sourceMapRaw']);
}

export async function saveAsset(asset: CapturedAsset): Promise<void> {
  await putChunkedRecord('assets', asset, ['dataBase64', 'svgText']);
}

export async function saveSnapshot(snapshot: CapturedSnapshot): Promise<void> {
  await putChunkedRecord('snapshots', snapshot, ['html', 'scopedCss']);
}

export async function saveInteraction(
  interaction: UserInteractionEvent
): Promise<void> {
  await putChunkedRecord('interactions', interaction, []);
}

export async function saveNetworkCall(call: CapturedNetworkCall): Promise<void> {
  await putChunkedRecord('networkCalls', call, ['requestBody', 'responseBody']);
}

export async function saveStorageSchema(
  schema: CapturedStorageSchema
): Promise<void> {
  const db = await openReconstructorDb();
  const tx = db.transaction('storageSchemas', 'readwrite');
  tx.objectStore('storageSchemas').put(schema);
  await txPromise(tx, () => undefined);
}

export async function loadFullRecordingDataset(
  sessionId: string
): Promise<FullRecordingDataset> {
  const db = await openReconstructorDb();
  const metadata = await getSessionMetadata(sessionId);
  if (!metadata) {
    throw new Error(`Recording session "${sessionId}" not found in IndexedDB`);
  }

  const [
    scripts,
    stylesheets,
    assets,
    snapshots,
    interactions,
    networkCalls,
    storageSchema,
  ] = await Promise.all([
    querySessionRecords<CapturedScriptChunk>('scripts', sessionId, [
      'source',
      'sourceMapRaw',
    ]),
    querySessionRecords<CapturedStyleSheet>('stylesheets', sessionId, [
      'cssText',
      'sourceMapRaw',
    ]),
    querySessionRecords<CapturedAsset>('assets', sessionId, [
      'dataBase64',
      'svgText',
    ]),
    querySessionRecords<CapturedSnapshot>('snapshots', sessionId, [
      'html',
      'scopedCss',
    ]),
    querySessionRecords<UserInteractionEvent>('interactions', sessionId, []),
    querySessionRecords<CapturedNetworkCall>('networkCalls', sessionId, [
      'requestBody',
      'responseBody',
    ]),
    new Promise<CapturedStorageSchema | undefined>((resolve, reject) => {
      const tx = db.transaction('storageSchemas', 'readonly');
      const req = tx.objectStore('storageSchemas').get(sessionId);
      req.onsuccess = () =>
        resolve(req.result as CapturedStorageSchema | undefined);
      req.onerror = () => reject(req.error);
    }),
  ]);

  scripts.sort((a, b) => a.timestamp - b.timestamp);
  stylesheets.sort((a, b) => a.timestamp - b.timestamp);
  assets.sort((a, b) => a.timestamp - b.timestamp);
  snapshots.sort((a, b) => a.timestamp - b.timestamp);
  interactions.sort((a, b) => a.timestamp - b.timestamp);
  networkCalls.sort((a, b) => a.timestamp - b.timestamp);

  return {
    metadata,
    scripts,
    stylesheets,
    assets,
    snapshots,
    interactions,
    networkCalls,
    storageSchema,
  };
}

export async function deleteRecordingSession(sessionId: string): Promise<void> {
  const db = await openReconstructorDb();
  const stores = [
    'scripts',
    'stylesheets',
    'assets',
    'snapshots',
    'interactions',
    'networkCalls',
    'payloadChunks',
  ];
  const tx = db.transaction(['sessions', 'storageSchemas', ...stores], 'readwrite');
  tx.objectStore('sessions').delete(sessionId);
  tx.objectStore('storageSchemas').delete(sessionId);

  for (const name of stores) {
    const os = tx.objectStore(name);
    const index = os.index('bySession');
    const cursorReq = index.openKeyCursor(IDBKeyRange.only(sessionId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        os.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
  }
  await txPromise(tx, () => undefined);
}
