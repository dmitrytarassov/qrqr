import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTelegramAdapter } from "../src/lib/platform/telegram";
import {
  createCloudHistory,
  type CloudStorage,
} from "../src/lib/platform/telegram-history";
import type {
  HistoryStorage,
  PlatformAdapter,
} from "../src/lib/platform/types";
import { createScanHistory, type ScanEntry } from "../src/state/scan-history";

const local = new Map<string, string>();
const legacyKey = "qrqr.scan-history";
const original = { text: "код", at: 1, name: "дом" };

beforeEach(() => {
  local.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "window");
});

function mockTelegram() {
  const values = new Map<string, string>();
  const cloud: CloudStorage = {
    getItem: (key, done) => done(null, values.get(key) ?? ""),
    getItems: (keys, done) =>
      done(
        null,
        Object.fromEntries(keys.map((key) => [key, values.get(key) ?? ""])),
      ),
    setItem(key, value, done) {
      expect(key).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
      expect(value.length).toBeLessThanOrEqual(4096);
      encodeURIComponent(value);
      values.set(key, value);
      done(null, true);
    },
    removeItems(keys, done) {
      keys.forEach((key) => values.delete(key));
      done(null, true);
    },
  };
  return { cloud, values, storage: createCloudHistory(cloud) };
}

function session(storage?: HistoryStorage, userId = 42) {
  let state = { entries: [] as ScanEntry[], canImport: false };
  const platform: PlatformAdapter = {
    name: storage ? "telegram" : "web",
    userId: storage ? userId : undefined,
    historyStorage: storage,
    share: async () => {},
  };
  return {
    ...createScanHistory(
      async () => platform,
      (next) => {
        state = next;
      },
    ),
    state: () => state,
  };
}

test("Telegram exposes cloud history from Bot API 6.9", async () => {
  const { cloud } = mockTelegram();
  const app = {
    ready() {},
    expand() {},
    initDataUnsafe: { user: { id: 42 } },
    CloudStorage: cloud,
    isVersionAtLeast: (version: string) => Number(version) <= 6.8,
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Telegram: { WebApp: app } },
  });
  expect((await createTelegramAdapter()).historyStorage).toBeUndefined();
  app.isVersionAtLeast = () => true;
  const adapter = await createTelegramAdapter();
  expect(adapter.userId).toBe(42);
  expect(adapter.historyStorage).toBeDefined();
});

test("The web app keeps the original format and the 20 most recent codes", async () => {
  local.set(legacyKey, JSON.stringify([null, {}, original]));
  const history = session();
  await history.add(original.text);
  expect(history.state().entries).toMatchObject([
    { ...original, at: expect.any(Number) },
  ]);
  for (let i = 1; i <= 20; i++) await history.add(String(i));
  const saved = JSON.parse(local.get(legacyKey)!);
  expect(saved).toHaveLength(20);
  expect(saved[0].text).toBe("20");
  expect(saved[19].text).toBe("1");
});

test("The user can copy local codes once without changing browser data", async () => {
  local.set(legacyKey, JSON.stringify([original]));
  const { storage } = mockTelegram();
  const history = session(storage);
  await history.start();
  expect(history.state()).toEqual({ entries: [], canImport: true });
  expect(await storage.read()).toBeNull();
  await history.importLocal();
  expect(await storage.read()).toBe(JSON.stringify([original]));
  await history.clear();
  const next = session(storage);
  await next.start();
  expect(next.state()).toEqual({ entries: [], canImport: false });
  expect(local.get(legacyKey)).toBe(JSON.stringify([original]));
});

test("An early save waits for Telegram and preserves the existing name", async () => {
  const { storage } = mockTelegram();
  const read = Promise.withResolvers<string>();
  let reads = 0;
  const history = session({
    ...storage,
    read: () => {
      reads++;
      return read.promise;
    },
  });
  const loading = history.start();
  expect(history.start()).toBe(loading);
  const saved = history.add(original.text);
  await Promise.resolve();
  expect(reads).toBe(1);
  read.resolve(JSON.stringify([original, { text: "другой", at: 0 }]));
  await saved;
  expect(JSON.parse((await storage.read())!)).toMatchObject([
    { text: original.text, name: original.name },
    { text: "другой" },
  ]);
});

test("Telegram receives edits in order even when a write takes time", async () => {
  const { storage } = mockTelegram();
  const first = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const history = session({
    ...storage,
    async write(data) {
      if (++calls === 1) {
        started.resolve();
        await first.promise;
      }
      await storage.write(data);
    },
  });
  const added = history.add("a");
  await started.promise;
  const renamed = history.rename("a", " имя ");
  const second = history.add("b");
  await Promise.resolve();
  expect(calls).toBe(1);
  first.resolve();
  await Promise.all([added, renamed, second]);
  await history.remove("b");
  expect(JSON.parse((await storage.read())!)).toMatchObject([
    { text: "a", name: "имя" },
  ]);
  await history.clear();
  expect(await storage.read()).toBe("[]");
});

test("Telegram can read a long history after a partial write fails", async () => {
  const { cloud, storage, values } = mockTelegram();
  const text = "a".repeat(4095 - '[{"text":"'.length) + "📷" + "я".repeat(4096);
  const data = JSON.stringify([{ text, at: 1 }]);
  await storage.write(data);
  expect(await createCloudHistory(cloud).read()).toBe(data);
  const put = cloud.setItem;
  cloud.setItem = (key, value, done) =>
    key.endsWith("_1") ? done(null, false) : put(key, value, done);
  await expect(storage.write(data + " ")).rejects.toThrow();
  expect(await createCloudHistory(cloud).read()).toBe(data);
  await storage.write("[]");
  expect([...values.values()]).toEqual(["[]"]);
});

test("A failed read cannot overwrite remote history or expose another account", async () => {
  const { storage, cloud } = mockTelegram();
  await storage.write(JSON.stringify([original]));
  const first = session(storage);
  await first.start();
  const offline = {
    ...storage,
    read: async () => {
      throw new Error("offline");
    },
  };
  const other = session(offline, 43);
  await other.start();
  expect(other.state().entries).toEqual([]);
  const history = session(offline);
  await history.start();
  expect(history.state().entries).toEqual([original]);
  await history.add("новый");
  expect(await storage.read()).toBe(JSON.stringify([original]));
  await storage.write(
    JSON.stringify([{ text: "с телефона", at: 2 }, original]),
  );
  const next = session(createCloudHistory(cloud));
  await next.start();
  expect(next.state().entries.map((entry) => entry.text)).toEqual([
    "новый",
    "с телефона",
    "код",
  ]);
});

test("A local deletion survives a failed write and a new session", async () => {
  const { storage } = mockTelegram();
  await storage.write(JSON.stringify([original]));
  const history = session({
    ...storage,
    write: async () => {
      throw new Error("offline");
    },
  });
  expect(await history.remove(original.text)).toBe(true);
  const next = session(storage);
  await next.start();
  expect(next.state().entries).toEqual([]);
  expect(await storage.read()).toBe("[]");
});

test("Cloud storage works when the browser blocks localStorage", async () => {
  Reflect.deleteProperty(globalThis, "localStorage");
  const { storage } = mockTelegram();
  expect(await session(storage).add("текст")).toBe(true);
  expect(await storage.read()).toContain("текст");
  expect(await session().add("текст")).toBe(false);
});

test("Without a user ID, the app does not cache cloud data or upload local history", async () => {
  const { storage } = mockTelegram();
  await storage.write(JSON.stringify([original]));
  const history = createScanHistory(
    async () => ({
      name: "telegram",
      historyStorage: storage,
      share: async () => {},
    }),
    () => {},
  );
  await history.add("новый");
  expect(local.size).toBe(0);
  expect(await storage.read()).toContain("новый");
});

test("An unresponsive Telegram client cannot block local saves", async () => {
  const { cloud, storage } = mockTelegram();
  cloud.getItem = () => {};
  const history = session(storage);
  expect(await history.add("без связи")).toBe(true);
  expect([...local.values()].join("")).toContain("без связи");
}, 7000);

test("A second device keeps the changes that the first device already saved", async () => {
  const { cloud, storage } = mockTelegram();
  const phone = session(storage);
  const desktop = session(createCloudHistory(cloud));
  await Promise.all([phone.start(), desktop.start()]);
  await phone.add("телефон");
  await desktop.add("компьютер");
  expect(desktop.state().entries.map((entry) => entry.text)).toEqual([
    "компьютер",
    "телефон",
  ]);
  expect(JSON.parse((await storage.read())!)).toEqual(desktop.state().entries);
});

test("Telegram discards new parts when it rejects the final key", async () => {
  const { storage, cloud, values } = mockTelegram();
  await storage.write("[]");
  const primary = [...values.keys()][0];
  const put = cloud.setItem;
  cloud.setItem = (key, value, done) =>
    key === primary ? done(null, false) : put(key, value, done);
  await expect(
    storage.write(JSON.stringify([{ text: "д".repeat(4100), at: 1 }])),
  ).rejects.toThrow();
  expect([...values.values()]).toEqual(["[]"]);
});
