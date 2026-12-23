import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerGovernanceFunction } from "../src/functions/governance.js";
import { registerLessonsFunctions, resetLessonIndex } from "../src/functions/lessons.js";
import { registerActionsFunction } from "../src/functions/actions.js";
import { registerCheckpointsFunction } from "../src/functions/checkpoints.js";
import { registerCrystallizeFunction } from "../src/functions/crystallize.js";
import { registerSketchesFunction } from "../src/functions/sketches.js";
import { registerReflectFunctions } from "../src/functions/reflect.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      structuredClone((store.get(scope)?.get(key) as T) ?? null),
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, structuredClone(data));
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      structuredClone(Array.from(store.get(scope)?.values() ?? [])) as T[],
  };
}

// A deleted lesson stays as a marked record; every other kind is removed.
async function liveRecord(kv: ReturnType<typeof mockKV>, scope: string, id: string) {
  const record = await kv.get<{ deleted?: boolean }>(scope, id);
  return record?.deleted ? null : record;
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
      ["mem:lessons", "lesson_v1_abc"],
      ["mem:actions", "act_1"],
      ["mem:crystals", "crys_1"],
      ["mem:crystals", "crystal_abc"],
      ["mem:checkpoints", "ckpt_1"],
    ];
    for (const [scope, id] of records) await kv.set(scope, id, { id });

    const result = (await sdk.trigger({
      function_id: "mem::governance-delete",
      payload: { memoryIds: [...records.map(([, id]) => id), "ins_missing", "lsn_missing"], reason: "cleanup" },
    })) as { deleted: number; notFound: string[] };

    expect(result.deleted).toBe(records.length);
    expect(result.notFound).toEqual(["ins_missing", "lsn_missing"]);
    for (const [scope, id] of records) expect(await liveRecord(kv, scope, id)).toBeNull();
  });

  it("stops recalling a lesson it deleted, also after the same source saves it again", async () => {
    resetLessonIndex();
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    registerLessonsFunctions(sdk as never, kv as never);
    const lessonFromSource = { content: "Rotate the ingress certificate before Friday", confidence: 0.9, sourceIds: ["ses_1"] };
    const saved = (await sdk.trigger({
      function_id: "mem::lesson-save",
      payload: lessonFromSource,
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
    await sdk.trigger({ function_id: "mem::lesson-save", payload: lessonFromSource });
    expect(await recall()).toEqual([]);
  });

  it("does not recall a lesson deleted while the recall index was being built", async () => {
    resetLessonIndex();
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    registerLessonsFunctions(sdk as never, kv as never);
    const { lesson } = (await sdk.trigger({
      function_id: "mem::lesson-save",
      payload: { content: "Rotate the ingress certificate before Friday", confidence: 0.9 },
    })) as { lesson: { id: string } };
    resetLessonIndex();
    const list = kv.list;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    kv.list = async <T>(scope: string): Promise<T[]> => {
      const rows = await list<T>(scope);
      if (scope === "mem:lessons") await gate;
      return rows;
    };
    const recall = () => sdk.trigger({
      function_id: "mem::lesson-recall", payload: { query: "ingress certificate" },
    }) as Promise<{ lessons: unknown[] }>;
    const first = recall();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await sdk.trigger({ function_id: "mem::governance-delete", payload: { memoryIds: [lesson.id] } });
    open();
    await first;
    expect((await recall()).lessons).toEqual([]);
  });

  const old = new Date(Date.now() - 21 * 86_400_000).toISOString();
  it.each([
    ["mem::action-update", "mem:actions", "act_1", { actionId: "act_1", status: "done" }, { status: "pending", title: "t" }],
    ["mem::checkpoint-resolve", "mem:checkpoints", "ckpt_1", { checkpointId: "ckpt_1", status: "passed" }, { status: "pending", name: "n", linkedActionIds: [] }],
    ["mem::insight-decay-sweep", "mem:insights", "ins_1", {}, { confidence: 0.8, reinforcements: 1, createdAt: old, updatedAt: old, decayRate: 0.05 }],
    ["mem::lesson-strengthen", "mem:lessons", "lsn_1", { lessonId: "lsn_1" }, { content: "c", context: "", confidence: 0.5, reinforcements: 1, tags: [], sourceIds: [], createdAt: old, updatedAt: old, decayRate: 0.05 }],
    ["mem::checkpoint-create", "mem:actions", "act_1", { name: "ci", linkedActionIds: ["act_1"] }, { status: "pending", title: "t" }, 2],
    ["mem::sketch-promote", "mem:actions", "act_1", { sketchId: "sk_1" }, { status: "pending", title: "t", sketchId: "sk_1" }],
  ])("a record stays deleted when %s has already read it", async (writer, scope, id, payload, row, gatedRead = 1) => {
    const kv = mockKV();
    const sdk = mockSdk();
    for (const register of [registerGovernanceFunction, registerActionsFunction, registerCheckpointsFunction, registerLessonsFunctions, registerSketchesFunction]) {
      register(sdk as never, kv as never);
    }
    registerReflectFunctions(sdk as never, kv as never, {} as never);
    await kv.set(scope, id, { id, ...row });
    await kv.set("mem:sketches", "sk_1", { id: "sk_1", status: "active", actionIds: ["act_1"] });
    let reads = 0;
    const get = kv.get;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => { reached = resolve; });
    kv.get = async <T>(s: string, k: string): Promise<T | null> => {
      const value = await get<T>(s, k);
      if (s === scope && k === id && ++reads === gatedRead) { reached(); await gate; }
      return value;
    };
    const writing = sdk.trigger({ function_id: writer, payload });
    await reading;
    const deletion = sdk.trigger({ function_id: "mem::governance-delete", payload: { memoryIds: [id] } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    open();
    await Promise.all([writing, deletion]);

    expect(await deletion).toMatchObject({ deleted: 1 });
    expect(await liveRecord(kv, scope, id)).toBeNull();
  });

  it("crystallizing does not bring back an action deleted while it is being marked", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    const get = kv.get;
    let marking = false;
    let deletion: Promise<unknown> | undefined;
    kv.get = async <T>(scope: string, id: string): Promise<T | null> => {
      const value = await get<T>(scope, id);
      if (marking && scope === "mem:actions") {
        marking = false;
        deletion = sdk.trigger({ function_id: "mem::governance-delete", payload: { memoryIds: [id] } });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return value;
    };
    registerCrystallizeFunction(sdk as never, kv as never, {
      name: "test",
      summarize: async () => {
        marking = true;
        return '{"narrative":"n","keyOutcomes":[],"filesAffected":[],"lessons":[]}';
      },
    } as never);
    await kv.set("mem:actions", "act_1", { id: "act_1", title: "Done", status: "done" });
    await sdk.trigger({ function_id: "mem::crystallize", payload: { actionIds: ["act_1"] } });
    expect(await deletion).toMatchObject({ deleted: 1 });
    expect(await get("mem:actions", "act_1")).toBeNull();
  });

  it("crystallizing does not bring back an action deleted while the model answered", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerGovernanceFunction(sdk as never, kv as never);
    let answer!: (text: string) => void;
    let asked!: () => void;
    const asking = new Promise<void>((resolve) => { asked = resolve; });
    registerCrystallizeFunction(sdk as never, kv as never, {
      name: "test",
      summarize: () => new Promise<string>((resolve) => { answer = resolve; asked(); }),
    } as never);
    for (const id of ["act_1", "act_2"]) await kv.set("mem:actions", id, { id, title: "Done", status: "done" });
    const run = sdk.trigger({ function_id: "mem::crystallize", payload: { actionIds: ["act_1", "act_2"] } });
    await asking;
    await sdk.trigger({ function_id: "mem::governance-delete", payload: { memoryIds: ["act_1"] } });
    answer('{"narrative":"n","keyOutcomes":[],"filesAffected":[],"lessons":[]}');
    const { crystal } = (await run) as { crystal: { id: string } };

    expect(await kv.get("mem:actions", "act_1")).toBeNull();
    expect(await kv.get("mem:actions", "act_2")).toMatchObject({ crystallizedInto: crystal.id });
  });
});
