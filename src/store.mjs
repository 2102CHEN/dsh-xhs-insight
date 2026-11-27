/**
 * Local storage for synced notes. One JSON file, atomic writes, no database.
 * Notes are merged by id so a re-sync updates metrics without losing previously
 * captured comments.
 */
import fs from 'node:fs';
import path from 'node:path';

const EMPTY = { version: 1, userId: '', syncedAt: null, notes: [] };

export class Store {
  constructor(file) {
    this.file = file;
  }

  read() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.notes)) return { ...EMPTY };
      return { ...EMPTY, ...data };
    } catch {
      return { ...EMPTY };
    }
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
    return data;
  }

  merge({ userId, notes, syncedAt = new Date().toISOString() }) {
    const current = this.read();
    const map = new Map(current.notes.map(n => [n.id, n]));
    for (const note of notes) {
      const prev = map.get(note.id) || {};
      map.set(note.id, {
        ...prev,
        ...note,
        comments: (note.comments && note.comments.length) ? note.comments : (prev.comments || []),
        firstSeenAt: prev.firstSeenAt || note.capturedAt || syncedAt,
      });
    }
    const merged = [...map.values()].sort((a, b) => String(b.capturedAt || '').localeCompare(String(a.capturedAt || '')));
    return this.write({ ...current, version: 1, userId: userId || current.userId, syncedAt, notes: merged });
  }

  clear() {
    return this.write({ ...EMPTY });
  }
}
