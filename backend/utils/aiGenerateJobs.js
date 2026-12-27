/**
 * Generate with AI jobs (#703), held in memory.
 *
 * POST /api/ai-blog/generate starts a job and answers 202 at once; the admin
 * page polls GET /api/ai-blog/generate/:jobId. Generation can take minutes
 * (git fetch up to 30 s, Ollama up to AI_GENERATE_TIMEOUT_MS, then the
 * Anthropic fallback up to the same again), longer than nginx waits for a
 * reply (60 s), so the result is kept here for the page to collect.
 *
 * Sized for one backend process and one admin: at most one job runs at a
 * time, and finished jobs are dropped GENERATE_JOB_TTL_MS after they finish.
 * A backend restart forgets every job (the page then gets 404 and says so).
 */
import { randomUUID } from 'node:crypto';

// How long a finished job's result is kept for the page to collect
export const GENERATE_JOB_TTL_MS = 15 * 60 * 1000;
// Past the worst case (30 s fetch + 150 s Ollama + 150 s Anthropic, with the
// default timeout). A job still running after this is failed so it can never
// hold the one-at-a-time lock forever.
export const GENERATE_JOB_MAX_RUNNING_MS = 10 * 60 * 1000;

const jobs = new Map();

function sweep(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.status === 'running' && now - job.startedAt > GENERATE_JOB_MAX_RUNNING_MS) {
      Object.assign(job, {
        status: 'failed', finishedAt: now, code: 504,
        reason: 'Generation took too long and was given up. Try again.',
      });
    }
    if (job.status !== 'running' && now - job.finishedAt > GENERATE_JOB_TTL_MS) jobs.delete(id);
  }
}

/** Start a job. The caller checks runningGenerateJob() first. */
export function startGenerateJob() {
  sweep();
  const job = { id: randomUUID(), status: 'running', startedAt: Date.now() };
  jobs.set(job.id, job);
  return { ...job };
}

/** The job with this id, or null when unknown or expired. */
export function getGenerateJob(id) {
  sweep();
  const job = jobs.get(id);
  return job ? { ...job } : null;
}

/** The job that is running now, or null. */
export function runningGenerateJob() {
  sweep();
  for (const job of jobs.values()) if (job.status === 'running') return { ...job };
  return null;
}

// A result for a job that has already ended or expired is dropped
function settle(id, fields) {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return false;
  Object.assign(job, fields, { finishedAt: Date.now() });
  return true;
}

/** Store a draft: { title, body_markdown, dayNumber, provider }. */
export function finishGenerateJob(id, { title, body_markdown, dayNumber = null, provider = null }) {
  return settle(id, { status: 'done', title, body_markdown, dayNumber, provider });
}

/** Store a failure: reason (shown to the admin) and an HTTP-style code (503, 502, 500). */
export function failGenerateJob(id, reason, code) {
  return settle(id, { status: 'failed', reason, code });
}

/** Tests only: forget every job. */
export function resetGenerateJobs() {
  jobs.clear();
}
