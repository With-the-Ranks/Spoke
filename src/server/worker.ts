import type { Runner as Scheduler, ScheduleConfig } from "graphile-scheduler";
import { run as runScheduler } from "graphile-scheduler";
import type {
  LogFunctionFactory,
  Runner,
  Task,
  TaskList
} from "graphile-worker";
import { Logger, run } from "graphile-worker";

import { config } from "../config";
import { sleep } from "../lib";
import logger from "../logger";
import pgPool from "./db";
import {
  workerQueueOldestReadyAgeSeconds,
  workerQueueReadyJobs,
  workerTaskDuration,
  workerTaskExhaustedTotal,
  workerTaskTotal
} from "./metrics";
import {
  assignTexters,
  TASK_IDENTIFIER as assignTextersIdentifier
} from "./tasks/assign-texters";
import {
  schedules as campaignBuilderSchedules,
  taskList as campaignBuilderTaskList
} from "./tasks/campaign-builder";
import { taskList as chunkTaskList } from "./tasks/chunk-tasks";
import {
  exportForVan,
  TASK_IDENTIFIER as exportForVanIdentifier
} from "./tasks/export-for-van";
import {
  exportOptOuts,
  TASK_IDENTIFIER as exportOptOutsIdentifier
} from "./tasks/export-opt-outs";
import {
  filterLandlines,
  TASK_IDENTIFIER as filterLandlinesIdentifier
} from "./tasks/filter-landlines";
import handleAutoassignmentRequest from "./tasks/handle-autoassignment-request";
import handleDeliveryReport from "./tasks/handle-delivery-report";
import {
  schedules as ngpVanSchedules,
  taskList as ngpVanTaskList
} from "./tasks/ngp-van";
import {
  PAUSE_AUTOSENDING_CAMPAIGNS_TASK_IDENTIFIER,
  pauseAutosendingCampaigns
} from "./tasks/pause-autosending";
import queueActionExternalSync from "./tasks/queue-action-external-sync";
import {
  QUEUE_AUTOSEND_INITIALS_TASK_IDENTIFIER,
  QUEUE_AUTOSEND_ORGANIZATION_INITIALS_TASK_IDENTIFIER,
  queueAutoSendInitials,
  queueAutoSendOrganizationInitials
} from "./tasks/queue-autosend-initials";
import {
  queueDailyNotifications,
  queuePendingNotifications,
  queuePeriodicNotifications
} from "./tasks/queue-pending-notifications";
import { releaseStaleReplies } from "./tasks/release-stale-replies";
import { resendMessage } from "./tasks/resend-message";
import { retryInteractionStep } from "./tasks/retry-interaction-step";
import {
  sendNotificationDigestForUser,
  sendNotificationEmail
} from "./tasks/send-notification-email";
import syncContactOptOut from "./tasks/sync-contact-opt-out";
import syncContactQuestionResponse from "./tasks/sync-contact-question-response";
import syncSlackTeamMembers from "./tasks/sync-slack-team-members";
import { trollPatrol, trollPatrolForOrganization } from "./tasks/troll-patrol";
import updateOrgMessageUsage from "./tasks/update-org-message-usage";
import { wrapProgressTask, wrapProgressTaskList } from "./tasks/utils";
import { errToObj } from "./utils";

const logFactory: LogFunctionFactory = (scope) => (level, message, meta) =>
  logger.log({ level, message, ...meta, ...scope });

const withMetrics = (taskIdentifier: string, task: Task): Task => async (
  payload,
  helpers
) => {
  const startNs = process.hrtime.bigint();
  const logCtx = { task: taskIdentifier, jobId: helpers.job.id };

  try {
    await task(payload, helpers);
    const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
    workerTaskDuration.observe(
      { task_identifier: taskIdentifier, status: "success" },
      durationSeconds
    );
    workerTaskTotal.inc({ task_identifier: taskIdentifier, status: "success" });
    logger.info("Worker task completed", {
      ...logCtx,
      elapsedMs: durationSeconds * 1000,
      attempt: helpers.job.attempts
    });
  } catch (err) {
    const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
    workerTaskDuration.observe(
      { task_identifier: taskIdentifier, status: "error" },
      durationSeconds
    );
    workerTaskTotal.inc({ task_identifier: taskIdentifier, status: "error" });
    // graphile-worker increments attempts when it locks the job, so this is
    // the final attempt when attempts has reached max_attempts.
    if (helpers.job.attempts >= helpers.job.max_attempts) {
      workerTaskExhaustedTotal.inc({ task_identifier: taskIdentifier });
    }
    logger.warn("Worker task failed", {
      ...logCtx,
      elapsedMs: durationSeconds * 1000,
      attempt: helpers.job.attempts,
      maxAttempts: helpers.job.max_attempts
    });
    throw err;
  }
};

const graphileLogger = new Logger(logFactory);

const QUEUE_METRICS_INTERVAL_MS = 30_000;

/**
 * Poll graphile_worker.jobs for jobs that are due but not yet locked. A growing
 * backlog (or an old oldest-ready job) means workers can't keep up, e.g. when
 * an organization suddenly queues a large send.
 */
const pollQueueMetrics = async () => {
  try {
    const { rows } = await pgPool.query<{
      task_identifier: string;
      ready: number;
      oldest_age_seconds: number;
    }>(`
      select
        task_identifier,
        count(*)::int as ready,
        extract(epoch from now() - min(run_at))::float as oldest_age_seconds
      from graphile_worker.jobs
      where run_at <= now()
        and locked_at is null
        and attempts < max_attempts
      group by task_identifier
    `);
    // Reset so drained queues report nothing rather than a stale value.
    workerQueueReadyJobs.reset();
    workerQueueOldestReadyAgeSeconds.reset();
    for (const row of rows) {
      const labels = { task_identifier: row.task_identifier };
      workerQueueReadyJobs.set(labels, row.ready);
      workerQueueOldestReadyAgeSeconds.set(labels, row.oldest_age_seconds);
    }
  } catch (err) {
    logger.warn("Failed to poll worker queue metrics", errToObj(err));
  }
};

let queueMetricsInterval: NodeJS.Timeout | undefined;

const startQueueMetrics = () => {
  if (queueMetricsInterval) return;
  pollQueueMetrics();
  queueMetricsInterval = setInterval(
    pollQueueMetrics,
    QUEUE_METRICS_INTERVAL_MS
  ).unref();
};

let worker: Runner | undefined;
let workerSemaphore = false;

export const getWorker = async (attempt = 0): Promise<Runner> => {
  if (worker) return worker;

  const chunkTasks = await wrapProgressTaskList(chunkTaskList);

  const taskList: TaskList = {
    "handle-autoassignment-request": handleAutoassignmentRequest,
    "release-stale-replies": releaseStaleReplies,
    "handle-delivery-report": handleDeliveryReport,
    "troll-patrol": trollPatrol,
    "troll-patrol-for-org": trollPatrolForOrganization,
    "sync-slack-team-members": syncSlackTeamMembers,
    "update-org-message-usage": updateOrgMessageUsage,
    "resend-message": resendMessage,
    "retry-interaction-step": retryInteractionStep,
    "queue-pending-notifications": queuePendingNotifications,
    "queue-periodic-notifications": queuePeriodicNotifications,
    "queue-daily-notifications": queueDailyNotifications,
    "send-notification-email": sendNotificationEmail,
    "send-notification-digest": sendNotificationDigestForUser,
    "queue-action-external-sync": queueActionExternalSync,
    "sync-contact-question-response": syncContactQuestionResponse,
    "sync-contact-opt-out": syncContactOptOut,
    [QUEUE_AUTOSEND_INITIALS_TASK_IDENTIFIER]: queueAutoSendInitials,
    // prettier and eslint are fighting here
    // eslint-disable-next-line max-len
    [QUEUE_AUTOSEND_ORGANIZATION_INITIALS_TASK_IDENTIFIER]: queueAutoSendOrganizationInitials,
    [PAUSE_AUTOSENDING_CAMPAIGNS_TASK_IDENTIFIER]: pauseAutosendingCampaigns,
    [exportForVanIdentifier]: wrapProgressTask(exportForVan, {
      removeOnComplete: true
    }),
    [filterLandlinesIdentifier]: wrapProgressTask(filterLandlines, {
      removeOnComplete: false
    }),
    [assignTextersIdentifier]: wrapProgressTask(assignTexters, {
      removeOnComplete: true
    }),
    [exportOptOutsIdentifier]: exportOptOuts,
    ...ngpVanTaskList,
    ...campaignBuilderTaskList,
    ...chunkTasks
  };

  if (!workerSemaphore) {
    workerSemaphore = true;

    const instrumentedTaskList: TaskList = Object.fromEntries(
      Object.entries(taskList).map(([id, task]) => [id, withMetrics(id, task)])
    );

    // Export a 0 sample for every task up front. increase() can't see a
    // counter's first increment if the series didn't exist before it, so
    // without this a task's first exhausted job after a restart would be
    // invisible to alerting.
    for (const id of Object.keys(taskList)) {
      workerTaskExhaustedTotal.inc({ task_identifier: id }, 0);
    }

    worker = await run({
      pgPool,
      taskList: instrumentedTaskList,
      concurrency: config.WORKER_CONCURRENCY,
      logger: graphileLogger,
      // Signals are handled by Terminus
      noHandleSignals: true,
      pollInterval: 1000
    });

    startQueueMetrics();

    return worker;
  }

  // Someone beat us to the punch of initializing the runner
  if (attempt >= 20) throw new Error("getWorker() took too long to resolve");
  await sleep(100);
  return getWorker(attempt + 1);
};

let scheduler: Scheduler | undefined;
let schedulerSemaphore = false;

export const getScheduler = async (attempt = 0): Promise<Scheduler> => {
  if (scheduler) return scheduler;

  const schedules: ScheduleConfig[] = [
    ...ngpVanSchedules,
    ...campaignBuilderSchedules,
    {
      name: "release-stale-replies",
      taskIdentifier: "release-stale-replies",
      pattern: "*/5 * * * *",
      timeZone: config.TZ
    },

    {
      name: "queue-pending-notifications",
      taskIdentifier: "queue-pending-notifications",
      pattern: "* * * * *",
      timeZone: config.TZ
    },

    {
      name: "queue-periodic-notifications",
      taskIdentifier: "queue-periodic-notifications",
      pattern: "0 9,13,16,20 * * *",
      timeZone: config.TZ
    },

    {
      name: "queue-daily-notifications",
      taskIdentifier: "queue-daily-notifications",
      pattern: "0 9 * * *",
      timeZone: config.TZ
    }
  ];

  if (config.ENABLE_AUTOSENDING) {
    schedules.push(
      {
        name: QUEUE_AUTOSEND_INITIALS_TASK_IDENTIFIER,
        taskIdentifier: QUEUE_AUTOSEND_INITIALS_TASK_IDENTIFIER,
        pattern: "*/1 * * * *",
        timeZone: config.TZ
      },
      {
        name: PAUSE_AUTOSENDING_CAMPAIGNS_TASK_IDENTIFIER,
        taskIdentifier: PAUSE_AUTOSENDING_CAMPAIGNS_TASK_IDENTIFIER,
        pattern: "10 * * * *",
        timeZone: config.TZ
      }
    );
  }

  if (config.ENABLE_MONTHLY_ORG_MESSAGE_LIMITS) {
    schedules.push({
      name: "update-org-message-usage",
      taskIdentifier: "update-org-message-usage",
      pattern: "*/5 * * * *",
      timeZone: config.TZ
    });
  }

  if (config.SLACK_SYNC_CHANNELS) {
    if (config.SLACK_TOKEN) {
      schedules.push({
        name: "sync-slack-team-members",
        taskIdentifier: "sync-slack-team-members",
        pattern: config.SLACK_SYNC_CHANNELS_CRONTAB,
        timeZone: config.TZ
      });
    } else {
      logger.error(
        "Could not enable slack channel sync. No SLACK_TOKEN present."
      );
    }
  }

  if (config.ENABLE_TROLLBOT) {
    const jobInterval = config.TROLL_ALERT_PERIOD_MINUTES - 1;
    schedules.push({
      name: "troll-patrol",
      taskIdentifier: "troll-patrol",
      pattern: `*/${jobInterval} * * * *`,
      timeZone: config.TZ
    });
  }

  if (!schedulerSemaphore) {
    schedulerSemaphore = true;

    scheduler = await runScheduler({
      pgPool,
      schedules,
      logger: graphileLogger as any
    });

    return scheduler;
  }

  // Someone beat us to the punch of initializing the runner
  if (attempt >= 20) throw new Error("getScheduler() took too long to resolve");
  await sleep(100);
  return getScheduler(attempt + 1);
};

export default getWorker;
