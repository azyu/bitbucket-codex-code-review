import { Processor, WorkerHost, OnWorkerEvent } from "@nestjs/bullmq";
import {
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from "@nestjs/common";
import { Job, UnrecoverableError } from "bullmq";
import { metrics } from "@opentelemetry/api";
import { ServiceLogger } from "@lib/logger";
import { REVIEW_QUEUE_NAME } from "../constants/queue.constants";
import {
  IReviewAttemptUsage,
  IReviewJobData,
} from "./interfaces/queue.interfaces";
import { ReviewRunStatus } from "../entities/review-run.entity";
import { ReviewService } from "../review/review.service";
import { WorkspaceService } from "../workspace/workspace.service";
import { CodexService } from "../codex/codex.service";
import { ICodexReviewResult } from "../codex/interfaces/codex.interfaces";
import { BitbucketService } from "../bitbucket/bitbucket.service";
import { type IReviewItem, type IUnifiedReviewResult } from "./review.types";
import {
  formatInlineComment,
  formatFindingsForGeneralComment,
  buildSummaryTable,
  buildVerdictBadge,
  normalizeSummaryMarkdown,
  parseUnifiedReviewJson,
} from "./review.formatter";
import { type ReviewPromptMode, resolveReviewPrompt } from "./review.prompt";
import {
  type IPreviousReviewContext,
  selectPreviousFindings,
} from "./review.rereview";
import { RuntimeSettingsService } from "../settings/runtime-settings.service";
import {
  type IBitbucketCredentialSnapshot,
  type IJobCredentialSnapshot,
  type IOpenAiConnectionSnapshot,
  type IReviewSettingsSnapshot,
} from "../settings/runtime-settings.types";

// Codex turn/start currently rejects input above 1,048,576 chars.
// Keep margin for base instructions, custom prompt text, and JSON schema.
const MAX_INLINE_REVIEW_PROMPT_CHARS = 900_000;

type ResultCommentPublishedCallback = (commentId: number) => Promise<void>;

function authenticationFailureStage(error: Error): "api" | "git" | null {
  if (/Bitbucket(?: inline comment)? API error 401\b/.test(error.message)) {
    return "api";
  }
  if (/\bfatal: Authentication failed\b/i.test(error.message)) {
    return "git";
  }
  return null;
}

/**
 * 실패 댓글에 실을 문구. PR 댓글은 저장소를 읽을 수 있는 누구에게나 보이므로 에러 원문을
 * 싣지 않는다 — Bitbucket 에러는 응답 본문을, git 에러는 argv·stderr·로컬 경로를 담는다.
 * Codex 실패도 rawOutput(출력 파일·stderr 원문일 수 있다)이 아니라 CodexService가
 * 공개용으로 고른 publicError만 싣는다. 원문은 워커 로그와 review_runs에 남는다.
 */
function publicFailureMessage(
  error: Error & { codexResult?: ICodexReviewResult },
  authFailureStage: "api" | "git" | null,
  reviewRunId: number,
): string {
  const logsPointer = `Check worker logs for details (review run #${reviewRunId}).`;
  if (error.codexResult) {
    const { exitCode, publicError } = error.codexResult;
    return publicError
      ? `Codex run failed (exit ${exitCode}): ${publicError}`
      : `Codex run failed (exit ${exitCode}). ${logsPointer}`;
  }
  if (authFailureStage) {
    return `Bitbucket authentication failed (${authFailureStage}). Check the repository access token.`;
  }
  return logsPointer;
}

function addUsage(
  prior: number | undefined,
  current: number | null | undefined,
): number | undefined {
  if (prior === undefined && current == null) return undefined;
  return (prior ?? 0) + (current ?? 0);
}

/** 이전 시도들의 합계에 이번 시도분을 더한다 — 재시도가 같은 행을 쓰므로 덮어쓰면 과소집계된다. */
function accumulateUsage(
  prior: IReviewAttemptUsage | undefined,
  codexResult: ICodexReviewResult | undefined,
  totalDurationMs: number,
): IReviewAttemptUsage {
  return {
    durationMs: addUsage(prior?.durationMs, codexResult?.durationMs),
    totalDurationMs: addUsage(prior?.totalDurationMs, totalDurationMs),
    inputTokens: addUsage(prior?.inputTokens, codexResult?.inputTokens),
    cachedInputTokens: addUsage(
      prior?.cachedInputTokens,
      codexResult?.cachedInputTokens,
    ),
    outputTokens: addUsage(prior?.outputTokens, codexResult?.outputTokens),
  };
}

@Processor(REVIEW_QUEUE_NAME)
export class ReviewProcessor
  extends WorkerHost
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new ServiceLogger(ReviewProcessor.name);
  private readonly authenticationFailureCounter = metrics
    .getMeter("code-review")
    .createCounter("code_review_authentication_failures", {
      description: "Permanent Bitbucket authentication failures",
    });
  private workerSettingsRevision = -1;
  private workerSettingsTimer?: NodeJS.Timeout;

  constructor(
    private readonly reviewService: ReviewService,
    private readonly workspaceService: WorkspaceService,
    private readonly codexService: CodexService,
    private readonly bitbucketService: BitbucketService,
    private readonly runtimeSettings: RuntimeSettingsService,
  ) {
    super();
  }

  /**
   * BullMQ 기본 concurrency는 1이라 리뷰 1건(중앙값 5~6분)이 도는 동안 큐가 그대로 밀린다.
   * 리뷰는 CPU가 아니라 codex/Bitbucket API 대기 바운드이므로 동시 실행으로 처리량이 늘어난다.
   * `@Processor` 옵션은 import 시점에 고정되어 ConfigService를 못 읽으므로 세터로 넣는다.
   * onModuleInit 시점에는 워커가 아직 없어(WorkerHost.worker가 throw) 반드시
   * onApplicationBootstrap이어야 한다. BullMQ run 루프는 매 회차 concurrency를 다시 읽는다.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.refreshWorkerConcurrency();
    this.workerSettingsTimer = setInterval(
      () =>
        void this.refreshWorkerConcurrency().catch((error: Error) => {
          this.logger.error(
            `Failed to refresh worker concurrency: ${error.message}`,
          );
        }),
      5000,
    );
    this.workerSettingsTimer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.workerSettingsTimer);
  }

  private async refreshWorkerConcurrency(): Promise<void> {
    const settings = await this.runtimeSettings.getWorkerSettings();
    if (settings.revision === this.workerSettingsRevision) return;
    this.worker.concurrency = settings.concurrency;
    this.workerSettingsRevision = settings.revision;
    this.logger.log(`Review worker concurrency set to ${settings.concurrency}`);
  }

  override async process(job: Job<IReviewJobData>): Promise<void> {
    const data = job.data;
    const processStartTime = Date.now();
    this.logger.log(`Processing review job: ${data.idempotencyKey}`);

    let worktreePath: string | undefined;
    let bareRepoPath: string | undefined;
    let codexResult: ICodexReviewResult | undefined;
    let reviewDiff = "";
    let publishStarted = false;
    let lostLock = false;
    let resultCommentId: number | undefined;
    let credentials: IJobCredentialSnapshot | undefined;

    try {
      // 이 런이 아직 활성인지 DB가 판정한다. 조건에 맞는 행이 없으면(대체됨/삭제됨)
      // 구버전 커밋 리뷰가 시작조차 하지 않는다. worktreePath 할당 전에 빠져나가야
      // finally 정리가 no-op이 되므로 판정은 반드시 이 위치여야 한다.
      // 클레임 자체가 실패하면(DB 장애) 아래 catch가 재시도/최종 보고를 판단한다.
      if (
        !(await this.reviewService.claimStatus(
          data.reviewRunId,
          ReviewRunStatus.PREPARING,
        ))
      ) {
        await this.logInactiveRun(data);
        return;
      }
      credentials = await this.runtimeSettings.resolveJobCredentials(data);

      // Step 1: Prepare workspace
      const worktreeInfo = await this.workspaceService.prepareWorktree({
        cloneUrl: data.cloneUrl,
        workspaceSlug: data.workspaceSlug,
        repositorySlug: data.repositorySlug,
        headBranch: data.headBranch,
        baseBranch: data.baseBranch,
        reviewRunId: data.reviewRunId,
        headCommitHash: data.headCommitHash,
        cloneTimeoutMs: data.settings.cloneTimeoutMs,
        credentials: credentials.bitbucket,
      });
      worktreePath = worktreeInfo.worktreePath;
      bareRepoPath = worktreeInfo.bareRepoPath;
      const { diff, mergeBase, excludedChangedFiles } =
        await this.workspaceService.createReviewDiff(
          worktreePath,
          data.baseBranch,
        );
      reviewDiff = diff;
      const previousReview = await this.loadPreviousReview(
        data,
        worktreePath,
        reviewDiff,
        credentials.bitbucket,
      );

      // Step 2: Execute unified review (single Codex call)
      codexResult = await this.executeReview(
        worktreePath,
        data.baseBranch,
        reviewDiff,
        excludedChangedFiles,
        data.settings,
        credentials.openai,
        (prompt) => this.recordReviewInput(data, prompt, mergeBase),
        previousReview,
      );

      // Step 3: Publish results to Bitbucket
      // 게시 권한을 DB에서 획득한다 — Codex 실행(수 분) 중에 대체됐으면 여기서 멈춘다.
      // 이 클레임이 이 런의 되돌릴 수 없는 지점이다: UPDATE가 커밋된 뒤 응답만 유실되면
      // (커넥션 리셋·타임아웃·풀 종료) 행은 publishing이 되고 그 상태는
      // CLAIMABLE_BEFORE_PUBLISH 밖이므로 어떤 재시도도 다시 클레임하지 못한다.
      // 즉 "DB 전이까지는 재시도해도 안전"하지 않다 — 그 대가로 중복 게시를 막는다.
      if (
        !(await this.reviewService.claimStatus(
          data.reviewRunId,
          ReviewRunStatus.PUBLISHING,
        ))
      ) {
        // 여기서 FAILED를 쓰면 findDuplicateRun가 미게시 실패로 판단해 행을 삭제하고
        // 같은 요청을 다시 받아들인다 — 막으려던 중복 게시를 되살리는 셈이다. 로그만 남긴다.
        this.logger.log(
          `Skipping publish for inactive review run ${data.reviewRunId}: ${data.idempotencyKey}`,
        );
        return;
      }
      publishStarted = true;
      const commentId = await this.publishResults(
        data,
        codexResult,
        reviewDiff,
        async (publishedCommentId) => {
          // 로컬 증거를 먼저 남겨 DB 저장 실패도 catch에서 보존한다.
          resultCommentId = publishedCommentId;
          try {
            await this.reviewService.updateResultCommentId(
              data.reviewRunId,
              publishedCommentId,
            );
          } catch (persistenceErr) {
            this.logger.error(
              `Failed to persist result comment ID: ${(persistenceErr as Error).message}`,
            );
          }
        },
        credentials.bitbucket,
      );

      // Step 4: Mark completed
      await this.markCompleted(
        data,
        codexResult,
        commentId,
        accumulateUsage(
          data.priorAttemptsUsage,
          codexResult,
          Date.now() - processStartTime,
        ),
      );
    } catch (err) {
      // Stalled recovery reuses the run, worktree and attemptsMade. Only the
      // current token may carry usage forward or fail a pre-publication run.
      if (!publishStarted && job.token) {
        const renewed = await job
          .extendLock(job.token, this.worker.opts.lockDuration!)
          .catch(() => 0);
        if (!renewed) {
          lostLock = true;
          this.logger.warn(
            `Skipping failure handling without a confirmed lock for run ${data.reviewRunId}`,
          );
          throw err;
        }
      }
      const error = err as Error;
      const failedCodexResult =
        codexResult ||
        (err as Error & { codexResult?: ICodexReviewResult }).codexResult;
      const usage = accumulateUsage(
        data.priorAttemptsUsage,
        failedCodexResult,
        Date.now() - processStartTime,
      );
      this.logger.error(`Review failed: ${error.message}`);
      const authFailureStage = authenticationFailureStage(error);
      if (authFailureStage) {
        this.authenticationFailureCounter.add(1, {
          repository: data.repositorySlug,
          stage: authFailureStage,
        });
        this.logger.error(
          `Review authentication failure: repository=${data.workspaceSlug}/${data.repositorySlug} stage=${authFailureStage}`,
        );
      }

      // 게시 전 일시 실패이고 시도가 남았으면 FAILED 기록·실패 코멘트를 보류한다.
      // 인증 실패는 재시도로 복구되지 않으므로 첫 시도에 바로 기록하고 중단한다.
      if (
        !publishStarted &&
        !authFailureStage &&
        job.attemptsMade + 1 < (job.opts?.attempts ?? 1)
      ) {
        // 다음 시도는 Redis에서 job data를 다시 읽으므로 이번 시도분을 넘겨 둔다.
        // 행에 바로 쓰지 않는 이유: 진행 중인 런에 totalDurationMs가 생기면
        // queryRepoAggregates의 reviewSampleCount 분모에 섞인다.
        // 저장 실패는 통계 누락일 뿐이므로 재시도 판단을 바꾸지 않는다.
        try {
          await job.updateData({ ...data, priorAttemptsUsage: usage });
        } catch (usageErr) {
          this.logger.error(
            `Failed to carry attempt usage to retry: ${(usageErr as Error).message}`,
          );
        }
        throw err;
      }

      // 상태 기록 실패가 재시도 여부를 뒤집으면 안 된다 — 던지면 아래 UnrecoverableError
      // 분기에 도달하지 못해 게시 이후 실패가 재시도되고 리뷰가 중복 게시된다.
      // DB 장애로 판정 자체가 실패하면 이전처럼 알린다 — 침묵보다 낫다.
      // DB가 "이 런은 더 이상 활성이 아니다"라고 확정한 경우에만 알림을 건너뛴다.
      let failureClaimed = true;
      try {
        const failure = {
          reviewOutput: failedCodexResult?.rawOutput,
          resultCommentId,
          ...usage,
          codexModel: failedCodexResult?.model,
          codexReasoningEffort: failedCodexResult?.reasoningEffort ?? undefined,
          errorMessage: error.message.substring(0, 2000),
        };
        // A stalled attempt can fail while another worker owns PUBLISHING.
        failureClaimed = publishStarted
          ? await this.reviewService.claimFailure(data.reviewRunId, failure)
          : await this.reviewService.claimStatus(
              data.reviewRunId,
              ReviewRunStatus.FAILED,
              failure,
            );
      } catch (statusErr) {
        this.logger.error(
          `Failed to persist FAILED status: ${(statusErr as Error).message}`,
        );
      }

      if (failureClaimed) {
        // Notify user about the failure. BitbucketService retries a repository
        // token 401 once with configured global credentials when available.
        const errorBody = `❌ Code Review 실패\n\n\`\`\`\n${publicFailureMessage(error, authFailureStage, data.reviewRunId)}\n\`\`\``;
        try {
          if (data.triggerCommentId) {
            await this.bitbucketService.replyToComment({
              workspace: data.workspaceSlug,
              repoSlug: data.repositorySlug,
              pullRequestId: data.pullRequestId,
              parentCommentId: data.triggerCommentId,
              body: errorBody,
            }, credentials?.bitbucket ?? { apiTokens: [] });
          } else {
            await this.bitbucketService.createComment({
              workspace: data.workspaceSlug,
              repoSlug: data.repositorySlug,
              pullRequestId: data.pullRequestId,
              body: errorBody,
            }, credentials?.bitbucket ?? { apiTokens: [] });
          }
        } catch (notificationErr) {
          this.logger.error(
            `Failed to post error ${data.triggerCommentId ? "reply" : "comment"}: ${(notificationErr as Error).message}`,
          );
        }
      } else {
        this.logger.log(
          `Skipping failure notification for inactive review run ${data.reviewRunId}: ${data.idempotencyKey}`,
        );
      }

      // 게시 단계 진입 후 실패와 인증 실패는 재시도해도 복구되지 않거나
      // 중복 게시 위험이 있으므로 즉시 중단한다.
      if (publishStarted || authFailureStage) {
        throw new UnrecoverableError(error.message);
      }
      throw err; // Re-throw to let BullMQ handle retry
    } finally {
      // Cleanup worktree
      if (!lostLock && worktreePath && bareRepoPath) {
        await this.workspaceService
          .cleanupWorktree(worktreePath, bareRepoPath)
          .catch((err) => {
            this.logger.error(`Cleanup failed: ${(err as Error).message}`);
          });
      }
    }
  }

  // BullMQ는 재시도로 이어지는 실패에도 "failed"를 emit한다 — 최종 실패와 구분해서 남긴다.
  @OnWorkerEvent("failed")
  async onFailed(
    job: Job<IReviewJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) {
      this.logger.error("Job failed without job data");
      return;
    }

    const attempts = job.opts?.attempts ?? 1;
    const willRetry =
      job.attemptsMade < attempts && error.name !== "UnrecoverableError";
    this.logger.error(
      willRetry
        ? `Job ${job.id} failed attempt ${job.attemptsMade}/${attempts}, retrying: ${error.message}`
        : `Job ${job.id} failed permanently after ${job.attemptsMade} attempts: ${error.message}`,
    );

    // deferredFailure(stalled 한도 초과 등)는 BullMQ가 process()를 호출하지 않고 곧바로
    // 실패 처리한다 — 런을 종료 상태로 닫을 곳은 이 핸들러뿐이다 (#77).
    if (!job.deferredFailure) return;

    // claimFailure를 쓰지 않는 이유: 그 from-set은 PUBLISHING을 포함한다. 게시 도중 stall된
    // 런은 요약 댓글을 올리고도 resultCommentId를 못 남겼을 수 있는데, FAILED + null
    // resultCommentId면 findDuplicateRun이 행을 지우고 재요청을 수용해 중복 게시가 된다.
    // PUBLISHING 행은 supersede에 맡긴다.
    // 경합: 락을 잃어도 다른 워커의 process()는 멈추지 않는다. 그 process()가 아직 돌고
    // 있으면 PUBLISHING 클레임에서 지고 게시를 건너뛴다 — 수렴하며 Codex 토큰만 낭비된다.
    // @OnWorkerEvent는 일반 EventEmitter에 붙으므로 reject가 새면 unhandled가 된다.
    try {
      const claimed = await this.reviewService.claimStatus(
        job.data.reviewRunId,
        ReviewRunStatus.FAILED,
        { errorMessage: error.message.substring(0, 2000) },
      );
      if (claimed) {
        this.logger.log(
          `Review run ${job.data.reviewRunId} marked FAILED after deferred failure: ${error.message}`,
        );
      } else {
        await this.logInactiveRun(job.data);
      }
    } catch (err) {
      this.logger.error(
        `Failed to mark review run ${job.data.reviewRunId} FAILED after deferred failure: ${(err as Error).message}`,
      );
    }
  }

  /**
   * 클레임 거부의 대부분은 정상(새 커밋이 대체함)이지만, publishing에 갇힌 행은 사람이
   * 봐야 하는 예외 상황이다. 빈도가 낮은 이 경로에서만 한 번 조회해 두 경우를 로그 레벨로
   * 분리한다. 조회 실패가 제어 흐름을 바꾸면 안 되므로(catch로 떨어지면 재시도·실패 보고
   * 판단이 뒤틀린다) 예외는 삼키고 상태를 unknown으로 남긴다.
   */
  private async logInactiveRun(data: IReviewJobData): Promise<void> {
    let observedStatus = "unknown";
    try {
      const run = await this.reviewService.findById(data.reviewRunId);
      observedStatus = run?.reviewStatus ?? "missing";
    } catch (lookupErr) {
      this.logger.error(
        `Failed to look up inactive review run ${data.reviewRunId}: ${(lookupErr as Error).message}`,
      );
    }

    const message = `Skipping inactive review run ${data.reviewRunId} (status=${observedStatus}): ${data.idempotencyKey}`;
    if (observedStatus === ReviewRunStatus.PUBLISHING) {
      // 게시 클레임 응답 유실 후 재시도가 도달한 상태 — 리뷰도 실패 댓글도 없이 잔류하며
      // 새 커밋의 supersede나 force 멘션 외에는 자동 탈출구가 없다.
      this.logger.warn(message);
    } else {
      this.logger.log(message);
    }
  }

  /**
   * Codex 실행 직전에 실제 입력을 남긴다. 완료·실패 기록과 분리하는 이유: 실패·타임아웃
   * 런에도 입력이 남아야 하고, 이 저장이 실패해도 게시 이후 상태 기록을 막으면 안 된다.
   * 그래서 예외를 삼키고, 로그에는 프롬프트 본문을 넣지 않는다.
   */
  private async recordReviewInput(
    data: IReviewJobData,
    prompt: string,
    mergeBase: string,
  ): Promise<void> {
    try {
      await this.reviewService.recordReviewInput(data.reviewRunId, {
        reviewPrompt: prompt,
        codexCliVersion: await this.codexService.getCliVersion(),
        reviewMergeBase: mergeBase,
      });
    } catch (err) {
      this.logger.error(
        `Failed to record review input for run ${data.reviewRunId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * 재리뷰 컨텍스트(직전 완료 런의 지적·답글 + 증분 diff). 직전 런이 없거나, 조상이 아니거나,
   * 어느 조회든 실패하면 null — 지금처럼 전체 리뷰를 한다. 읽기 전용이고 PUBLISHING 클레임
   * 전에 돈다. 예외를 전부 삼키는 이유: process()의 catch로 새면 보조 조회 하나 때문에
   * 재시도·FAILED 기록·실패 댓글이 나간다.
   */
  private async loadPreviousReview(
    data: IReviewJobData,
    worktreePath: string,
    reviewDiff: string,
    credentials: IBitbucketCredentialSnapshot,
  ): Promise<IPreviousReviewContext | null> {
    try {
      const run = await this.reviewService.findPreviousCompletedRun(
        data.workspaceSlug,
        data.repositorySlug,
        data.pullRequestId,
        data.reviewRunId,
        data.headCommitHash,
      );
      if (!run) return null;
      const previous = parseUnifiedReviewJson(run.reviewOutput);
      if (!previous) return null;
      const incremental = await this.workspaceService.createIncrementalDiff(
        worktreePath,
        run.headCommitHash,
      );
      if (!incremental) return null;
      const comments = await this.bitbucketService.listComments(
        {
          workspace: data.workspaceSlug,
          repoSlug: data.repositorySlug,
          pullRequestId: data.pullRequestId,
        },
        credentials,
        AbortSignal.timeout(30_000),
      );
      const findings = selectPreviousFindings(
        previous.findings,
        this.extractChangedPathsFromDiff(reviewDiff),
        comments,
        run.resultCommentId,
      );
      this.logger.log(
        `Re-review against run ${run.id} (${incremental.commitHash.substring(0, 12)}) with ${findings.length} previous findings`,
      );
      return {
        commitHash: incremental.commitHash,
        findings,
        incrementalDiff: incremental.diff,
      };
    } catch (err) {
      this.logger.warn(
        `Previous review lookup failed for run ${data.reviewRunId}; running a full review: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Step 2: 통합 프롬프트로 단일 Codex 호출 */
  private async executeReview(
    worktreePath: string,
    baseBranch: string,
    reviewDiff: string,
    excludedChangedFiles: readonly string[] | null,
    settings: IReviewSettingsSnapshot,
    connection: IOpenAiConnectionSnapshot,
    onPromptResolved: (prompt: string) => Promise<void>,
    previousReview: IPreviousReviewContext | null = null,
  ): Promise<ICodexReviewResult> {
    const customPrompt = settings.customPrompt;
    let reviewPromptMode: ReviewPromptMode =
      reviewDiff.length > MAX_INLINE_REVIEW_PROMPT_CHARS
        ? "branch-diff"
        : "inline-diff";
    if (reviewPromptMode === "branch-diff") {
      this.logger.warn(
        `Review diff is ${reviewDiff.length} characters; omitting diff from Codex prompt and using branch diff mode`,
      );
    }
    const buildPrompt = () =>
      resolveReviewPrompt(
        baseBranch,
        customPrompt,
        reviewDiff,
        reviewPromptMode,
        excludedChangedFiles,
        previousReview,
      );
    let prompt = await buildPrompt();
    if (
      reviewPromptMode === "inline-diff" &&
      prompt.length > MAX_INLINE_REVIEW_PROMPT_CHARS
    ) {
      reviewPromptMode = "branch-diff";
      this.logger.warn(
        `Review prompt is ${prompt.length} characters after custom instructions or re-review context; omitting diff from Codex prompt and using branch diff mode`,
      );
      prompt = await buildPrompt();
    }
    // branch-diff로 바꿔도 넘치면 재리뷰 섹션(직전 지적·답글)을 빼고 전체 리뷰로 돌아간다.
    if (previousReview && prompt.length > MAX_INLINE_REVIEW_PROMPT_CHARS) {
      this.logger.warn(
        `Review prompt is ${prompt.length} characters in branch diff mode; dropping the re-review section`,
      );
      previousReview = null;
      prompt = await buildPrompt();
    }

    await onPromptResolved(prompt);
    const result = await this.codexService.executeCodex(
      worktreePath,
      baseBranch,
      prompt,
      settings,
      connection,
    );

    if (result.exitCode !== 0) {
      const error = new Error(
        `Codex run failed (exit ${result.exitCode}): ${result.rawOutput.substring(0, 500)}`,
      );
      (
        error as Error & {
          codexResult?: ICodexReviewResult;
        }
      ).codexResult = result;
      throw error;
    }

    return result;
  }

  /** Step 3: Bitbucket에 결과 게시 */
  private async publishResults(
    data: IReviewJobData,
    codexResult: ICodexReviewResult,
    reviewDiff: string,
    onResultCommentPublished: ResultCommentPublishedCallback,
    credentials: IBitbucketCredentialSnapshot,
  ): Promise<number | undefined> {
    const unified = parseUnifiedReviewJson(codexResult.rawOutput, (msg) =>
      this.logger.error(msg),
    );

    if (unified) {
      return this.publishUnifiedResults(
        data,
        unified,
        reviewDiff,
        onResultCommentPublished,
        credentials,
      );
    }

    return this.publishFallbackResults(
      data,
      codexResult.rawOutput,
      onResultCommentPublished,
      credentials,
    );
  }

  /** 통합 파싱 성공 시: verdict badge + summary + stats table + inline comments */
  private async publishUnifiedResults(
    data: IReviewJobData,
    unified: IUnifiedReviewResult,
    reviewDiff: string,
    onResultCommentPublished: ResultCommentPublishedCallback,
    credentials: IBitbucketCredentialSnapshot,
  ): Promise<number | undefined> {
    const findings = this.filterFindingsToReviewDiff(
      unified.findings,
      reviewDiff,
    );
    const verdict =
      unified.verdict === "request-changes" &&
      !findings.some((item) => item.severity === "blocking")
        ? findings.length > 0
          ? "comment"
          : "approve"
        : unified.verdict;

    // Build summary comment body
    const verdictBadge = buildVerdictBadge(verdict, unified.confidence);
    const statsTable =
      findings.length > 0
        ? buildSummaryTable(findings)
        : "";
    const normalizedSummary = normalizeSummaryMarkdown(unified.summary);
    const summaryBody = [
      `## 📋 코드 리뷰`,
      "",
      verdictBadge,
      "",
      normalizedSummary,
      statsTable,
    ]
      .filter(Boolean)
      .join("\n\n");

    const summaryComment = await this.bitbucketService.createComment({
      workspace: data.workspaceSlug,
      repoSlug: data.repositorySlug,
      pullRequestId: data.pullRequestId,
      body: summaryBody,
    }, credentials);
    await onResultCommentPublished(summaryComment.id);
    this.logger.log(`Summary comment posted: ${summaryComment.id}`);

    // Post inline comments
    if (findings.length > 0) {
      await this.postInlineComments(
        data,
        findings,
        summaryComment.id,
        credentials,
      );
    }

    return summaryComment.id;
  }

  /** 파싱 실패 시: raw output 일반 댓글 게시 */
  private async publishFallbackResults(
    data: IReviewJobData,
    rawOutput: string,
    onResultCommentPublished: ResultCommentPublishedCallback,
    credentials: IBitbucketCredentialSnapshot,
  ): Promise<number | undefined> {
    this.logger.warn("Unified JSON parse failed, falling back to raw output comment");
    const comment = await this.bitbucketService.createComment({
      workspace: data.workspaceSlug,
      repoSlug: data.repositorySlug,
      pullRequestId: data.pullRequestId,
      body: `## 🔍 코드 리뷰\n\n${rawOutput}`,
    }, credentials);
    await onResultCommentPublished(comment.id);
    this.logger.log(`Fallback comment posted: ${comment.id}`);
    return comment.id;
  }

  /** inline comments 개별 게시 (실패분은 요약 코멘트 답글로 복구 게시) */
  private async postInlineComments(
    data: IReviewJobData,
    findings: ReadonlyArray<IReviewItem>,
    summaryCommentId: number,
    credentials: IBitbucketCredentialSnapshot,
  ): Promise<void> {
    const failedItems: IReviewItem[] = [];
    for (const item of findings) {
      try {
        const body = formatInlineComment(item);
        await this.bitbucketService.createInlineComment({
          workspace: data.workspaceSlug,
          repoSlug: data.repositorySlug,
          pullRequestId: data.pullRequestId,
          filePath: item.path,
          line: item.lineRange.end,
          body,
        }, credentials);
      } catch (err) {
        this.logger.warn(
          `Inline comment failed for ${item.path}:${item.lineRange.end}: ${(err as Error).message}`,
        );
        failedItems.push(item);
      }
    }
    this.logger.log(
      `Inline comments posted: ${findings.length - failedItems.length}/${findings.length}`,
    );

    if (failedItems.length === 0) {
      return;
    }

    // 한 건이라도 인라인 게시가 실패하면 그 지적은 로그에만 남아 사용자에게서 유실된다.
    // 실패분만 담아 요약 코멘트의 **답글**로 다시 올린다 — 재실행으로 요약이 여럿 쌓여도
    // 어느 런의 누락분인지 모호하지 않다.
    // 두 가지 비자명한 불변식:
    //  1. 복구 코멘트는 `onResultCommentPublished`를 호출하지 않는다 — 게시 증거
    //     (`resultCommentId`)는 요약 코멘트 ID로 유지되어야 한다.
    //  2. 이 게시의 실패는 실패 범위와 무관하게 **의도적으로 치명적**이다(삼키지 않는다).
    //     삼키면 "지적 유실 + 런 COMPLETED"라는 이 이슈의 버그가 그대로 남고, 401일 때
    //     `authenticationFailureStage` 분기와 카운터도 우회한다. 요약 ID가 이미 저장돼
    //     있으므로 FAILED가 기록돼도 행은 삭제되지 않아 중복 게시 위험은 없다.
    this.logger.warn(
      `${failedItems.length}/${findings.length} inline comments failed, replying to the summary comment with the missing findings`,
    );
    await this.bitbucketService.replyToComment({
      workspace: data.workspaceSlug,
      repoSlug: data.repositorySlug,
      pullRequestId: data.pullRequestId,
      parentCommentId: summaryCommentId,
      body: `## 🔍 인라인 게시에 실패한 지적 ${failedItems.length}건\n\n인라인 코멘트 게시가 거부되어 아래로 옮겼습니다. 위치는 각 항목 헤딩을 참고하세요.\n\n${formatFindingsForGeneralComment(failedItems)}`,
    }, credentials);
  }

  private filterFindingsToReviewDiff(
    findings: ReadonlyArray<IReviewItem>,
    reviewDiff: string,
  ): ReadonlyArray<IReviewItem> {
    const changedPaths = this.extractChangedPathsFromDiff(reviewDiff);
    if (changedPaths.size === 0) {
      if (findings.length > 0) {
        this.logger.warn("Dropping all findings because review diff has no changed paths");
      }
      return [];
    }

    const filtered = findings.filter((item) => changedPaths.has(item.path));
    const droppedCount = findings.length - filtered.length;
    if (droppedCount > 0) {
      this.logger.warn(
        `Dropped ${droppedCount} findings outside reviewed diff paths`,
      );
    }
    return filtered;
  }

  private extractChangedPathsFromDiff(reviewDiff: string): ReadonlySet<string> {
    const paths = new Set<string>();
    for (const line of reviewDiff.split("\n")) {
      if (!line.startsWith("diff --git ")) continue;

      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!match) continue;

      paths.add(match[2]);
    }
    return paths;
  }

  /** Step 4: 완료 상태 저장 */
  private async markCompleted(
    data: IReviewJobData,
    codexResult: ICodexReviewResult,
    commentId: number | undefined,
    usage: IReviewAttemptUsage,
  ): Promise<void> {
    const completed = await this.reviewService.claimCompletion(
      data.reviewRunId,
      {
        reviewOutput: codexResult.rawOutput,
        resultCommentId: commentId!,
        ...usage,
        codexModel: codexResult.model,
        codexReasoningEffort: codexResult.reasoningEffort ?? undefined,
      },
    );
    if (!completed) {
      // 게시 도중 새 런이 이 행을 대체했다. 이미 게시했으므로 재시도(중복 게시)도,
      // FAILED 기록(findDuplicateRun의 행 삭제 → 재수용)도 하지 않는다.
      this.logger.warn(
        `Review run ${data.reviewRunId} was superseded while publishing; leaving it SUPERSEDED: ${data.idempotencyKey}`,
      );
      return;
    }

    this.logger.log(
      `Review completed: PR #${data.pullRequestId}, comment=${commentId}, ${codexResult.durationMs}ms`,
    );
  }
}
