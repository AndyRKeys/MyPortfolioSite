import { pool } from './pool.js';
import { logger } from '../utils/logger.js';

// Runs fn(client) in a transaction: commits what it returns, or rolls back and rethrows.
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr) => {
      logger.error({ err: rollbackErr }, '[db] Rollback failed');
    });
    throw err;
  } finally {
    client.release();
  }
}
