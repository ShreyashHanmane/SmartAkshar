import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { GeminiProvider } from '../server/ai/gemini.ts';
import { SYSTEM, buildPrompt, cleanOutput } from '../server/ai/prompts.ts';
import { AiProviderError } from '../server/ai/provider.ts';
import { cleanContent } from '../src/shared/clean.ts';
import {
  BOOK_MAX_BYTES,
  BOOK_MIME,
  USER_FILES_MAX_BYTES,
  sniffBook,
  type BookFormat,
} from '../src/shared/fileTypes.ts';
import { IMAGE_EXT, IMAGE_MIME, NOTE_IMAGE_MAX_BYTES, sniffImage } from '../src/shared/images.ts';
import { nextSchedule } from '../src/shared/leitner.ts';
import {
  AI_DAILY_LIMIT,
  DEFAULT_SETTINGS,
  LIMITS,
  PAGE_MAX_BYTES,
  activityInputSchema,
  aiCardSchema,
  aiRequestSchema,
  bookPatchSchema,
  cardInputSchema,
  cardPatchSchema,
  deckInputSchema,
  highlightInputSchema,
  notebookCreateSchema,
  notebookPatchSchema,
  pageInputSchema,
  replacePagesSchema,
  reviewInputSchema,
  settingsPatchSchema,
  subjectInputSchema,
} from '../src/shared/schemas.ts';
import { ZipWriter } from '../src/shared/zip.ts';

interface Subject {
  id: string;
  name: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}

interface Notebook {
  id: string;
  title: string;
  subjectId: string | null;
  mode: string;
  paper: string;
  background: string;
  pageCount: number;
  createdAt: number;
  updatedAt: number;
}

interface Page {
  id: string;
  notebookId: string;
  index: number;
  elements: unknown;
  updatedAt: number;
}

interface StoredNote {
  content: Record<string, unknown> | null;
  updatedAt: number;
}

interface Deck {
  id: string;
  title: string;
  subjectId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface Card {
  id: string;
  deckId: string;
  front: string;
  back: string;
  box: number;
  due: number;
  reviews?: number;
  lapses?: number;
  lastReviewed?: number | null;
  createdAt: number;
  updatedAt: number;
}

interface Book {
  id: string;
  title: string;
  author: string | null;
  format: BookFormat;
  size: number;
  file?: string;
  pageCount: number;
  progress: number;
  position: Record<string, unknown>;
  notebookId: string | null;
  openedAt: number | null;
}

interface Highlight {
  id: string;
  section: number;
  exact: string;
  prefix: string;
  suffix: string;
  createdAt: number;
}

interface ImageFile {
  name: string;
  notebookId: string;
  size: number;
  createdAt: number;
}

interface UserStore {
  settings: Record<string, unknown>;
  activity: Record<string, number>;
  subjects: Subject[];
  notebooks: Notebook[];
  pages: Record<string, Page[]>; // notebookId -> pages
  notes: Record<string, StoredNote | unknown>; // notebookId -> note
  decks: Deck[];
  cards: Record<string, Card[]>; // deckId -> cards
  books: Book[];
  highlights?: Record<string, Highlight[]>; // bookId -> highlights
  images?: ImageFile[];
  aiUsage?: Record<string, number>; // day -> count
}

const storePath = () => process.env.AKSHAR_SERVERLESS_STORE || '/tmp/akshar_store.json';
const filesRoot = () => process.env.AKSHAR_SERVERLESS_FILES || '/tmp/akshar_files';

function getInitialStore(): UserStore {
  const now = Date.now();
  const subPhys = { id: 'sub-phys', name: 'Physics', color: 'blue', createdAt: now, updatedAt: now };
  const subMath = { id: 'sub-math', name: 'Mathematics', color: 'purple', createdAt: now + 1, updatedAt: now + 1 };
  const subChem = { id: 'sub-chem', name: 'Chemistry', color: 'teal', createdAt: now + 2, updatedAt: now + 2 };
  const subHist = { id: 'sub-hist', name: 'History', color: 'orange', createdAt: now + 3, updatedAt: now + 3 };

  const deckPhys = { id: 'deck-phys', title: 'Mechanics essentials', subjectId: 'sub-phys', createdAt: now, updatedAt: now };
  const deckMath = { id: 'deck-math', title: 'Derivatives & integrals', subjectId: 'sub-math', createdAt: now + 1, updatedAt: now + 1 };
  const deckChem = { id: 'deck-chem', title: 'Functional groups', subjectId: 'sub-chem', createdAt: now + 2, updatedAt: now + 2 };
  const deckHist = { id: 'deck-hist', title: 'Freedom movement', subjectId: 'sub-hist', createdAt: now + 3, updatedAt: now + 3 };

  const cardsPhys: Card[] = [
    { id: 'c-p1', deckId: 'deck-phys', front: "State Newton's second law.", back: 'F = ma.', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-p2', deckId: 'deck-phys', front: 'What is the SI unit of force?', back: 'The newton (N) = 1 kg·m/s².', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-p3', deckId: 'deck-phys', front: "State Newton's third law.", back: 'For every action there is an equal and opposite reaction.', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-p4', deckId: 'deck-phys', front: 'What is inertia?', back: 'Tendency of an object to resist changes in motion.', box: 1, due: now, createdAt: now, updatedAt: now },
  ];

  const cardsMath: Card[] = [
    { id: 'c-m1', deckId: 'deck-math', front: 'd/dx of xⁿ', back: 'n·xⁿ⁻¹', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-m2', deckId: 'deck-math', front: 'd/dx of sin x', back: 'cos x', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-m3', deckId: 'deck-math', front: '∫ 1/x dx', back: 'ln|x| + C', box: 1, due: now, createdAt: now, updatedAt: now },
  ];

  const cardsChem: Card[] = [
    { id: 'c-c1', deckId: 'deck-chem', front: 'Functional group of alcohols', back: 'Hydroxyl group (–OH)', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-c2', deckId: 'deck-chem', front: 'Functional group of carboxylic acids', back: 'Carboxyl group (–COOH)', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-c3', deckId: 'deck-chem', front: 'Functional group of ketones', back: 'Carbonyl group (C=O) bonded to two carbon atoms', box: 1, due: now, createdAt: now, updatedAt: now },
  ];

  const cardsHist: Card[] = [
    { id: 'c-h1', deckId: 'deck-hist', front: 'In which year did India gain independence?', back: '1947', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-h2', deckId: 'deck-hist', front: 'Who led the Salt March of 1930?', back: 'Mahatma Gandhi', box: 1, due: now, createdAt: now, updatedAt: now },
    { id: 'c-h3', deckId: 'deck-hist', front: 'When was the Indian National Congress founded?', back: '1885', box: 1, due: now, createdAt: now, updatedAt: now },
  ];

  return {
    settings: { ...DEFAULT_SETTINGS },
    activity: {},
    aiUsage: {},
    subjects: [subPhys, subMath, subChem, subHist],
    notebooks: [],
    pages: {},
    notes: {},
    decks: [deckPhys, deckMath, deckChem, deckHist],
    cards: {
      'deck-phys': cardsPhys,
      'deck-math': cardsMath,
      'deck-chem': cardsChem,
      'deck-hist': cardsHist,
    },
    books: [],
    highlights: {},
    images: [],
  };
}

const memoryStores: Record<string, UserStore> = {};
const memoryFiles = new Map<string, Buffer>();

function safeSeg(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'default';
}

function fileKey(uid: string, kind: 'books' | 'images', name: string): string {
  return `${safeSeg(uid)}/${kind}/${safeSeg(name)}`;
}

function saveBinaryFile(uid: string, kind: 'books' | 'images', name: string, data: Buffer) {
  const key = fileKey(uid, kind, name);
  memoryFiles.set(key, data);
  try {
    const dir = join(filesRoot(), safeSeg(uid), kind);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, safeSeg(name)), data);
  } catch {
    // Ignore filesystem errors on read-only environments; memoryFiles keeps it available.
  }
}

function readBinaryFile(uid: string, kind: 'books' | 'images', name: string): Buffer | null {
  const key = fileKey(uid, kind, name);
  const mem = memoryFiles.get(key);
  if (mem) return mem;
  try {
    const path = join(filesRoot(), safeSeg(uid), kind, safeSeg(name));
    if (existsSync(path)) {
      const buf = readFileSync(path);
      memoryFiles.set(key, buf);
      return buf;
    }
  } catch {
    // Ignore read failure.
  }
  return null;
}

function removeBinaryFile(uid: string, kind: 'books' | 'images', name: string) {
  memoryFiles.delete(fileKey(uid, kind, name));
  try {
    rmSync(join(filesRoot(), safeSeg(uid), kind, safeSeg(name)), { force: true });
  } catch {
    // Ignore removal error.
  }
}

function loadStore(uid: string): UserStore {
  if (memoryStores[uid]) return memoryStores[uid] as UserStore;
  try {
    if (existsSync(storePath())) {
      const all = JSON.parse(readFileSync(storePath(), 'utf8'));
      if (all && all[uid]) {
        memoryStores[uid] = all[uid] as UserStore;
        return memoryStores[uid] as UserStore;
      }
    }
  } catch {
    // Ignore read error
  }
  const fresh = getInitialStore();
  memoryStores[uid] = fresh;
  return fresh;
}

function persistStore(uid: string, store: UserStore) {
  memoryStores[uid] = store;
  try {
    let all: Record<string, UserStore> = {};
    if (existsSync(storePath())) {
      try {
        all = JSON.parse(readFileSync(storePath(), 'utf8')) as Record<string, UserStore>;
      } catch {
        all = {};
      }
    }
    all[uid] = store;
    writeFileSync(storePath(), JSON.stringify(all));
  } catch {
    // Ignore write error on read-only environments
  }
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    bytes += buf.length;
    if (bytes > maxBytes) {
      throw new Error('too-large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readBody(req: IncomingMessage, maxBytes = 2_200_000): Promise<unknown> {
  const text = (await readRawBody(req, maxBytes)).toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function newId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

function headerStr(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  if (typeof v !== 'string') return '';
  try {
    return decodeURIComponent(v).trim();
  } catch {
    return v.trim();
  }
}

function usedFileBytes(store: UserStore): number {
  const books = store.books.reduce((acc, b) => acc + (b.size || 0), 0);
  const images = (store.images ?? []).reduce((acc, i) => acc + (i.size || 0), 0);
  return books + images;
}

class BurstLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  private max: number;
  private windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  take(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || entry.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      return true;
    }
    entry.count++;
    return entry.count <= this.max;
  }
}

const aiBurstLimiter = new BurstLimiter(5, 60_000);

function abortOnClose(req: IncomingMessage): AbortSignal {
  const controller = new AbortController();
  req.socket?.once('close', () => controller.abort());
  return controller.signal;
}

function parseCards(text: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return [];
  }
  return z
    .array(z.unknown())
    .catch([])
    .parse(raw)
    .flatMap((c) => {
      const parsed = aiCardSchema.safeParse(c);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, 10);
}

function readStoredNote(entry: StoredNote | unknown): StoredNote {
  if (entry && typeof entry === 'object' && 'content' in entry && 'updatedAt' in entry) {
    const e = entry as { content: unknown; updatedAt: unknown };
    return {
      content: (e.content && typeof e.content === 'object' ? e.content : null) as Record<string, unknown> | null,
      updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : 0,
    };
  }
  if (entry && typeof entry === 'object') {
    return { content: entry as Record<string, unknown>, updatedAt: 0 };
  }
  return { content: null, updatedAt: 0 };
}

function findCard(store: UserStore, cardId: string): { deckId: string; index: number; card: Card } | null {
  for (const [deckId, list] of Object.entries(store.cards)) {
    const index = list.findIndex((c) => c.id === cardId);
    if (index >= 0) {
      const card = list[index];
      if (card) return { deckId, index, card };
    }
  }
  return null;
}

function niceExportName(title: string, id: string, ext: string): string {
  const clean = Array.from(title)
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join('')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return `${clean || 'book'} (${id.slice(0, 6)}).${ext}`;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.writeHead(status);
  res.end(JSON.stringify(data));
}

function sendNoContent(res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.writeHead(204);
  res.end();
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const rawUrl = req.url ?? '/';
  const url = new URL(rawUrl, 'http://localhost');
  let pathname = url.pathname;

  // Normalize /api/index.ts rewrites
  if (pathname.startsWith('/api/index.ts')) {
    const original = url.searchParams.get('path') || '';
    pathname = original.startsWith('/') ? `/api${original}` : `/api/${original}`;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const uid = (req.headers['x-akshar-user'] as string) || 'default-student';
  const store = loadStore(uid);

  try {
    // 1. Events (SSE)
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('event: ping\ndata: "connected"\n\n');
      res.end();
      return;
    }

    // 2. Settings
    if (pathname === '/api/settings') {
      if (method === 'GET') {
        return sendJson(res, 200, { ...DEFAULT_SETTINGS, ...store.settings });
      }
      if (method === 'PATCH') {
        const raw = await readBody(req);
        const parsed = settingsPatchSchema.safeParse(raw);
        const patch = parsed.success ? parsed.data : {};
        store.settings = { ...DEFAULT_SETTINGS, ...store.settings, ...patch };
        persistStore(uid, store);
        return sendJson(res, 200, store.settings);
      }
    }

    // 3. Activity
    if (pathname === '/api/activity') {
      if (method === 'GET') {
        const from = url.searchParams.get('from');
        if (from) {
          const filtered: Record<string, number> = {};
          for (const [day, seconds] of Object.entries(store.activity)) {
            if (day >= from) filtered[day] = seconds;
          }
          return sendJson(res, 200, filtered);
        }
        return sendJson(res, 200, store.activity);
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const parsed = activityInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        store.activity[parsed.data.day] = (store.activity[parsed.data.day] ?? 0) + parsed.data.seconds;
        persistStore(uid, store);
        return sendJson(res, 200, { ok: true });
      }
    }

    // 4. Subjects
    if (pathname === '/api/subjects') {
      if (method === 'GET') {
        return sendJson(res, 200, store.subjects);
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const parsed = subjectInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const now = Date.now();
        const id = newId('sub');
        store.subjects.push({ id, name: parsed.data.name, color: parsed.data.color, createdAt: now, updatedAt: now });
        persistStore(uid, store);
        return sendJson(res, 201, { id });
      }
    }
    const subMatch = pathname.match(/^\/api\/subjects\/([^/]+)$/);
    if (subMatch) {
      const subId = decodeURIComponent(subMatch[1] ?? '');
      if (method === 'PATCH') {
        const raw = await readBody(req);
        const parsed = subjectInputSchema.partial().safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const sub = store.subjects.find((s) => s.id === subId);
        if (!sub) return sendJson(res, 404, { error: 'not-found' });
        if (parsed.data.name !== undefined) sub.name = parsed.data.name;
        if (parsed.data.color !== undefined) sub.color = parsed.data.color;
        sub.updatedAt = Date.now();
        persistStore(uid, store);
        return sendNoContent(res);
      }
      if (method === 'DELETE') {
        store.subjects = store.subjects.filter((s) => s.id !== subId);
        for (const nb of store.notebooks) if (nb.subjectId === subId) nb.subjectId = null;
        for (const d of store.decks) if (d.subjectId === subId) d.subjectId = null;
        persistStore(uid, store);
        return sendNoContent(res);
      }
    }

    // 5. Notebooks
    if (pathname === '/api/notebooks') {
      if (method === 'GET') {
        return sendJson(res, 200, [...store.notebooks].sort((a, b) => b.updatedAt - a.updatedAt));
      }
    }
    const nbIdMatch = pathname.match(/^\/api\/notebooks\/([^/]+)$/);
    if (nbIdMatch) {
      const nbId = decodeURIComponent(nbIdMatch[1] ?? '');
      if (method === 'GET') {
        const nb = store.notebooks.find((n) => n.id === nbId);
        if (!nb) {
          return sendJson(res, 200, {
            id: nbId,
            title: 'Notebook',
            subjectId: null,
            mode: 'paged',
            paper: 'dots',
            background: 'white',
            pageCount: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        return sendJson(res, 200, nb);
      }
      if (method === 'PUT') {
        const raw = await readBody(req);
        const parsed = notebookCreateSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const now = Date.now();
        let nb = store.notebooks.find((n) => n.id === nbId);
        if (!nb) {
          nb = {
            id: nbId,
            title: parsed.data.title,
            subjectId: parsed.data.subjectId,
            mode: 'paged',
            paper: 'dots',
            background: 'white',
            pageCount: 1,
            createdAt: now,
            updatedAt: now,
          };
          store.notebooks.unshift(nb);
          store.pages[nbId] = [{ id: 'p0', notebookId: nbId, index: 0, elements: [], updatedAt: now }];
        } else {
          nb.title = parsed.data.title;
          nb.subjectId = parsed.data.subjectId;
          nb.updatedAt = now;
        }
        persistStore(uid, store);
        return sendJson(res, 201, { id: nbId });
      }
      if (method === 'PATCH') {
        const raw = await readBody(req);
        const parsed = notebookPatchSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const nb = store.notebooks.find((n) => n.id === nbId);
        if (nb) {
          Object.assign(nb, parsed.data, { updatedAt: Date.now() });
          persistStore(uid, store);
        }
        return sendNoContent(res);
      }
      if (method === 'DELETE') {
        store.notebooks = store.notebooks.filter((n) => n.id !== nbId);
        Reflect.deleteProperty(store.pages, nbId);
        Reflect.deleteProperty(store.notes, nbId);
        if (store.images) {
          for (const img of store.images.filter((i) => i.notebookId === nbId)) {
            removeBinaryFile(uid, 'images', img.name);
          }
          store.images = store.images.filter((i) => i.notebookId !== nbId);
        }
        for (const b of store.books) if (b.notebookId === nbId) b.notebookId = null;
        persistStore(uid, store);
        return sendNoContent(res);
      }
    }

    // 6. Pages & Mode Replace
    const pagesMatch = pathname.match(/^\/api\/notebooks\/([^/]+)\/pages$/);
    if (pagesMatch) {
      const nbId = decodeURIComponent(pagesMatch[1] ?? '');
      if (method === 'GET') {
        const list = (store.pages[nbId] ?? [{ id: 'p0', notebookId: nbId, index: 0, elements: [], updatedAt: 0 }])
          .slice()
          .sort((a, b) => a.index - b.index);
        const first = url.searchParams.get('first') === '1';
        return sendJson(res, 200, first ? list.slice(0, 1) : list);
      }
    }
    const replaceMatch = pathname.match(/^\/api\/notebooks\/([^/]+)\/replace$/);
    if (replaceMatch && method === 'POST') {
      const nbId = decodeURIComponent(replaceMatch[1] ?? '');
      const raw = await readBody(req, 8 * 1024 * 1024);
      const parsed = replacePagesSchema.safeParse(raw);
      if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
      if (parsed.data.pages.some((els) => Buffer.byteLength(JSON.stringify(els)) > PAGE_MAX_BYTES)) {
        return sendJson(res, 413, { error: 'page-full' });
      }
      const now = Date.now();
      store.pages[nbId] = parsed.data.pages.map((elements, i) => ({
        id: i === 0 ? 'p0' : newId('pg'),
        notebookId: nbId,
        index: i,
        elements,
        updatedAt: now,
      }));
      const nb = store.notebooks.find((n) => n.id === nbId);
      if (nb) {
        nb.mode = parsed.data.mode;
        nb.pageCount = parsed.data.pages.length;
        nb.updatedAt = now;
      }
      persistStore(uid, store);
      return sendNoContent(res);
    }
    const pageIdMatch = pathname.match(/^\/api\/notebooks\/([^/]+)\/pages\/([^/]+)$/);
    if (pageIdMatch) {
      const nbId = decodeURIComponent(pageIdMatch[1] ?? '');
      const pageId = decodeURIComponent(pageIdMatch[2] ?? '');
      if (method === 'PUT') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        const parsed = pageInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        if (Buffer.byteLength(JSON.stringify(parsed.data.elements)) > PAGE_MAX_BYTES) {
          return sendJson(res, 413, { error: 'page-full' });
        }
        const now = Date.now();
        if (!store.pages[nbId]) store.pages[nbId] = [];
        const existing = store.pages[nbId].find((p) => p.id === pageId);
        if (existing) {
          existing.index = parsed.data.index;
          existing.elements = parsed.data.elements;
          existing.updatedAt = now;
        } else {
          store.pages[nbId].push({
            id: pageId,
            notebookId: nbId,
            index: parsed.data.index,
            elements: parsed.data.elements,
            updatedAt: now,
          });
        }
        store.pages[nbId].sort((a, b) => a.index - b.index);
        const nb = store.notebooks.find((n) => n.id === nbId);
        if (nb) {
          nb.pageCount = store.pages[nbId].length;
          nb.updatedAt = now;
        }
        persistStore(uid, store);
        return sendJson(res, 200, { id: pageId, updatedAt: now });
      }
    }

    // 7. Notes & Note Images
    const noteMatch = pathname.match(/^\/api\/notebooks\/([^/]+)\/note$/);
    if (noteMatch) {
      const nbId = decodeURIComponent(noteMatch[1] ?? '');
      if (method === 'GET') {
        return sendJson(res, 200, readStoredNote(store.notes[nbId]));
      }
      if (method === 'PUT') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        const parsed = z.object({ content: z.record(z.string(), z.unknown()) }).strict().safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const cleaned = cleanContent(parsed.data.content) as unknown as Record<string, unknown>;
        if (Buffer.byteLength(JSON.stringify(cleaned)) > PAGE_MAX_BYTES) {
          return sendJson(res, 413, { error: 'note-too-large' });
        }
        const now = Date.now();
        store.notes[nbId] = { content: cleaned, updatedAt: now };
        const nb = store.notebooks.find((n) => n.id === nbId);
        if (nb) nb.updatedAt = now;
        persistStore(uid, store);
        return sendJson(res, 200, { updatedAt: now });
      }
    }
    const noteImageMatch = pathname.match(/^\/api\/notebooks\/([^/]+)\/images$/);
    if (noteImageMatch && method === 'POST') {
      const nbId = decodeURIComponent(noteImageMatch[1] ?? '');
      const rawName = headerStr(req, 'x-file-name');
      if (!rawName) return sendJson(res, 400, { error: 'file-name-required' });
      const ext = rawName.toLowerCase().split('.').pop() ?? '';
      const remaining = USER_FILES_MAX_BYTES - usedFileBytes(store);
      if (remaining <= 0) return sendJson(res, 413, { error: 'quota' });
      const data = await readRawBody(req, Math.min(NOTE_IMAGE_MAX_BYTES, remaining));
      const kind = sniffImage(data.subarray(0, 32));
      if (!kind || ![IMAGE_EXT[kind], kind].includes(ext) || data.length === 0) {
        return sendJson(res, 415, { error: 'type' });
      }
      const name = `${randomBytes(16).toString('hex')}.${IMAGE_EXT[kind]}`;
      saveBinaryFile(uid, 'images', name, data);
      store.images = store.images ?? [];
      store.images.push({ name, notebookId: nbId, size: data.length, createdAt: Date.now() });
      persistStore(uid, store);
      return sendJson(res, 201, { url: `/api/files/images/${name}` });
    }
    const imageFileMatch = pathname.match(/^\/api\/files\/images\/([0-9a-f]{32}\.(png|jpg|gif|webp))$/);
    if (imageFileMatch && method === 'GET') {
      const name = imageFileMatch[1] ?? '';
      const ext = imageFileMatch[2] ?? 'png';
      const kind = (ext === 'jpg' ? 'jpeg' : ext) as 'png' | 'jpeg' | 'gif' | 'webp';
      const owned = (store.images ?? []).some((i) => i.name === name);
      const data = owned ? readBinaryFile(uid, 'images', name) : null;
      if (!data) return sendJson(res, 404, { error: 'not-found' });
      res.writeHead(200, {
        'Content-Type': IMAGE_MIME[kind],
        'Content-Length': String(data.length),
        'Cache-Control': 'private, max-age=86400',
      });
      res.end(data);
      return;
    }

    // 8. Decks & Cards
    if (pathname === '/api/decks') {
      if (method === 'GET') {
        const before = Number(url.searchParams.get('before') ?? Date.now()) || Date.now();
        const decksWithCounts = store.decks.map((d) => {
          const cards = store.cards[d.id] ?? [];
          return {
            id: d.id,
            title: d.title,
            subjectId: d.subjectId,
            total: cards.length,
            due: cards.filter((c) => c.due <= before).length,
            learned: cards.filter((c) => c.box >= 4).length,
          };
        });
        return sendJson(res, 200, decksWithCounts);
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const parsed = deckInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const id = newId('deck');
        const now = Date.now();
        store.decks.push({
          id,
          title: parsed.data.title,
          subjectId: parsed.data.subjectId,
          createdAt: now,
          updatedAt: now,
        });
        store.cards[id] = [];
        persistStore(uid, store);
        return sendJson(res, 201, { id });
      }
    }
    const deckIdMatch = pathname.match(/^\/api\/decks\/([^/]+)$/);
    if (deckIdMatch) {
      const deckId = decodeURIComponent(deckIdMatch[1] ?? '');
      const deck = store.decks.find((d) => d.id === deckId);
      if (method === 'PATCH') {
        if (!deck) return sendJson(res, 404, { error: 'not-found' });
        const raw = await readBody(req);
        const parsed = deckInputSchema.partial().safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        if (parsed.data.title !== undefined) deck.title = parsed.data.title;
        if (parsed.data.subjectId !== undefined) deck.subjectId = parsed.data.subjectId;
        deck.updatedAt = Date.now();
        persistStore(uid, store);
        return sendNoContent(res);
      }
      if (method === 'DELETE') {
        store.decks = store.decks.filter((d) => d.id !== deckId);
        Reflect.deleteProperty(store.cards, deckId);
        persistStore(uid, store);
        return sendNoContent(res);
      }
    }
    const deckCardsMatch = pathname.match(/^\/api\/decks\/([^/]+)\/cards$/);
    if (deckCardsMatch) {
      const deckId = decodeURIComponent(deckCardsMatch[1] ?? '');
      const deck = store.decks.find((d) => d.id === deckId);
      if (!deck) return sendJson(res, 404, { error: 'not-found' });
      if (method === 'GET') {
        return sendJson(res, 200, store.cards[deckId] ?? []);
      }
      if (method === 'POST') {
        const raw = await readBody(req, 16 * 1024);
        const parsed = cardInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const totalCards = Object.values(store.cards).reduce((sum, list) => sum + list.length, 0);
        if (totalCards >= 20_000) return sendJson(res, 409, { error: 'limit' });
        const id = newId('c');
        const now = Date.now();
        const newCard: Card = {
          id,
          deckId,
          front: parsed.data.front,
          back: parsed.data.back,
          box: 1,
          due: now,
          reviews: 0,
          lapses: 0,
          lastReviewed: null,
          createdAt: now,
          updatedAt: now,
        };
        if (!store.cards[deckId]) store.cards[deckId] = [];
        store.cards[deckId].push(newCard);
        persistStore(uid, store);
        return sendJson(res, 201, { id });
      }
    }
    // 9. Due Cards & Stats (must run before /api/cards/:id)
    if (pathname === '/api/cards/due-count') {
      const before = Number(url.searchParams.get('before') ?? Date.now()) || Date.now();
      let count = 0;
      for (const deckCards of Object.values(store.cards)) {
        count += deckCards.filter((c) => c.due <= before).length;
      }
      return sendJson(res, 200, { count });
    }
    if (pathname === '/api/cards/due') {
      const before = Number(url.searchParams.get('before') ?? Date.now()) || Date.now();
      const deckFilter = url.searchParams.get('deck');
      const lists = deckFilter ? [store.cards[deckFilter] ?? []] : Object.values(store.cards);
      const dueCards = lists
        .flat()
        .filter((c) => c.due <= before)
        .sort((a, b) => a.due - b.due)
        .slice(0, 500);
      return sendJson(res, 200, dueCards);
    }
    if (pathname === '/api/flashcards/stats') {
      const before = Number(url.searchParams.get('before') ?? Date.now()) || Date.now();
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isFinite(since)) return sendJson(res, 400, { error: 'invalid' });
      let total = 0;
      let dueToday = 0;
      let reviewedToday = 0;
      const boxes = [0, 0, 0, 0, 0];
      for (const deckCards of Object.values(store.cards)) {
        for (const c of deckCards) {
          total++;
          if (c.due <= before) dueToday++;
          if (typeof c.lastReviewed === 'number' && c.lastReviewed >= since) reviewedToday++;
          const b = Math.max(1, Math.min(5, c.box)) - 1;
          boxes[b] = (boxes[b] ?? 0) + 1;
        }
      }
      return sendJson(res, 200, { total, dueToday, reviewedToday, boxes });
    }

    const cardIdMatch = pathname.match(/^\/api\/cards\/([^/]+)$/);
    if (cardIdMatch) {
      const cardId = decodeURIComponent(cardIdMatch[1] ?? '');
      const hit = findCard(store, cardId);
      if (!hit) return sendJson(res, 404, { error: 'not-found' });
      if (method === 'PATCH') {
        const raw = await readBody(req, 16 * 1024);
        const parsed = cardPatchSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        if (parsed.data.front !== undefined) hit.card.front = parsed.data.front;
        if (parsed.data.back !== undefined) hit.card.back = parsed.data.back;
        if (parsed.data.deckId !== undefined && parsed.data.deckId !== hit.deckId) {
          const targetDeck = store.decks.find((d) => d.id === parsed.data.deckId);
          if (!targetDeck) return sendJson(res, 404, { error: 'not-found' });
          store.cards[hit.deckId]?.splice(hit.index, 1);
          hit.card.deckId = parsed.data.deckId;
          if (!store.cards[parsed.data.deckId]) store.cards[parsed.data.deckId] = [];
          store.cards[parsed.data.deckId]?.push(hit.card);
        }
        hit.card.updatedAt = Date.now();
        persistStore(uid, store);
        return sendNoContent(res);
      }
      if (method === 'DELETE') {
        store.cards[hit.deckId]?.splice(hit.index, 1);
        persistStore(uid, store);
        return sendNoContent(res);
      }
    }
    const reviewMatch = pathname.match(/^\/api\/cards\/([^/]+)\/review$/);
    if (reviewMatch && method === 'POST') {
      const cardId = decodeURIComponent(reviewMatch[1] ?? '');
      const hit = findCard(store, cardId);
      if (!hit) return sendJson(res, 404, { error: 'not-found' });
      const raw = await readBody(req);
      const parsed = reviewInputSchema.safeParse(raw);
      if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
      const now = Date.now();
      const next = nextSchedule(hit.card.box, parsed.data.result, now);
      hit.card.box = next.box;
      hit.card.due = next.due;
      hit.card.reviews = (hit.card.reviews ?? 0) + 1;
      if (parsed.data.result === 'again') hit.card.lapses = (hit.card.lapses ?? 0) + 1;
      hit.card.lastReviewed = now;
      hit.card.updatedAt = now;
      persistStore(uid, store);
      return sendJson(res, 200, next);
    }

    // 10. Books & Highlights
    if (pathname === '/api/books') {
      if (method === 'GET') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 500) || 500));
        return sendJson(
          res,
          200,
          [...store.books]
            .sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0))
            .slice(0, limit),
        );
      }
      if (method === 'POST') {
        const rawFileName = headerStr(req, 'x-file-name');
        if (!rawFileName) return sendJson(res, 400, { error: 'file-name-required' });
        const remaining = USER_FILES_MAX_BYTES - usedFileBytes(store);
        if (remaining <= 0) return sendJson(res, 413, { error: 'quota' });

        let data: Buffer;
        try {
          data = await readRawBody(req, Math.min(BOOK_MAX_BYTES, remaining));
        } catch (err) {
          if (err instanceof Error && err.message === 'too-large' && remaining < BOOK_MAX_BYTES) {
            return sendJson(res, 413, { error: 'quota' });
          }
          return sendJson(res, 413, { error: 'too-large' });
        }

        const format = sniffBook(data.subarray(0, 64));
        const ext = rawFileName.toLowerCase().split('.').pop() ?? '';
        if (!format || ext !== format || data.length === 0) {
          return sendJson(res, 415, { error: 'type' });
        }

        const id = newId('b');
        const fileName = `${randomBytes(16).toString('hex')}.${format}`;
        saveBinaryFile(uid, 'books', fileName, data);

        const title =
          headerStr(req, 'x-title').slice(0, LIMITS.bookTitle) ||
          rawFileName.replace(/\.[^.]+$/, '').slice(0, LIMITS.bookTitle) ||
          'Untitled';
        const author = headerStr(req, 'x-author').slice(0, 200) || null;
        const pageCount = Math.max(0, Math.min(100_000, Number(headerStr(req, 'x-page-count')) || 0));

        const newBook: Book = {
          id,
          title,
          author,
          format,
          size: data.length,
          file: fileName,
          pageCount,
          progress: 0,
          position: {},
          notebookId: null,
          openedAt: Date.now(),
        };
        store.books.unshift(newBook);
        persistStore(uid, store);
        return sendJson(res, 201, { id });
      }
    }
    const bookIdMatch = pathname.match(/^\/api\/books\/([^/]+)$/);
    if (bookIdMatch) {
      const bookId = decodeURIComponent(bookIdMatch[1] ?? '');
      const book = store.books.find((b) => b.id === bookId);
      if (!book) return sendJson(res, 404, { error: 'not-found' });
      if (method === 'GET') {
        const { file: _file, ...publicBook } = book;
        return sendJson(res, 200, publicBook);
      }
      if (method === 'PATCH') {
        const raw = await readBody(req);
        const parsed = bookPatchSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        if (parsed.data.title !== undefined) book.title = parsed.data.title;
        if (parsed.data.progress !== undefined) book.progress = parsed.data.progress;
        if (parsed.data.position !== undefined) book.position = parsed.data.position;
        if (parsed.data.pageCount !== undefined) book.pageCount = parsed.data.pageCount;
        if (parsed.data.notebookId !== undefined) book.notebookId = parsed.data.notebookId;
        if (parsed.data.opened) book.openedAt = Date.now();
        persistStore(uid, store);
        return sendNoContent(res);
      }
      if (method === 'DELETE') {
        if (book.file) removeBinaryFile(uid, 'books', book.file);
        store.books = store.books.filter((b) => b.id !== bookId);
        if (store.highlights) Reflect.deleteProperty(store.highlights, bookId);
        persistStore(uid, store);
        return sendNoContent(res);
      }
    }
    const bookFileMatch = pathname.match(/^\/api\/books\/([^/]+)\/file$/);
    if (bookFileMatch) {
      const bookId = decodeURIComponent(bookFileMatch[1] ?? '');
      const book = store.books.find((b) => b.id === bookId);
      if (!book) return sendJson(res, 404, { error: 'not-found' });
      const data = book.file ? readBinaryFile(uid, 'books', book.file) : null;
      if (!data) return sendJson(res, 404, { error: 'not-found' });
      res.writeHead(200, {
        'Content-Type': BOOK_MIME[book.format],
        'Content-Length': String(data.length),
        'Content-Disposition': 'attachment',
      });
      res.end(data);
      return;
    }
    const highlightsMatch = pathname.match(/^\/api\/books\/([^/]+)\/highlights$/);
    if (highlightsMatch) {
      const bookId = decodeURIComponent(highlightsMatch[1] ?? '');
      const book = store.books.find((b) => b.id === bookId);
      if (!book) return sendJson(res, 404, { error: 'not-found' });
      if (method === 'GET') {
        return sendJson(res, 200, store.highlights?.[bookId] ?? []);
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const parsed = highlightInputSchema.safeParse(raw);
        if (!parsed.success) return sendJson(res, 400, { error: 'invalid' });
        const hid = newId('hl');
        store.highlights = store.highlights ?? {};
        const list = (store.highlights[bookId] = store.highlights[bookId] ?? []);
        list.push({ id: hid, ...parsed.data, createdAt: Date.now() });
        persistStore(uid, store);
        return sendJson(res, 201, { id: hid });
      }
    }
    const highlightDeleteMatch = pathname.match(/^\/api\/books\/([^/]+)\/highlights\/([^/]+)$/);
    if (highlightDeleteMatch && method === 'DELETE') {
      const bookId = decodeURIComponent(highlightDeleteMatch[1] ?? '');
      const hid = decodeURIComponent(highlightDeleteMatch[2] ?? '');
      if (store.highlights?.[bookId]) {
        store.highlights[bookId] = store.highlights[bookId].filter((h) => h.id !== hid);
        persistStore(uid, store);
      }
      return sendNoContent(res);
    }

    // 11. Storage, Search & Export
    if (pathname === '/api/account/storage') {
      const booksBytes = store.books.reduce((acc, b) => acc + (b.size || 0), 0);
      const imagesList = store.images ?? [];
      const imagesBytes = imagesList.reduce((acc, i) => acc + (i.size || 0), 0);
      return sendJson(res, 200, {
        used: booksBytes + imagesBytes,
        limit: USER_FILES_MAX_BYTES,
        books: { count: store.books.length, bytes: booksBytes },
        images: { count: imagesList.length, bytes: imagesBytes },
      });
    }

    if (pathname === '/api/search-index') {
      return sendJson(res, 200, {
        subjects: store.subjects.map((s) => ({ id: s.id, name: s.name })),
        notebooks: store.notebooks.map((n) => ({ id: n.id, title: n.title, subjectId: n.subjectId })),
        books: store.books.map((b) => ({ id: b.id, title: b.title, author: b.author })),
        decks: store.decks.map((d) => ({ id: d.id, title: d.title })),
      });
    }

    if (pathname === '/api/export' && method === 'GET') {
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="akshar-export-${day}.zip"`,
        'Cache-Control': 'no-store',
      });
      const zip = new ZipWriter((chunk) => {
        res.write(chunk);
      });
      const enc = new TextEncoder();
      const exportPayload = {
        format: 'akshar-export',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: store.settings,
        subjects: store.subjects,
        notebooks: store.notebooks.map((n) => ({
          ...n,
          pages: store.pages[n.id] ?? [],
          notes: readStoredNote(store.notes[n.id]).content,
        })),
        books: store.books.map(({ file: _file, ...b }) => ({
          ...b,
          file: `files/books/${niceExportName(b.title, b.id, b.format)}`,
          highlights: store.highlights?.[b.id] ?? [],
        })),
        decks: store.decks.map((d) => ({ ...d, cards: store.cards[d.id] ?? [] })),
        activity: store.activity,
      };
      await zip.add('data.json', enc.encode(JSON.stringify(exportPayload, null, 2)), true);
      await zip.add(
        'README.txt',
        enc.encode('AKSHAR Smart Study Space — full account export.\nIncludes data.json and uploaded files.\n'),
        true,
      );
      for (const b of store.books) {
        if (!b.file) continue;
        const buf = readBinaryFile(uid, 'books', b.file);
        if (buf) await zip.add(`files/books/${niceExportName(b.title, b.id, b.format)}`, buf);
      }
      for (const img of store.images ?? []) {
        const buf = readBinaryFile(uid, 'images', img.name);
        if (buf) await zip.add(`files/images/${img.name}`, buf);
      }
      await zip.finish();
      res.end();
      return;
    }

    // 12. AI status & run
    if (pathname === '/api/ai/status') {
      if (method !== 'GET') {
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }
      const today = new Date().toISOString().slice(0, 10);
      const usedToday = store.aiUsage?.[today] ?? 0;
      const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
      return sendJson(res, 200, {
        enabled: Boolean(key),
        limit: AI_DAILY_LIMIT,
        used: usedToday,
      });
    }

    if (pathname === '/api/ai/run') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      // Check CSRF
      if (req.headers['x-akshar'] !== '1') {
        return sendJson(res, 403, { error: 'csrf' });
      }

      // Check authentication (requires X-Akshar-User or cookie)
      if (!req.headers['x-akshar-user'] && !req.headers.cookie) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }

      const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
      if (!key) {
        return sendJson(res, 503, { error: 'ai-disabled' });
      }

      // Burst rate limiter: max 5 requests per 60 seconds
      if (!aiBurstLimiter.take(uid)) {
        return sendJson(res, 429, { error: 'rate-limited' });
      }

      // Daily quota: max 20 requests per day
      const today = new Date().toISOString().slice(0, 10);
      store.aiUsage = store.aiUsage ?? {};
      const usedToday = store.aiUsage[today] ?? 0;
      if (usedToday >= AI_DAILY_LIMIT) {
        return sendJson(res, 429, { error: 'quota' });
      }

      // Validate request body
      const rawBody = await readBody(req, 2_200_000);
      const parsedBody = aiRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        return sendJson(res, 400, { error: 'invalid' });
      }
      const body = parsedBody.data;

      // Reserve quota
      store.aiUsage[today] = usedToday + 1;
      persistStore(uid, store);

      const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash';
      const provider = new GeminiProvider(key, model);
      const signal = AbortSignal.any([
        AbortSignal.timeout(25_000),
        abortOnClose(req),
      ]);

      const started = Date.now();
      let status = 'ok';
      let detail: string | undefined;
      let tokens: { in?: number; out?: number } = {};

      try {
        const out = await provider.generate({
          system: SYSTEM,
          prompt: buildPrompt(body),
          imagePng: body.image?.slice('data:image/png;base64,'.length),
          json: body.action === 'flashcards',
          maxOutputTokens: body.action === 'flashcards' ? 1500 : 1024,
          signal,
        });

        tokens = { in: out.inputTokens, out: out.outputTokens };

        if (body.action === 'flashcards') {
          const cards = parseCards(out.text);
          if (cards.length === 0) {
            throw new AiProviderError('provider');
          }
          return sendJson(res, 200, { text: '', cards });
        }
        return sendJson(res, 200, { text: cleanOutput(out.text) });
      } catch (error) {
        // Refund quota on failure
        store.aiUsage[today] = Math.max(0, (store.aiUsage[today] ?? 1) - 1);
        persistStore(uid, store);

        status = error instanceof AiProviderError ? error.code : 'error';
        if (error instanceof AiProviderError) detail = error.detail;

        if (error instanceof AiProviderError) {
          const statusCode = error.code === 'timeout' ? 504 : error.code === 'blocked' ? 422 : 502;
          return sendJson(res, statusCode, { error: `ai-${error.code}` });
        }
        return sendJson(res, 500, { error: 'server' });
      } finally {
        // Metadata only: never the prompt, answer, or key
        const hashed = createHash('sha256').update(uid).digest('hex').slice(0, 12);
        console.log(
          JSON.stringify({
            event: 'ai',
            user: hashed,
            action: body.action,
            status,
            detail,
            ms: Date.now() - started,
            tokensIn: tokens.in,
            tokensOut: tokens.out,
          }),
        );
      }
    }

    // Default fallback: 200 OK with empty object to prevent breaking UI
    return sendJson(res, 200, {});
  } catch (error) {
    if (error instanceof Error && (error.message === 'payload-too-large' || error.message === 'too-large')) {
      return sendJson(res, 413, { error: 'too-large' });
    }
    console.error('API Error:', error);
    return sendJson(res, 500, { error: 'server' });
  }
}
