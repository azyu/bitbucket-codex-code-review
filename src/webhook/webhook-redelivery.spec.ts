import { FindOperator, QueryFailedError } from "typeorm";
import { ReviewRunEntity, ReviewRunStatus } from "../entities/review-run.entity";
import { IReviewJobData } from "../queue/interfaces/queue.interfaces";
import { ReviewProcessor } from "../queue/review.processor";
import { ReviewService } from "../review/review.service";
import { TriggerService } from "./trigger.service";
import { WebhookController } from "./webhook.controller";

jest.mock("@lib/logger", () => ({
  ServiceLogger: jest.fn(() => ({
    log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(),
  })),
}));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

// Evaluate the predicates supplied by ReviewService, including its actual
// allowed source states. A mock that always grants claims hides ownership bugs.
function repository() {
  const rows = new Map<number, ReviewRunEntity>();
  let nextId = 1;
  const byKey = (key: string) =>
    [...rows.values()].find((row) => row.idempotencyKey === key);

  return {
    rows,
    create: (row: ReviewRunEntity) => row,
    save: jest.fn(async (row: ReviewRunEntity) => {
      if (byKey(row.idempotencyKey)) {
        const error = Object.assign(new Error("Duplicate entry"), {
          code: "ER_DUP_ENTRY", errno: 1062,
        });
        throw new QueryFailedError("INSERT", [], error);
      }
      const saved = { ...row, id: nextId++ };
      rows.set(saved.id, saved);
      return saved;
    }),
    findOne: async ({ where }: { where: Partial<ReviewRunEntity> }) =>
      where.idempotencyKey ? byKey(where.idempotencyKey) : null,
    delete: async (id: number) => ({ affected: Number(rows.delete(id)) }),
    update: async (
      where: number | Record<string, unknown>,
      patch: Partial<ReviewRunEntity>,
    ) => {
      let affected = 0;
      for (const row of rows.values()) {
        const matches = Object.entries(typeof where === "number" ? { id: where } : where)
          .every(([key, condition]) => {
            const value = row[key as keyof ReviewRunEntity];
            if (!(condition instanceof FindOperator)) return value === condition;
            if (condition.type === "in") return condition.value.includes(value);
            if (condition.type === "lessThan") return Number(value) < condition.value;
            throw new Error(`Unexpected operator: ${condition.type}`);
          });
        if (!matches) continue;
        for (const [key, value] of Object.entries(patch)) {
          if (value !== undefined) Object.assign(row, { [key]: value });
        }
        affected++;
      }
      return { affected };
    },
  };
}

function setup() {
  const db = repository();
  const reviews = new ReviewService(db as never);
  const jobs = new Map<string, IReviewJobData>();
  const locks = new Map<IReviewJobData, string>();
  const queue = {
    getJob: async (id: string) => {
      const data = jobs.get(id);
      if (!data) return null;
      return {
        data,
        remove: async () => {
          if (locks.has(data)) throw new Error("locked by another worker");
          jobs.delete(id);
        },
      };
    },
    add: jest.fn(async (_name: string, data: IReviewJobData, opts: { jobId: string }) => {
      if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, data);
    }),
  };
  const settings = {
    resolveReviewSettings: async () => ({
      triggerMode: "auto", model: "mock", customPrompt: "", retryAttempts: 2,
    }),
    resolveJobCredentials: async () => ({ bitbucket: { apiTokens: [] }, openai: {} }),
  };
  const postSummary = jest.fn().mockResolvedValue(undefined);
  const postFailure = jest.fn().mockResolvedValue(undefined);
  const summaries: number[] = [];
  const failures: number[] = [];
  const publisher = {
    createComment: async ({ body, pullRequestId }: { body: string; pullRequestId: number }) => {
      if (body.startsWith("⏳")) return { id: 1 };
      if (body.startsWith("❌")) {
        const id = 2 + failures.push(pullRequestId);
        await postFailure();
        return { id };
      }
      const id = 100 + summaries.push(pullRequestId);
      await postSummary();
      return { id };
    },
  };
  const controller = new WebhookController(
    queue as never, new TriggerService(), reviews, settings as never, publisher as never,
  );
  const deliver = (id = 17, hash = "abc123") => controller.handleBitbucketWebhook({
    repository: { full_name: "ws/repo", workspace: { slug: "ws" }, links: {} },
    pullrequest: {
      id, title: "Review",
      source: {
        branch: { name: "topic" }, commit: { hash },
        repository: { full_name: "ws/repo" },
      },
      destination: { branch: { name: "main" }, commit: { hash: "def456" } },
    },
  }, "pullrequest:updated", { verifiedWorkspaceSlug: "ws", verifiedRepoSlug: "repo" });

  const executeCodex = jest.fn().mockResolvedValue({
    exitCode: 0, rawOutput: '{"summary":"Reviewed","findings":[]}', durationMs: 1,
  });
  const cleanupWorktree = jest.fn().mockResolvedValue(undefined);
  const processor = new ReviewProcessor(
    reviews,
    {
      prepareWorktree: async () => ({ worktreePath: "tree", bareRepoPath: "bare" }),
      createReviewDiff: async () => ({ diff: "", excludedChangedFiles: [], mergeBase: "def456" }),
      cleanupWorktree,
    } as never,
    { executeCodex, getCliVersion: async () => "mock" } as never,
    publisher as never,
    settings as never,
  );
  Object.assign(processor, { _worker: { opts: { lockDuration: 30_000 } } });
  const updateData = jest.fn().mockResolvedValue(undefined);
  const processJob = async (data: IReviewJobData, attemptsMade = 1, token?: string) => {
    if (token) locks.set(data, token);
    try {
      await processor.process({
        data, attemptsMade, opts: { attempts: data.settings.retryAttempts },
        token, updateData,
        extendLock: async (candidate: string) => Number(locks.get(data) === candidate),
      } as never);
    } finally {
      if (locks.get(data) === token) locks.delete(data);
    }
  };
  const onlyJob = () => {
    expect(jobs.size).toBe(1);
    return [...jobs.values()][0];
  };
  const expectOneResult = () => {
    expect(summaries).toEqual([17]);
    expect(failures).toEqual([]);
    expect(db.rows.size).toBe(1);
    expect(db.rows.get(onlyJob().reviewRunId)).toMatchObject({
      reviewStatus: ReviewRunStatus.COMPLETED, resultCommentId: 101,
    });
  };
  return {
    db, reviews, queue, jobs, deliver, onlyJob, processJob, executeCodex,
    postSummary, postFailure, summaries, failures, expectOneResult, updateData, cleanupWorktree,
  };
}

describe("webhook redelivery through publication", () => {
  it("keeps one job and one summary across sequential webhook and job redelivery", async () => {
    const t = setup();
    expect(await t.deliver()).toMatchObject({ accepted: true });
    expect(await t.deliver()).toMatchObject({ accepted: false });
    await t.processJob(t.onlyJob());
    expect(await t.deliver()).toMatchObject({ accepted: false });
    await t.processJob(t.onlyJob());
    expect(t.queue.add).toHaveBeenCalledTimes(1);
    t.expectOneResult();
  });

  it("keeps the winner's queued job when both requests saw a missing row", async () => {
    const t = setup();
    const read = gate();
    const resume = gate();
    const lookup = t.reviews.findDuplicateRun.bind(t.reviews);
    jest.spyOn(t.reviews, "findDuplicateRun").mockImplementationOnce(async (key) => {
      const snapshot = await lookup(key);
      read.open();
      await resume.wait;
      return snapshot;
    });
    const late = t.deliver();
    await read.wait;
    expect(await t.deliver()).toMatchObject({ accepted: true });
    const winner = t.onlyJob();
    resume.open();
    const [result] = await Promise.allSettled([late]);
    expect(t.onlyJob()).toBe(winner);
    expect(result).toMatchObject({ status: "fulfilled", value: { accepted: false } });
    expect(t.queue.add).toHaveBeenCalledTimes(1);
    await t.processJob(winner);
    t.expectOneResult();
  });

  it("propagates a storage failure without treating it as a duplicate", async () => {
    const t = setup();
    t.db.save.mockRejectedValueOnce(new Error("unavailable"));
    await expect(t.deliver()).rejects.toThrow("unavailable");
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it("preserves independent events for different pull requests on the same head", async () => {
    const t = setup();
    const results = await Promise.all([t.deliver(17), t.deliver(18)]);
    expect(results.map((result) => result.accepted)).toEqual([true, true]);
    expect(t.jobs.size).toBe(2);
    for (const job of t.jobs.values()) await t.processJob(job);
    expect(t.summaries.sort()).toEqual([17, 18]);
    expect(t.failures).toEqual([]);
  });

  it("accepts a new delivery after enqueue failure", async () => {
    const t = setup();
    t.queue.add.mockRejectedValueOnce(new Error("queue offline"));
    await expect(t.deliver()).rejects.toThrow("queue offline");
    expect(await t.deliver()).toMatchObject({ accepted: true });
    await t.processJob(t.onlyJob());
    t.expectOneResult();
  });

  it("accepts redelivery when superseding older runs failed after insertion", async () => {
    const t = setup();
    jest.spyOn(t.reviews, "supersedeActivePrReviews")
      .mockRejectedValueOnce(new Error("write interrupted"));
    await expect(t.deliver()).rejects.toThrow("write interrupted");
    expect(t.jobs.size).toBe(0);
    expect(await t.deliver()).toMatchObject({ accepted: true });
    await t.processJob(t.onlyJob());
    t.expectOneResult();
  });

  it("does not reopen an older head if a newer one supersedes it during setup", async () => {
    const t = setup();
    const inserted = gate();
    const resume = gate();
    jest.spyOn(t.reviews, "supersedeActivePrReviews").mockImplementationOnce(async () => {
      inserted.open();
      await resume.wait;
      throw new Error("late setup error");
    });
    const older = t.deliver();
    await inserted.wait;
    await t.deliver(17, "bcd234");
    resume.open();
    await expect(older).rejects.toThrow("late setup error");
    expect(await t.deliver()).toMatchObject({ accepted: false });
    const current = t.onlyJob();
    expect(current.headCommitHash).toBe("bcd234");
    await t.processJob(current);
    expect(t.summaries).toEqual([17]);
    expect(t.failures).toEqual([]);
  });

  it("retries a transient pre-publication failure on the same job", async () => {
    const t = setup();
    await t.deliver();
    t.executeCodex.mockRejectedValueOnce(new Error("temporary"));
    await expect(t.processJob(t.onlyJob(), 0, "first")).rejects.toThrow("temporary");
    expect(t.updateData).toHaveBeenCalledTimes(1);
    expect(await t.deliver()).toMatchObject({ accepted: false });
    await t.processJob(t.onlyJob());
    t.expectOneResult();
  });

  it("replaces a retained failed job after a genuine terminal failure", async () => {
    const t = setup();
    await t.deliver();
    const failed = t.onlyJob();
    t.executeCodex.mockRejectedValueOnce(new Error("terminal"));
    await expect(t.processJob(failed)).rejects.toThrow("terminal");
    expect(t.failures).toEqual([17]);
    expect(await t.deliver()).toMatchObject({ accepted: true });
    const retry = t.onlyJob();
    expect(retry.reviewRunId).not.toBe(failed.reviewRunId);
    await t.processJob(retry);
    expect(t.db.rows.size).toBe(1);
    expect(t.db.rows.get(retry.reviewRunId)?.reviewStatus).toBe(ReviewRunStatus.COMPLETED);
    expect(t.summaries).toEqual([17]);
    expect(t.failures).toEqual([17]);
  });

  it("queues the new run even if the previous job is still notifying under lock", async () => {
    const t = setup();
    await t.deliver();
    const old = t.onlyJob();
    const notifying = gate();
    const finish = gate();
    t.postFailure.mockImplementationOnce(() => {
      notifying.open();
      return finish.wait;
    });
    t.executeCodex.mockRejectedValueOnce(new Error("terminal"));
    const previous = t.processJob(old, 1, "old");
    await notifying.wait;
    const retry = await t.deliver();
    finish.open();
    await expect(previous).rejects.toThrow("terminal");
    expect(retry).toMatchObject({ accepted: true });
    expect(await t.deliver()).toMatchObject({ accepted: false });
    const runnable = [...t.jobs.values()].filter((job) => t.db.rows.has(job.reviewRunId));
    expect(runnable).toHaveLength(1);
    expect(runnable[0].reviewRunId).not.toBe(old.reviewRunId);
    await t.processJob(runnable[0], 0, "new");
    expect(t.summaries).toEqual([17]);
    expect(t.failures).toEqual([17]);
  });

  it.each([0, 1])("protects the replacement before publication when a stalled attempt fails (attemptsMade=%i)", async (attemptsMade) => {
    const t = setup();
    await t.deliver();
    const job = t.onlyJob();
    const started = gate();
    const fail = gate();
    const replaced = gate();
    const publish = gate();
    t.executeCodex.mockImplementationOnce(async () => {
      started.open();
      await fail.wait;
      throw new Error("lost attempt");
    }).mockImplementationOnce(async () => {
      replaced.open();
      await publish.wait;
      return { exitCode: 0, rawOutput: '{"summary":"Current"}', durationMs: 7 };
    });
    const stale = t.processJob(job, attemptsMade, "expired");
    await started.wait;
    // BullMQ renews the token on stalled recovery without incrementing attemptsMade.
    const current = t.processJob(job, attemptsMade, "current");
    await replaced.wait;
    fail.open();
    await expect(stale).rejects.toThrow("lost attempt");
    const prematureCleanup = t.cleanupWorktree.mock.calls.length;
    publish.open();
    await current;
    expect({
      prematureCleanup,
      usageWrites: t.updateData.mock.calls.length,
      summaries: t.summaries,
      failures: t.failures,
      status: t.db.rows.get(job.reviewRunId)?.reviewStatus,
    }).toEqual({
      prematureCleanup: 0,
      usageWrites: 0,
      summaries: [17],
      failures: [],
      status: ReviewRunStatus.COMPLETED,
    });
    t.expectOneResult();
    expect(t.db.rows.get(job.reviewRunId)).toMatchObject({ durationMs: 7 });
    expect(t.cleanupWorktree).toHaveBeenCalledTimes(1);
  });

  it("discards a second successful review while the winner is publishing", async () => {
    const t = setup();
    await t.deliver();
    const job = t.onlyJob();
    const reviewing = gate();
    const resume = gate();
    const posted = gate();
    const acknowledge = gate();
    t.executeCodex.mockImplementationOnce(async () => {
      reviewing.open();
      await resume.wait;
      return { exitCode: 0, rawOutput: '{"summary":"Stale"}', durationMs: 2 };
    });
    t.postSummary.mockImplementationOnce(() => {
      posted.open();
      return acknowledge.wait;
    });
    const stale = t.processJob(job);
    await reviewing.wait;
    const owner = t.processJob(job);
    await posted.wait;
    resume.open();
    await stale;
    acknowledge.open();
    await owner;
    t.expectOneResult();
    expect(t.db.rows.get(job.reviewRunId)?.reviewOutput).toContain("Reviewed");
  });

  it.each(["before", "after"])("preserves the owner's publication when another worker fails %s ID persistence", async (phase) => {
    const t = setup();
    await t.deliver();
    const job = t.onlyJob();
    const reviewing = gate();
    const fail = gate();
    const posted = gate();
    const acknowledge = gate();
    t.executeCodex.mockImplementationOnce(async () => {
      reviewing.open();
      await fail.wait;
      throw new Error("late failure");
    });
    const pause = () => {
      posted.open();
      return acknowledge.wait;
    };
    if (phase === "before") {
      t.postSummary.mockImplementationOnce(pause);
    } else {
      const complete = t.reviews.claimCompletion.bind(t.reviews);
      jest.spyOn(t.reviews, "claimCompletion").mockImplementationOnce(async (...args) => {
        await pause();
        return complete(...args);
      });
    }
    const stale = t.processJob(job);
    await reviewing.wait;
    const owner = t.processJob(job);
    await posted.wait;
    fail.open();
    await expect(stale).rejects.toThrow("late failure");
    const status = t.db.rows.get(job.reviewRunId)?.reviewStatus;
    const replay = await t.deliver();
    acknowledge.open();
    await owner;
    if (replay.accepted) await t.processJob(t.onlyJob());
    expect({ summaries: t.summaries, failures: t.failures, status, replay }).toMatchObject({
      summaries: [17], failures: [], status: ReviewRunStatus.PUBLISHING,
      replay: { accepted: false },
    });
    expect(t.onlyJob()).toBe(job);
    t.expectOneResult();
  });
});
