import pg from 'pg';
import dotenv from 'dotenv';

// quiet: dotenv 17+ prints "injected env (N) from .env" to stderr on every
// call, even with no .env file (the containers have none). Logs go through
// pino only, and scripts importing this run inside the deploy (#707).
dotenv.config({ quiet: true });

const { Pool } = pg;

export const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'portfolio_db',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
});
