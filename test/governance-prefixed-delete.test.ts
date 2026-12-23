import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerGovernanceFunction } from "../src/functions/governance.js";
import { registerLessonsFunctions, resetLessonIndex } from "../src/functions/lessons.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
  };
}

function mockSdk() {
  const fns = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      fns.set(typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: unknown }) =>
      fns.get(input.function_id)!(input.payload),
  };
}

describe("governance delete of non-memory records", () => {
  it("deletes insights, lessons, actions, crystals and checkpoints by id prefix", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    const records: Array<[string, string]> = [
      ["mem:insights", "ins_v1_abc"],
      ["mem:lessons", "lsn_1"],
      ["mem:actions", "act_1"],
      ["mem:crystals", "crys_1"],
      ["mem:checkpoints", "ckpt_1"],
    ];
    for (const [scope, id] of records) await kv.set(scope, id, { id });

    const result = (await sdk.trigger({
      function_id: "mem::governance-delete",
      payload: { memoryIds: [...records.map(([, id]) => id), "ins_missing"], reason: "cleanup" },
    })) as { deleted: number; notFound: string[] };

    expect(result.deleted).toBe(5);
    expect(result.notFound).toEqual(["ins_missing"]);
    for (const [scope, id] of records) expect(await kv.get(scope, id)).toBeNull();
  });

  it("leaves a record alone when its prefix names another collection", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    await kv.set("mem:lessons", "ins_lookalike", { id: "ins_lookalike" });

    const result = (await sdk.trigger({
      function_id: "mem::governance-delete",
      payload: { memoryIds: ["ins_lookalike"] },
    })) as { deleted: number };

    expect(result.deleted).toBe(0);
    expect(await kv.get("mem:lessons", "ins_lookalike")).not.toBeNull();
  });

  it("stops recalling a lesson it deleted", async () => {
    resetLessonIndex();
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    registerLessonsFunctions(sdk as never, kv as never);
    const saved = (await sdk.trigger({
      function_id: "mem::lesson-save",
      payload: { content: "Rotate the ingress certificate before Friday", confidence: 0.9 },
    })) as { lesson: { id: string } };
    const recall = async () => ((await sdk.trigger({
      function_id: "mem::lesson-recall",
      payload: { query: "ingress certificate" },
    })) as { lessons: Array<{ id: string }> }).lessons.map((l) => l.id);
    expect(await recall()).toEqual([saved.lesson.id]);

    await sdk.trigger({
      function_id: "mem::governance-delete",
      payload: { memoryIds: [saved.lesson.id] },
    });

    expect(await recall()).toEqual([]);
    expect(await kv.get("mem:lessons", saved.lesson.id)).toBeNull();
  });

  it.each([
    ["mem:insights", "ins_1", "insight:ins_1"],
    ["mem:lessons", "lsn_1", "mem:lesson:lsn_1"],
    ["mem:actions", "act_1", "mem:action:act_1"],
    ["mem:checkpoints", "ckpt_1", "mem:checkpoint:ckpt_1"],
  ])("waits for a writer that holds %s/%s", async (scope, id, lock) => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    await kv.set(scope, id, { id });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const writer = withKeyedLock(lock, async () => {
      await held;
      await kv.set(scope, id, { id, updated: true });
    });
    const deletion = sdk.trigger({ function_id: "mem::governance-delete", payload: { memoryIds: [id] } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await Promise.all([writer, deletion]);

    expect(await kv.get(scope, id)).toBeNull();
  });
});
