import type { HistoryStorage } from "./types";

type Callback<T> = (error: unknown, value: T) => void;

export interface CloudStorage {
  getItem(key: string, callback: Callback<string | null>): void;
  getItems(keys: string[], callback: Callback<Record<string, string>>): void;
  setItem(key: string, value: string, callback: Callback<boolean>): void;
  removeItems(keys: string[], callback: Callback<boolean>): void;
}

const KEY = "qrqr_scan_history";
const MAX_LENGTH = 4096;
const MAX_KEYS = 1024;
const timeout = new Error("Telegram не ответил");

function request<T>(send: (callback: Callback<T>) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(timeout), 5000);
    try {
      send((error, value) => {
        clearTimeout(timer);
        if (error || value === false)
          reject(error ?? new Error("Telegram отклонил запись"));
        else resolve(value);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

function partKeys(id: string, count: number) {
  return Array.from({ length: count }, (_, i) => `${KEY}_${id}_${i}`);
}

function split(value: string) {
  const parts: string[] = [];
  for (let start = 0; start < value.length;) {
    let end = start + MAX_LENGTH;
    // Оставляем обе части суррогатной пары в одной строке.
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    parts.push(value.slice(start, end));
    start = end;
  }
  return parts;
}

export function createCloudHistory(cloud: CloudStorage): HistoryStorage {
  let currentKeys: string[] = [];

  const put = (key: string, value: string) =>
    request<boolean>((done) => cloud.setItem(key, value, done));

  function discard(keys: string[]) {
    if (keys.length)
      void request<boolean>((done) => cloud.removeItems(keys, done)).catch(
        () => undefined,
      );
  }

  return {
    async read() {
      const value = await request<string | null>((done) =>
        cloud.getItem(KEY, done),
      );
      if (!value || value.startsWith("[")) {
        currentKeys = [];
        return value || null;
      }

      const { id, count } = JSON.parse(value);
      if (
        typeof id !== "string" ||
        !/^[a-zA-Z0-9-]{1,36}$/.test(id) ||
        !Number.isInteger(count) ||
        count < 2 ||
        count >= MAX_KEYS
      )
        throw new Error("Telegram вернул неверный список частей");
      const keys = partKeys(id, count);
      const parts = await request<Record<string, string>>((done) =>
        cloud.getItems(keys, done),
      );
      if (keys.some((key) => !parts[key]))
        throw new Error("Telegram вернул не все части");
      currentKeys = keys;
      return keys.map((key) => parts[key]).join("");
    },

    async write(value) {
      let keys: string[] = [];
      let head = value;
      if (value.length > MAX_LENGTH) {
        const parts = split(value);
        if (parts.length + currentKeys.length >= MAX_KEYS)
          throw new Error("История превышает лимит Telegram");
        const id = crypto.randomUUID();
        keys = partKeys(id, parts.length);
        const results = await Promise.allSettled(
          parts.map((part, i) => put(keys[i], part)),
        );
        const failure = results.find((result) => result.status === "rejected");
        if (failure) {
          discard(keys);
          throw failure.reason;
        }
        head = JSON.stringify({ id, count: parts.length });
      }

      // Сначала сохраняем все части. Затем указываем, какую версию читать.
      try {
        await put(KEY, head);
      } catch (error) {
        // Если ответ задержался, Telegram уже мог сохранить новую версию.
        if (error !== timeout) discard(keys);
        throw error;
      }
      discard(currentKeys);
      currentKeys = keys;
    },
  };
}
