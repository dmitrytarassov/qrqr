import { useEffect, useState } from "react";

import { getPlatform, type PlatformAdapter } from "../lib/platform";
import type { HistoryStorage } from "../lib/platform/types";

export interface ScanEntry {
  text: string;
  at: number;
  name?: string;
}

const STORAGE_KEY = "qrqr.scan-history";
const MAX_ENTRIES = 20;

type Change =
  | { type: "add"; text: string; at: number }
  | { type: "rename"; text: string; name: string }
  | { type: "remove"; text: string }
  | { type: "clear" }
  | { type: "import"; entries: ScanEntry[] };

function apply(entries: ScanEntry[], change: Change): ScanEntry[] {
  switch (change.type) {
    case "add": {
      const { text, at } = change;
      const name = entries.find((entry) => entry.text === text)?.name;
      return [
        { text, at, ...(name ? { name } : {}) },
        ...entries.filter((entry) => entry.text !== text),
      ].slice(0, MAX_ENTRIES);
    }
    case "rename":
      return entries.map((entry) =>
        entry.text === change.text
          ? { ...entry, name: change.name || undefined }
          : entry,
      );
    case "remove":
      return entries.filter((entry) => entry.text !== change.text);
    case "clear":
      return [];
    case "import": {
      const byText = new Map(
        [...change.entries, ...entries].map((entry) => [entry.text, entry]),
      );
      return [...byText.values()]
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_ENTRIES);
    }
  }
}

function parseEntries(value: unknown): ScanEntry[] {
  if (!Array.isArray(value)) throw new Error("История имеет неверный формат");
  return value
    .filter(
      (entry): entry is ScanEntry =>
        typeof entry?.text === "string" &&
        typeof entry.at === "number" &&
        (entry.name === undefined || typeof entry.name === "string"),
    )
    .slice(0, MAX_ENTRIES);
}

function readLocal(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function readBrowserHistory() {
  const local = readLocal(STORAGE_KEY);
  return Array.isArray(local) ? parseEntries(local) : [];
}

async function readCloud(cloud: HistoryStorage) {
  const data = await cloud.read();
  return parseEntries(JSON.parse(data ?? "[]"));
}

function isChange(change: Change) {
  switch (change?.type) {
    case "clear":
      return true;
    case "import":
      return (
        Array.isArray(change.entries) &&
        parseEntries(change.entries).length === change.entries.length
      );
    case "add":
      return typeof change.text === "string" && Number.isFinite(change.at);
    case "rename":
      return typeof change.text === "string" && typeof change.name === "string";
    case "remove":
      return typeof change.text === "string";
    default:
      return false;
  }
}

function writeLocal(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

interface HistoryState {
  entries: ScanEntry[];
  canImport: boolean;
}

export function createScanHistory(
  platform: () => Promise<PlatformAdapter>,
  publish: (state: HistoryState) => void,
) {
  let ready: Promise<void> | undefined;
  let storage: HistoryStorage | undefined;
  let cacheKey: string | undefined;
  let entries: ScanEntry[] = [];
  let legacy: ScanEntry[] = [];
  let imported = false;
  let pending: Change[] = [];
  let writes = Promise.resolve(true);

  function notify() {
    publish({ entries, canImport: !imported && legacy.length > 0 });
  }

  function cache() {
    if (cacheKey) return writeLocal(cacheKey, { entries, pending, imported });
  }

  function save(remote?: ScanEntry[]) {
    const cloud = storage;
    const savedLocally = cache();
    if (!cloud)
      return Promise.resolve(savedLocally ?? writeLocal(STORAGE_KEY, entries));

    // Telegram должен подтвердить предыдущую запись до отправки следующей.
    writes = writes.then(async () => {
      if (!pending.length) return true;
      const batch = pending.slice();
      try {
        // Другое устройство могло изменить историю после запуска приложения.
        const latest = remote ?? (await readCloud(cloud));
        const snapshot = batch.reduce(apply, latest);
        await cloud.write(JSON.stringify(snapshot));
        if (pending[0] === batch[0]) {
          pending.splice(0, batch.length);
          entries = pending.reduce(apply, snapshot);
          cache();
          notify();
        }
      } catch {
        if (cacheKey) return Boolean(savedLocally);
        // Без ID сохраняем на устройстве только новые коды пользователя.
        const additions = pending.filter((change) => change.type === "add");
        return (
          additions.length > 0 &&
          writeLocal(STORAGE_KEY, additions.reduce(apply, readBrowserHistory()))
        );
      }
      return true;
    });
    return writes;
  }

  async function load() {
    const adapter = await platform();
    storage = adapter.historyStorage;
    if (!storage) {
      entries = readBrowserHistory();
      notify();
      return;
    }

    if (adapter.userId !== undefined) {
      cacheKey = `${STORAGE_KEY}.telegram.${adapter.userId}`;
      const local = readLocal(cacheKey);
      if (Array.isArray(local?.entries)) {
        entries = parseEntries(local.entries);
        if (Array.isArray(local.pending))
          pending = local.pending.filter(isChange);
        imported = local.imported === true;
      }
    }
    if (!imported) legacy = readBrowserHistory();

    try {
      const remote = await readCloud(storage);
      entries = pending.reduce(apply, remote);
      if (pending.length) void save(remote);
      else cache();
    } catch {
      // Не заменяем облачную историю, если Telegram не вернул её.
      storage = undefined;
      if (!cacheKey) {
        entries = legacy;
        legacy = [];
      }
    }
    notify();
  }

  function start() {
    return (ready ??= load());
  }

  async function update(change: Change) {
    await start();
    entries = apply(entries, change);
    if (change.type === "import") imported = true;
    if (cacheKey || storage) {
      if (change.type === "clear") pending = [];
      pending.push(change);
    }
    notify();
    return save();
  }

  return {
    start,
    add: (text: string) => update({ type: "add", text, at: Date.now() }),
    rename: (text: string, name: string) =>
      update({ type: "rename", text, name: name.trim() }),
    remove: (text: string) => update({ type: "remove", text }),
    clear: () => update({ type: "clear" }),
    importLocal: () => update({ type: "import", entries: legacy }),
  };
}

export function useScanHistory() {
  const [state, setState] = useState<HistoryState | null>(null);
  const [history] = useState(() => createScanHistory(getPlatform, setState));
  useEffect(() => {
    void history.start();
  }, [history]);
  return {
    ...history,
    entries: state?.entries ?? [],
    loading: !state,
    importLocal: state?.canImport ? history.importLocal : undefined,
  };
}
