import { createLogger } from '../lib/logger.js';

const logger = createLogger('scheduler');

export interface JobDefinition {
  name: string;
  fn: () => Promise<void>;
  intervalMs: number;
}

export interface JobScheduler {
  start(): void;
  stop(): void;
}

export function createJobScheduler(jobs: JobDefinition[]): JobScheduler {
  const timers: NodeJS.Timeout[] = [];
  const inFlight = new Set<string>();

  return {
    start() {
      for (const job of jobs) {
        const timer = setInterval(() => {
          if (inFlight.has(job.name)) {
            logger.warn({ job: job.name }, 'background job still running — skipping overlapping tick');
            return;
          }
          inFlight.add(job.name);
          let pending: Promise<void>;
          try {
            pending = Promise.resolve(job.fn());
          } catch (err) {
            inFlight.delete(job.name);
            logger.error({ job: job.name, err }, 'background job failed');
            return;
          }
          pending
            .catch((err) => {
              logger.error({ job: job.name, err }, 'background job failed');
            })
            .finally(() => {
              inFlight.delete(job.name);
            });
        }, job.intervalMs);

        timers.push(timer);
        logger.info({ job: job.name, intervalMs: job.intervalMs }, 'background job scheduled');
      }
    },

    stop() {
      for (const timer of timers) {
        clearInterval(timer);
      }
      timers.length = 0;
      logger.info('all background jobs stopped');
    },
  };
}
