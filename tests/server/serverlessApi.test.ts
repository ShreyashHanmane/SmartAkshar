import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import handler from '../../api/index.ts';
import { deckSchema, statsSchema } from '../../src/shared/schemas.ts';
import { unzip } from '../../src/shared/zip.ts';

let server: http.Server;
let base: string;
let tmpDir: string;
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

beforeAll(async () => {
  tmpDir = resolve('.tmp-test', `sv-api-${randomBytes(4).toString('hex')}`);
  mkdirSync(tmpDir, { recursive: true });
  process.env.AKSHAR_SERVERLESS_STORE = join(tmpDir, 'store.json');
  process.env.AKSHAR_SERVERLESS_FILES = join(tmpDir, 'files');
  server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.AKSHAR_SERVERLESS_STORE;
  delete process.env.AKSHAR_SERVERLESS_FILES;
  rmSync(tmpDir, { recursive: true, force: true });
});

const uid = `svtest-${Date.now()}`;
const apiFetch = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: {
      'X-Akshar': '1',
      'X-Akshar-User': uid,
      ...(init.headers ?? {}),
    },
  });

const jsonReq = (method: string, path: string, body?: unknown) =>
  apiFetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : null,
  });

describe('Serverless API (api/index.ts) full routes', () => {
  it('returns decks matching deckSchema and supports deck/card CRUD, review, and stats', async () => {
    const res = await jsonReq('GET', `/api/decks?before=${Date.now() + 86_400_000}`);
    expect(res.status).toBe(200);
    const decks = (await res.json()) as unknown[];
    expect(decks.length).toBeGreaterThan(0);
    for (const d of decks) {
      expect(deckSchema.safeParse(d).success).toBe(true);
    }

    const createdDeck = (await (
      await jsonReq('POST', '/api/decks', { title: 'Biology', subjectId: 'sub-phys' })
    ).json()) as { id: string };
    expect(createdDeck.id).toBeTruthy();

    expect((await jsonReq('PATCH', `/api/decks/${createdDeck.id}`, { title: 'Genetics' })).status).toBe(204);

    const c1 = (await (
      await jsonReq('POST', `/api/decks/${createdDeck.id}/cards`, { front: 'DNA?', back: 'Genetic code' })
    ).json()) as { id: string };
    const c2 = (await (
      await jsonReq('POST', `/api/decks/${createdDeck.id}/cards`, { front: 'RNA?', back: 'Messenger' })
    ).json()) as { id: string };

    expect((await jsonReq('PATCH', `/api/cards/${c1.id}`, { front: 'What is DNA?' })).status).toBe(204);

    const dueCountRes = await jsonReq('GET', `/api/cards/due-count?before=${Date.now() + 1000}`);
    expect(dueCountRes.status).toBe(200);
    expect(((await dueCountRes.json()) as { count: number }).count).toBeGreaterThanOrEqual(2);

    const dueOneDeck = (await (
      await jsonReq('GET', `/api/cards/due?deck=${createdDeck.id}&before=${Date.now() + 1000}`)
    ).json()) as { id: string; deckId: string }[];
    expect(dueOneDeck.every((c) => c.deckId === createdDeck.id)).toBe(true);
    expect(dueOneDeck).toHaveLength(2);

    const reviewRes = await jsonReq('POST', `/api/cards/${c1.id}/review`, { result: 'know' });
    expect(reviewRes.status).toBe(200);
    const nextSched = (await reviewRes.json()) as { box: number; due: number };
    expect(nextSched.box).toBe(2);

    const statsRes = await jsonReq('GET', `/api/flashcards/stats?before=${Date.now() + 1000}&since=0`);
    expect(statsRes.status).toBe(200);
    const stats = statsSchema.parse(await statsRes.json());
    expect(stats.reviewedToday).toBeGreaterThanOrEqual(1);

    expect((await jsonReq('DELETE', `/api/cards/${c2.id}`)).status).toBe(204);
    expect((await jsonReq('DELETE', `/api/decks/${createdDeck.id}`)).status).toBe(204);
  });

  it('clears subjectId on notebooks and decks when deleting a subject', async () => {
    const sub = (await (await jsonReq('POST', '/api/subjects', { name: 'Geo', color: 'green' })).json()) as {
      id: string;
    };
    const nbId = 'nb-cascade';
    await jsonReq('PUT', `/api/notebooks/${nbId}`, { title: 'Maps', subjectId: sub.id });
    const deck = (await (await jsonReq('POST', '/api/decks', { title: 'Capitals', subjectId: sub.id })).json()) as {
      id: string;
    };

    expect((await jsonReq('DELETE', `/api/subjects/${sub.id}`)).status).toBe(204);

    const nb = (await (await jsonReq('GET', `/api/notebooks/${nbId}`)).json()) as { subjectId: string | null };
    expect(nb.subjectId).toBeNull();
    const decks = (await (await jsonReq('GET', '/api/decks')).json()) as { id: string; subjectId: string | null }[];
    expect(decks.find((d) => d.id === deck.id)?.subjectId).toBeNull();
  });

  it('supports notebook pages, mode replace, sanitized notes with stable updatedAt, and note images', async () => {
    const nbId = 'nb-notes-test';
    await jsonReq('PUT', `/api/notebooks/${nbId}`, { title: 'Physics Notes', subjectId: null });

    expect(
      (
        await jsonReq('POST', `/api/notebooks/${nbId}/replace`, {
          mode: 'infinite',
          pages: [[{ k: 't', id: 't1', c: '#111111', f: 'sans', s: 24, x: 10, y: 20, bw: 200, v: 'Hello' }]],
        })
      ).status,
    ).toBe(204);

    const pages = (await (await jsonReq('GET', `/api/notebooks/${nbId}/pages`)).json()) as { index: number }[];
    expect(pages).toHaveLength(1);

    const putNote = await jsonReq('PUT', `/api/notebooks/${nbId}/note`, {
      content: {
        type: 'doc',
        content: [
          { type: 'script', content: [{ type: 'text', text: 'bad' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Safe text' }] },
        ],
      },
    });
    expect(putNote.status).toBe(200);
    const { updatedAt } = (await putNote.json()) as { updatedAt: number };

    const getNote1 = (await (await jsonReq('GET', `/api/notebooks/${nbId}/note`)).json()) as {
      content: unknown;
      updatedAt: number;
    };
    const getNote2 = (await (await jsonReq('GET', `/api/notebooks/${nbId}/note`)).json()) as {
      content: unknown;
      updatedAt: number;
    };
    expect(getNote1.updatedAt).toBe(updatedAt);
    expect(getNote2.updatedAt).toBe(updatedAt);
    expect(JSON.stringify(getNote1.content)).not.toContain('"script"');

    const imgUpload = await apiFetch(`/api/notebooks/${nbId}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'pic.png' },
      body: PNG_1PX,
    });
    expect(imgUpload.status).toBe(201);
    const { url } = (await imgUpload.json()) as { url: string };
    expect(url).toMatch(/^\/api\/files\/images\/[0-9a-f]{32}\.png$/);

    const imgFetch = await apiFetch(url);
    expect(imgFetch.status).toBe(200);
    expect(Buffer.from(await imgFetch.arrayBuffer())).toEqual(PNG_1PX);
  });

  it('stores real uploaded PDF bytes, rejects invalid types, manages highlights, and builds export ZIP', async () => {
    const fakeRes = await apiFetch('/api/books', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'fake.pdf' },
      body: Buffer.from('not a pdf'),
    });
    expect(fakeRes.status).toBe(415);

    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
    const upload = await apiFetch('/api/books', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/pdf',
        'X-File-Name': 'real.pdf',
        'X-Title': 'Real Physics',
        'X-Page-Count': '3',
      },
      body: pdfBytes,
    });
    expect(upload.status).toBe(201);
    const { id: bookId } = (await upload.json()) as { id: string };

    const downloaded = await apiFetch(`/api/books/${bookId}/file`);
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(pdfBytes);

    const hl = await jsonReq('POST', `/api/books/${bookId}/highlights`, {
      section: 0,
      exact: 'Catalog',
      prefix: 'Type /',
      suffix: ' >>',
    });
    expect(hl.status).toBe(201);
    const { id: hid } = (await hl.json()) as { id: string };

    const list = (await (await jsonReq('GET', `/api/books/${bookId}/highlights`)).json()) as { id: string }[];
    expect(list.some((h) => h.id === hid)).toBe(true);

    const zipRes = await apiFetch('/api/export');
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    const entries = await unzip(new Uint8Array(await zipRes.arrayBuffer()));
    expect(entries.has('data.json')).toBe(true);
    expect(entries.has('README.txt')).toBe(true);
    expect([...entries.keys()].some((k) => k.startsWith('files/books/Real Physics'))).toBe(true);

    expect((await jsonReq('DELETE', `/api/books/${bookId}/highlights/${hid}`)).status).toBe(204);
    expect((await jsonReq('DELETE', `/api/books/${bookId}`)).status).toBe(204);
  });
});
