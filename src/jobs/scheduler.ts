import { runRenewals } from './renewals';
import { membershipService } from '../modules/memberships/membership.service';
import { billingService } from '../modules/billing/billing.service';
import { notificationService } from '../modules/notifications/notification.service';
import { templateService } from '../modules/notifications/template.service';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { getFirebaseApp } from '../firebase/admin';
import { accountDeletionService } from '../modules/accountDeletion/accountDeletion.service';

/**
 * Lightweight in-process scheduler. For production scale, move these to a Redis
 * / BullMQ worker; the logic here is intentionally queue-agnostic so it can be
 * lifted out unchanged.
 */
const ONE_HOUR = 60 * 60 * 1000;
const FIVE_MIN = 5 * 60 * 1000;
export async function runMembershipMaintenance(): Promise<void> {
  try {
    const { expired } = await membershipService.expireDue();
    if (expired) logger.info({ expired }, 'Expired due subscriptions');

    const gyms = await billingService.expireDue();
    if (gyms.expired) logger.info({ expired: gyms.expired }, 'Expired gym SaaS plans');
  } catch (err) {
    logger.error({ err }, 'Membership maintenance job failed');
  }
}

/** Drain due scheduled push jobs (reminders, reports, birthday, etc.). */
export async function runNotificationQueue(): Promise<void> {
  void runRenewals().catch(err => logger.error({err}, "Renewal job failed"));
  try {
    const { processed, failed } = await notificationService.processQueue(100);
    if (processed || failed) {
      logger.info({ processed, failed }, 'Notification queue tick');
    }
  } catch (err) {
    logger.error({ err }, 'Notification queue job failed');
  }
}

async function runAccountDeletionMaintenance(): Promise<void> {
  try {
    await accountDeletionService.retryPending();
  } catch (err) {
    logger.error({ err }, 'Account deletion maintenance job failed');
  }
}

let membershipTimer: NodeJS.Timeout | null = null;
let queueTimer: NodeJS.Timeout | null = null;
let deletionTimer: NodeJS.Timeout | null = null;

export function startScheduler(): void {
  if (env.isTest || (env.nodeEnv === 'development' && process.env.DISABLE_SCHEDULER === 'true')) return;

  // Warm Firebase Admin (no-op when disabled)
  getFirebaseApp();
  void templateService.ensureDefaults().catch((err) =>
    logger.warn({ err }, 'Failed to seed notification templates'),
  );

  setTimeout(runMembershipMaintenance, 15_000).unref();
  membershipTimer = setInterval(runMembershipMaintenance, ONE_HOUR);
  membershipTimer.unref();

  setTimeout(runNotificationQueue, 20_000).unref();
  queueTimer = setInterval(runNotificationQueue, FIVE_MIN);
  queueTimer.unref();

  setTimeout(runAccountDeletionMaintenance, 25_000).unref();
  deletionTimer = setInterval(runAccountDeletionMaintenance, FIVE_MIN);
  deletionTimer.unref();

  logger.info('Background scheduler started');
}

export function stopScheduler(): void {
  if (membershipTimer) clearInterval(membershipTimer);
  if (queueTimer) clearInterval(queueTimer);
  if (deletionTimer) clearInterval(deletionTimer);
}
