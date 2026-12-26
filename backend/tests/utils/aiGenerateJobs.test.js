/**
 * The in-memory Generate with AI job store (#703).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  startGenerateJob, getGenerateJob, runningGenerateJob, finishGenerateJob, failGenerateJob,
  resetGenerateJobs, GENERATE_JOB_TTL_MS, GENERATE_JOB_MAX_RUNNING_MS,
} from '../../utils/aiGenerateJobs.js';

beforeEach(() => resetGenerateJobs());
afterEach(() => vi.useRealTimers());

describe('aiGenerateJobs', () => {
  it('a new job is running, with a uuid id, and is the running job', () => {
    const job = startGenerateJob();
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getGenerateJob(job.id)).toMatchObject({ status: 'running' });
    expect(runningGenerateJob()?.id).toBe(job.id);
  });

  it('a finished job keeps its result and is no longer running', () => {
    const job = startGenerateJob();
    finishGenerateJob(job.id, { title: 'T', body_markdown: 'b', dayNumber: 3, provider: 'ollama' });
    expect(getGenerateJob(job.id)).toMatchObject({ status: 'done', title: 'T', body_markdown: 'b', dayNumber: 3, provider: 'ollama' });
    expect(runningGenerateJob()).toBeNull();
  });

  it('a failed job keeps the reason and code', () => {
    const job = startGenerateJob();
    failGenerateJob(job.id, 'No AI provider available.', 503);
    expect(getGenerateJob(job.id)).toMatchObject({ status: 'failed', reason: 'No AI provider available.', code: 503 });
    expect(runningGenerateJob()).toBeNull();
  });

  it('an unknown id is null', () => {
    expect(getGenerateJob('nope')).toBeNull();
  });

  it('a finished job expires after the TTL', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-14T10:00:00Z'));
    const job = startGenerateJob();
    finishGenerateJob(job.id, { title: 'T', body_markdown: 'b' });
    vi.setSystemTime(Date.now() + GENERATE_JOB_TTL_MS - 1000);
    expect(getGenerateJob(job.id)?.status).toBe('done');
    vi.setSystemTime(Date.now() + 2000);
    expect(getGenerateJob(job.id)).toBeNull();
  });

  it('a job stuck running past the limit is failed (it can never hold the lock forever)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-14T10:00:00Z'));
    const job = startGenerateJob();
    vi.setSystemTime(Date.now() + GENERATE_JOB_MAX_RUNNING_MS + 1000);
    expect(runningGenerateJob()).toBeNull();
    expect(getGenerateJob(job.id)).toMatchObject({ status: 'failed', code: 504 });
  });

  it('a late result for a job that was already failed or expired is ignored', () => {
    const job = startGenerateJob();
    failGenerateJob(job.id, 'x', 502);
    finishGenerateJob(job.id, { title: 'late', body_markdown: 'b' });
    expect(getGenerateJob(job.id).status).toBe('failed');
    finishGenerateJob('gone', { title: 'late', body_markdown: 'b' }); // no throw
  });
});
